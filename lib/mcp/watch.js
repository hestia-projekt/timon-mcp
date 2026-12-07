/**
 * Follow-up of work a client launched, and of work it asked to watch.
 *
 * Passive inbox events ride the next tool result. A pushed alert is a
 * separate choice on the watch. One subscriber never reads another's rows.
 * The emit ledger is written in the same transaction as the inbox row, before
 * the send, and is kept when the inbox is purged.
 */
import { timingSafeEqual } from 'node:crypto';
import { presentedBearer } from '../auth/body.js';
import { sha256Hex } from '../auth/crypto.js';
import { BEARER_SECRET, PROJECT_PATTERN, WAIT_DEFAULT_S, WAIT_MAX_S } from '../constants.js';
import { header } from './origin.js';
import { deliverWatch } from './watch-deliver.js';

const PROJECT = new RegExp(PROJECT_PATTERN);
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SUBSCRIBER = /^(?:session:[A-Za-z0-9._:-]{1,128}|oauth:[0-9a-f]{64}|token:static)$/;
const TASK_STATES = new Set(['PENDING', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'FAILED']);
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UNREAD_CAP = 200;
const DETAIL_CAP = 25;
const LIST_CAP = 100;

export const ALERT_ON = Object.freeze(['done', 'blocked', 'failed', 'question', 'pr_ready']);
export const ALERT_CHANNELS = Object.freeze(['telegram', 'webhook']);
const LATER_CHANNELS = new Set(['email', 'ntfy']);
const LAUNCH_TOOLS = new Set([
  'ask_main', 'create_task', 'add_task', 'launch_mission', 'run_pipeline', 'run_workflow', 'decide',
  'fork_mission', 'promote_project_todo',
]);
const SELF_TOOLS = new Set(['get_updates', 'watch_until']);
const SIGNAL_KINDS = Object.freeze(['task_done', 'task_blocked', 'task_updated', 'mission_complete']);

export const ALERT_PROPERTY = {
  description: 'Optional pushed alert. true means done, blocked, failed, and question on telegram. An object sets on and channel. Absent means passive follow-up only.',
};

export class WatchInputError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'WatchInputError';
  }
}

/**
 * @param {unknown} value
 * @returns {{ on: string[], channel: string } | null}
 */
export function parseAlert(value) {
  if (value === undefined) return null;
  if (value === true) {
    return { on: ['done', 'blocked', 'failed', 'question'], channel: 'telegram' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WatchInputError('alert is invalid');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'on' && key !== 'channel') {
      throw new WatchInputError(`unexpected property \`alert.${key}\``);
    }
  }
  if (!Array.isArray(value.on) || value.on.length === 0 || value.on.length > ALERT_ON.length) {
    throw new WatchInputError(value.on === undefined ? 'alert.on is required' : 'alert.on is invalid');
  }
  /** @type {string[]} */
  const picked = [];
  for (const item of value.on) {
    if (typeof item !== 'string' || !ALERT_ON.includes(item) || picked.includes(item)) {
      throw new WatchInputError('alert.on is invalid');
    }
    picked.push(item);
  }
  const channel = value.channel === undefined ? 'telegram' : value.channel;
  if (typeof channel !== 'string') throw new WatchInputError('alert.channel is invalid');
  if (LATER_CHANNELS.has(channel)) throw new WatchInputError('channel is not available yet');
  if (!ALERT_CHANNELS.includes(channel)) throw new WatchInputError('alert.channel is invalid');
  return { on: ALERT_ON.filter((key) => picked.includes(key)), channel };
}

/**
 * @param {unknown} raw
 * @param {number} fallback
 */
export function readWatchInterval(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
    throw new Error('TIMON_MCP_WATCH_INTERVAL_MS is invalid');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 60_000) {
    throw new Error('TIMON_MCP_WATCH_INTERVAL_MS is invalid');
  }
  return value;
}

/**
 * @param {unknown} value
 */
export function isWatchId(value) {
  return typeof value === 'string' && TARGET_ID.test(value) && !value.includes('..');
}

/**
 * @param {unknown} value
 */
export function cleanTitle(value) {
  let text = typeof value === 'string' ? value : '';
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '');
  text = text.replace(/\b[0-9a-f]{7,}\b/gi, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 80) text = text.slice(0, 80).trim();
  return text || 'suivie';
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function clipSummary(value) {
  if (typeof value !== 'string' || !value) return null;
  let text = value.replace(/[\u0000-\u001f\u007f]/g, ' ');
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '');
  text = text.replace(/\b[0-9a-f]{7,}\b/gi, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length > 200) text = text.slice(0, 200).trim();
  return text || null;
}

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,10})(?!\d)/;

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function extractPr(value) {
  if (typeof value !== 'string' || !value) return null;
  const match = PR_URL.exec(value);
  if (!match || match[1].includes('..') || match[2].includes('..')) return null;
  return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`;
}

/**
 * The session id when it is safe, otherwise the OAuth subject or the static
 * bearer. The token itself is never stored.
 * @param {object} req
 * @param {object} ctx
 * @returns {Promise<string | null>}
 */
export async function resolveSubscriber(req, ctx) {
  const presented = presentedBearer(req);
  const token = presented.present && typeof presented.token === 'string' ? presented.token : '';
  const session = header(req, 'mcp-session-id');
  if (safeSession(session, token)) return `session:${session}`;
  if (!token) return null;
  let staticToken;
  try {
    staticToken = await ctx.secrets.get(BEARER_SECRET);
  } catch {
    staticToken = undefined;
  }
  if (typeof staticToken === 'string' && sameSecret(staticToken, token)) return 'token:static';
  try {
    const row = ctx.sql.prepare(
      `SELECT subject FROM oauth_tokens
       WHERE token_hash = ? AND kind = 'access' AND revoked_at IS NULL`,
    ).get(sha256Hex(token));
    const subject = row && typeof row.subject === 'string' ? row.subject : '';
    if (/^[0-9a-f]{64}$/.test(subject)) return `oauth:${subject}`;
  } catch {
    /* the table is absent, or the lookup failed */
  }
  return null;
}

/**
 * @param {object} ctx
 * @param {string | null} subscriber
 * @param {string} name
 * @param {unknown} data
 * @param {{ on: string[], channel: string } | null} alert
 */
export function noteLaunchFromResult(ctx, subscriber, name, data, alert) {
  const engine = ctx && ctx.watchEngine;
  if (!engine || !isSubscriber(subscriber) || !LAUNCH_TOOLS.has(name)) return;
  if (!data || typeof data !== 'object') return;
  for (const target of targetsOf(name, /** @type {Record<string, unknown>} */ (data))) {
    engine.note(subscriber, target, alert);
  }
}

/**
 * @param {object} ctx
 * @param {string | null} subscriber
 * @param {object} result
 * @param {string} toolName
 */
export function withUpdates(ctx, subscriber, result, toolName) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.content)) return result;
  if (!isSubscriber(subscriber) || !ctx || !ctx.watchEngine) return result;
  if (SELF_TOOLS.has(toolName)) {
    const data = result.structuredContent;
    if (data && typeof data === 'object' && Array.isArray(data.events)) {
      result.updates = { cursor: Number(data.cursor) || 0, events: data.events };
    }
    return result;
  }
  let batch;
  try {
    batch = ctx.watchEngine.take(subscriber, {});
  } catch {
    return result;
  }
  result.updates = { cursor: batch.cursor, events: batch.events };
  if (!batch.events.length) return result;
  const clauses = batch.events
    .map((event) => String(event.spoken || '').replace(/\.+$/g, ''))
    .filter(Boolean);
  const line = `Entre-temps : ${clauses.join(', ')}.`;
  const first = result.content[0];
  const text = first && typeof first.text === 'string' ? first.text : '';
  if (first && typeof first === 'object') {
    result.content[0] = { ...first, text: text ? `${line}\n${text}` : line };
  }
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)) {
    result.structuredContent = { ...result.structuredContent, updates: result.updates };
  }
  return result;
}

/**
 * Subscribes when the bus forwards. Starts the poll only when asked, or when
 * no bus is available. A pass with no watch touches no facade.
 * @param {object} ctx
 */
export function attachWatch(ctx) {
  if (!ctx || !ctx.sql || typeof ctx.sql.prepare !== 'function') return null;
  const engine = createWatchEngine(ctx);
  ctx.watchEngine = engine;
  const forwards = Boolean(ctx.events && ctx.events.forwards !== false && typeof ctx.events.on === 'function');
  const auto = ctx.watchAutoPoll === true || (ctx.watchAutoPoll == null && !forwards);
  /** @type {Array<() => void>} */
  const offs = [];
  if (forwards) {
    for (const kind of SIGNAL_KINDS) {
      try {
        const off = ctx.events.on(kind, (payload) => {
          try { engine.onSignal(kind, payload); } catch { /* the bus stays up */ }
        });
        if (typeof off === 'function') offs.push(off);
      } catch {
        /* missing permission, or a host that refuses the kind */
      }
    }
  }
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  if (auto) {
    const interval = Number(ctx.watchIntervalMs);
    const ms = Number.isFinite(interval) && interval >= 1000 ? interval : 5000;
    timer = setInterval(() => { engine.poll(); }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (timer) clearInterval(timer);
      for (const off of offs) {
        try { off(); } catch { /* already gone */ }
      }
    });
  }
  return engine;
}

/**
 * @param {object} ctx
 */
export function createWatchEngine(ctx) {
  const sql = ctx.sql;
  const watchGet = sql.prepare('SELECT * FROM mcp_watches WHERE subscriber = ? AND kind = ? AND target = ?');
  const watchInsert = sql.prepare(`
    INSERT INTO mcp_watches (subscriber, kind, target, label, project, alert_on, alert_channel, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const watchUpdate = sql.prepare('UPDATE mcp_watches SET label = ?, alert_on = ?, alert_channel = ? WHERE id = ?');
  const watchClear = sql.prepare('UPDATE mcp_watches SET alert_on = NULL, alert_channel = NULL WHERE subscriber = ? AND kind = ? AND target = ?');
  const watchDelete = sql.prepare('DELETE FROM mcp_watches WHERE id = ? AND subscriber = ?');
  const watchList = sql.prepare('SELECT * FROM mcp_watches WHERE subscriber = ? ORDER BY id ASC');
  const watchAll = sql.prepare('SELECT * FROM mcp_watches ORDER BY id ASC');
  const watchAny = sql.prepare('SELECT 1 AS n FROM mcp_watches LIMIT 1');
  const watchDirect = sql.prepare('SELECT * FROM mcp_watches WHERE kind = ? AND target = ? ORDER BY id ASC');
  const seenGet = sql.prepare('SELECT status FROM mcp_watch_seen WHERE watch_id = ? AND target_kind = ? AND target = ?');
  const seenPut = sql.prepare(`
    INSERT INTO mcp_watch_seen (watch_id, target_kind, target, status, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(watch_id, target_kind, target) DO UPDATE SET
      status = excluded.status,
      updated_at = excluded.updated_at
  `);
  const seenDelete = sql.prepare('DELETE FROM mcp_watch_seen WHERE watch_id = ?');
  const emitGet = sql.prepare('SELECT seq FROM mcp_watch_emit WHERE dedup_key = ?');
  const insertEvent = sql.prepare(`
    INSERT INTO mcp_watch_events (subscriber, event, dedup_key, spoken, payload, actions, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEmit = sql.prepare('INSERT INTO mcp_watch_emit (dedup_key, seq, push) VALUES (?, ?, ?)');
  const unreadAll = sql.prepare(`
    SELECT seq, spoken, payload, actions FROM mcp_watch_events
    WHERE subscriber = ? AND delivered_at IS NULL
    ORDER BY seq ASC
    LIMIT 200
  `);
  const unreadSince = sql.prepare(`
    SELECT seq, spoken, payload, actions FROM mcp_watch_events
    WHERE subscriber = ? AND delivered_at IS NULL AND seq > ?
    ORDER BY seq ASC
    LIMIT 200
  `);
  const unreadIds = sql.prepare(`
    SELECT seq FROM mcp_watch_events
    WHERE subscriber = ? AND delivered_at IS NULL
    ORDER BY seq ASC
  `);
  const deleteSeq = sql.prepare('DELETE FROM mcp_watch_events WHERE seq = ?');
  const mark = sql.prepare('UPDATE mcp_watch_events SET delivered_at = ? WHERE seq = ? AND delivered_at IS NULL');
  const cursorGet = sql.prepare('SELECT cursor FROM mcp_watch_cursor WHERE subscriber = ?');
  const cursorPut = sql.prepare(`
    INSERT INTO mcp_watch_cursor (subscriber, cursor) VALUES (?, ?)
    ON CONFLICT(subscriber) DO UPDATE SET cursor = excluded.cursor
  `);
  const purgeOld = sql.prepare('DELETE FROM mcp_watch_events WHERE created_at < ?');

  /** @type {boolean} */
  let busy = false;

  /**
   * @param {() => unknown} fn
   */
  function tx(fn) {
    if (typeof sql.transaction === 'function') return sql.transaction(fn);
    return fn();
  }

  function now() {
    return typeof ctx.watchNow === 'function' ? Number(ctx.watchNow()) : Date.now();
  }

  function warn(message) {
    if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn(message);
  }

  /**
   * @param {string} subscriber
   */
  function cursorOf(subscriber) {
    const row = cursorGet.get(subscriber);
    return row && Number.isFinite(Number(row.cursor)) ? Number(row.cursor) : 0;
  }

  function purge() {
    purgeOld.run(now() - RETENTION_MS);
  }

  /**
   * @param {string} subscriber
   */
  function trim(subscriber) {
    const rows = unreadIds.all(subscriber);
    if (rows.length <= UNREAD_CAP) return;
    for (const row of rows.slice(0, rows.length - UNREAD_CAP)) deleteSeq.run(row.seq);
  }

  /**
   * @param {unknown} row
   */
  function mapWatch(row) {
    return {
      id: Number(row.id),
      subscriber: row.subscriber,
      kind: row.kind,
      target: row.target,
      label: typeof row.label === 'string' ? row.label : '',
      project: typeof row.project === 'string' ? row.project : null,
      alert: decodeAlert(row.alert_on, row.alert_channel),
    };
  }

  /**
   * @param {string} subscriber
   * @param {{ kind: string, target: string, label?: string, project?: string | null }} target
   * @param {{ on: string[], channel: string } | null} alert
   * @param {boolean} replaceAlert
   */
  function save(subscriber, target, alert, replaceAlert) {
    if (!isSubscriber(subscriber) || !isKind(target.kind) || !isWatchId(target.target)) {
      throw new WatchInputError('watch target is invalid');
    }
    const encoded = encodeAlert(alert);
    const project = asProject(target.project);
    const stamp = now();
    tx(() => {
      const existing = watchGet.get(subscriber, target.kind, target.target);
      if (!existing) {
        watchInsert.run(
          subscriber,
          target.kind,
          target.target,
          boundLabel(target.label),
          project,
          encoded.on,
          encoded.channel,
          stamp,
        );
        return;
      }
      const label = boundLabel(target.label) || (typeof existing.label === 'string' ? existing.label : '');
      const on = replaceAlert ? encoded.on : (encoded.on || existing.alert_on || null);
      const channel = replaceAlert ? encoded.channel : (encoded.on ? encoded.channel : (existing.alert_channel || null));
      watchUpdate.run(label, on, channel, existing.id);
    });
  }

  const engine = {
    /**
     * @param {string} subscriber
     * @param {{ kind: string, target: string, label?: string, project?: string | null }} target
     * @param {{ on: string[], channel: string } | null} [alert]
     */
    note(subscriber, target, alert) {
      try {
        save(subscriber, target, alert || null, false);
      } catch (err) {
        if (err && err.name === 'WatchInputError') throw err;
        warn('watch note failed');
      }
    },
    /**
     * @param {string} subscriber
     * @param {{ kind: string, target: string, label?: string, project?: string | null }} target
     * @param {{ on: string[], channel: string }} alert
     */
    setAlert(subscriber, target, alert) {
      save(subscriber, target, alert, true);
      return publicWatch(watchGet.get(subscriber, target.kind, target.target));
    },
    /**
     * @param {string} subscriber
     * @param {string} kind
     * @param {string} target
     */
    clearAlert(subscriber, kind, target) {
      const result = watchClear.run(subscriber, kind, target);
      return { cleared: Number(result.changes) > 0 };
    },
    /**
     * @param {string} subscriber
     * @param {string} kind
     * @param {string} target
     */
    unwatch(subscriber, kind, target) {
      const row = watchGet.get(subscriber, kind, target);
      if (!row) return { removed: false };
      tx(() => {
        seenDelete.run(row.id);
        watchDelete.run(row.id, subscriber);
      });
      return { removed: true };
    },
    /**
     * @param {string} subscriber
     * @param {boolean} alertsOnly
     */
    list(subscriber, alertsOnly) {
      const rows = watchList.all(subscriber).map(mapWatch);
      const watches = alertsOnly ? rows.filter((row) => row.alert) : rows;
      return watches.map(publicWatch);
    },
    hasWatches() {
      return Boolean(watchAny.get());
    },
    /**
     * @param {string} subscriber
     * @param {{ since?: number | null }} [options]
     */
    take(subscriber, options = {}) {
      if (!isSubscriber(subscriber)) return { cursor: 0, events: [], items: [] };
      const since = options.since === undefined || options.since === null ? null : Number(options.since);
      const rows = since === null ? unreadAll.all(subscriber) : unreadSince.all(subscriber, since);
      const stamp = now();
      /** @type {object[]} */
      const events = [];
      tx(() => {
        let max = 0;
        for (const row of rows) {
          mark.run(stamp, row.seq);
          const seq = Number(row.seq);
          if (seq > max) max = seq;
          events.push(publicEvent(row));
        }
        if (max) cursorPut.run(subscriber, Math.max(cursorOf(subscriber), max));
      });
      purge();
      const cursor = cursorOf(subscriber);
      return { cursor, events, items: events };
    },
    /**
     * @param {string} subscriber
     */
    peek(subscriber) {
      if (!isSubscriber(subscriber)) return [];
      return unreadAll.all(subscriber);
    },
    /**
     * @param {string} subscriber
     * @param {number} timeoutMs
     */
    async wait(subscriber, timeoutMs) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (true) {
        await engine.poll();
        if (engine.peek(subscriber).length > 0) {
          const taken = engine.take(subscriber, {});
          return { ...taken, timed_out: false };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { cursor: cursorOf(subscriber), events: [], items: [], timed_out: true };
        }
        await delay(Math.min(200, remaining));
      }
    },
    /**
     * @param {string} kind
     * @param {unknown} payload
     */
    onSignal(kind, payload) {
      const item = itemFromSignal(kind, payload);
      if (!item) return;
      const watches = watchDirect.all(item.kind, item.id).map(mapWatch);
      if (watches.length === 0) return;
      const records = applyItem(watches, item, new Map());
      purge();
      for (const record of records) {
        Promise.resolve(deliverWatch(ctx, record)).catch(() => warn('watch delivery failed'));
      }
    },
    async poll() {
      if (busy) return;
      if (!watchAny.get()) return;
      busy = true;
      try {
        await pass();
      } catch {
        warn('watch poll failed');
      } finally {
        busy = false;
      }
    },
  };

  /**
   * @param {object[]} watches
   * @param {object} item
   * @param {Map<string, string> | null} workspaces
   */
  function applyItem(watches, item, workspaces) {
    const terminal = terminalOf(item);
    /** @type {Set<string>} */
    const changed = new Set();
    /** @type {object[]} */
    const touch = [];
    for (const watch of watches) {
      if (!covers(watch, item, workspaces)) continue;
      const seen = seenGet.get(watch.id, item.kind, item.id);
      const previous = seen && typeof seen.status === 'string' ? seen.status : null;
      if (previous === item.status) continue;
      touch.push(watch);
      if (terminal) changed.add(watch.subscriber);
    }
    /** @type {object[]} */
    const records = [];
    if (terminal) {
      for (const subscriber of changed) {
        const record = recordEvent(subscriber, watches, item, terminal, workspaces);
        if (record) records.push(record);
      }
    }
    for (const watch of touch) {
      seenPut.run(watch.id, item.kind, item.id, item.status, now());
    }
    if (item.pr_url) {
      /** @type {Set<string>} */
      const readers = new Set();
      for (const watch of watches) {
        if (covers(watch, item, workspaces)) readers.add(watch.subscriber);
      }
      const pr = {
        event: 'pr_ready',
        alert: 'pr_ready',
        fingerprint: item.pr_url,
        tone: 'pr',
      };
      for (const subscriber of readers) {
        const record = recordEvent(subscriber, watches, item, pr, workspaces);
        if (record) records.push(record);
      }
    }
    return records;
  }

  /**
   * @param {object[]} watches
   * @param {object} card
   * @param {Map<string, string> | null} workspaces
   */
  function applyQuestion(watches, card, workspaces) {
    const item = asQuestion(card);
    if (!item) return [];
    const terminal = {
      event: 'question',
      alert: 'question',
      fingerprint: item.id,
      tone: item.cardType === 'approval' ? 'approval' : 'question',
    };
    /** @type {Set<string>} */
    const readers = new Set();
    for (const watch of watches) {
      if (covers(watch, item, workspaces)) readers.add(watch.subscriber);
    }
    /** @type {object[]} */
    const records = [];
    for (const subscriber of readers) {
      const record = recordEvent(subscriber, watches, item, terminal, workspaces);
      if (record) records.push(record);
    }
    return records;
  }

  /**
   * @param {string} subscriber
   * @param {object[]} watches
   * @param {object} item
   * @param {{ event: string, alert: string, fingerprint: string, tone?: string }} terminal
   * @param {Map<string, string> | null} workspaces
   */
  function recordEvent(subscriber, watches, item, terminal, workspaces) {
    /** @type {string[]} */
    const channels = [];
    for (const watch of watches) {
      if (watch.subscriber !== subscriber || !watch.alert) continue;
      if (!covers(watch, item, workspaces)) continue;
      if (!watch.alert.on.includes(terminal.alert)) continue;
      if (!channels.includes(watch.alert.channel)) channels.push(watch.alert.channel);
    }
    const spoken = speak(terminal, item);
    const data = eventData(item, terminal);
    const actions = actionsFor(item, terminal);
    const dedup = [subscriber, terminal.event, data.kind, data.id, terminal.fingerprint].join('\n');
    const stamp = now();
    let inserted = false;
    try {
      inserted = tx(() => {
        if (emitGet.get(dedup)) return false;
        const info = insertEvent.run(
          subscriber,
          terminal.event,
          dedup,
          spoken,
          JSON.stringify(data),
          JSON.stringify(actions),
          stamp,
        );
        insertEmit.run(dedup, Number(info.lastInsertRowid), channels.length ? channels.join(',') : 'none');
        trim(subscriber);
        return true;
      });
    } catch {
      if (!emitGet.get(dedup)) throw new Error('watch event was not recorded');
      return null;
    }
    if (!inserted || channels.length === 0) return null;
    return {
      event: terminal.event,
      id: data.id,
      spoken,
      channels,
      document: {
        event: terminal.event,
        watch: {
          kind: data.kind,
          id: data.id,
          title: data.title,
          status: data.status,
          project: data.project,
          summary: data.summary,
        },
      },
    };
  }

  async function pass() {
    const watches = watchAll.all().map(mapWatch);
    if (watches.length === 0) return;
    const kinds = new Set(watches.map((watch) => watch.kind));
    const hint = {
      tasks: kinds.has('task') || kinds.has('project') || kinds.has('workspace'),
      missions: kinds.has('mission') || kinds.has('project') || kinds.has('workspace'),
      // A source that can read one row uses these ids when the list is capped.
      taskIds: directTargets(watches, 'task'),
      missionIds: directTargets(watches, 'mission'),
    };
    let snap;
    try {
      snap = await loadSnapshot(ctx, hint);
    } catch {
      warn('watch poll failed');
      return;
    }
    if (!snap || typeof snap !== 'object') {
      warn('watch poll failed');
      return;
    }
    const tasks = capWatched(normalizeList(snap.tasks, asTask), watches, 'task');
    const missions = capWatched(normalizeList(snap.missions, asMission), watches, 'mission');
    await enrichTasks(ctx, tasks, watches);
    const workflows = await loadWorkflows(ctx, watches);
    const questions = hint.missions ? await loadQuestions(ctx) : [];
    const projects = kinds.has('workspace') ? await loadProjects(ctx) : new Map();
    const active = projects ? watches : watches.filter((watch) => watch.kind !== 'workspace');
    const space = projects || new Map();
    /** @type {object[]} */
    const records = [];
    for (const task of tasks) records.push(...applyItem(active, task, space));
    for (const mission of missions) records.push(...applyItem(active, mission, space));
    for (const run of workflows) records.push(...applyItem(watches, run, new Map()));
    if (questions) {
      for (const card of questions) records.push(...applyQuestion(active, card, space));
    }
    purge();
    for (const record of records) {
      try {
        await deliverWatch(ctx, record);
      } catch {
        warn('watch delivery failed');
      }
    }
  }

  return engine;
}

/**
 * Ids watched directly, capped so a source does not read without bound.
 * @param {object[]} watches
 * @param {string} kind
 */
function directTargets(watches, kind) {
  /** @type {string[]} */
  const ids = [];
  for (const watch of watches) {
    if (watch.kind !== kind || ids.includes(watch.target)) continue;
    ids.push(watch.target);
    if (ids.length >= LIST_CAP) break;
  }
  return ids;
}

/**
 * Keeps a directly watched row even when the list is longer than the cap.
 * Other rows fill the room that remains.
 * @param {object[]} items
 * @param {object[]} watches
 * @param {string} kind
 */
function capWatched(items, watches, kind) {
  const wanted = new Set(directTargets(watches, kind));
  /** @type {object[]} */
  const pinned = [];
  /** @type {object[]} */
  const rest = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (wanted.has(item.id)) pinned.push(item);
    else rest.push(item);
  }
  const kept = pinned.slice(0, LIST_CAP);
  const room = LIST_CAP - kept.length;
  if (room <= 0) return kept;
  return kept.concat(rest.slice(0, room));
}

/**
 * @param {object} ctx
 * @param {{ tasks?: boolean, missions?: boolean }} hint
 */
async function loadSnapshot(ctx, hint) {
  if (typeof ctx.watchSource === 'function') return ctx.watchSource(hint);
  /** @type {{ tasks: unknown, missions: unknown }} */
  const out = { tasks: [], missions: [] };
  if (hint.tasks && ctx.kanban && typeof ctx.kanban.list === 'function') {
    out.tasks = await ctx.kanban.list({ limit: LIST_CAP });
  }
  if (hint.missions && ctx.missions && typeof ctx.missions.list === 'function') {
    out.missions = await ctx.missions.list({ limit: LIST_CAP });
  }
  return out;
}

/**
 * @param {object} ctx
 * @param {object[]} tasks
 * @param {object[]} watches
 */
async function enrichTasks(ctx, tasks, watches) {
  if (typeof ctx.watchEnrich !== 'function') return;
  const broad = watches.some((watch) => watch.kind === 'project' || watch.kind === 'workspace');
  const ids = new Set(watches.filter((watch) => watch.kind === 'task').map((watch) => watch.target));
  let left = DETAIL_CAP;
  for (const task of tasks) {
    if (left <= 0) break;
    if (task.status !== 'DONE' && task.status !== 'BLOCKED' && task.status !== 'FAILED') continue;
    if (!broad && !ids.has(task.id)) continue;
    if (task.status === 'DONE' && task.pr_url) continue;
    if ((task.status === 'BLOCKED' || task.status === 'FAILED') && task.summary) continue;
    left -= 1;
    try {
      const extra = await ctx.watchEnrich('task', task.id);
      if (!extra || typeof extra !== 'object') continue;
      if (!task.pr_url && typeof extra.done_comment === 'string') task.pr_url = extractPr(extra.done_comment);
      if (!task.summary && (task.status === 'BLOCKED' || task.status === 'FAILED')) {
        task.summary = clipSummary(extra.blocked_reason);
      }
    } catch {
      /* the list row still counts; a later pass can read the detail */
    }
  }
}

/**
 * @param {object} ctx
 * @param {object[]} watches
 */
async function loadWorkflows(ctx, watches) {
  if (typeof ctx.watchWorkflow !== 'function') return [];
  /** @type {string[]} */
  const ids = [];
  for (const watch of watches) {
    if (watch.kind === 'workflow_run' && !ids.includes(watch.target)) ids.push(watch.target);
  }
  /** @type {object[]} */
  const items = [];
  for (const id of ids.slice(0, DETAIL_CAP)) {
    try {
      const row = await ctx.watchWorkflow(id);
      const item = asWorkflow(row, id);
      if (item) items.push(item);
    } catch {
      /* do not mark the run seen when the read failed */
    }
  }
  return items;
}

/**
 * @param {object} ctx
 * @returns {Promise<object[] | null>} `null` skips questions for this pass.
 */
async function loadQuestions(ctx) {
  if (!ctx.pending || typeof ctx.pending.list !== 'function') return [];
  try {
    const cards = await ctx.pending.list();
    return Array.isArray(cards) ? cards : [];
  } catch {
    return null;
  }
}

/**
 * @param {object} ctx
 * @returns {Promise<Map<string, string> | null>}
 */
async function loadProjects(ctx) {
  if (typeof ctx.watchProjects !== 'function') return new Map();
  try {
    const rows = await ctx.watchProjects();
    /** @type {Map<string, string>} */
    const map = new Map();
    if (!Array.isArray(rows)) return map;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const slug = asProject(row.slug);
      const workspace = typeof row.workspace === 'string' ? row.workspace : '';
      if (!slug || !WORKSPACE.test(workspace)) continue;
      map.set(slug, workspace);
    }
    return map;
  } catch {
    return null;
  }
}

/**
 * @param {string} kind
 * @param {unknown} payload
 */
function itemFromSignal(kind, payload) {
  const record = payload && typeof payload === 'object' ? /** @type {Record<string, unknown>} */ (payload) : {};
  if (kind === 'mission_complete') {
    const id = firstId(record.missionId, record.mission_id);
    if (!id) return null;
    const status = typeof record.status === 'string' && /^[a-z0-9_-]{1,40}$/.test(record.status)
      ? record.status
      : 'completed';
    return {
      kind: 'mission',
      id,
      title: typeof record.title === 'string' ? record.title : '',
      status,
      project: asProject(record.project),
      summary: null,
      pr_url: null,
    };
  }
  const task = record.task && typeof record.task === 'object'
    ? /** @type {Record<string, unknown>} */ (record.task)
    : {};
  const id = firstId(record.taskId, record.task_id, task.id);
  if (!id) return null;
  let status = typeof task.status === 'string' ? task.status : (typeof record.status === 'string' ? record.status : '');
  if (!status && kind === 'task_done') status = 'DONE';
  if (!status && kind === 'task_blocked') status = 'BLOCKED';
  if (!TASK_STATES.has(status)) return null;
  const comment = typeof task.done_comment === 'string'
    ? task.done_comment
    : (typeof record.done_comment === 'string' ? record.done_comment : '');
  return {
    kind: 'task',
    id,
    title: typeof task.title === 'string' ? task.title : (typeof record.title === 'string' ? record.title : ''),
    status,
    project: asProject(task.project) || asProject(record.project),
    summary: status === 'BLOCKED' || status === 'FAILED'
      ? clipSummary(task.blocked_reason ?? record.reason)
      : null,
    pr_url: extractPr(comment),
  };
}

/**
 * @param {object} item
 */
function terminalOf(item) {
  if (item.kind === 'task') {
    if (item.status === 'DONE') return { event: 'task_done', alert: 'done', fingerprint: 'DONE', tone: 'done' };
    if (item.status === 'BLOCKED') return { event: 'task_blocked', alert: 'blocked', fingerprint: 'BLOCKED', tone: 'blocked' };
    if (item.status === 'FAILED') return { event: 'task_failed', alert: 'failed', fingerprint: 'FAILED', tone: 'failed' };
    return null;
  }
  if (item.kind === 'mission') {
    if (item.status === 'failed') return { event: 'mission_failed', alert: 'failed', fingerprint: 'failed', tone: 'failed' };
    if (item.status === 'completed') return { event: 'mission_completed', alert: 'done', fingerprint: 'completed', tone: 'done' };
    if (item.status === 'terminated' || item.status === 'cancelled') {
      return { event: 'mission_completed', alert: 'done', fingerprint: item.status, tone: 'stopped' };
    }
    return null;
  }
  if (item.kind === 'workflow_run') {
    if (item.status === 'completed' || item.status === 'succeeded' || item.status === 'done') {
      return { event: 'workflow_completed', alert: 'done', fingerprint: item.status, tone: 'done' };
    }
    if (item.status === 'failed' || item.status === 'error') {
      return { event: 'workflow_failed', alert: 'failed', fingerprint: item.status, tone: 'failed' };
    }
  }
  return null;
}

/**
 * @param {object} watch
 * @param {object} item
 * @param {Map<string, string> | null} workspaces
 */
function covers(watch, item, workspaces) {
  if (item.kind === 'question') {
    if (watch.kind === 'mission' && watch.target === item.mission_id) return true;
    if (watch.kind === 'project' && item.project && watch.target === item.project) return true;
    if (watch.kind === 'workspace' && item.project && workspaces && workspaces.get(item.project) === watch.target) return true;
    return false;
  }
  if (watch.kind === item.kind && watch.target === item.id) return true;
  if (watch.kind === 'project' && item.project && watch.target === item.project) return true;
  if (watch.kind === 'workspace' && item.project && workspaces && workspaces.get(item.project) === watch.target) return true;
  return false;
}

/**
 * @param {{ event: string, tone?: string }} terminal
 * @param {object} item
 */
function speak(terminal, item) {
  const title = cleanTitle(item.title);
  switch (terminal.event) {
    case 'task_done': return `la tâche ${title} est terminée`;
    case 'task_blocked': return `la tâche ${title} est bloquée`;
    case 'task_failed': return `la tâche ${title} a échoué`;
    case 'mission_completed':
      return terminal.tone === 'stopped'
        ? `la mission ${title} s'est arrêtée`
        : `la mission ${title} est terminée`;
    case 'mission_failed': return `la mission ${title} a échoué`;
    case 'workflow_completed': return 'le workflow est terminé';
    case 'workflow_failed': return 'le workflow a échoué';
    case 'question':
      return terminal.tone === 'approval'
        ? 'une approbation attend une décision'
        : 'une question attend une réponse';
    case 'pr_ready': return 'PR prête à relire.';
    default: return 'un suivi a changé';
  }
}

/**
 * @param {object} item
 * @param {{ event: string }} terminal
 */
function eventData(item, terminal) {
  const kind = terminal.event === 'question' ? 'question' : item.kind;
  return {
    kind,
    id: item.id,
    title: cleanTitle(item.title),
    status: item.status,
    project: item.project || null,
    summary: terminal.event === 'task_done' || terminal.event === 'mission_completed' || terminal.event === 'pr_ready'
      ? null
      : (item.summary ?? null),
    pr_url: item.pr_url || null,
  };
}

/**
 * @param {object} item
 * @param {{ event: string }} terminal
 */
function actionsFor(item, terminal) {
  /** @type {{ tool: string, arguments: Record<string, unknown> }[]} */
  const actions = [];
  if (terminal.event === 'question') {
    actions.push({ tool: 'list_pending', arguments: {} });
    if (isWatchId(item.mission_id)) actions.push({ tool: 'get_reply', arguments: { mission_id: item.mission_id } });
  } else if (item.kind === 'task') {
    actions.push({ tool: 'get_task', arguments: { task_id: item.id } });
  } else if (item.kind === 'mission') {
    actions.push({ tool: 'get_reply', arguments: { mission_id: item.id } });
  }
  actions.push({ tool: 'get_updates', arguments: {} });
  return actions;
}

/**
 * @param {unknown} row
 */
function asTask(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  if (!isWatchId(record.id) || !TASK_STATES.has(String(record.status))) return null;
  const status = String(record.status);
  const comment = typeof record.done_comment === 'string' ? record.done_comment : '';
  return {
    kind: 'task',
    id: record.id,
    title: typeof record.title === 'string' ? record.title : '',
    status,
    project: asProject(record.project),
    summary: status === 'BLOCKED' || status === 'FAILED' ? clipSummary(record.blocked_reason) : null,
    pr_url: extractPr(comment) || prFromLinks(record.links),
  };
}

/**
 * @param {unknown} row
 */
function asMission(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  const status = typeof record.status === 'string' ? record.status : '';
  if (!isWatchId(record.id) || !/^[a-z0-9_-]{1,40}$/.test(status)) return null;
  const agent = typeof record.agent_name === 'string'
    ? record.agent_name
    : (typeof record.agent === 'string' ? record.agent : '');
  return {
    kind: 'mission',
    id: record.id,
    title: typeof record.title === 'string' ? record.title : '',
    status,
    project: asProject(record.project) || projectOfAgent(agent),
    summary: null,
    pr_url: null,
  };
}

/**
 * @param {unknown} row
 * @param {string} id
 */
function asWorkflow(row, id) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  const status = typeof record.status === 'string' ? record.status : '';
  if (!/^[a-z0-9_-]{1,40}$/.test(status)) return null;
  const failed = status === 'failed' || status === 'error';
  return {
    kind: 'workflow_run',
    id,
    title: typeof record.workflow_id === 'string' ? record.workflow_id : '',
    status,
    project: asProject(record.project),
    summary: failed ? clipSummary(record.error) : null,
    pr_url: null,
  };
}

/**
 * @param {unknown} card
 */
function asQuestion(card) {
  if (!card || typeof card !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (card);
  if (!isWatchId(record.id) || !isWatchId(record.mission_id)) return null;
  const type = record.type === 'approval' ? 'approval' : (record.type === 'question' || record.type === 'series_plan' ? 'question' : '');
  if (!type) return null;
  const agent = typeof record.agent === 'string' ? record.agent : '';
  return {
    kind: 'question',
    id: record.id,
    mission_id: record.mission_id,
    title: '',
    status: type,
    project: projectOfAgent(agent),
    summary: null,
    pr_url: null,
    cardType: type,
  };
}

/**
 * @param {unknown} links
 */
function prFromLinks(links) {
  if (!Array.isArray(links)) return null;
  for (const link of links) {
    if (!link || typeof link !== 'object') continue;
    const found = extractPr(link.url) || extractPr(link.href) || extractPr(link.ref);
    if (found) return found;
  }
  return null;
}

/**
 * @param {unknown} list
 * @param {(row: unknown) => object | null} map
 */
function normalizeList(list, map) {
  if (!Array.isArray(list)) return [];
  /** @type {object[]} */
  const out = [];
  for (const row of list) {
    const item = map(row);
    if (item) out.push(item);
  }
  return out;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} data
 */
function targetsOf(name, data) {
  if (name === 'ask_main' || name === 'launch_mission' || name === 'fork_mission') {
    return oneTarget('mission', data.mission_id, '');
  }
  if (name === 'create_task' || name === 'add_task') {
    return oneTarget('task', data.id, typeof data.title === 'string' ? data.title : '');
  }
  if (name === 'promote_project_todo') {
    return oneTarget('task', data.task_id, typeof data.title === 'string' ? data.title : '');
  }
  if (name === 'run_pipeline') {
    const steps = Array.isArray(data.steps) ? data.steps : [];
    /** @type {object[]} */
    const targets = [];
    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      targets.push(...oneTarget('task', step.task_id, 'étape du pipeline'));
    }
    return targets;
  }
  if (name === 'run_workflow') {
    return oneTarget('workflow_run', data.id, typeof data.workflow_id === 'string' ? data.workflow_id : '');
  }
  if (name === 'decide') {
    return [
      ...oneTarget('task', data.task_id, ''),
      ...oneTarget('mission', data.mission_id, ''),
    ];
  }
  return [];
}

/**
 * @param {string} kind
 * @param {unknown} id
 * @param {string} label
 */
function oneTarget(kind, id, label) {
  if (!isWatchId(id)) return [];
  return [{ kind, target: id, label, project: null }];
}

/**
 * @param {unknown} row
 */
function publicWatch(row) {
  if (!row) return null;
  const alert = row.alert !== undefined ? row.alert : decodeAlert(row.alert_on, row.alert_channel);
  return {
    kind: row.kind,
    id: row.target,
    label: typeof row.label === 'string' ? row.label : '',
    project: row.project || null,
    alert,
  };
}

/**
 * @param {unknown} row
 */
function publicEvent(row) {
  let data = {};
  let actions = [];
  try { data = JSON.parse(row.payload); } catch { data = {}; }
  try { actions = JSON.parse(row.actions); } catch { actions = []; }
  return { seq: Number(row.seq), spoken: row.spoken, data, actions };
}

/**
 * @param {{ on: string[], channel: string } | null} alert
 */
function encodeAlert(alert) {
  if (!alert) return { on: null, channel: null };
  return { on: alert.on.join(','), channel: alert.channel };
}

/**
 * @param {unknown} on
 * @param {unknown} channel
 */
function decodeAlert(on, channel) {
  if (typeof on !== 'string' || !on) return null;
  const keys = ALERT_ON.filter((key) => on.split(',').includes(key));
  if (!keys.length) return null;
  const picked = typeof channel === 'string' && ALERT_CHANNELS.includes(channel) ? channel : 'telegram';
  return { on: keys, channel: picked };
}

/**
 * @param {unknown} value
 */
function asProject(value) {
  return typeof value === 'string' && PROJECT.test(value) ? value : null;
}

/**
 * @param {string} agent
 */
function projectOfAgent(agent) {
  if (typeof agent !== 'string') return null;
  const dot = agent.indexOf('.');
  if (dot <= 0) return null;
  return asProject(agent.slice(0, dot));
}

/**
 * @param {unknown} value
 */
function isKind(value) {
  return value === 'task' || value === 'mission' || value === 'project' || value === 'workspace' || value === 'workflow_run';
}

/**
 * @param {unknown} value
 */
function isSubscriber(value) {
  return typeof value === 'string' && SUBSCRIBER.test(value);
}

/**
 * @param {unknown} value
 */
function boundLabel(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 200 ? text.slice(0, 200).trim() : text;
}

/**
 * @param {...unknown} values
 */
function firstId(...values) {
  for (const value of values) {
    if (isWatchId(value)) return value;
  }
  return null;
}

/**
 * @param {unknown} session
 * @param {string} token
 */
function safeSession(session, token) {
  if (typeof session !== 'string' || session.length < 1 || session.length > 128) return false;
  if (!/^[A-Za-z0-9._:-]+$/.test(session)) return false;
  if (/^[0-9a-f]{32,}$/i.test(session)) return false;
  if (session.startsWith('whsec_')) return false;
  if (/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(session)) return false;
  if (token && sameSecret(session, token)) return false;
  return true;
}

/**
 * @param {string} left
 * @param {string} right
 */
function sameSecret(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Wait ceiling shared with the plugin `wait` tool. */
export const WATCH_UNTIL_MAX_S = WAIT_MAX_S;
export const WATCH_UNTIL_DEFAULT_S = WAIT_DEFAULT_S;

/**
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
