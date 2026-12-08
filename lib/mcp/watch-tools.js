/**
 * Follow-up tools. They sit on the plugin list, so both modes expose them.
 * Launch tools keep their own handlers.
 */
import { PROJECT_PATTERN } from '../constants.js';
import {
  ALERT_CHANNEL_SCHEMA,
  ALERT_ON_SCHEMA,
  ALERT_PROPERTY,
  WATCH_UNTIL_DEFAULT_S,
  WATCH_UNTIL_MAX_S,
  WatchInputError,
  assertAlertConfigured,
  parseAlert,
} from './watch.js';

const ID = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$' };
const PROJECT = { type: 'string', pattern: PROJECT_PATTERN };
const WORKSPACE = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' };

/**
 * @param {string} description
 * @param {Record<string, object>} properties
 * @param {string[]} [required]
 */
function schema(description, properties, required) {
  return {
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required ? { required } : {}),
    },
  };
}

export const WATCH_TOOLS = [
  {
    name: 'get_updates',
    ...schema(
      'Reads this caller\'s unread follow-up events and marks them delivered. Each event has a spoken sentence, structured data, and prefilled actions. since_cursor skips events at or below that cursor, marks them delivered, and stores that cursor. Another caller\'s events are not returned.',
      { since_cursor: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    run(ctx, args, subscriber) {
      if (!subscriber || !ctx.watchEngine) return { cursor: 0, events: [], items: [] };
      const since = args.since_cursor === undefined ? null : /** @type {number} */ (args.since_cursor);
      return ctx.watchEngine.take(subscriber, { since });
    },
  },
  {
    name: 'list_watches',
    ...schema('Lists the work this caller is following. An alert is present only when a pushed alert was asked for.', {}),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} _args
     * @param {string | null} subscriber
     */
    run(ctx, _args, subscriber) {
      if (!subscriber || !ctx.watchEngine) return { watches: [] };
      return { watches: ctx.watchEngine.list(subscriber, false) };
    },
  },
  {
    name: 'unwatch',
    ...schema(
      'Stops following one task, mission, project, or workspace for this caller. Pass exactly one of those. The inbox events already recorded stay until they are read or expire.',
      { task_id: ID, mission_id: ID, project: PROJECT, workspace: WORKSPACE },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    run(ctx, args, subscriber) {
      const target = oneTarget(args);
      if (!subscriber || !ctx.watchEngine) return { removed: false };
      return ctx.watchEngine.unwatch(subscriber, target.kind, target.target);
    },
  },
  {
    name: 'watch',
    ...schema(
      'Follows a task or a mission this caller did not launch. Pass exactly one id. alert is optional and pushes only the named outcomes. Without alert, the follow-up stays passive.',
      { task_id: ID, mission_id: ID, alert: ALERT_PROPERTY },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    run(ctx, args, subscriber) {
      const alert = parseAlert(args.alert);
      if (alert) assertAlertConfigured(ctx, alert);
      const target = oneTarget(args, ['task_id', 'mission_id']);
      if (!subscriber || !ctx.watchEngine) throw new WatchInputError('watch is not available');
      ctx.watchEngine.note(subscriber, target, alert);
      return { kind: target.kind, id: target.target, watching: true, alert };
    },
  },
  {
    name: 'set_alert',
    ...schema(
      'Asks to be told when a task, a mission, a project, or a workspace changes. Pass exactly one target. on lists done, blocked, failed, question, or pr_ready. channel is telegram (the default) or webhook. email and ntfy are reserved and refused. The passive follow-up is created if it was missing.',
      {
        task_id: ID,
        mission_id: ID,
        project: PROJECT,
        workspace: WORKSPACE,
        on: ALERT_ON_SCHEMA,
        channel: ALERT_CHANNEL_SCHEMA,
      },
      ['on'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    run(ctx, args, subscriber) {
      const alert = parseAlert({ on: args.on, channel: args.channel });
      if (!alert) throw new WatchInputError('alert.on is required');
      assertAlertConfigured(ctx, alert);
      const target = oneTarget(args);
      if (!subscriber || !ctx.watchEngine) throw new WatchInputError('watch is not available');
      const watch = ctx.watchEngine.setAlert(subscriber, target, alert);
      return { kind: target.kind, id: target.target, alert: watch ? watch.alert : alert };
    },
  },
  {
    name: 'clear_alert',
    ...schema(
      'Removes the pushed alert on one task, mission, project, or workspace. The passive follow-up stays. Pass exactly one target.',
      { task_id: ID, mission_id: ID, project: PROJECT, workspace: WORKSPACE },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    run(ctx, args, subscriber) {
      const target = oneTarget(args);
      if (!subscriber || !ctx.watchEngine) return { cleared: false };
      return ctx.watchEngine.clearAlert(subscriber, target.kind, target.target);
    },
  },
  {
    name: 'list_alerts',
    ...schema('Lists the pushed alerts of this caller. Passive follow-ups are not included.', {}),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} _args
     * @param {string | null} subscriber
     */
    run(ctx, _args, subscriber) {
      if (!subscriber || !ctx.watchEngine) return { alerts: [] };
      return { alerts: ctx.watchEngine.list(subscriber, true) };
    },
  },
  {
    name: 'watch_until',
    ...schema(
      'Waits until a followed event arrives for this caller, or until timeout_s (25 seconds by default, 50 at most). The wait ends as soon as an event is unread. Use it when the user asked to be told during this turn. A chat client that does not accept server notifications does not wake by itself.',
      { timeout_s: { type: 'number', minimum: 0, maximum: WATCH_UNTIL_MAX_S } },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     * @param {string | null} subscriber
     */
    async run(ctx, args, subscriber) {
      const timeout = args.timeout_s === undefined ? WATCH_UNTIL_DEFAULT_S : /** @type {number} */ (args.timeout_s);
      const timeoutMs = Math.min(WATCH_UNTIL_MAX_S, Math.max(0, timeout)) * 1000;
      if (!subscriber || !ctx.watchEngine) {
        return { cursor: 0, events: [], items: [], timed_out: true };
      }
      return ctx.watchEngine.wait(subscriber, timeoutMs);
    },
  },
];

/**
 * @param {Record<string, unknown>} args
 * @param {string[]} [keys]
 */
function oneTarget(args, keys = ['task_id', 'mission_id', 'project', 'workspace']) {
  const present = keys.filter((key) => args[key] !== undefined);
  if (present.length !== 1) {
    throw new WatchInputError(present.length === 0
      ? 'a task_id, mission_id, project, or workspace is required'
      : 'pass only one target');
  }
  const key = present[0];
  const value = args[key];
  if (key === 'task_id') return { kind: 'task', target: String(value), label: '', project: null };
  if (key === 'mission_id') return { kind: 'mission', target: String(value), label: '', project: null };
  if (key === 'project') return { kind: 'project', target: String(value), label: '', project: String(value) };
  return { kind: 'workspace', target: String(value), label: '', project: null };
}
