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
/** Ids `get_task` and `get_mission_state` accept. A dot or a reserved word is refused. */
const READABLE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const RESERVED_READ_IDS = new Set(['latest', 'search', 'delegate']);
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IDENTITY = '(?:oauth:[0-9a-f]{64}|token:static)';
const SUBSCRIBER = new RegExp(`^(?:session:${IDENTITY}:[A-Za-z0-9._:-]{1,128}|${IDENTITY})$`);
const TASK_STATES = new Set(['PENDING', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'FAILED']);
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UNREAD_CAP = 200;
/** Detail reads (pull requests, workflow runs) per pass. */
export const DETAIL_CAP = 25;
/**
 * Failed reads of one workflow run before the inbox says the follow-up
 * cannot see it. The run stays on the list and the next pass tries again.
 */
export const WORKFLOW_READ_FAILURES = 3;
/** Direct ids the host reads per pass, and the plugin list size. */
export const LIST_CAP = 100;
/** Watched projects read per pass. */
export const PROJECT_CAP = 50;
/** Question cards read per pass. Matches the pending list default. */
export const CARD_CAP = 50;
const DIRECT_BUDGET_MS = 15_000;
const FINAL_TASK = new Set(['DONE', 'FAILED']);
/** A finished task was read and had no pull request. Never spoken. */
const PR_ABSENT = 'none';
/** A terminal row seen before its detail read. The stamp is the list `updated_at`. */
const PR_UNCHECKED = 'open:';

export const ALERT_ON = Object.freeze(['done', 'blocked', 'failed', 'question', 'pr_ready']);
export const ALERT_CHANNELS = Object.freeze(['telegram', 'webhook']);
const LATER_CHANNELS = new Set(['email', 'ntfy']);
const LAUNCH_TOOLS = new Set([
  'ask_main', 'create_task', 'add_task', 'launch_mission', 'run_pipeline', 'run_workflow', 'decide',
  'fork_mission', 'promote_project_todo',
]);
const SELF_TOOLS = new Set(['get_updates', 'watch_until']);
const SIGNAL_KINDS = Object.freeze(['task_done', 'task_blocked', 'task_updated', 'mission_complete']);
const MISSION_TERMINAL = new Set(['completed', 'failed', 'terminated', 'cancelled']);

export const ALERT_ON_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: ALERT_ON.length,
  uniqueItems: true,
  items: { type: 'string', enum: [...ALERT_ON] },
  description: 'Outcomes that push an alert: done, blocked, failed, question, pr_ready.',
};

export const ALERT_CHANNEL_SCHEMA = {
  type: 'string',
  enum: [...ALERT_CHANNELS, ...LATER_CHANNELS],
  description: 'telegram (the default) or webhook. email and ntfy are reserved and refused.',
};

export const ALERT_PROPERTY = {
  description: 'Optional pushed alert. true means done, blocked, failed, and question on telegram. An object sets on (required) and channel. Absent means passive follow-up only. A channel that is not configured is refused.',
  oneOf: [
    {
      type: 'boolean',
      const: true,
      description: 'done, blocked, failed, and question on telegram.',
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['on'],
      properties: {
        on: ALERT_ON_SCHEMA,
        channel: ALERT_CHANNEL_SCHEMA,
      },
    },
  ],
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
 * Refuses a push whose channel has no configuration. Call it before creating
 * the task, the mission, or the watch.
 * @param {object} ctx
 * @param {{ on: string[], channel: string } | null} alert
 */
export function assertAlertConfigured(ctx, alert) {
  if (!alert) return;
  if (alert.channel === 'webhook') {
    const hook = ctx && ctx.watchWebhook;
    if (!hook || typeof hook.url !== 'string' || hook.url === '' || typeof hook.secret !== 'string' || hook.secret === '') {
      throw new WatchInputError('channel is not configured');
    }
    return;
  }
  const telegram = ctx && ctx.watchTelegram;
  if (!telegram || typeof telegram.token !== 'string' || telegram.token === '' || typeof telegram.chatId !== 'string' || telegram.chatId === '') {
    throw new WatchInputError('channel is not configured');
  }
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
 * Same shape as the host read tools. `get_reply` on the host uses it too.
 * @param {unknown} value
 */
function readableId(value) {
  return typeof value === 'string' && READABLE_ID.test(value) && !RESERVED_READ_IDS.has(value);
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
  const identity = await identityOf(ctx, token);
  if (!identity) return null;
  const session = header(req, 'mcp-session-id');
  if (safeSession(session, token)) return `session:${identity}:${session}`;
  return identity;
}

/**
 * `token:static` or `oauth:<subject>`. The bearer itself is never stored.
 * @param {object} ctx
 * @param {string} token
 * @returns {Promise<string | null>}
 */
async function identityOf(ctx, token) {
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
  const record = /** @type {Record<string, unknown>} */ (data);
  let missionId = '';
  for (const target of targetsOf(name, record)) {
    engine.note(subscriber, target, alert);
    if (typeof engine.rememberLaunch === 'function') engine.rememberLaunch(target.kind, target.target);
    if (target.kind === 'mission') missionId = target.target;
  }
  // Daemon mode does not poll. A mission that is already finished when the
  // watch appears would otherwise never reach the inbox.
  const status = typeof record.status === 'string' ? record.status : '';
  if (!missionId || !MISSION_TERMINAL.has(status) || typeof engine.onSignal !== 'function') return;
  engine.onSignal('mission_complete', {
    mission_id: missionId,
    status,
    title: typeof record.title === 'string' ? record.title : '',
  });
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
/**
 * Daemon mode forwards bus signals and does not poll. Those signals name a
 * task or a mission, never a project or a workspace, so a broad watch would
 * sit in the list and never fire. The autonomous host binds a snapshot and
 * can poll, including when the interval itself is off.
 * @param {object} ctx
 */
function signalsWithoutPoll(ctx) {
  const forwards = Boolean(ctx.events && ctx.events.forwards !== false && typeof ctx.events.on === 'function');
  const auto = ctx.watchAutoPoll === true || (ctx.watchAutoPoll == null && !forwards);
  if (auto) return false;
  return typeof ctx.watchSource !== 'function';
}

export function createWatchEngine(ctx) {
  const sql = ctx.sql;
  const signalOnly = signalsWithoutPoll(ctx);
  const watchGet = sql.prepare('SELECT * FROM mcp_watches WHERE subscriber = ? AND kind = ? AND target = ?');
  const watchInsert = sql.prepare(`
    INSERT INTO mcp_watches (subscriber, kind, target, label, project, alert_on, alert_channel, created_at, baselined)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  const watchUpdate = sql.prepare('UPDATE mcp_watches SET label = ?, alert_on = ?, alert_channel = ? WHERE id = ?');
  const watchClear = sql.prepare('UPDATE mcp_watches SET alert_on = NULL, alert_channel = NULL WHERE subscriber = ? AND kind = ? AND target = ?');
  const watchDelete = sql.prepare('DELETE FROM mcp_watches WHERE id = ? AND subscriber = ?');
  const watchBaseline = sql.prepare('UPDATE mcp_watches SET baselined = 1 WHERE id = ? AND baselined = 0');
  const projectGet = sql.prepare('SELECT baselined FROM mcp_watch_project WHERE watch_id = ? AND project = ?');
  const projectPut = sql.prepare(`
    INSERT INTO mcp_watch_project (watch_id, project, baselined)
    VALUES (?, ?, 1)
    ON CONFLICT(watch_id, project) DO UPDATE SET baselined = 1
  `);
  const projectDelete = sql.prepare('DELETE FROM mcp_watch_project WHERE watch_id = ?');
  const projectMembers = sql.prepare('SELECT project FROM mcp_watch_project WHERE watch_id = ?');
  const projectDrop = sql.prepare('DELETE FROM mcp_watch_project WHERE watch_id = ? AND project = ?');
  const watchList = sql.prepare('SELECT * FROM mcp_watches WHERE subscriber = ? ORDER BY id ASC');
  const watchAll = sql.prepare('SELECT * FROM mcp_watches ORDER BY id ASC');
  const watchAny = sql.prepare('SELECT 1 AS n FROM mcp_watches LIMIT 1');
  const watchById = sql.prepare('SELECT * FROM mcp_watches WHERE id = ?');
  const launchedGet = sql.prepare('SELECT 1 AS n FROM mcp_watch_launched WHERE kind = ? AND target = ?');
  const launchedPut = sql.prepare(
    'INSERT INTO mcp_watch_launched (kind, target) VALUES (?, ?) ON CONFLICT(kind, target) DO NOTHING',
  );
  /** @type {ReturnType<typeof sql.prepare> | null} */
  let ownedMission = null;
  try {
    const stmt = sql.prepare('SELECT 1 AS n FROM host_missions WHERE id = ?');
    stmt.get('probe');
    ownedMission = stmt;
  } catch {
    ownedMission = null;
  }
  const hostTaskRead = typeof ctx.kanban?.read === 'function';
  const hostMissionDetail = typeof ctx.missions?.detail === 'function';
  const hostPending = hostTaskRead && typeof ctx.pending?.list === 'function';
  /**
   * In-memory ring for one process. A restart re-reads a project that was
   * not baselined yet and does not emit the history again: the pair flag
   * stays in sqlite. `epoch` bumps for every slug when a workspace watch is
   * created; `slugEpoch` bumps one slug when a project watch is created. A
   * pass baselines a project only when that generation is still the one it
   * saw at the start. `phase` is the page cycle of one (watch, project):
   * `wait` until a read starts at page 1, then `run` until that cycle ends.
   * `detailMark` remembers a BLOCKED row already read for one status and
   * occurrence.
   */
  const rotation = {
    project: 0,
    workflow: 0,
    /** Failed reads of one workflow run, so the notice is spoken once per outage. */
    workflowFails: new Map(),
    enrich: 0,
    card: 0,
    detailOwed: new Set(),
    /** @type {Map<string, string>} */
    detailMark: new Map(),
    epoch: 0,
    /** @type {Map<string, number>} */
    slugEpoch: new Map(),
  };
  /** @type {Map<string, 'wait' | 'new' | 'run' | 'done'>} */
  const phase = new Map();
  const watchDirect = sql.prepare('SELECT * FROM mcp_watches WHERE kind = ? AND target = ? ORDER BY id ASC');
  const seenGet = sql.prepare('SELECT status, occurrence, project FROM mcp_watch_seen WHERE watch_id = ? AND target_kind = ? AND target = ?');
  const seenPut = sql.prepare(`
    INSERT INTO mcp_watch_seen (watch_id, target_kind, target, status, occurrence, updated_at, project)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(watch_id, target_kind, target) DO UPDATE SET
      status = excluded.status,
      occurrence = excluded.occurrence,
      updated_at = excluded.updated_at,
      project = COALESCE(excluded.project, mcp_watch_seen.project)
  `);
  const seenFinal = sql.prepare(`
    SELECT s.target AS target, s.watch_id AS watch_id, w.kind AS kind, w.target AS scope,
      w.project AS project, s.project AS seen_project, p.status AS pr_status
    FROM mcp_watch_seen s
    JOIN mcp_watches w ON w.id = s.watch_id
    LEFT JOIN mcp_watch_seen p
      ON p.watch_id = s.watch_id AND p.target_kind = 'pr' AND p.target = s.target
    WHERE s.target_kind = 'task' AND s.status IN ('DONE', 'FAILED')
  `);
  const seenDelete = sql.prepare('DELETE FROM mcp_watch_seen WHERE watch_id = ?');
  const staleDirect = sql.prepare(`
    SELECT w.id AS id, w.subscriber AS subscriber
    FROM mcp_watches w
    JOIN mcp_watch_seen s
      ON s.watch_id = w.id AND s.target_kind = w.kind AND s.target = w.target
    WHERE w.kind IN ('task', 'mission', 'workflow_run')
      AND s.updated_at <= ?
      AND (
        (w.kind = 'task' AND s.status IN ('DONE', 'BLOCKED', 'FAILED'))
        OR (w.kind = 'mission' AND s.status IN ('completed', 'failed', 'terminated', 'cancelled'))
        OR (w.kind = 'workflow_run' AND s.status IN ('completed', 'succeeded', 'done', 'failed', 'error'))
      )
  `);
  const emitGet = sql.prepare('SELECT seq FROM mcp_watch_emit WHERE dedup_key = ?');
  const emitRange = sql.prepare('SELECT dedup_key, seq FROM mcp_watch_emit WHERE dedup_key >= ? AND dedup_key < ?');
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
  const markSkipped = sql.prepare(`
    UPDATE mcp_watch_events
    SET delivered_at = ?
    WHERE subscriber = ? AND delivered_at IS NULL AND seq <= ?
  `);
  const cursorGet = sql.prepare('SELECT cursor FROM mcp_watch_cursor WHERE subscriber = ?');
  const cursorPut = sql.prepare(`
    INSERT INTO mcp_watch_cursor (subscriber, cursor) VALUES (?, ?)
    ON CONFLICT(subscriber) DO UPDATE SET cursor = excluded.cursor
  `);
  const purgeOld = sql.prepare('DELETE FROM mcp_watch_events WHERE created_at < ?');

  /** @type {boolean} */
  let busy = false;
  /**
   * Rows re-read when a write transaction opens. A watch this same
   * transaction then closes still covers the events that pass already
   * decided (`pr_ready` after the finish). A row already gone at open
   * (unwatch during the daemon read) is absent here.
   * @type {Map<number, object> | null}
   */
  let openedRows = null;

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
    const stamp = now();
    purgeOld.run(stamp - RETENTION_MS);
    const stale = staleDirect.all(stamp - RETENTION_MS);
    if (stale.length === 0) return;
    tx(() => {
      for (const row of stale) {
        seenDelete.run(row.id);
        forgetWatch(row.id);
        watchDelete.run(row.id, row.subscriber);
      }
    });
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
      baselined: Number(row.baselined) === 1,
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
    if (signalOnly && (target.kind === 'project' || target.kind === 'workspace')) {
      throw new WatchInputError('les alertes de projet ou d\'espace ne sont disponibles que sur l\'hôte autonome');
    }
    const encoded = encodeAlert(alert);
    const project = asProject(target.project);
    const stamp = now();
    let inserted = false;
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
        inserted = true;
        return;
      }
      const label = boundLabel(target.label) || (typeof existing.label === 'string' ? existing.label : '');
      const on = replaceAlert ? encoded.on : (encoded.on || existing.alert_on || null);
      const channel = replaceAlert ? encoded.channel : (encoded.on ? encoded.channel : (existing.alert_channel || null));
      watchUpdate.run(label, on, channel, existing.id);
    });
    // A slug already read must be read again before a new watch of it is
    // baselined, or history would be announced on the next pass. The
    // generation moves too: a pass that started earlier must not baseline
    // the slug when it finishes.
    if (inserted && (target.kind === 'project' || target.kind === 'workspace')) {
      bumpCoverage(target.kind, target.target);
    }
  }

  /**
   * @param {string} slug
   * @returns {number}
   */
  function slugGeneration(slug) {
    return Math.max(rotation.epoch, rotation.slugEpoch.get(slug) || 0);
  }

  /**
   * @param {string} kind
   * @param {string} slug
   */
  function bumpCoverage(kind, slug) {
    if (kind === 'project') {
      rotation.slugEpoch.set(slug, slugGeneration(slug) + 1);
      return;
    }
    rotation.epoch += 1;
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
     * @param {string} kind
     * @param {string} target
     */
    rememberLaunch(kind, target) {
      if ((kind !== 'task' && kind !== 'mission') || !isWatchId(target)) return;
      try {
        launchedPut.run(kind, target);
      } catch {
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
        forgetWatch(row.id);
        watchDelete.run(row.id, subscriber);
      });
      return { removed: true };
    },
    /**
     * @param {string} subscriber
     * @param {boolean} alertsOnly
     */
    list(subscriber, alertsOnly) {
      let rows = watchList.all(subscriber).map(mapWatch);
      if (signalOnly) rows = rows.filter((row) => row.kind !== 'project' && row.kind !== 'workspace');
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
        // Events at or below the supplied cursor are skipped. Mark them
        // delivered and keep that cursor, or the next take without `since`
        // replays them.
        if (since !== null && Number.isFinite(since)) {
          markSkipped.run(stamp, subscriber, since);
          if (since > max) max = since;
        }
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
      const empty = () => ({ cursor: cursorOf(subscriber), events: [], items: [], timed_out: true });
      while (true) {
        if (engine.peek(subscriber).length > 0) {
          const taken = engine.take(subscriber, {});
          return { ...taken, timed_out: false };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return empty();
        // The pass keeps running when this wait loses the race.
        const polling = engine.poll().then(() => 'poll', () => 'poll');
        const gate = armDelay(remaining);
        const which = await Promise.race([polling, gate.promise]);
        gate.cancel();
        if (engine.peek(subscriber).length > 0) {
          const taken = engine.take(subscriber, {});
          return { ...taken, timed_out: false };
        }
        if (which === 'timeout' || Date.now() >= deadline) return empty();
        const left = deadline - Date.now();
        if (left <= 0) return empty();
        await delay(Math.min(200, left));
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
      /** @type {object[]} */
      let records = [];
      try {
        const pending = await pass();
        if (Array.isArray(pending)) records = pending;
      } catch {
        warn('watch poll failed');
      } finally {
        // A slow send must not keep this flag. The interval calls poll
        // without waiting, and a later terminal change would be missed.
        busy = false;
      }
      for (const record of records) {
        try {
          await deliverWatch(ctx, record);
        } catch {
          warn('watch delivery failed');
        }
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
    const finished = taskFinal(item);
    /** @type {{ watch: object, occurrence: number, baseline: boolean }[]} */
    const touch = [];
    /** @type {object[]} */
    const stale = [];
    /** @type {Map<string, number>} */
    const emitters = new Map();
    /** @type {{ watch: object, url: string, emit: boolean }[]} */
    const prTouch = [];
    /** @type {{ watch: object, occurrence: number }[]} */
    const fills = [];
    for (const watch of watches) {
      if (!covers(watch, item, workspaces)) continue;
      const seen = seenGet.get(watch.id, item.kind, item.id);
      const previous = seen && typeof seen.status === 'string' ? seen.status : null;
      const prevOcc = seen && Number.isFinite(Number(seen.occurrence)) ? Number(seen.occurrence) : 0;
      const broad = watch.kind === 'project' || watch.kind === 'workspace';
      const inBaseline = broad && !pairReady(watch.id, asProject(item.project));
      if (item.pr_url) {
        const known = seenGet.get(watch.id, 'pr', item.id);
        const knownUrl = known && typeof known.status === 'string' ? known.status : '';
        if (knownUrl !== item.pr_url) {
          // A first URL is announced only with a terminal passage that was
          // already emitted, or that this pass is emitting. A baselined
          // occurrence (0) keeps a pull request that was already open.
          // A URL seen while the task is still open is left unannounced:
          // recording it here would hide pr_ready when the same URL is
          // still there on the terminal passage, including after a restart.
          // `none` means the detail was read and had no URL. A URL that
          // replaces that mark is new, even when the finish predates the watch.
          // `open:<stamp>` means the row was terminal before any detail read.
          // The same stamp still means the pull request was already there.
          // A new stamp means the row changed, so the URL is announced.
          const deferred = knownUrl.startsWith(PR_UNCHECKED);
          const firstUrl = knownUrl === '';
          const emittedBefore = prevOcc >= 1;
          const emittingNow = !inBaseline && Boolean(terminal) && previous !== item.status;
          let emit = !inBaseline && (!firstUrl || emittedBefore || emittingNow);
          if (deferred && knownUrl === uncheckedMark(item) && !emittedBefore && !emittingNow) emit = false;
          if (emit || terminal) prTouch.push({ watch, url: item.pr_url, emit });
        }
      } else if (finished && item.pr_checked === true) {
        const known = seenGet.get(watch.id, 'pr', item.id);
        const knownUrl = known && typeof known.status === 'string' ? known.status : '';
        if (knownUrl === '' || knownUrl.startsWith(PR_UNCHECKED)) {
          prTouch.push({ watch, url: PR_ABSENT, emit: false });
        }
      } else if (finished && !item.pr_url) {
        const known = seenGet.get(watch.id, 'pr', item.id);
        const knownUrl = known && typeof known.status === 'string' ? known.status : '';
        if (knownUrl === '') prTouch.push({ watch, url: uncheckedMark(item), emit: false });
      }
      if (previous === item.status) {
        if (finished && watch.kind === 'task') stale.push(watch);
        const project = asProject(item.project);
        if (project && seen.project !== project) fills.push({ watch, occurrence: prevOcc });
        continue;
      }
      const baseline = inBaseline;
      let occurrence = baseline ? 0 : prevOcc;
      let emit = false;
      // Same status already continued above, so every terminal sight here is a
      // new passage: first sight, non-terminal → terminal, or terminal → another.
      if (!baseline && terminal) {
        occurrence = prevOcc + 1;
        emit = true;
      }
      touch.push({ watch, occurrence, baseline });
      if (emit) {
        const sofar = emitters.get(watch.subscriber) || 0;
        emitters.set(watch.subscriber, Math.max(sofar, occurrence));
      }
    }
    if (terminal) {
      for (const [subscriber, occurrence] of emitters) {
        const fromLedger = ledgerMax(subscriber, terminal.event, item.kind, item.id) + 1;
        if (fromLedger > occurrence) emitters.set(subscriber, fromLedger);
      }
    }
    /** @type {object[]} */
    let records = [];
    try {
      records = tx(() => {
        openRows(watches);
        /** @type {object[]} */
        const out = [];
        for (const row of touch) {
          const emitted = emitters.has(row.watch.subscriber) && !row.baseline;
          // Keep the seen row when the detail is still owed. The watch stays
          // open for pr_ready, and dropping the row would emit the finish again.
          const closes = emitted && finished && row.watch.kind === 'task' && !detailPending(item);
          if (closes) continue;
          const occurrence = emitted ? emitters.get(row.watch.subscriber) : row.occurrence;
          seenPut.run(row.watch.id, item.kind, item.id, item.status, occurrence, now(), asProject(item.project));
        }
        for (const row of fills) {
          seenPut.run(row.watch.id, item.kind, item.id, item.status, row.occurrence, now(), asProject(item.project));
        }
        /** @type {Set<number>} */
        const closed = new Set();
        if (terminal) {
          for (const [subscriber, occurrence] of emitters) {
            const outcome = writeEvent(subscriber, watches, item, { ...terminal, occurrence }, workspaces);
            if (outcome.record) out.push(outcome.record);
            if (outcome.inserted && finished && !detailPending(item)) {
              for (const id of closeTaskWatches(watches, subscriber, item, workspaces)) closed.add(id);
            }
          }
        }
        for (const watch of stale) {
          if (!terminal || ledgerMax(watch.subscriber, terminal.event, item.kind, item.id) < 1) continue;
          if (detailPending(item)) continue;
          seenDelete.run(watch.id);
          forgetWatch(watch.id);
          watchDelete.run(watch.id, watch.subscriber);
          closed.add(watch.id);
        }
        /** @type {Set<string>} */
        const prEmit = new Set();
        for (const row of prTouch) {
          if (!closed.has(row.watch.id)) seenPut.run(row.watch.id, 'pr', item.id, row.url, 0, now(), asProject(item.project));
          if (row.emit) prEmit.add(row.watch.subscriber);
        }
        if (prEmit.size > 0) {
          const pr = { event: 'pr_ready', alert: 'pr_ready', fingerprint: item.pr_url, tone: 'pr' };
          for (const subscriber of prEmit) {
            const outcome = writeEvent(subscriber, watches, item, pr, workspaces);
            if (outcome.record) out.push(outcome.record);
          }
        }
        return out;
      });
    } catch {
      warn('watch event was not recorded');
      throw new Error('watch event was not recorded');
    } finally {
      openedRows = null;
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
      if (!covers(watch, item, workspaces)) continue;
      const broad = watch.kind === 'project' || watch.kind === 'workspace';
      if (broad && !pairReady(watch.id, asProject(item.project))) continue;
      readers.add(watch.subscriber);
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
    let outcome;
    try {
      outcome = tx(() => {
        openRows(watches);
        return writeEvent(subscriber, watches, item, terminal, workspaces);
      });
    } catch {
      const dedup = dedupKey(subscriber, item, terminal);
      if (!emitGet.get(dedup)) throw new Error('watch event was not recorded');
      return null;
    } finally {
      openedRows = null;
    }
    return outcome.record;
  }

  /**
   * @param {object[]} watches
   */
  function openRows(watches) {
    /** @type {Map<number, object>} */
    const live = new Map();
    for (const watch of watches) {
      const row = watchById.get(watch.id);
      if (!row) continue;
      const current = mapWatch(row);
      if (current.subscriber !== watch.subscriber) continue;
      live.set(watch.id, current);
    }
    openedRows = live;
  }

  /**
   * The pass keeps the rows it saw before the daemon read. Each event
   * re-reads those rows in the write transaction: a missing row writes
   * nothing, a cleared alert does not push, a newly set alert pushes.
   * A watch this transaction closed after the finish still covers the
   * pull request, from the row read when the transaction opened.
   * @param {string} subscriber
   * @param {object[]} watches
   * @param {object} item
   * @param {Map<string, string> | null} workspaces
   */
  function liveCovering(subscriber, watches, item, workspaces) {
    /** @type {object[]} */
    const covering = [];
    for (const watch of watches) {
      if (watch.subscriber !== subscriber) continue;
      const row = watchById.get(watch.id);
      const current = row ? mapWatch(row) : (openedRows ? openedRows.get(watch.id) : null);
      if (!current || current.subscriber !== subscriber || !covers(current, item, workspaces)) continue;
      covering.push(current);
    }
    return covering;
  }

  /**
   * @param {unknown} id
   * @returns {{ tool: string, arguments: Record<string, unknown> } | null}
   */
  function missionAction(id) {
    if (!isWatchId(id)) return null;
    const owned = ownedMission
      ? Boolean(ownedMission.get(id))
      : Boolean(launchedGet.get('mission', id));
    if (owned && (ownedMission === null || readableId(id))) {
      return { tool: 'get_reply', arguments: { mission_id: id } };
    }
    if (hostMissionDetail && readableId(id)) {
      return { tool: 'get_mission_state', arguments: { mission_id: id } };
    }
    return null;
  }

  /**
   * @param {unknown} id
   * @returns {{ tool: string, arguments: Record<string, unknown> } | null}
   */
  function taskAction(id) {
    if (!hostTaskRead || !readableId(id)) return null;
    return { tool: 'get_task', arguments: { task_id: id } };
  }

  /**
   * Inserts one inbox row. The caller owns the transaction.
   * @param {string} subscriber
   * @param {object[]} watches
   * @param {object} item
   * @param {{ event: string, alert: string, fingerprint: string, tone?: string, occurrence?: number }} terminal
   * @param {Map<string, string> | null} workspaces
   * @returns {{ inserted: boolean, record: object | null }}
   */
  function writeEvent(subscriber, watches, item, terminal, workspaces) {
    const covering = liveCovering(subscriber, watches, item, workspaces);
    if (covering.length === 0) return { inserted: false, record: null };
    /** @type {string[]} */
    const channels = [];
    for (const watch of covering) {
      if (!watch.alert) continue;
      if (!watch.alert.on.includes(terminal.alert)) continue;
      if (!channels.includes(watch.alert.channel)) channels.push(watch.alert.channel);
    }
    const spoken = speak(terminal, item);
    const data = eventData(item, terminal);
    const actions = actionsFor(item, terminal, {
      pending: hostPending,
      task: taskAction,
      mission: missionAction,
    });
    const dedup = dedupKey(subscriber, item, terminal);
    if (emitGet.get(dedup)) return { inserted: false, record: null };
    const info = insertEvent.run(
      subscriber,
      terminal.event,
      dedup,
      spoken,
      JSON.stringify(data),
      JSON.stringify(actions),
      now(),
    );
    insertEmit.run(dedup, Number(info.lastInsertRowid), channels.length ? channels.join(',') : 'none');
    trim(subscriber);
    if (channels.length === 0) return { inserted: true, record: null };
    const occurrence = Number.isSafeInteger(terminal.occurrence) && terminal.occurrence >= 1
      ? terminal.occurrence
      : 1;
    return {
      inserted: true,
      record: {
        event: terminal.event,
        id: data.id,
        spoken,
        channels,
        occurrence,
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
      },
    };
  }

  /**
   * @param {string} subscriber
   * @param {string} event
   * @param {string} kind
   * @param {string} id
   */
  function ledgerMax(subscriber, event, kind, id) {
    const start = `${subscriber}\n${event}\n${kind}\n${id}\n`;
    const rows = emitRange.all(start, `${start}\uffff`);
    let max = 0;
    for (const row of rows) {
      const parts = String(row.dedup_key).split('\n');
      const tail = parts[parts.length - 1];
      if (/^[1-9]\d*$/.test(tail)) {
        const n = Number(tail);
        if (n > max) max = n;
      } else if (max < 1) {
        max = 1;
      }
    }
    return max;
  }

  /**
   * A direct watch stays until its pull request has been read. Closing it
   * on the bare board row drops `pr_ready` when the detail window is full.
   * @param {object} item
   */
  function detailPending(item) {
    return item.kind === 'task' && rotation.detailOwed.has(item.id);
  }

  /**
   * @param {object[]} watches
   * @param {string} subscriber
   * @param {object} item
   * @param {Map<string, string> | null} workspaces
   * @returns {number[]}
   */
  function closeTaskWatches(watches, subscriber, item, workspaces) {
    /** @type {number[]} */
    const closed = [];
    for (const watch of watches) {
      if (watch.subscriber !== subscriber || watch.kind !== 'task') continue;
      if (!covers(watch, item, workspaces)) continue;
      seenDelete.run(watch.id);
      forgetWatch(watch.id);
      watchDelete.run(watch.id, watch.subscriber);
      closed.push(watch.id);
    }
    return closed;
  }

  /**
   * Finished tasks every active project or workspace watch of that project has
   * already recorded, and for which each of those watches has stored a pull
   * request URL. A missing URL, or the mark that the detail had none, keeps
   * the row: the next detail read can still see a pull request added later.
   * A watch that has not seen the task keeps it in the pass, so one
   * subscriber's baseline cannot hide history from another.
   * A workspace watch does not carry the task project: the seen row does.
   * @param {object[]} watches
   * @param {Map<string, string> | null} spaces
   * @returns {string[]}
   */
  function finalTaskIds(watches, spaces) {
    if (watches.some((watch) => watch.kind === 'workspace') && spaces == null) return [];
    /** @type {Map<string, { seers: Set<number>, pulls: Set<number>, project: string | null, conflict: boolean }>} */
    const tasks = new Map();
    for (const row of seenFinal.all()) {
      if (typeof row.target !== 'string' || !row.target) continue;
      let entry = tasks.get(row.target);
      if (!entry) {
        entry = { seers: new Set(), pulls: new Set(), project: null, conflict: false };
        tasks.set(row.target, entry);
      }
      const watchId = Number(row.watch_id);
      entry.seers.add(watchId);
      if (typeof row.pr_status === 'string' && row.pr_status.startsWith('https://')) entry.pulls.add(watchId);
      const project = row.kind === 'project'
        ? asProject(row.scope)
        : (row.kind === 'task' ? asProject(row.project) : (row.kind === 'workspace' ? asProject(row.seen_project) : null));
      if (project) {
        if (entry.project && entry.project !== project) entry.conflict = true;
        else entry.project = project;
      }
    }
    const broad = watches.filter((watch) => watch.kind === 'project' || watch.kind === 'workspace');
    /** @type {string[]} */
    const ids = [];
    for (const [taskId, entry] of tasks) {
      if (entry.conflict || !entry.project) continue;
      const covering = broad.filter((watch) => coversProject(watch, entry.project, spaces));
      if (covering.length === 0 || !covering.every((watch) => entry.seers.has(watch.id) && entry.pulls.has(watch.id))) continue;
      ids.push(taskId);
      if (ids.length >= 5000) break;
    }
    return ids;
  }

  /**
   * @param {number} watchId
   * @param {string | null} project
   */
  function pairReady(watchId, project) {
    if (typeof project !== 'string' || !project) return false;
    const row = projectGet.get(watchId, project);
    return Boolean(row && Number(row.baselined) === 1);
  }

  /**
   * @param {number} watchId
   * @param {string} project
   */
  function pairKey(watchId, project) {
    return `${watchId}\n${project}`;
  }

  /**
   * @param {number} watchId
   */
  function forgetWatch(watchId) {
    projectDelete.run(watchId);
    const prefix = `${watchId}\n`;
    for (const key of [...phase.keys()]) {
      if (key.startsWith(prefix)) phase.delete(key);
    }
  }

  /**
   * @param {object} watch
   * @param {Map<string, string>} space
   * @returns {string[]}
   */
  function projectsOf(watch, space) {
    if (watch.kind === 'project') return [watch.target];
    if (watch.kind !== 'workspace') return [];
    /** @type {string[]} */
    const slugs = [];
    for (const [slug, workspace] of space) {
      if (workspace === watch.target) slugs.push(slug);
    }
    return slugs;
  }

  /**
   * Drops the pair when the project is no longer in this workspace. Membership
   * is the full project map, not the page window. A project watch is left
   * alone: its target does not leave. Seen rows stay, so the next cycle
   * records work that finished outside without emitting it.
   * @param {object} watch
   * @param {Map<string, string>} space
   */
  function releaseAbsent(watch, space) {
    if (watch.kind !== 'workspace') return;
    /** @type {Set<string>} */
    const members = new Set();
    for (const [slug, workspace] of space) {
      if (workspace === watch.target) members.add(slug);
    }
    /** @type {string[]} */
    const drop = [];
    for (const row of projectMembers.all(watch.id)) {
      if (typeof row.project === 'string' && row.project && !members.has(row.project)) drop.push(row.project);
    }
    if (drop.length > 0) {
      tx(() => {
        for (const project of drop) projectDrop.run(watch.id, project);
      });
    }
    const prefix = `${watch.id}\n`;
    for (const key of [...phase.keys()]) {
      if (!key.startsWith(prefix)) continue;
      if (!members.has(key.slice(prefix.length))) phase.delete(key);
    }
  }

  /**
   * @param {object} watch
   * @param {string} project
   */
  function armPair(watch, project) {
    const key = pairKey(watch.id, project);
    if (phase.has(key)) return;
    if (pairReady(watch.id, project)) {
      phase.set(key, 'done');
      return;
    }
    const pending = typeof ctx.watchMissionPending === 'function' && ctx.watchMissionPending(project) === true;
    phase.set(key, pending ? 'wait' : 'new');
  }

  /**
   * @param {object[]} watches
   * @param {Map<string, string>} space
   * @param {string[]} slugs
   */
  function armPairs(watches, space, slugs) {
    const window = new Set(slugs);
    for (const watch of watches) {
      if (watch.kind !== 'project' && watch.kind !== 'workspace') continue;
      for (const project of projectsOf(watch, space)) {
        if (!window.has(project)) continue;
        armPair(watch, project);
      }
    }
  }

  /**
   * @param {unknown} value
   * @returns {string[]}
   */
  function stringList(value) {
    if (!Array.isArray(value)) return [];
    /** @type {string[]} */
    const out = [];
    for (const item of value) {
      if (typeof item === 'string' && item) out.push(item);
    }
    return out;
  }

  /**
   * @param {object} watch
   * @param {Map<string, string>} space
   */
  function refreshWatchFlag(watch, space) {
    if (watch.kind === 'project') {
      if (pairReady(watch.id, watch.target)) watchBaseline.run(watch.id);
      return;
    }
    if (watch.kind !== 'workspace') return;
    let members = 0;
    let ready = 0;
    for (const [slug, workspace] of space) {
      if (workspace !== watch.target) continue;
      members += 1;
      if (pairReady(watch.id, slug)) ready += 1;
    }
    if (members > 0 && ready === members) watchBaseline.run(watch.id);
  }

  /**
   * Records a (watch, project) baseline after a full page cycle that started
   * at page 1. A close that only finishes a cursor already in progress does
   * not count. The watch-level flag follows once every current member is ready.
   * @param {object[]} watches
   * @param {Map<string, string>} space
   * @param {string[]} slugs
   * @param {object} snap
   * @param {number} epochAtStart
   * @param {Map<string, number>} slugEpochAtStart
   * @param {boolean} boardTruncated
   */
  function settlePairs(watches, space, slugs, snap, epochAtStart, slugEpochAtStart, boardTruncated) {
    const open = new Set(stringList(snap && snap.missionOpen));
    const reported = Boolean(snap && Array.isArray(snap.missionStarted) && Array.isArray(snap.missionClosed));
    const started = new Set(reported ? stringList(snap.missionStarted) : []);
    const closed = new Set(reported ? stringList(snap.missionClosed) : []);
    if (!reported) {
      for (const slug of slugs) {
        if (open.has(slug)) continue;
        started.add(slug);
        closed.add(slug);
      }
    }
    const window = new Set(slugs);
    /** @type {{ watchId: number, project: string, key: string }[]} */
    const ready = [];
    for (const watch of watches) {
      if (watch.kind !== 'project' && watch.kind !== 'workspace') continue;
      for (const project of projectsOf(watch, space)) {
        if (!window.has(project)) continue;
        const key = pairKey(watch.id, project);
        let state = phase.get(key);
        if (!state || state === 'done') continue;
        if (started.has(project)) {
          state = 'run';
          phase.set(key, 'run');
        }
        if (state === 'new' && closed.has(project) && !open.has(project) && !started.has(project)) {
          phase.set(key, 'wait');
          state = 'wait';
        }
        if (state !== 'run' || !closed.has(project) || open.has(project)) continue;
        if (boardTruncated) continue;
        const then = Math.max(epochAtStart, slugEpochAtStart.get(project) || 0);
        if (slugGeneration(project) !== then) continue;
        ready.push({ watchId: watch.id, project, key });
      }
    }
    tx(() => {
      for (const pair of ready) {
        projectPut.run(pair.watchId, pair.project);
        phase.set(pair.key, 'done');
      }
      if (!boardTruncated) {
        for (const watch of watches) refreshWatchFlag(watch, space);
      }
    });
  }

  async function pass() {
    // The rows below are the read set. Each event is committed from the
    // current sqlite row, so a mutation during the daemon read is kept.
    const watches = watchAll.all().map(mapWatch);
    if (watches.length === 0) return [];
    const spaceNeeded = watches.some((watch) => watch.kind === 'workspace');
    const loaded = spaceNeeded ? await loadProjects(ctx) : new Map();
    const active = loaded ? watches : watches.filter((watch) => watch.kind !== 'workspace');
    const space = loaded || new Map();
    const scope = scopeProjects(active, space, rotation.project);
    const kinds = new Set(active.map((watch) => watch.kind));
    const hint = {
      tasks: kinds.has('task') || kinds.has('project') || kinds.has('workspace'),
      missions: kinds.has('mission') || kinds.has('project') || kinds.has('workspace'),
      taskIds: directTargets(active, 'task'),
      missionIds: directTargets(active, 'mission'),
      projects: scope.slugs,
      omitTasks: finalTaskIds(watches, loaded).filter((id) => !rotation.detailOwed.has(id)),
    };
    const epochAtStart = rotation.epoch;
    const slugEpochAtStart = new Map(rotation.slugEpoch);
    if (loaded) {
      for (const watch of active) releaseAbsent(watch, space);
    }
    armPairs(active, space, scope.slugs);
    const directIds = new Set(directTargets(active, 'task'));
    /**
     * @param {object} task
     * @returns {string | null}
     */
    function detailFingerprint(task) {
      /** @type {string[]} */
      const parts = [];
      for (const watch of active) {
        if (watch.kind !== 'task' && watch.kind !== 'project' && watch.kind !== 'workspace') continue;
        if (!covers(watch, task, space)) continue;
        const seen = seenGet.get(watch.id, 'task', task.id);
        const status = seen && typeof seen.status === 'string' ? seen.status : '';
        if (status !== task.status) return null;
        const occurrence = seen && Number.isFinite(Number(seen.occurrence)) ? Number(seen.occurrence) : 0;
        parts.push(`${watch.id}:${occurrence}`);
      }
      parts.sort();
      return parts.join('|');
    }
    /**
     * @param {object} task
     * @returns {'direct' | 'changed' | 'rest' | 'read'}
     */
    function classifyDetail(task, relieve) {
      if (relieve && task.status === 'BLOCKED') {
        const mark = detailFingerprint(task);
        if (mark !== null && rotation.detailMark.get(task.id) === mark) return 'read';
      }
      if (directIds.has(task.id)) return 'direct';
      if (detailFingerprint(task) === null) return 'changed';
      return 'rest';
    }
    let snap;
    try {
      snap = await loadSnapshot(ctx, hint);
    } catch {
      warn('watch poll failed');
      return [];
    }
    if (!snap || typeof snap !== 'object') {
      warn('watch poll failed');
      return [];
    }
    const scoped = scope.slugs.length > 0;
    const tasks = scoped
      ? normalizeList(snap.tasks, asTask)
      : capWatched(normalizeList(snap.tasks, asTask), active, 'task');
    const missions = scoped
      ? normalizeList(snap.missions, asMission)
      : capWatched(normalizeList(snap.missions, asMission), active, 'mission');
    const readIds = await enrichTasks(ctx, tasks, active, rotation, classifyDetail);
    const workflows = await loadWorkflows(ctx, active, rotation);
    const questions = hint.missions ? await loadQuestions(ctx, rotation) : [];
    /** @type {object[]} */
    const records = [];
    for (const task of tasks) records.push(...applyItem(active, task, space));
    for (const mission of missions) records.push(...applyItem(active, mission, space));
    for (const run of workflows) records.push(...applyItem(active, run, new Map()));
    if (questions) {
      for (const card of questions) records.push(...applyQuestion(active, card, space));
    }
    for (const task of tasks) {
      if (task.status !== 'BLOCKED') {
        rotation.detailMark.delete(task.id);
        continue;
      }
      if (!readIds.has(task.id)) continue;
      const mark = detailFingerprint(task);
      if (mark !== null) rotation.detailMark.set(task.id, mark);
    }
    // A board that did not fit baselines nobody and does not move the
    // project ring. A pair is baselined only after a page cycle that
    // started at page 1 once the watch, or the project, was already in
    // scope. A slug whose generation moved during this pass was claimed
    // by a new watch and stays open until a later pass reads it.
    const boardTruncated = Boolean(/** @type {{ truncated?: boolean }} */ (snap).truncated);
    if (!boardTruncated) rotation.project = scope.truncated ? scope.next : 0;
    settlePairs(active, space, scope.slugs, snap, epochAtStart, slugEpochAtStart, boardTruncated);
    purge();
    return records;
  }

  return engine;
}

/**
 * Ids watched directly, newest watch first. The host turns one page per
 * pass. Slicing here as well would skip ids.
 * @param {object[]} watches
 * @param {string} kind
 */
function directTargets(watches, kind) {
  /** @type {string[]} */
  const ids = [];
  for (let index = watches.length - 1; index >= 0; index -= 1) {
    const watch = watches[index];
    if (watch.kind !== kind || ids.includes(watch.target)) continue;
    ids.push(watch.target);
  }
  return ids;
}

/**
 * Project slugs a project or workspace watch must list. One page per pass.
 * The order is the order the watches and the workspace map already use.
 * @param {object[]} watches
 * @param {Map<string, string>} spaces
 * @param {number} cursor
 * @returns {{ slugs: string[], truncated: boolean, next: number }}
 */
function scopeProjects(watches, spaces, cursor) {
  /** @type {string[]} */
  const slugs = [];
  for (const watch of watches) {
    if (watch.kind === 'project' && !slugs.includes(watch.target)) slugs.push(watch.target);
    if (watch.kind !== 'workspace') continue;
    for (const [slug, workspace] of spaces) {
      if (workspace === watch.target && !slugs.includes(slug)) slugs.push(slug);
    }
  }
  const count = slugs.length;
  if (count <= PROJECT_CAP) return { slugs, truncated: false, next: 0 };
  const start = mod(cursor, count);
  /** @type {string[]} */
  const window = [];
  for (let i = 0; i < PROJECT_CAP; i += 1) window.push(slugs[(start + i) % count]);
  return { slugs: window, truncated: true, next: (start + PROJECT_CAP) % count };
}

/**
 * @param {object} item
 */
function taskFinal(item) {
  return item.kind === 'task' && FINAL_TASK.has(item.status);
}

/**
 * @param {string} kind
 * @param {string | null} status
 */
function isTerminalStatus(kind, status) {
  if (!status) return false;
  return Boolean(terminalOf({ kind, status }));
}

/**
 * @param {string} subscriber
 * @param {object} item
 * @param {{ event: string, fingerprint: string, occurrence?: number }} terminal
 */
function dedupKey(subscriber, item, terminal) {
  const parts = [subscriber, terminal.event, item.kind, item.id, terminal.fingerprint];
  if (Number.isSafeInteger(terminal.occurrence) && terminal.occurrence >= 1) {
    parts.push(String(terminal.occurrence));
  }
  return parts.join('\n');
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
 * @param {object} task
 * @param {boolean} broad
 * @param {Set<string>} ids
 */
function needsDetail(task, broad, ids) {
  if (task.status !== 'DONE' && task.status !== 'BLOCKED' && task.status !== 'FAILED') return false;
  if (!broad && !ids.has(task.id)) return false;
  if (task.status === 'DONE' && task.pr_url) return false;
  if ((task.status === 'BLOCKED' || task.status === 'FAILED') && task.summary) return false;
  return true;
}

/**
 * One page of detail reads. Directly watched ids, then rows whose status
 * just changed, are read before the rotating remainder, so a pull request
 * is not stuck behind a backlog. A task stays owed until a read finishes,
 * so a finished row is not dropped before its pull request is seen.
 * A BLOCKED row already read for this status and occurrence is skipped
 * only when the blocked board is larger than the page. A smaller board
 * is read again, so a new pull request is still noticed. The cursor moves
 * through the remainder only: past the finished prefix, or past a head
 * that produced nothing. A pass stops at the shared time budget.
 * @param {object} ctx
 * @param {object[]} tasks
 * @param {object[]} watches
 * @param {{ enrich: number, detailOwed: Set<string> }} rotation
 * @param {(task: object, relieve: boolean) => 'direct' | 'changed' | 'rest' | 'read'} classify
 * @returns {Promise<Set<string>>}
 */
async function enrichTasks(ctx, tasks, watches, rotation, classify) {
  /** @type {Set<string>} */
  const finished = new Set();
  if (typeof ctx.watchEnrich !== 'function') return finished;
  const broad = watches.some((watch) => watch.kind === 'project' || watch.kind === 'workspace');
  const ids = new Set(watches.filter((watch) => watch.kind === 'task').map((watch) => watch.target));
  let blocked = 0;
  for (const task of tasks) if (task.status === 'BLOCKED') blocked += 1;
  const relieve = blocked > DETAIL_CAP;
  /** @type {object[]} */
  const direct = [];
  /** @type {object[]} */
  const changed = [];
  /** @type {object[]} */
  const rest = [];
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const task of tasks) {
    if (!needsDetail(task, broad, ids)) continue;
    const slot = classify(task, relieve);
    if (slot === 'read') {
      rotation.detailOwed.delete(task.id);
      continue;
    }
    if (slot === 'direct') direct.push(task);
    else if (slot === 'changed') changed.push(task);
    else rest.push(task);
  }
  direct.sort(byId);
  changed.sort(byId);
  rest.sort(byId);
  for (const task of direct) rotation.detailOwed.add(task.id);
  for (const task of changed) rotation.detailOwed.add(task.id);
  for (const task of rest) rotation.detailOwed.add(task.id);
  const head = direct.concat(changed);
  const headTake = Math.min(DETAIL_CAP, head.length);
  const room = DETAIL_CAP - headTake;
  const restCount = rest.length;
  const restTake = room > 0 && restCount > 0 ? Math.min(room, restCount) : 0;
  /** @type {object[]} */
  const ordered = head.slice(0, headTake);
  const restStart = restCount > restTake && restTake > 0 ? mod(rotation.enrich, restCount) : 0;
  for (let i = 0; i < restTake; i += 1) ordered.push(rest[(restStart + i) % restCount]);
  if (ordered.length === 0) {
    rotation.enrich = 0;
    return finished;
  }
  const deadline = budgetDeadline(ctx);
  let startedRest = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    if (clock(ctx) >= deadline) break;
    const task = ordered[i];
    const fromRest = i >= headTake;
    if (fromRest) startedRest += 1;
    try {
      const extra = await ctx.watchEnrich('task', task.id);
      finished.add(task.id);
      rotation.detailOwed.delete(task.id);
      if (!extra || typeof extra !== 'object') continue;
      task.pr_checked = true;
      if (!task.pr_url && typeof extra.done_comment === 'string') task.pr_url = extractPr(extra.done_comment);
      if (!task.summary && (task.status === 'BLOCKED' || task.status === 'FAILED')) {
        task.summary = clipSummary(extra.blocked_reason);
      }
    } catch {
      /* still owed, so the next pass keeps the row */
    }
  }
  if (restCount === 0 || restTake === restCount) {
    rotation.enrich = 0;
    return finished;
  }
  if (startedRest === 0) return finished;
  let unreadAt = 0;
  while (unreadAt < restTake && finished.has(rest[(restStart + unreadAt) % restCount].id)) unreadAt += 1;
  const step = unreadAt === 0 ? startedRest : unreadAt;
  rotation.enrich = mod(restStart + step, restCount);
  return finished;
}

/**
 * One page of workflow runs, each read by its own id. A failed read is not
 * marked seen: the next pass tries that id again. After several failures the
 * inbox says the follow-up is unavailable, once per outage. A later success
 * still records the run. The cursor follows the same prefix rule as a direct id.
 * @param {object} ctx
 * @param {object[]} watches
 * @param {{ workflow: number, workflowFails: Map<string, number> }} rotation
 */
async function loadWorkflows(ctx, watches, rotation) {
  if (typeof ctx.watchWorkflow !== 'function') return [];
  /** @type {string[]} */
  const ids = [];
  /** @type {Map<string, string>} */
  const labels = new Map();
  for (const watch of watches) {
    if (watch.kind !== 'workflow_run' || ids.includes(watch.target)) continue;
    ids.push(watch.target);
    labels.set(watch.target, typeof watch.label === 'string' ? watch.label : '');
  }
  const count = ids.length;
  if (count === 0) return [];
  const capped = count > DETAIL_CAP;
  const start = capped ? mod(rotation.workflow, count) : 0;
  const take = Math.min(DETAIL_CAP, count);
  /** @type {string[]} */
  const ordered = [];
  for (let i = 0; i < count; i += 1) ordered.push(ids[(start + i) % count]);
  const deadline = budgetDeadline(ctx);
  /** @type {Set<string>} */
  const finished = new Set();
  let started = 0;
  /** @type {object[]} */
  const items = [];
  for (let i = 0; i < take; i += 1) {
    if (clock(ctx) >= deadline) break;
    const id = ordered[i];
    started += 1;
    try {
      const row = await ctx.watchWorkflow(id, labels.get(id) || '');
      finished.add(id);
      rotation.workflowFails.delete(id);
      const item = asWorkflow(row, id);
      if (item) items.push(item);
    } catch {
      const fails = (rotation.workflowFails.get(id) || 0) + 1;
      rotation.workflowFails.set(id, fails);
      if (fails >= WORKFLOW_READ_FAILURES) items.push(workflowUnread(id, labels.get(id) || ''));
    }
  }
  if (!capped) rotation.workflow = 0;
  else if (started > 0) {
    let unreadAt = 0;
    while (unreadAt < take && finished.has(ordered[unreadAt])) unreadAt += 1;
    const step = unreadAt === 0 ? started : unreadAt;
    rotation.workflow = mod(start + step, count);
  }
  return items;
}

/**
 * One page of open question cards. `null` skips questions for this pass.
 * @param {object} ctx
 * @param {{ card: number }} rotation
 * @returns {Promise<object[] | null>}
 */
async function loadQuestions(ctx, rotation) {
  const read = typeof ctx.watchCards === 'function'
    ? ctx.watchCards
    : (ctx.pending && typeof ctx.pending.listOpen === 'function'
      ? () => ctx.pending.listOpen()
      : (ctx.pending && typeof ctx.pending.list === 'function' ? () => ctx.pending.list() : null));
  if (!read) return [];
  try {
    const cards = await read();
    if (!Array.isArray(cards)) return [];
    const count = cards.length;
    if (count <= CARD_CAP) {
      rotation.card = 0;
      return cards;
    }
    const start = mod(rotation.card, count);
    /** @type {object[]} */
    const window = [];
    for (let i = 0; i < CARD_CAP; i += 1) window.push(cards[(start + i) % count]);
    rotation.card = (start + CARD_CAP) % count;
    return window;
  } catch {
    return null;
  }
}

/**
 * @param {object} ctx
 * @returns {number}
 */
function clock(ctx) {
  if (typeof ctx.watchDirectNow === 'function') return Number(ctx.watchDirectNow());
  return Date.now();
}

/**
 * @param {object} ctx
 * @returns {number}
 */
function budgetDeadline(ctx) {
  const value = Number(ctx.watchDirectBudgetMs);
  const budget = Number.isFinite(value) && value > 0 && value <= 60_000 ? value : DIRECT_BUDGET_MS;
  return clock(ctx) + budget;
}

/**
 * @param {number} value
 * @param {number} size
 */
function mod(value, size) {
  if (size <= 0) return 0;
  const rest = value % size;
  return rest < 0 ? rest + size : rest;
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
    if (item.status === 'unavailable') {
      return { event: 'workflow_unavailable', alert: 'lost', fingerprint: 'unavailable', tone: 'lost' };
    }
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
 * @param {string} project
 * @param {Map<string, string> | null} spaces
 */
function coversProject(watch, project, spaces) {
  if (watch.kind === 'project') return watch.target === project;
  if (watch.kind === 'workspace') return Boolean(spaces && spaces.get(project) === watch.target);
  return false;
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
    case 'workflow_unavailable': return 'suivi indisponible';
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
 * A suggested tool is published in this mode and accepts this id.
 * `get_task` reads any task, and only the host publishes it.
 * `get_reply` reads a mission this MCP launched. `get_mission_state` reads
 * any other mission, and only the host publishes it. No such tool means no
 * id is suggested. `get_updates` takes none.
 * @param {object} item
 * @param {{ event: string }} terminal
 * @param {{ pending: boolean, task: (id: unknown) => { tool: string, arguments: Record<string, unknown> } | null, mission: (id: unknown) => { tool: string, arguments: Record<string, unknown> } | null }} reads
 */
function actionsFor(item, terminal, reads) {
  /** @type {{ tool: string, arguments: Record<string, unknown> }[]} */
  const actions = [];
  if (terminal.event === 'question') {
    if (reads.pending) actions.push({ tool: 'list_pending', arguments: {} });
    const mission = reads.mission(item.mission_id);
    if (mission) actions.push(mission);
  } else if (item.kind === 'task') {
    const task = reads.task(item.id);
    if (task) actions.push(task);
  } else if (item.kind === 'mission') {
    const mission = reads.mission(item.id);
    if (mission) actions.push(mission);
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
    project: projectOfRow(record),
    summary: status === 'BLOCKED' || status === 'FAILED' ? clipSummary(record.blocked_reason) : null,
    pr_url: extractPr(comment) || prFromLinks(record.links),
    updated_at: Number.isFinite(Number(record.updated_at)) ? Number(record.updated_at) : null,
  };
}

/**
 * @param {object} item
 * @returns {string}
 */
function uncheckedMark(item) {
  const stamp = Number.isFinite(item.updated_at) ? String(item.updated_at) : '';
  return `${PR_UNCHECKED}${stamp}`;
}

/**
 * @param {unknown} row
 */
function asMission(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  const status = typeof record.status === 'string' ? record.status : '';
  if (!isWatchId(record.id) || !/^[a-z0-9_-]{1,40}$/.test(status)) return null;
  return {
    kind: 'mission',
    id: record.id,
    title: typeof record.title === 'string' ? record.title : '',
    status,
    project: projectOfRow(record),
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
 * Project of a task or a mission row. An explicit project wins. Otherwise
 * the slug is the agent name before the first dot (`alpha.main` → `alpha`).
 * Selection and normalisation both call this, so a row kept for a project
 * watch still carries that project after it is normalised.
 * @param {unknown} row
 * @returns {string | null}
 */
export function projectOfRow(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  const explicit = asProject(record.project);
  if (explicit) return explicit;
  const agent = typeof record.agent_name === 'string'
    ? record.agent_name
    : (typeof record.agent === 'string' ? record.agent : '');
  return projectOfAgent(agent);
}

/**
 * A watched run whose read failed often enough to say so once.
 * @param {string} id
 * @param {string} label
 */
function workflowUnread(id, label) {
  return {
    kind: 'workflow_run',
    id,
    title: label,
    status: 'unavailable',
    project: null,
    summary: null,
    pr_url: null,
  };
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

/**
 * @param {number} ms
 * @returns {{ promise: Promise<'timeout'>, cancel: () => void }}
 */
function armDelay(ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return {
    promise,
    cancel() { clearTimeout(timer); },
  };
}
