import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { hashToken, randomToken } from "./crypto";
import { isActiveUser, requireUserId } from "./lib";

// MCP の認可（OAuth 2.1 + PKCE + 動的クライアント登録）。
// claude.ai のカスタムコネクタなど、トークンを直接貼れない連携先向け

const CODE_TTL_MS = 5 * 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
const TOUCH_INTERVAL_MS = 60_000;

/** 接続そのものの最長期間。期限が来たら同意からやり直し */
const GRANT_MAX_AGE_MS = 90 * 24 * 60 * 60_000;
/** 登録だけされて一度も接続されなかったクライアントを消すまでの時間 */
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60_000;
export const REDIRECT_URI_MAX_LENGTH = 512;

/**
 * 戻り先として認める URI。自分専用のアプリなので、使う連携先だけに絞る。
 * - claude.ai / ChatGPT のコネクタの戻り先
 * - 自分のパソコン（Claude Code などの CLI）
 * - 環境変数 OAUTH_EXTRA_REDIRECT_URIS（カンマ区切り）で追加したもの（Muse など）
 */
const KNOWN_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
];

const KNOWN_REDIRECT_LABELS: Record<string, string> = {
  "claude.ai": "Claude（claude.ai）",
  "claude.com": "Claude（claude.com）",
  "chatgpt.com": "ChatGPT（chatgpt.com）",
};

function extraRedirectUris() {
  return (process.env.OAUTH_EXTRA_REDIRECT_URIS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

export function isAllowedRedirectUri(uri: string) {
  if (uri.length > REDIRECT_URI_MAX_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (KNOWN_REDIRECT_URIS.includes(uri) || extraRedirectUris().includes(uri)) return true;
  // 自分のパソコンで動く CLI はポートが毎回変わるので、ループバックの http なら認める
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** 同意画面に出す「戻り先」の説明。名前は相手の自己申告なので、こちらで分かる戻り先を主に見せる */
function describeRedirect(uri: string) {
  const url = new URL(uri);
  if (url.protocol === "http:") return "このパソコンのアプリ（Claude Code など）";
  return KNOWN_REDIRECT_LABELS[url.hostname] ?? url.host;
}

export const registerClient = internalMutation({
  args: { clientId: v.string(), name: v.string(), redirectUris: v.array(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.insert("oauthClients", { ...args, createdAt: Date.now() });
  },
});

/** 同意画面に出すクライアント情報。リダイレクト先が登録と一致しなければ null */
export const clientInfo = query({
  args: { clientId: v.string(), redirectUri: v.string() },
  handler: async (ctx, { clientId, redirectUri }) => {
    await requireUserId(ctx);
    const client = await ctx.db
      .query("oauthClients")
      .withIndex("by_client_id", (q) => q.eq("clientId", clientId))
      .unique();
    if (!client || !client.redirectUris.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
      return null;
    }
    return {
      name: client.name,
      destination: describeRedirect(redirectUri),
      redirectUri,
      registeredAt: client.createdAt,
    };
  },
});

/** 同意したら認可コードを発行する（乱数のためアクション） */
export const approve = action({
  args: { clientId: v.string(), redirectUri: v.string(), codeChallenge: v.string() },
  handler: async (ctx, args): Promise<string> => {
    const userId = await requireUserId(ctx);
    const code = randomToken("jsc_");
    await ctx.runMutation(internal.oauth.storeCode, {
      ...args,
      userId,
      codeHash: await hashToken(code),
    });
    return code;
  },
});

export const storeCode = internalMutation({
  args: {
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    userId: v.id("users"),
    codeHash: v.string(),
  },
  handler: async (ctx, args) => {
    const client = await ctx.db
      .query("oauthClients")
      .withIndex("by_client_id", (q) => q.eq("clientId", args.clientId))
      .unique();
    if (!client || !client.redirectUris.includes(args.redirectUri) || !isAllowedRedirectUri(args.redirectUri)) {
      throw new ConvexError("連携先の情報が正しくありません");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(args.codeChallenge)) {
      throw new ConvexError("code_challenge が正しくありません");
    }
    await ctx.db.insert("oauthCodes", { ...args, expiresAt: Date.now() + CODE_TTL_MS });
  },
});

type GrantResult = { ok: true } | { ok: false; error: string; description: string };

/** 認可コードをトークンに交換する。PKCE の照合値は HTTP 側で計算して渡す */
export const exchangeCode = internalMutation({
  args: {
    codeHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    verifierChallenge: v.string(),
    accessHash: v.string(),
    refreshHash: v.string(),
  },
  handler: async (ctx, args): Promise<GrantResult> => {
    const code = await ctx.db
      .query("oauthCodes")
      .withIndex("by_hash", (q) => q.eq("codeHash", args.codeHash))
      .unique();
    if (!code) {
      // 使用済みのコードがもう一度使われたら、盗まれた可能性があるのでその接続を消す
      const issued = await ctx.db
        .query("oauthGrants")
        .withIndex("by_code", (q) => q.eq("codeHash", args.codeHash))
        .unique();
      if (issued) await ctx.db.delete(issued._id);
      return { ok: false, error: "invalid_grant", description: "認可コードが無効です" };
    }
    // 失敗しても使い回しを防ぐため、まず消す
    await ctx.db.delete(code._id);
    if (
      code.expiresAt < Date.now() ||
      code.clientId !== args.clientId ||
      code.redirectUri !== args.redirectUri ||
      code.codeChallenge !== args.verifierChallenge
    ) {
      return { ok: false, error: "invalid_grant", description: "認可コードを確認できませんでした" };
    }
    const now = Date.now();
    await ctx.db.insert("oauthGrants", {
      userId: code.userId,
      clientId: code.clientId,
      accessHash: args.accessHash,
      accessExpiresAt: now + ACCESS_TTL_MS,
      refreshHash: args.refreshHash,
      refreshExpiresAt: now + REFRESH_TTL_MS,
      createdAt: now,
      codeHash: args.codeHash,
    });
    return { ok: true };
  },
});

/**
 * リフレッシュトークンで新しい組に入れ替える（古いリフレッシュトークンは使えなくなる）。
 * 1つ前のリフレッシュトークンが使われたら、盗まれた可能性があるので接続ごと消す
 */
export const refresh = internalMutation({
  args: {
    refreshHash: v.string(),
    clientId: v.string(),
    accessHash: v.string(),
    newRefreshHash: v.string(),
  },
  handler: async (ctx, args): Promise<GrantResult> => {
    const invalid = { ok: false, error: "invalid_grant", description: "リフレッシュトークンが無効です" } as const;
    const reused = await ctx.db
      .query("oauthGrants")
      .withIndex("by_previous_refresh", (q) => q.eq("previousRefreshHash", args.refreshHash))
      .unique();
    if (reused) {
      await ctx.db.delete(reused._id);
      return invalid;
    }
    const grant = await ctx.db
      .query("oauthGrants")
      .withIndex("by_refresh", (q) => q.eq("refreshHash", args.refreshHash))
      .unique();
    const now = Date.now();
    if (
      !grant ||
      grant.clientId !== args.clientId ||
      grant.refreshExpiresAt < now ||
      now - grant.createdAt > GRANT_MAX_AGE_MS ||
      !(await isActiveUser(ctx, grant.userId))
    ) {
      return invalid;
    }
    await ctx.db.patch(grant._id, {
      accessHash: args.accessHash,
      accessExpiresAt: now + ACCESS_TTL_MS,
      previousRefreshHash: args.refreshHash,
      refreshHash: args.newRefreshHash,
      refreshExpiresAt: Math.min(now + REFRESH_TTL_MS, grant.createdAt + GRANT_MAX_AGE_MS),
    });
    return { ok: true };
  },
});

/** アクセストークンからユーザーを特定する（読むだけ）。無効・期限切れ・許可外なら null */
export const lookup = internalQuery({
  args: { accessHash: v.string() },
  handler: async (ctx, { accessHash }) => {
    const grant = await ctx.db
      .query("oauthGrants")
      .withIndex("by_access", (q) => q.eq("accessHash", accessHash))
      .unique();
    const now = Date.now();
    if (!grant || grant.accessExpiresAt < now) return null;
    if (!(await isActiveUser(ctx, grant.userId))) return null;
    return {
      id: grant._id,
      userId: grant.userId,
      needsTouch: !grant.lastUsedAt || now - grant.lastUsedAt > TOUCH_INTERVAL_MS,
    };
  },
});

export const touch = internalMutation({
  args: { id: v.id("oauthGrants") },
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id)) await ctx.db.patch(id, { lastUsedAt: Date.now() });
  },
});

/** 設定画面に出す「OAuth で接続中の連携先」 */
export const connections = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const grants = await ctx.db
      .query("oauthGrants")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    return Promise.all(
      grants.map(async (g) => {
        const client = await ctx.db
          .query("oauthClients")
          .withIndex("by_client_id", (q) => q.eq("clientId", g.clientId))
          .unique();
        return {
          _id: g._id,
          name: client?.name ?? "不明な連携先",
          createdAt: g.createdAt,
          lastUsedAt: g.lastUsedAt,
        };
      }),
    );
  },
});

export const disconnect = mutation({
  args: { id: v.id("oauthGrants") },
  handler: async (ctx, { id }) => {
    const userId = await requireUserId(ctx);
    const grant = await ctx.db.get(id);
    if (!grant || grant.userId !== userId) throw new ConvexError("接続が見つかりません");
    await ctx.db.delete(id);
  },
});

/** 期限切れの認可コードと接続を掃除する（cron から） */
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const code of await ctx.db.query("oauthCodes").collect()) {
      if (code.expiresAt < now) await ctx.db.delete(code._id);
    }
    const grants = await ctx.db.query("oauthGrants").collect();
    for (const grant of grants) {
      if (grant.refreshExpiresAt < now || now - grant.createdAt > GRANT_MAX_AGE_MS) {
        await ctx.db.delete(grant._id);
      }
    }
    const usedClients = new Set(grants.map((g) => g.clientId));
    for (const client of await ctx.db.query("oauthClients").collect()) {
      if (!usedClients.has(client.clientId) && now - client.createdAt > UNUSED_CLIENT_TTL_MS) {
        await ctx.db.delete(client._id);
      }
    }
  },
});
