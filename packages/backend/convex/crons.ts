import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// 期限切れの OAuth を掃除する（日本時間の朝3時）
crons.daily("oauth-cleanup", { hourUTC: 18, minuteUTC: 0 }, internal.oauth.cleanup);

// 期限切れのトークンと、古い回数制限の記録を掃除する
crons.daily("tokens-cleanup", { hourUTC: 18, minuteUTC: 10 }, internal.tokens.cleanup);
crons.daily("rate-limit-cleanup", { hourUTC: 18, minuteUTC: 20 }, internal.rateLimit.cleanup);

// 操作ログと在庫の写しを BigQuery へ（日本時間の朝4時）
crons.daily("bigquery-export", { hourUTC: 19, minuteUTC: 0 }, internal.bigquery.run);

export default crons;
