import crypto from 'node:crypto';

export const WEBHOOK_TOLERANCE_SECONDS = 300;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function parseWebhookSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return null;
  const encoded = secret.slice('whsec_'.length);
  if (!BASE64_PATTERN.test(encoded)) return null;
  const key = Buffer.from(encoded, 'base64');
  return key.length > 0 ? key : null;
}

export function verifyStandardWebhook({
  secret,
  rawBody,
  headers,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS,
} = {}) {
  const key = parseWebhookSecret(secret);
  if (!key) return { ok: false, reason: 'invalid_secret' };

  const body = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === 'string' ? rawBody : '', 'utf8');

  const rawId = headerValue(headers, 'webhook-id');
  const rawTimestamp = headerValue(headers, 'webhook-timestamp');
  const rawSignature = headerValue(headers, 'webhook-signature');

  if (typeof rawId !== 'string' || !rawId.trim()) return { ok: false, reason: 'missing_id' };
  if (typeof rawTimestamp !== 'string' || !/^\d{1,12}$/.test(rawTimestamp.trim())) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  if (typeof rawSignature !== 'string' || !rawSignature.trim()) {
    return { ok: false, reason: 'missing_signature' };
  }

  const id = rawId.trim();
  const timestamp = rawTimestamp.trim();
  const numericTimestamp = Number(timestamp);
  if (!Number.isFinite(numericTimestamp) || Math.abs(nowSeconds - numericTimestamp) > toleranceSeconds) {
    return { ok: false, reason: 'stale_timestamp' };
  }

  const signedContent = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), body]);
  const expected = crypto.createHmac('sha256', key).update(signedContent).digest();

  const matched = rawSignature
    .trim()
    .split(/\s+/)
    .some((token) => {
      if (!token.startsWith('v1,')) return false;
      const candidate = token.slice(3);
      if (!BASE64_PATTERN.test(candidate)) return false;
      const actual = Buffer.from(candidate, 'base64');
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    });

  if (!matched) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true, webhookId: id, timestamp: numericTimestamp };
}
