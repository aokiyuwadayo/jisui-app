"use node";

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { ConvexError, v } from "convex/values";
import { internalAction } from "./_generated/server";

// レシピページを安全に取得する（SSRF 対策）。
// - https のみ、標準ポートのみ、IP 直書きや内部向けのホスト名は拒否
// - 接続時に名前解決した IP を確かめる（DNS リバインディング対策）
// - リダイレクトは自分で最大3回まで、毎回同じ確認をする
// - 本文は 3MB で打ち切り、HTML 以外は拒否。相手の状態コードは返さない

const MAX_BYTES = 3_000_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 10_000;

/** 外部に出てはいけない宛先（ループバック・プライベート・リンクローカル・予約済みなど） */
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // IPv4 射影アドレス（::ffff:10.0.0.1 など）は IPv4 として確かめる
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1]) return blocked.check(mapped[1], "ipv4");
    return blocked.check(address, "ipv6");
  }
  return blocked.check(address, "ipv4");
}

/** URL の形だけで拒否できるもの */
export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConvexError("URLの形式が正しくありません");
  }
  if (url.protocol !== "https:") throw new ConvexError("https のURLだけ読み込めます");
  if (url.username || url.password) throw new ConvexError("このURLは読み込めません");
  if (url.port && url.port !== "443") throw new ConvexError("このURLは読み込めません");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    isIP(host) !== 0 ||
    !host.includes(".") ||
    host === "localhost" ||
    /\.(localhost|local|internal|home|lan|corp|intranet)$/.test(host) ||
    // 10進・16進の数字だけのホスト名（IP の別表記）
    /^[0-9.]+$|^0x[0-9a-f.]+$/i.test(host)
  ) {
    throw new ConvexError("このURLは読み込めません");
  }
  url.hash = "";
  return url;
}

/** 名前解決の結果を確かめてから接続する */
const safeLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as LookupAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad || list.length === 0) {
      return callback(new Error("blocked address"), "", 0);
    }
    if (options.all) return callback(null, list);
    const [first] = list;
    return callback(null, first?.address ?? "", first?.family ?? 4);
  });
};

type Response = { status: number; location?: string; contentType: string; body?: string };

function get(url: URL): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        lookup: safeLookup,
        timeout: TIMEOUT_MS,
        headers: { "User-Agent": "Mozilla/5.0 (jisui recipe importer)", Accept: "text/html" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        if (status >= 300 && status < 400) {
          res.resume();
          return resolve({ status, location: res.headers.location, contentType });
        }
        if (status !== 200 || !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
          res.resume();
          return resolve({ status, contentType });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.destroy();
            resolve({ status, contentType, body: Buffer.concat(chunks).toString("utf8") });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status, contentType, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

/** 安全に HTML を取得する。失敗時は詳細を出さない */
export async function fetchHtml(raw: string): Promise<{ url: string; html: string }> {
  let url = checkUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await get(url);
    } catch {
      throw new ConvexError("ページを開けませんでした");
    }
    if (res.location !== undefined) {
      url = checkUrl(new URL(res.location, url).toString());
      continue;
    }
    if (res.body === undefined) throw new ConvexError("ページを開けませんでした");
    return { url: url.toString(), html: res.body };
  }
  throw new ConvexError("ページを開けませんでした");
}

export const fetchRecipePage = internalAction({
  args: { url: v.string() },
  handler: async (_ctx, { url }) => fetchHtml(url),
});
