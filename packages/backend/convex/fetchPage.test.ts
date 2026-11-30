// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkUrl, isBlockedAddress } from "./fetchPage";

describe("レシピ取得の SSRF 対策", () => {
  it("内部向けの IP を拒否する", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:10.0.0.1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    expect(isBlockedAddress("93.184.216.34")).toBe(false);
    expect(isBlockedAddress("2606:4700::1111")).toBe(false);
  });

  it("URL の形で危ないものを拒否する", () => {
    for (const url of [
      "http://example.com/r",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://2130706433/",
      "https://0x7f.0.0.1/",
      "https://localhost/",
      "https://metadata.google.internal/",
      "https://printer.local/",
      "https://user:pass@example.com/",
      "https://example.com:8443/",
      "file:///etc/passwd",
    ]) {
      expect(() => checkUrl(url), url).toThrow();
    }
    expect(checkUrl("https://www.example.com/recipe/1#top").toString()).toBe("https://www.example.com/recipe/1");
  });
});
