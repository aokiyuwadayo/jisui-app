import { getAuthUserId } from "@convex-dev/auth/server";
import { isAllowedEmail } from "@jisui/core";
import { ConvexError, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import type { eventType } from "./schema";

/**
 * ログイン中で、いまも許可リスト（ALLOWED_EMAILS）に入っているユーザーか。
 * 許可リストから外したら、ログイン済みのセッションやトークンもすぐ使えなくする
 */
export async function isActiveUser(ctx: QueryCtx, userId: Id<"users">) {
  const user = await ctx.db.get(userId);
  return user !== null && isAllowedEmail(user.email, process.env.ALLOWED_EMAILS);
}

/** ログイン必須の関数で使う。未ログイン・許可外なら例外。アクションからも呼べる */
export async function requireUserId(ctx: QueryCtx | ActionCtx) {
  // アクションの runQuery は型上の引数が少し違うだけで、実行時は同じように使える
  const userId = await getAuthUserId(ctx as QueryCtx);
  if (userId === null) throw new ConvexError("ログインが必要です");
  const active =
    "db" in ctx
      ? await isActiveUser(ctx, userId)
      : await ctx.runQuery(internal.users.isActive, { userId });
  if (!active) throw new ConvexError("このアカウントでは利用できません");
  return userId;
}

/** BigQuery 連携用の操作ログを残す */
export async function logEvent(
  ctx: MutationCtx,
  userId: Id<"users">,
  type: Infer<typeof eventType>,
  subjectId: string | undefined,
  payload: unknown,
) {
  await ctx.db.insert("events", { userId, type, subjectId, payload, at: Date.now() });
}
