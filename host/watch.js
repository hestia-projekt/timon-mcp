/**
 * Snapshot source for the standalone host.
 * List rows are already projections. A detail read is used only to notice a
 * pull request or a blocked reason, and the comment itself is not kept.
 * Project rows keep a slug and a workspace token. Paths are not copied.
 */
import { PROJECT_PATTERN } from '../lib/constants.js';

const PROJECT = new RegExp(PROJECT_PATTERN);
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * @param {object} ctx
 * @param {{ request: Function }} client
 */
export function bindWatchSource(ctx, client) {
  /**
   * @param {{ tasks?: boolean, missions?: boolean }} hint
   */
  ctx.watchSource = async function watchSource(hint) {
    /** @type {{ tasks: unknown[], missions: unknown[] }} */
    const out = { tasks: [], missions: [] };
    if (hint.tasks) {
      out.tasks = await ctx.kanban.listAll({ limit: 100 });
      await appendMissing(out.tasks, hint.taskIds, (id) => ctx.kanban.read(id));
    }
    if (hint.missions) {
      out.missions = await ctx.missions.listAll({ limit: 100 });
      await appendMissing(out.missions, hint.missionIds, (id) => ctx.missions.detail(id));
    }
    return out;
  };

  /**
   * @param {string} kind
   * @param {string} id
   */
  ctx.watchEnrich = async function watchEnrich(kind, id) {
    if (kind !== 'task') return null;
    const row = await ctx.kanban.read(id);
    if (!row || typeof row !== 'object') return null;
    return {
      done_comment: typeof row.done_comment === 'string' ? row.done_comment : '',
      blocked_reason: typeof row.blocked_reason === 'string' ? row.blocked_reason : null,
    };
  };

  /**
   * @param {string} id
   */
  ctx.watchWorkflow = function watchWorkflow(id) {
    return ctx.automation.readWorkflowRun(id);
  };

  ctx.watchProjects = async function watchProjects() {
    const result = await client.request('GET', '/api/projects');
    if (!result || result.status !== 200 || !result.json || !Array.isArray(result.json.projects)) {
      throw new Error('watch projects failed');
    }
    /** @type {{ slug: string, workspace: string }[]} */
    const rows = [];
    for (const row of result.json.projects) {
      if (!row || typeof row !== 'object') continue;
      if (typeof row.slug !== 'string' || !PROJECT.test(row.slug)) continue;
      if (typeof row.workspace !== 'string' || !WORKSPACE.test(row.workspace)) continue;
      rows.push({ slug: row.slug, workspace: row.workspace });
    }
    return rows;
  };
}

/**
 * Reads a directly watched id that the capped list left out.
 * One failure does not drop the rows already collected.
 * @param {unknown[]} rows
 * @param {unknown} ids
 * @param {(id: string) => Promise<unknown>} read
 */
async function appendMissing(rows, ids, read) {
  if (!Array.isArray(ids)) return;
  const have = new Set(rows.map((row) => row && /** @type {{ id?: unknown }} */ (row).id));
  for (const id of ids) {
    if (typeof id !== 'string' || have.has(id)) continue;
    try {
      const row = await read(id);
      if (row && typeof row === 'object') {
        rows.push(row);
        have.add(id);
      }
    } catch {
      /* the next pass tries this id again */
    }
  }
}
