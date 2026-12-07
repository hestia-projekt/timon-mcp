/**
 * Snapshot source for the standalone host.
 * List rows are already projections. A detail read is used only to notice a
 * pull request or a blocked reason, and the comment itself is not kept.
 * A followed project is listed with `listAll({ project, limit })`: the project
 * filter runs before the cap. Rows already seen as finished are omitted before
 * that cap. A workspace uses the same read on each of its projects.
 * Project rows keep a slug and a workspace token. Paths are not copied.
 */
import { PROJECT_PATTERN } from '../lib/constants.js';

const PROJECT = new RegExp(PROJECT_PATTERN);
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIST_LIMIT = 100;
/** Pages of a project list while a watch is still recording the existing board. */
const DRAIN_PAGES = 10;

/**
 * @param {object} ctx
 * @param {{ request: Function }} client
 */
export function bindWatchSource(ctx, client) {
  /**
   * @param {{ tasks?: boolean, missions?: boolean, projects?: string[], omitTasks?: string[], drain?: boolean, taskIds?: string[], missionIds?: string[] }} hint
   */
  ctx.watchSource = async function watchSource(hint) {
    /** @type {{ tasks: unknown[], missions: unknown[], truncated: boolean }} */
    const out = { tasks: [], missions: [], truncated: false };
    const projects = cleanProjects(hint.projects);
    if (hint.tasks) {
      if (projects.length > 0) {
        const omit = Array.isArray(hint.omitTasks) ? hint.omitTasks : [];
        for (const project of projects) {
          const page = await listProject(ctx, project, omit, hint.drain === true);
          appendUnique(out.tasks, page.rows);
          if (page.truncated) out.truncated = true;
        }
      }
      await appendMissing(out.tasks, hint.taskIds, (id) => ctx.kanban.read(id));
    }
    if (hint.missions) {
      if (projects.length > 0) {
        for (const project of projects) {
          const rows = await ctx.missions.listAll({ project, limit: LIST_LIMIT });
          appendUnique(out.missions, rows);
        }
      }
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
 * One project, filtered before the cap. While draining, later pages skip the
 * rows already collected so a long finished board is recorded without alerting.
 * @param {object} ctx
 * @param {string} project
 * @param {string[]} omit
 * @param {boolean} drain
 * @returns {Promise<{ rows: unknown[], truncated: boolean }>}
 */
async function listProject(ctx, project, omit, drain) {
  /** @type {unknown[]} */
  const rows = [];
  /** @type {string[]} */
  const skip = omit.filter((id) => typeof id === 'string' && id);
  let truncated = false;
  const pages = drain ? DRAIN_PAGES : 1;
  for (let page = 0; page < pages; page += 1) {
    const batch = await ctx.kanban.listAll({ project, limit: LIST_LIMIT, omit: skip });
    if (!Array.isArray(batch) || batch.length === 0) break;
    appendUnique(rows, batch);
    if (batch.length < LIST_LIMIT) break;
    if (!drain || page === pages - 1) {
      truncated = drain && page === pages - 1;
      break;
    }
    for (const row of batch) {
      const id = row && typeof row === 'object' ? /** @type {{ id?: unknown }} */ (row).id : '';
      if (typeof id === 'string' && id && !skip.includes(id)) skip.push(id);
    }
  }
  return { rows, truncated };
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function cleanProjects(value) {
  if (!Array.isArray(value)) return [];
  /** @type {string[]} */
  const slugs = [];
  for (const slug of value) {
    if (typeof slug !== 'string' || !PROJECT.test(slug) || slugs.includes(slug)) continue;
    slugs.push(slug);
  }
  return slugs;
}

/**
 * @param {unknown[]} into
 * @param {unknown} rows
 */
function appendUnique(into, rows) {
  if (!Array.isArray(rows)) return;
  const have = new Set(into.map((row) => row && /** @type {{ id?: unknown }} */ (row).id));
  for (const row of rows) {
    const id = row && typeof row === 'object' ? /** @type {{ id?: unknown }} */ (row).id : undefined;
    if (!row || have.has(id)) continue;
    into.push(row);
    have.add(id);
  }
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
