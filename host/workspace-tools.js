/**
 * Workspace list. Creating or editing a workspace is configuration and is
 * not exposed.
 */

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

export const WORKSPACE_TOOLS = [
  {
    name: 'list_workspaces',
    annotations: READ,
    description: 'Lists workspaces: slug, name, color, lead agent, and project slugs. No absolute path. At most 100 project slugs are returned on a workspace. projects_total counts the slugs accepted before that cap. projects_truncated is true when some were left out. Does not create or edit a workspace. Does not count against the host spawn window.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    /**
     * @param {object} ctx
     */
    run(ctx) {
      return ctx.pilot.listWorkspaces();
    },
  },
];
