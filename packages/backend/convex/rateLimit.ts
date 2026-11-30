import { v } from "convex/values";
import { internalMutation, type MutationCtx } from "./_generated/server";

/** 回数制限の種類。上限と時間枠 */
export const LIMITS = {
  /** OAuth の動的クライアント登録（全体で） */
  oauthRegister: { max: 20, windowMs: 60 * 60_000 },
  /** OAuth のトークン発行・更新（全体で） */
  oauthToken: { max: 120, windowMs: 60 * 60_000 },
  /** 無効なトークンでの呼び出し（全体で） */
  authFailure: { max: 300, windowMs: 60 * 60_000 },
  /** AI（提案・レシート）。1人あたり1日 */
  ai: { max: 40, windowMs: 24 * 60 * 60_000 },
  /** レシピ URL の読み込み。1人あたり1時間 */
  importUrl: { max: 60, windowMs: 60 * 60_000 },
} as const;

export type LimitName = keyof typeof LIMITS;

/** 1回分を数える。上限を超えていれば false（数えない） */
export async function consume(ctx: MutationCtx, name: LimitName, subject = "global") {
  const { max, windowMs } = LIMITS[name];
  const key = `${name}:${subject}`;
  const now = Date.now();
  const row = await ctx.db
    .query("rateLimits")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  if (!row || now - row.windowStart >= windowMs) {
    if (row) await ctx.db.patch(row._id, { windowStart: now, count: 1 });
    else await ctx.db.insert("rateLimits", { key, windowStart: now, count: 1 });
    return true;
  }
  if (row.count >= max) return false;
  await ctx.db.patch(row._id, { count: row.count + 1 });
  return true;
}

/** アクション・HTTP から使う版 */
export const hit = internalMutation({
  args: { name: v.string(), subject: v.optional(v.string()) },
  handler: async (ctx, { name, subject }) => {
    if (!(name in LIMITS)) throw new Error(`unknown limit: ${name}`);
    return consume(ctx, name as LimitName, subject);
  },
});

/** 時間枠が過ぎた行を消す（cron から） */
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const longest = Math.max(...Object.values(LIMITS).map((l) => l.windowMs));
    for (const row of await ctx.db.query("rateLimits").collect()) {
      if (now - row.windowStart > longest) await ctx.db.delete(row._id);
    }
  },
});
