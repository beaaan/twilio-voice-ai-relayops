import crypto from "node:crypto";

/**
 * Exact Twilio X-Twilio-Signature HMAC-SHA1 validator per Twilio Webhook Security Spec:
 * 1. Start with the full webhook URL (scheme + host + path + query).
 * 2. If POST form parameters exist, sort parameter keys alphabetically and append key + value.
 * 3. Compute HMAC-SHA1 using TWILIO_AUTH_TOKEN and base64-encode.
 * 4. Compare using constant-time buffer comparison.
 */
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string> = {}
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? "");
  }
  return crypto.createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

export function verifyTwilioSignature(
  authToken: string,
  signatureHeader: string | undefined,
  url: string,
  params: Record<string, string> = {}
): boolean {
  if (!authToken || !signatureHeader) return false;
  const expected = computeTwilioSignature(authToken, url, params);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
