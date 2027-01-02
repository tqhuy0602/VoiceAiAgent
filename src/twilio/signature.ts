import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export type TwilioParams = Record<string, string> | URLSearchParams;

function sortedEntries(params: TwilioParams): Array<[string, string]> {
  const entries = params instanceof URLSearchParams ? Array.from(params.entries()) : Object.entries(params);
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim() || undefined;
}

/**
 * Computes Twilio's X-Twilio-Signature header:
 * HMAC-SHA1(authToken, url + sorted(key + value)), base64-encoded.
 */
export function computeTwilioSignature(url: string, params: TwilioParams, authToken: string): string {
  let payload = url;
  for (const [key, value] of sortedEntries(params)) {
    payload += key + value;
  }
  return createHmac("sha1", authToken).update(payload, "utf8").digest("base64");
}

/** Constant-time verification of Twilio's X-Twilio-Signature header. */
export function verifyTwilioSignature(
  url: string,
  params: TwilioParams,
  signature: string | undefined,
  authToken: string,
): boolean {
  if (!signature || !authToken) return false;
  const expected = computeTwilioSignature(url, params, authToken);
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Resolves the public origin (scheme + host, without trailing slash) for signature verification
 * and ConversationRelay wss:// URLs behind Railway, Render, Fly.io, or ngrok proxies.
 *
 * Pass `configuredPublicUrl` explicitly (or `""` to ignore `process.env.PUBLIC_URL` and use headers).
 */
export function resolvePublicUrl(req: IncomingMessage, configuredPublicUrl?: string): string {
  const rawConfigured = (configuredPublicUrl !== undefined ? configuredPublicUrl : process.env.PUBLIC_URL)?.trim();
  if (rawConfigured) {
    const withProto = /^https?:\/\//i.test(rawConfigured) ? rawConfigured : `https://${rawConfigured}`;
    return withProto.replace(/\/+$/, "");
  }

  const forwardedProto = firstHeader(req.headers["x-forwarded-proto"]);
  const socketEncrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const proto = (forwardedProto ?? (socketEncrypted ? "https" : "http")).toLowerCase();
  const host = firstHeader(req.headers["x-forwarded-host"]) ?? firstHeader(req.headers.host) ?? "localhost";
  return `${proto}://${host}`.replace(/\/+$/, "");
}
