/**
 * `list_pending` for the standalone host. Mounted with the other host tools
 * on `POST /mcp`. `lib/` does not list it, and the manifest does not gain
 * `questions:read` or `events:subscribe`: this host does not call
 * `ctx.questions` or `ctx.events.on`.
 *
 * The tool does not answer a card. Answering is `answer_question` and
 * `resolve_approval`.
 */
import { READ_ONLY_ANNOTATIONS } from '../lib/mcp/tools.js';
import { MISSION_ID } from './names.js';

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

export const PENDING_TOOLS = [
  {
    name: 'list_pending',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists questions, kanban plans, and tool approvals still waiting. Does not answer them: use `answer_question` for a question or a plan, and `resolve_approval` for a tool approval. Use `list_decisions` for cards already answered. A question returns its text and options. A plan returns its title and parts. An approval returns the tool name and command. command is a preview of the non-empty input command string, or, when that string is absent, of a tool name that is one backtick segment covering the whole name, in which case tool_name is shell. The preview is cut to 160 characters, with a bearer token and a hex run of 32 or more characters redacted. command is null when neither source is present. No other input field is returned. The daemon fields shell_command, script_previews, tool_use_id, scopes, choices, and onPaste are not returned. Optional mission_id and limit (1 to 100, 50 when omitted) are applied after the read. No query is sent. The read stops at 1 MiB. This tool does not count against the host spawn window.',
      {
        mission_id: { type: 'string', minLength: 1, maxLength: 200, pattern: MISSION_ID.source },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const cards = await ctx.pending.list(args);
      return { cards };
    },
  },
];
