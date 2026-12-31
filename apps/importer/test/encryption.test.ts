import { createCipheriv, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { decryptVaultLine, encryptVaultLine } from "../src/index.js";

describe("vault line encryption compression", () => {
  const key = randomBytes(32);

  it("gzip-compresses repetitive payloads >= 256 bytes and round-trips cleanly", () => {
    const plaintext = JSON.stringify({ event: "ToolOutput", data: "repeated-line ".repeat(200) });
    const encrypted = encryptVaultLine(plaintext, key);
    const envelope = JSON.parse(encrypted) as { $superBrainEncrypted: number; compression?: string; ciphertext: string };
    expect(envelope.$superBrainEncrypted).toBe(1);
    expect(envelope.compression).toBe("gzip");
    expect(encrypted.length).toBeLessThan(plaintext.length);
    expect(decryptVaultLine(encrypted, key)).toBe(plaintext);
  });

  it("skips compression for small payloads below 256 bytes", () => {
    const plaintext = JSON.stringify({ ok: true, msg: "small" });
    const encrypted = encryptVaultLine(plaintext, key);
    const envelope = JSON.parse(encrypted) as { compression?: string };
    expect(envelope.compression).toBeUndefined();
    expect(decryptVaultLine(encrypted, key)).toBe(plaintext);
  });

  it("remains backward-compatible with legacy uncompressed AES-256-GCM envelopes", () => {
    const plaintext = JSON.stringify({ legacy: "value", text: "x".repeat(500) });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const legacy = JSON.stringify({
      $superBrainEncrypted: 1,
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    });
    expect(decryptVaultLine(legacy, key)).toBe(plaintext);
  });

  it("rejects envelopes with unknown compression values", () => {
    const invalid = JSON.stringify({
      $superBrainEncrypted: 1,
      algorithm: "aes-256-gcm",
      compression: "brotli",
      iv: randomBytes(12).toString("base64"),
      tag: randomBytes(16).toString("base64"),
      ciphertext: Buffer.from("abc").toString("base64"),
    });
    expect(() => decryptVaultLine(invalid, key)).toThrow("encrypted vault envelope is invalid");
  });
});
