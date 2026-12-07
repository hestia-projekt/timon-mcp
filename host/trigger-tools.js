/**
 * Schedule and event triggers. Webhook triggers mint a secret and are not
 * exposed. A created trigger is stored switched off.
 */
import { AUTOMATION_ID } from './names.js';
import { TRIGGER_SOURCE } from './pilot-guard.js';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };

const triggerId = { type: 'string', pattern: AUTOMATION_ID.source };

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

export const TRIGGER_TOOLS = [
  {
    name: 'list_triggers',
    annotations: READ,
    ...schema(
      'Lists schedule and event triggers. Optional source is schedule or event. Each row has other_actions: true when an action is not todo, task, or notify. That action is not returned. At most 5 runnable actions are returned on a row. actions_total counts the runnable actions accepted before that cap. actions_truncated is true when some were left out. Webhook triggers are not listed. Secrets are not returned. A row with other_actions true cannot be run. Does not count against the host spawn window.',
      { source: { type: 'string', pattern: TRIGGER_SOURCE.source } },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.listTriggers(args);
    },
  },
  {
    name: 'create_trigger',
    annotations: WRITE,
    ...schema(
      'Creates a schedule or event trigger, stored switched off (needs_activation). One to five actions: todo, task, or notify. A task action names `_main` or `<project>.<role>`. Script, webhook, and workflow actions are refused. secret, slug, filter, and enabled are not parameters. Schedule config is { cron, tz? }. Event config is { event } and event is one of mission_complete, task_done, task_blocked, agent_message, notification, todo_done, todo_resolved. Does not count against the window.',
      {
        source: { type: 'string', pattern: TRIGGER_SOURCE.source },
        name: { type: 'string', minLength: 1, maxLength: 120 },
        config: {
          type: 'object',
          description: 'Schedule: cron and optional tz. Event: event only.',
        },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          description: 'todo { type, text, notes?, project?, urgency? }, task { type, agent, prompt, title?, task_type?, project?, priority? }, or notify { type, title, body?, level?, urgent? }.',
        },
      },
      ['source', 'name', 'config', 'actions'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.createTrigger(args);
    },
  },
  {
    name: 'test_trigger',
    annotations: WRITE,
    ...schema(
      'Dry-runs a trigger. execute true runs it even when the trigger is switched off. The host reads the trigger list first and refuses unless the source is schedule or event and every action is todo, task, or notify. A missing id is missing. That run counts as one call against the host spawn window, however many task actions it has. A dry run does not read the list and does not count against the window. Optional payload is a JSON object of at most 64 KiB. Optional headers are at most 20 short strings. The ids proposals and hooks are not trigger ids.',
      {
        trigger_id: triggerId,
        payload: { type: 'object', description: 'JSON object. No array.' },
        headers: { type: 'object', description: 'Header name to a short string. At most 20.' },
        execute: { type: 'boolean' },
      },
      ['trigger_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.testTrigger(args);
    },
  },
];
