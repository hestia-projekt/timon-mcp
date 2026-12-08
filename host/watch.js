/**
 * Snapshot source for the standalone host.
 * List rows are already projections. A detail read is used only to notice a
 * pull request or a blocked reason, and the comment itself is not kept.
 * The task board is read once per pass, then filtered to the watched
 * projects. Finished ids in `omitTasks` are left out only while the row is
 * still `DONE` or `FAILED`. Every other matching
 * task row is kept: the board is already in memory, so there is no
 * per-project cap. A body past the task list ceiling logs `watch board
 * too_large` and leaves the watch unrecorded.
 * Ids missing from those lists, and one mission page per project, are
 * read four at a time inside one shared pass budget. A pass stops at
 * that budget and does not wait for a read that is still running. The
 * next pass continues further down the list. A late or failed read adds
 * no row, so it cannot become an event. The page token is kept only when
 * the daemon says `has_more`. A project that was not read, or whose page
 * still has more, stays open. A read that begins with no token is a page 1
 * (`missionStarted`). A page that does not ask for another is the end of
 * that chain (`missionClosed`). A token already stored is not a start, so
 * a watch added on the last page does not treat that page as its baseline.
 * A workflow run is read from that workflow's run list.
 * Project rows keep a slug and a workspace token. Paths are not copied.
 */
import { PROJECT_PATTERN } from '../lib/constants.js';

const PROJECT = new RegExp(PROJECT_PATTERN);
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIST_LIMIT = 100;
const DIRECT_READS = 4;
const DIRECT_BUDGET_MS = 15_000;
/** Direct ids started on one pass. The time budget still stops the pass earlier. */
export const DIRECT_PASS_CAP = 100;

/**
 * @param {object} ctx
 * @param {{ request: Function }} client
 */
export function bindWatchSource(ctx, client) {
  const directCursor = { task: 0, mission: 0 };
  /** @type {Map<string, string>} */
  const missionCursor = new Map();
  const missionRing = { at: 0 };
  /**
   * @param {{ tasks?: boolean, missions?: boolean, projects?: string[], omitTasks?: string[], taskIds?: string[], missionIds?: string[] }} hint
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
          appendUnique(out.tasks, takeProjects(board, projects, omit));
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'too_large') {
            warnWatch(ctx, 'watch board too_large');
            out.truncated = true;
          } else {
            throw err;
          }
        }
      }
    }
    const deadline = directNow(ctx) + directBudgetMs(ctx);
    if (hint.tasks) {
      await appendMissing(out.tasks, hint.taskIds, (id) => ctx.kanban.read(id), directCursor, 'task', ctx, deadline);
    }
    if (hint.missions) {
      const pages = await readMissionPages(ctx, [...projects], missionCursor, missionRing, deadline);
      appendUnique(out.missions, pages.rows);
      out.missionOpen = pages.open;
      out.missionStarted = pages.started;
      out.missionClosed = pages.ended;
      await appendMissing(out.missions, hint.missionIds, (id) => ctx.missions.detail(id), directCursor, 'mission', ctx, deadline);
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
   * @param {string} workflowId
   */
  ctx.watchWorkflow = function watchWorkflow(id, workflowId) {
    return ctx.automation.findWorkflowRun(workflowId, id);
  };

  ctx.watchCards = function watchCards() {
    if (ctx.pending && typeof ctx.pending.listOpen === 'function') return ctx.pending.listOpen();
    return ctx.pending.list();
  };

  ctx.watchMissionPending = function watchMissionPending(project) {
    return typeof project === 'string' && missionCursor.has(project);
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
 * Rows of the watched projects, except finished ids in omit.
 * @param {unknown} rows
 * @param {Set<string>} projects
 * @param {Set<string>} omit
 * @returns {unknown[]}
 */
function takeProjects(rows, projects, omit) {
  if (!Array.isArray(rows)) return [];
  /** @type {unknown[]} */
  const kept = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const project = rowProject(/** @type {{ project?: unknown, agent_name?: unknown }} */ (row));
    if (!project || !projects.has(project)) continue;
    const id = /** @type {{ id?: unknown }} */ (row).id;
    const status = /** @type {{ status?: unknown }} */ (row).status;
    if (typeof id === 'string' && omit.has(id) && (status === 'DONE' || status === 'FAILED')) continue;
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
 * @param {object} ctx
 * @returns {number}
 */
function directBudgetMs(ctx) {
  const value = Number(ctx.watchDirectBudgetMs);
  if (Number.isFinite(value) && value > 0 && value <= 60_000) return value;
  return DIRECT_BUDGET_MS;
}

/**
 * @param {object} ctx
 * @returns {number}
 */
function directNow(ctx) {
  if (typeof ctx.watchDirectNow === 'function') return Number(ctx.watchDirectNow());
  return Date.now();
}

/**
 * @param {object} ctx
 * @param {number} ms
 * @returns {{ promise: Promise<void>, cancel: () => void }}
 */
function pause(ctx, ms) {
  if (typeof ctx.watchDirectSleep === 'function') {
    return { promise: Promise.resolve(ctx.watchDirectSleep(ms)), cancel() {} };
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return {
    promise,
    cancel() { clearTimeout(timer); },
  };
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
 * One mission page. `before` is sent only when a previous page said so.
 * A daemon that does not report `has_more` is treated as a complete page.
 * @param {object} ctx
 * @param {string} project
 * @param {string | undefined} before
 * @returns {Promise<{ rows: unknown[], has_more: boolean, next_before: string }>}
 */
async function readMissionPage(ctx, project, before) {
  if (typeof ctx.missions.listPage !== 'function') {
    const rows = await ctx.missions.listAll({ project, limit: LIST_LIMIT });
    return { rows: Array.isArray(rows) ? rows : [], has_more: false, next_before: '' };
  }
  /** @type {{ project: string, limit: number, before?: string }} */
  const opts = { project, limit: LIST_LIMIT };
  if (typeof before === 'string' && before) opts.before = before;
  const page = await ctx.missions.listPage(opts);
  const rows = page && Array.isArray(page.rows) ? page.rows : [];
  const next = page && typeof page.next_before === 'string' ? page.next_before : '';
  const hasMore = Boolean(page && page.has_more && next);
  return { rows, has_more: hasMore, next_before: hasMore ? next : '' };
}

/**
 * One page per project, four at a time, on the pass budget. A page still
 * running at the deadline is dropped. The ring resumes at the first
 * project this pass did not finish, unless that head produced nothing,
 * in which case it moves past the projects this pass started. A project
 * that was not read, or whose page has more, stays open.
 * @param {object} ctx
 * @param {string[]} slugs
 * @param {Map<string, string>} pageCursor
 * @param {{ at: number }} ring
 * @param {number} deadline
 * @returns {Promise<{ rows: unknown[], open: string[], started: string[], ended: string[] }>}
 */
async function readMissionPages(ctx, slugs, pageCursor, ring, deadline) {
  /** @type {unknown[]} */
  const rows = [];
  /** @type {string[]} */
  const open = [];
  /** @type {string[]} */
  const started = [];
  /** @type {string[]} */
  const ended = [];
  const count = slugs.length;
  if (count === 0) return { rows, open, started, ended };
  const wanted = new Set(slugs);
  const start = mod(Number(ring.at) || 0, count);
  const ordered = slugs.slice(start).concat(slugs.slice(0, start));
  /** @type {Set<string>} */
  const done = new Set();
  let closed = false;
  let next = 0;
  let launched = 0;
  /** @type {Set<Promise<void>>} */
  const inflight = new Set();

  const launch = () => {
    while (inflight.size < DIRECT_READS && next < count && directNow(ctx) < deadline) {
      const project = ordered[next];
      next += 1;
      launched += 1;
      const before = pageCursor.get(project);
      const job = Promise.resolve(readMissionPage(ctx, project, before)).then(
        (page) => {
          if (closed || directNow(ctx) > deadline) return;
          appendUnique(rows, takeProjects(page.rows, wanted, new Set()));
          done.add(project);
          if (!before) started.push(project);
          if (page.has_more && page.next_before) pageCursor.set(project, page.next_before);
          else {
            pageCursor.delete(project);
            ended.push(project);
          }
        },
        () => {},
      ).finally(() => {
        inflight.delete(job);
      });
      inflight.add(job);
    }
  };

  launch();
  while (directNow(ctx) < deadline && (inflight.size > 0 || next < count)) {
    if (inflight.size === 0) {
      launch();
      if (inflight.size === 0) break;
    }
    const remaining = deadline - directNow(ctx);
    if (remaining <= 0) break;
    const waiter = pause(ctx, remaining);
    const pendingJobs = inflight.size > 0 ? Promise.race(inflight) : waiter.promise;
    await Promise.race([pendingJobs, waiter.promise]);
    waiter.cancel();
    launch();
  }
  closed = true;

  let unreadAt = 0;
  while (unreadAt < count && done.has(ordered[unreadAt])) unreadAt += 1;
  if (unreadAt === 0 && launched > 0) ring.at = mod(start + launched, count);
  else ring.at = mod(start + unreadAt, count);
  for (const project of slugs) {
    if (!done.has(project) || pageCursor.has(project)) open.push(project);
  }
  return { rows, open, started, ended };
}

/**
 * Reads a directly watched id that the list left out.
 * Four reads run at a time, and the pass stops at its budget instead of
 * waiting for a slow one. The cursor moves past what this pass finished,
 * or past a head that produced nothing, so the next pass is not stuck on
 * the same ids. A row is added only when the read finished in time.
 * @param {unknown[]} rows
 * @param {unknown} ids
 * @param {(id: string) => Promise<unknown>} read
 * @param {{ task: number, mission: number }} cursor
 * @param {'task' | 'mission'} key
 * @param {object} ctx
 * @param {number} deadline
 */
async function appendMissing(rows, ids, read, cursor, key, ctx, deadline) {
  if (!Array.isArray(ids)) return;
  const have = new Set(rows.map((row) => row && /** @type {{ id?: unknown }} */ (row).id));
  /** @type {string[]} */
  const pending = [];
  const seenId = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id || have.has(id) || seenId.has(id)) continue;
    seenId.add(id);
    pending.push(id);
  }
  const count = pending.length;
  if (count === 0) return;
  const start = mod(Number(cursor[key]) || 0, count);
  const ordered = pending.slice(start).concat(pending.slice(0, start));
  /** @type {Set<string>} */
  const done = new Set();
  let closed = false;
  let next = 0;
  let started = 0;
  /** @type {Set<Promise<void>>} */
  const inflight = new Set();

  const launch = () => {
    while (inflight.size < DIRECT_READS && next < count && started < DIRECT_PASS_CAP && directNow(ctx) < deadline) {
      const id = ordered[next];
      next += 1;
      started += 1;
      const job = Promise.resolve(read(id)).then(
        (row) => {
          if (closed || directNow(ctx) > deadline) return;
          if (row && typeof row === 'object') {
            rows.push(row);
            have.add(id);
            done.add(id);
          }
        },
        () => {},
      ).finally(() => {
        inflight.delete(job);
      });
      inflight.add(job);
    }
  };

  launch();
  while (directNow(ctx) < deadline && (inflight.size > 0 || next < count)) {
    if (inflight.size === 0) {
      launch();
      if (inflight.size === 0) break;
    }
    const remaining = deadline - directNow(ctx);
    if (remaining <= 0) break;
    const waiter = pause(ctx, remaining);
    const pendingJobs = inflight.size > 0 ? Promise.race(inflight) : waiter.promise;
    await Promise.race([pendingJobs, waiter.promise]);
    waiter.cancel();
    launch();
  }
  closed = true;

  let unreadAt = 0;
  while (unreadAt < count && done.has(ordered[unreadAt])) unreadAt += 1;
  if (unreadAt === 0 && started > 0) cursor[key] = mod(start + started, count);
  else cursor[key] = mod(start + unreadAt, count);
}
