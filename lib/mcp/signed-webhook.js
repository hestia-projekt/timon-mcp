/**
 * Standard Webhooks signature shared by the pending-card sender and the
 * follow-up alerter. The pending body stays `{ event, card }`. Callers scrub
 * the document and pass the JSON string. This module does not log the body.
 */
import { createHmac } from 'node:crypto';

/** Standard Webhooks prefix. The remainder is canonical base64. */
const WHSEC_PREFIX = 'whsec_';

/** Tries per event, including the first. */
export const WEBHOOK_ATTEMPTS = 3;

/** Wait before the second and third tries. Bounded, and not configurable. */
export const WEBHOOK_BACKOFF_MS = Object.freeze([200, 800]);

const DELIVERY_TIMEOUT_MS = 5_000;

/**
 * Canonical base64 (RFC 4648 §4): alphabet, padding, and zero padding bits.
 * @param {string} encoded
 * @returns {Buffer | null}
 */
function decodeBase64Key(encoded) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/.test(encoded)) {
    return null;
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length === 0 || key.toString('base64') !== encoded) return null;
  return key;
}

/**
 * HMAC key for `webhook-signature`.
 * A `whsec_` secret uses the base64 payload. Any other secret is its UTF-8 bytes.
 * The `x-timon-signature` key stays the secret string.
 * @param {string} secret
 * @returns {Buffer}
 */
export function standardWebhookKey(secret) {
  if (secret.startsWith(WHSEC_PREFIX)) {
    const key = decodeBase64Key(secret.slice(WHSEC_PREFIX.length));
    if (!key) throw new Error('pending webhook secret is not valid base64');
    return key;
  }
  return Buffer.from(secret, 'utf8');
}

/**
 * Forms of the secret that must not show up in a log or a body.
 * Longer needles first, so a short form cannot split a longer one.
 * @param {string} secret
 * @returns {string[]}
 */
export function secretNeedles(secret) {
  /** @type {string[]} */
  const needles = [];
  if (typeof secret === 'string' && secret.length >= 8) needles.push(secret);
  if (typeof secret === 'string' && secret.startsWith(WHSEC_PREFIX)) {
    const encoded = secret.slice(WHSEC_PREFIX.length);
    if (encoded.length >= 8) needles.push(encoded);
    const key = decodeBase64Key(encoded);
    if (key) {
      const utf8 = key.toString('utf8');
      if (utf8.length >= 8 && Buffer.from(utf8, 'utf8').equals(key)) needles.push(utf8);
      const hex = key.toString('hex');
      if (hex.length >= 8) needles.push(hex);
    }
  }
  needles.sort((a, b) => b.length - a.length);
  return needles;
}

/**
 * @param {unknown} value
 * @param {string[]} needles
 * @returns {unknown}
 */
export function scrubNeedles(value, needles) {
  if (typeof value === 'string') {
    let out = value;
    for (const needle of needles) {
      if (needle.length >= 8 && out.includes(needle)) out = out.split(needle).join('[redacted]');
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => scrubNeedles(item, needles));
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubNeedles(item, needles);
    return out;
  }
  return value;
}

/**
 * `<event>_<id>_<occurrence>`. One occurrence, every attempt.
 * Control characters are dropped so the value can be a header.
 * @param {string} event
 * @param {string} id
 * @param {number} occurrence
 */
export function standardWebhookId(event, id, occurrence) {
  const n = Number(occurrence);
  const seq = Number.isSafeInteger(n) && n >= 1 ? String(n) : '0';
  const safeId = String(id || '').replace(/[\u0000-\u001f\u007f]/g, '');
  return `${event}_${safeId}_${seq}`;
}

/**
 * @param {string} secret
 * @param {string} timestamp
 * @param {string} body
 */
export function signWebhook(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * POSTs an already-serialized JSON body. Redirects are not followed.
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.secret
 * @param {string} options.event
 * @param {string} options.id
 * @param {number} options.occurrence
 * @param {string} options.body
 * @param {'pending' | 'watch'} options.label
 * @param {string[]} [options.needles]
 * @param {(ms: number) => Promise<void>} options.sleep
 * @param {(message: string) => void} options.log
 * @param {() => number} [options.now]
 * @returns {Promise<boolean>}
 */
export async function postSignedWebhook(options) {
  const secret = options.secret;
  const key = standardWebhookKey(secret);
  const needles = options.needles ?? [];
  const body = options.body;
  const id = typeof options.id === 'string' ? options.id : '';
  const webhookId = standardWebhookId(options.event, id, options.occurrence);
  const label = options.label === 'watch' ? 'watch' : 'pending';
  /** @type {string[]} */
  const signatures = [];
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt += 1) {
    const timestamp = String((options.now ?? Date.now)());
    const seconds = String(Math.floor(Number(timestamp) / 1000));
    const signature = signWebhook(secret, timestamp, body);
    const standard = createHmac('sha256', key).update(`${webhookId}.${seconds}.${body}`).digest('base64');
    signatures.push(signature, `v1=${signature}`, standard, `v1,${standard}`);
    try {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-timon-timestamp': timestamp,
          'x-timon-signature': `v1=${signature}`,
          'webhook-id': webhookId,
          'webhook-timestamp': seconds,
          'webhook-signature': `v1,${standard}`,
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      try { await response.body?.cancel(); } catch { /* the status is enough */ }
      if (response.status >= 200 && response.status < 300) return true;
    } catch {
      /* unreachable, timed out, or a redirect the runtime refused to expose */
    }
    if (attempt < WEBHOOK_ATTEMPTS) await options.sleep(WEBHOOK_BACKOFF_MS[attempt - 1]);
  }
  const line = `${label} webhook abandoned event=${options.event} id=${id}`;
  const clean = scrubNeedles(line, [...needles, ...signatures]);
  options.log(typeof clean === 'string' ? clean : `${label} webhook abandoned`);
  return false;
}
