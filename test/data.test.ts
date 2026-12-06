import { afterEach, expect, test, vi } from "vitest";
import { canonical, sha256, sha256Bytes } from "../src/data.js";

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");

// Padding boundaries (55, 56, 63, 64 bytes), multi-block input, and multi-byte UTF-8.
const inputs = ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(63), "a".repeat(64), "b".repeat(1000),
  "checkout-api p99 4.8s · EU “card” payments 🇪🇺 timing out"];

afterEach(() => { vi.unstubAllGlobals(); });

test.each(inputs)("pure-JS SHA-256 matches crypto.subtle for %#", async text => {
  const data = new TextEncoder().encode(text);
  const expected = hex(await crypto.subtle.digest("SHA-256", data));
  expect(hex(sha256Bytes(data))).toBe(expected);
});

test("pure-JS SHA-256 matches the FIPS 180-4 vector", () => {
  expect(hex(sha256Bytes(new TextEncoder().encode("abc"))))
    .toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("sha256 works without crypto.subtle, as on a plain-HTTP page", async () => {
  const value = { flow: "PagerRouter", tier: 1, alert: "EU card payments timing out" };
  const secure = await sha256(value);
  vi.stubGlobal("crypto", undefined);
  expect(globalThis.crypto).toBeUndefined();
  const insecure = await sha256(value);
  expect(insecure).toBe(secure);
  vi.unstubAllGlobals();
  expect(insecure).toBe(hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)))));
});
