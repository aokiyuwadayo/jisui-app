import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { hashToken, randomToken } from "./crypto";
import { isActiveUser, requireUserId } from "./lib";

const PREFIX = "jsk_";
const MAX_TOKENS = 10;
const DAY_MS = 24 * 60 * 60_000;
/** 最終利用日時の更新は1分に1回まで（毎リクエスト書き込まない） */
const TOUCH_INTERVAL_MS = 60_000;

/** 選べる有効期限（日）。null は無期限 */
export const EXPIRY_CHOICES = [30, 90, 365] as const;

/** トークンを発行する。平文はこの戻り値でしか見られない */
export const create = action({
  args: {
    name: v.string(),
    /** 読み取り専用（在庫・レシピを見るだけ） */
    readOnly: v.optional(v.boolean()),
    /** 有効期限の日数。null で無期限。省略時は90日 */
    expiresInDays: v.optional(v.union(v.literal(30), v.literal(90), v.literal(365), v.null())),
  },
  handler: async (ctx, { name, readOnly = false, expiresInDays = 90 }): Promise<string> => {
    const userId = await requireUserId(ctx);
    const token = randomToken(PREFIX);
    await ctx.runMutation(internal.tokens.insert, {
      userId,
      name: name.trim().slice(0, 40) || "連携",
      tokenHash: await hashToken(token),
      hint: token.slice(-4),
      readOnly,
      expiresAt: expiresInDays === null ? undefined : Date.now() + expiresInDays * DAY_MS,
    });
    return token;
  },
});

export const insert = internalMutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    tokenHash: v.string(),
    hint: v.string(),
    readOnly: v.boolean(),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("apiTokens")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    if (existing.filter((t) => !t.expiresAt || t.expiresAt > now).length >= MAX_TOKENS) {
      throw new ConvexError(`トークンは${MAX_TOKENS}個までです。使わないものを削除してください`);
    }
    await ctx.db.insert("apiTokens", { ...args, createdAt: now });
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const tokens = await ctx.db
      .query("apiTokens")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    const now = Date.now();
    return tokens.map(({ _id, name, hint, createdAt, lastUsedAt, readOnly, expiresAt }) => ({
      _id,
      name,
      hint,
      createdAt,
      lastUsedAt,
      readOnly: readOnly ?? false,
      expiresAt,
      expired: expiresAt !== undefined && expiresAt <= now,
    }));
  },
});

export const revoke = mutation({
  args: { id: v.id("apiTokens") },
  handler: async (ctx, { id }) => {
    const userId = await requireUserId(ctx);
    const token = await ctx.db.get(id);
    if (!token || token.userId !== userId) throw new ConvexError("トークンが見つかりません");
    await ctx.db.delete(id);
  },
});

/**
 * トークンからユーザーと権限を調べる（読むだけ）。
 * 無効・期限切れ・ログインを許可されていないユーザーなら null
 */
export const lookup = internalQuery({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    const token = await ctx.db
      .query("apiTokens")
      .withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    if (!token) return null;
    const now = Date.now();
    if (token.expiresAt && token.expiresAt <= now) return null;
    if (!(await isActiveUser(ctx, token.userId))) return null;
    return {
      id: token._id,
      userId: token.userId,
      readOnly: token.readOnly ?? false,
      needsTouch: !token.lastUsedAt || now - token.lastUsedAt > TOUCH_INTERVAL_MS,
    };
  },
});

/** 最終利用日時を記録する */
export const touch = internalMutation({
  args: { id: v.id("apiTokens") },
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id)) await ctx.db.patch(id, { lastUsedAt: Date.now() });
  },
});

/** 期限切れのトークンを消す（cron から） */
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const token of await ctx.db.query("apiTokens").collect()) {
      if (token.expiresAt && token.expiresAt <= now) await ctx.db.delete(token._id);
    }
  },
});
