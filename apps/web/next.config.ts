import type { NextConfig } from "next";

/** Convex の接続先（https と WebSocket）。ビルド時の環境変数から作る */
function convexOrigins(): string[] {
  const raw = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!raw) return [];
  const url = new URL(raw);
  const ws = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  return [url.origin, ws];
}

/**
 * Content-Security-Policy。読み込み先を自分と Convex に限り、他サイトへの埋め込みを禁止する。
 * スクリプトは Next.js のインライン実行のため 'unsafe-inline' を残すが、eval と外部スクリプトは不可。
 * 開発中（next dev）は eval を使うので付けない
 */
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // レシピの写真は外部サイトの https 画像。レシートの縮小に data:/blob: を使う
  "img-src 'self' https: data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${convexOrigins().join(" ")}`,
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  // 本番（https）だけ。手元の http の Convex で確かめるときは付けない
  ...(process.env.NEXT_PUBLIC_CONVEX_URL?.startsWith("https:") ? ["upgrade-insecure-requests"] : []),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  transpilePackages: ["@jisui/core", "@jisui/backend"],
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    if (process.env.NODE_ENV !== "production") return [];
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
