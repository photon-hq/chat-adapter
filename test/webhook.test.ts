import { afterEach, describe, expect, it, vi } from "vitest";

import { verifyWebhookSignature } from "../src/webhook";

// Synthetic interoperability vector from @photon-hq/contracts
// (schemas/test-vectors/standard-webhooks.json); not a credential.
const vector = {
  body: '{"synthetic":true,"text":"Hello 🌍"}',
  id: "synthetic-vector",
  signature: "v1,0urZDpPAiQuH0H0rEB2NpIzgZKIhN6z++ZQqVUiN8e8=",
  timestamp: "1767225600",
  now: Date.parse("2026-01-01T00:00:00.000Z"),
  secret: "whsec_BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
};
const encode = (text: string) => new TextEncoder().encode(text);
const headers = (overrides: Record<string, string> = {}) =>
  new Headers({
    "webhook-id": vector.id,
    "webhook-timestamp": vector.timestamp,
    "webhook-signature": vector.signature,
    ...overrides,
  });
const verify = (body: string, signed: Headers, now = vector.now) => {
  vi.useFakeTimers({ now });
  return verifyWebhookSignature(encode(body), signed, vector.secret);
};

describe(verifyWebhookSignature, () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts the contracts test vector", () => {
    expect(verify(vector.body, headers())).toBe(vector.id);
  });

  it("accepts a valid signature beside a retiring one", () => {
    const rotated = headers({
      "webhook-signature": `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${vector.signature}`,
    });
    expect(verify(vector.body, rotated)).toBe(vector.id);
  });

  it("rejects a changed body", () => {
    expect(
      verify(vector.body.replace("Hello", "Hallo"), headers())
    ).toBeUndefined();
  });

  it("rejects a timestamp outside five minutes", () => {
    expect(
      verify(vector.body, headers(), vector.now + 301_000)
    ).toBeUndefined();
  });

  it("rejects a timestamp five minutes ahead", () => {
    expect(
      verify(vector.body, headers(), vector.now - 301_000)
    ).toBeUndefined();
  });

  it("throws on a secret that is not a whsec_ secret", () => {
    expect(() =>
      verifyWebhookSignature(encode(vector.body), headers(), "not-a-secret")
    ).toThrow(TypeError);
  });

  it("rejects missing headers", () => {
    const missing = headers();
    missing.delete("webhook-signature");
    expect(verify(vector.body, missing)).toBeUndefined();
  });
});
