/**
 * Doctrine views for the standalone host. Mounted with the other host tools
 * on `POST /mcp`. `lib/` does not list them.
 *
 * Inside the daemon the plugin identity only sees the missions and tasks it
 * created. It has no pending-card facade, no project workspace, and it does
 * not call GitHub. These three tools are therefore absent there.
 */
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
// Same names `safeWorkspace` keeps: Unicode stays, a path does not.
const workspace = { type: 'string', minLength: 1, maxLength: 80, pattern: '^(?!/)(?!.*\\.\\.)[^\\u0000-\\u001f\\u007f\\\\]{1,80}$' };
const projet = { type: 'string', minLength: 1, maxLength: 40, pattern: '^[a-z0-9][a-z0-9-]{0,39}$' };
const depuis = { type: 'string', minLength: 2, maxLength: 10, pattern: '^(?:[1-9][0-9]{0,3}[mhd]|[0-9]{4}-[0-9]{2}-[0-9]{2})$' };
const format = { type: 'string', enum: ['text', 'json'] };

/**
 * @param {string} description
 * @param {Record<string, object>} properties
 */
function schema(description, properties) {
  return {
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
    },
  };
}

export const VIEW_TOOLS = [
  {
    name: 'realise',
    annotations: READ,
    ...schema(
      'Ex post of delivered work, workspace then project. Done tasks and merged pull requests in the window, with the date and the short SHA. Ends reached or abandoned, and the gap when both the goal and a short finding are known. `depuis` is a duration such as 7d, 24h, or 90m, or a UTC date YYYY-MM-DD. Omitted means the last 7 days. `workspace` matches the slug or the name. `projet` is the Timon project slug. A task with no project is listed under (sans projet) when no filter is set. `format` json adds the tree next to the text. One line per element. GitHub is cached for five minutes. If GitHub or one daemon list cannot be read, the text says so and the rest is kept. Does not take a spawn slot. Absent inside the daemon: use the host. See `en_cours` for what is moving and `plan` for what is not done yet.',
      { workspace, projet, depuis, format },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.views.realise(args);
    },
  },
  {
    name: 'en_cours',
    annotations: READ,
    ...schema(
      'Work in progress, as a tree: workspace, project, lot, session. A lot line names the agent, the pull request (brouillon or prête), CI, and the Codex verdict from chatgpt-codex-connector[bot]. A session line names a short id, the turn, steps done out of the step list, the current step, the last action, and how long ago. Anything waiting on the operator (a BLOCKED task, a question, or an approval) is marked and listed first. Finished tasks and finished missions are left out. `workspace` matches the slug or the name. `projet` is the Timon project slug. `format` json adds the tree next to the text. One line per element. GitHub is cached for five minutes. If a source cannot be read, the text says so and the rest is kept. Does not take a spawn slot. Absent inside the daemon: use the host. See `realise` for what landed and `plan` for what is not done yet.',
      { workspace, projet, format },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.views.enCours(args);
    },
  },
  {
    name: 'plan',
    annotations: READ,
    ...schema(
      'Unreached ends, ranked by the workspace preference scale, then by kanban priority (a smaller number comes first). Per project: lots still to do, in that order. Rare resources named on the scale, or non précisées. Permanent projects keep the level to hold. Ephemeral projects keep fini quand when the fiche gives it, otherwise fiche à écrire. What waits on the operator is marked and listed first. `workspace` matches the slug or the name. `projet` is the Timon project slug. `format` json adds the tree next to the text. One line per element. A task with no project is listed under (sans projet) when no filter is set. Does not take a spawn slot. Absent inside the daemon: use the host. See `realise` for what landed and `en_cours` for what is moving.',
      { workspace, projet, format },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.views.plan(args);
    },
  },
];
