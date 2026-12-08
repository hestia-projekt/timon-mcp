/**
 * Pushed alerts. Passive follow-up never calls this.
 * The Telegram token and the webhook secret are read from the context the
 * host filled from the environment. They are not logged. A failed send is a
 * fixed line. Tries of one send share the inbox row: a restart does not send
 * a new occurrence. `ctx.watchFetch` replaces `fetch` in tests.
 */
import { postSignedWebhook, scrubNeedles, secretNeedles, WEBHOOK_ATTEMPTS, WEBHOOK_BACKOFF_MS } from './signed-webhook.js';

const TELEGRAM_TEXT_MAX = 500;

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ token: string, chatId: string } | null}
 */
export function resolveTelegramConfig(env) {
  const token = env.TIMON_MCP_TELEGRAM_BOT_TOKEN;
  const chat = env.TIMON_MCP_TELEGRAM_CHAT_ID;
  const tokenSet = typeof token === 'string' && token !== '';
  const chatSet = typeof chat === 'string' && chat !== '';
  if (!tokenSet && !chatSet) return null;
  if (!tokenSet || !chatSet) throw new Error('telegram alert config is incomplete');
  if (token.length < 20 || token.length > 200 || /\s/.test(token)) {
    throw new Error('telegram alert config is invalid');
  }
  if (!/^-?\d{1,20}$/.test(chat) && !/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(chat)) {
    throw new Error('telegram alert config is invalid');
  }
  return { token, chatId: chat };
}

/** Inbox and webhook names a watch can emit. */
export const WATCH_WEBHOOK_EVENTS = Object.freeze([
  'task_done',
  'task_blocked',
  'task_failed',
  'mission_completed',
  'mission_failed',
  'question',
  'pr_ready',
  'workflow_completed',
  'workflow_failed',
]);

/**
 * Unset means the seven conversation events. `workflow_*` is sent only when named.
 * @param {unknown} raw
 * @returns {Set<string> | null}
 */
export function readWatchWebhookEvents(raw) {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw !== raw.trim() || raw.length > 400) {
    throw new Error('TIMON_MCP_WATCH_WEBHOOK_EVENTS is invalid');
  }
  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > WATCH_WEBHOOK_EVENTS.length) {
    throw new Error('TIMON_MCP_WATCH_WEBHOOK_EVENTS is invalid');
  }
  /** @type {Set<string>} */
  const selected = new Set();
  for (const part of parts) {
    if (!WATCH_WEBHOOK_EVENTS.includes(part) || selected.has(part)) {
      throw new Error('TIMON_MCP_WATCH_WEBHOOK_EVENTS is invalid');
    }
    selected.add(part);
  }
  return selected;
}

/**
 * Default allowlist when the option is unset: every event except workflow runs.
 * @param {Set<string> | null | undefined} selected
 * @param {string} event
 */
export function webhookAllows(selected, event) {
  if (selected) return selected.has(event);
  return event !== 'workflow_completed' && event !== 'workflow_failed';
}

/**
 * @param {object} ctx
 * @param {object} record
 * @param {string} record.event
 * @param {string} record.id
 * @param {string} record.spoken
 * @param {string[]} record.channels
 * @param {Record<string, unknown>} record.document
 */
export async function deliverWatch(ctx, record) {
  const channels = Array.isArray(record.channels) ? record.channels : [];
  if (channels.includes('telegram')) await sendTelegram(ctx, record.spoken);
  if (channels.includes('webhook') && webhookAllows(ctx.watchWebhookEvents, record.event)) {
    await sendWebhook(ctx, record);
  }
}

/**
 * @param {object} ctx
 * @param {string} spoken
 */
async function sendTelegram(ctx, spoken) {
  const config = ctx.watchTelegram;
  if (!config || typeof config.token !== 'string' || typeof config.chatId !== 'string') {
    logFixed(ctx, 'watch telegram is not configured');
    return;
  }
  const text = String(spoken || '').slice(0, TELEGRAM_TEXT_MAX);
  const body = JSON.stringify({ chat_id: config.chatId, text });
  const fetchImpl = typeof ctx.watchFetch === 'function' ? ctx.watchFetch : fetch;
  const sleep = typeof ctx.watchSleep === 'function'
    ? ctx.watchSleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const url = `https://api.telegram.org/bot${config.token}/sendMessage`;
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
      try { await response.body?.cancel(); } catch { /* the status is enough */ }
      if (response.status >= 200 && response.status < 300) return;
      if (response.status < 500 && response.status !== 429) {
        logFixed(ctx, 'watch telegram failed');
        return;
      }
    } catch {
      /* unreachable or timed out: try again */
    }
    if (attempt < WEBHOOK_ATTEMPTS) await sleep(WEBHOOK_BACKOFF_MS[attempt - 1]);
  }
  logFixed(ctx, 'watch telegram failed');
}

/**
 * @param {object} ctx
 * @param {object} record
 */
async function sendWebhook(ctx, record) {
  const hook = ctx.watchWebhook;
  if (!hook || typeof hook.url !== 'string' || typeof hook.secret !== 'string') return;
  const needles = secretNeedles(hook.secret);
  const token = ctx.watchTelegram && typeof ctx.watchTelegram.token === 'string' ? ctx.watchTelegram.token : '';
  if (token.length >= 8 && !needles.includes(token)) needles.push(token);
  const document = scrubNeedles(record.document, needles);
  const body = JSON.stringify(document);
  const sleep = typeof ctx.watchSleep === 'function' ? ctx.watchSleep : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  await postSignedWebhook({
    url: hook.url,
    secret: hook.secret,
    event: record.event,
    id: record.id,
    occurrence: Number.isSafeInteger(record.occurrence) && record.occurrence >= 1 ? record.occurrence : 1,
    body,
    label: 'watch',
    needles,
    sleep,
    now: typeof ctx.watchNow === 'function' ? ctx.watchNow : undefined,
    log(message) { logFixed(ctx, message); },
  });
}

/**
 * @param {object} ctx
 * @param {string} message
 */
function logFixed(ctx, message) {
  const line = typeof message === 'string' ? message : 'watch delivery failed';
  if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn(line);
}
