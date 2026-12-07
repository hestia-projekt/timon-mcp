/**
 * Durable memory rules. Mounted with the other host tools. `lib/` does not
 * list them. File routes, audit, backfill, and synthesis are not exposed.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { AGENT_PATH, AGENT_READ_MAX, EVENT_ID, PROJECT_NAME } from './names.js';
import { MEMORY_KIND, MEMORY_SCOPE, MEMORY_TIER, ROLE_ID, SEARCH_Q } from './pilot-guard.js';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const DESTROY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const readAgent = { type: 'string', maxLength: AGENT_READ_MAX, pattern: AGENT_PATH.source };
const ruleId = { type: 'string', pattern: EVENT_ID.source };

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

export const MEMORY_TOOLS = [
  {
    name: 'search_memory',
    annotations: READ,
    ...schema(
      'Searches durable memory. q is required. Hits keep scope, id, kind, and a short text. An absolute path is not returned. At most 100 hits are returned. total counts the hits accepted before that cap. truncated is true when some were left out. count is the daemon count when it sent one, otherwise the raw hit length, not total. Does not count against the host spawn window.',
      { q: { type: 'string', minLength: 1, maxLength: 500, pattern: SEARCH_Q.source } },
      ['q'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.searchMemory(args);
    },
  },
  {
    name: 'list_memory_rules',
    annotations: READ,
    ...schema(
      'Lists memory rules. Optional scope (agent, project, role, global), project, and agent. At most 200 rules are returned. total counts the rules accepted before that cap. truncated is true when some were left out. Does not count against the window.',
      {
        scope: { type: 'string', pattern: MEMORY_SCOPE.source },
        project: { type: 'string', pattern: PROJECT_NAME.source },
        agent: readAgent,
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.listRules(args);
    },
  },
  {
    name: 'add_memory_rule',
    annotations: IDEMPOTENT_WRITE,
    ...schema(
      'Adds one memory rule. scope, kind, and text are required. scope agent needs agent, project needs project, role needs role. A selector for another scope is refused. Optional tier is normal or core. Tier core is copied into every agent prompt on that scope, and scope global with tier core reaches every agent. source is not a parameter. Does not count against the window.',
      {
        scope: { type: 'string', pattern: MEMORY_SCOPE.source },
        kind: { type: 'string', pattern: MEMORY_KIND.source },
        text: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS },
        tier: { type: 'string', pattern: MEMORY_TIER.source },
        project: { type: 'string', pattern: PROJECT_NAME.source },
        agent: readAgent,
        role: { type: 'string', pattern: ROLE_ID.source },
      },
      ['scope', 'kind', 'text'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.addRule(args);
    },
  },
  {
    name: 'remove_memory_rule',
    annotations: DESTROY,
    ...schema(
      'Deletes one memory rule by id. The id is a positive integer. Does not count against the window.',
      { rule_id: ruleId },
      ['rule_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.removeRule(args.rule_id);
    },
  },
];
