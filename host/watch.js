/**
 * Snapshot source for the standalone host.
 * List rows are already projections. A detail read is used only to notice a
 * pull request or a blocked reason, and the comment itself is not kept.
 * The task board and the mission list are each read once per pass, then
 * filtered to the watched projects. Rows already seen as finished by every
 * covering watch are omitted before the per-project cap. While a watch is
 * still recording the board, that cap is not applied. A body past the task
 * list ceiling logs `watch board too_large` and leaves the watch unrecorded.
 * Project rows keep a slug and a workspace token. Paths are not copied.
 */
import { PROJECT_PATTERN } from '../lib/constants.js';

const PROJECT = new RegExp(PROJECT_PATTERN);
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIST_LIMIT = 100;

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
    const projects = new Set(cleanProjects(hint.projects));
    const omit = new Set(
      (Array.isArray(hint.omitTasks) ? hint.omitTasks : []).filter((id) => typeof id === 'string' && id),
    );
    if (hint.tasks) {
      if (projects.size > 0) {
        try {
          const board = await ctx.kanban.listBoard();
          appendUnique(out.tasks, takeProjects(board, projects, omit, hint.drain === true));
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'too_large') {
            warnWatch(ctx, 'watch board too_large');
            out.truncated = true;
          } else {
            throw err;
          }
        }
      }
      await appendMissing(out.tasks, hint.taskIds, (id) => ctx.kanban.read(id));
    }
    if (hint.missions) {
      if (projects.size > 0) {
        const rows = await ctx.missions.listAll({ limit: LIST_LIMIT });
        appendUnique(out.missions, takeProjects(rows, projects, new Set(), hint.drain === true));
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
 * Rows of the watched projects. Finished ids are dropped before the cap.
 * Recording the existing board keeps every matching row.
 * @param {unknown} rows
 * @param {Set<string>} projects
 * @param {Set<string>} omit
 * @param {boolean} drain
 * @returns {unknown[]}
 */
function takeProjects(rows, projects, omit, drain) {
  if (!Array.isArray(rows)) return [];
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {unknown[]} */
  const kept = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const project = rowProject(/** @type {{ project?: unknown, agent_name?: unknown }} */ (row));
    if (!project || !projects.has(project)) continue;
    const id = /** @type {{ id?: unknown }} */ (row).id;
    if (typeof id === 'string' && omit.has(id)) continue;
    if (!drain) {
      const count = counts.get(project) || 0;
      if (count >= LIST_LIMIT) continue;
      counts.set(project, count + 1);
    }
    kept.push(row);
  }
  return kept;
}

/**
 * @param {{ project?: unknown, agent_name?: unknown }} row
 * @returns {string | null}
 */
function rowProject(row) {
  if (typeof row.project === 'string' && PROJECT.test(row.project)) return row.project;
  if (typeof row.agent_name !== 'string') return null;
  const dot = row.agent_name.indexOf('.');
  if (dot <= 0) return null;
  const slug = row.agent_name.slice(0, dot);
  return PROJECT.test(slug) ? slug : null;
}

/**
 * @param {object} ctx
 * @param {string} message
 */
function warnWatch(ctx, message) {
  if (ctx.log && typeof ctx.log.warn === 'function') ctx.log.warn(message);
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
