/**
 * Loads the three doctrine views from the daemon, the fiches, and GitHub.
 * One failed source adds a line and does not drop the view. Paths, prompts,
 * and tokens are not copied into the text.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PROJECT_NAME, isMissionId, shownAgent } from './names.js';
import { projectListedCard } from './permissions.js';
import { createViewGithub } from './view-github.js';
import {
  buildEnCours,
  buildPlan,
  buildRealise,
  parseDepuis,
  parseFiche,
  replayTodos,
  viewResult,
  withTaskProjects,
} from '../lib/mcp/views.js';

export const FICHE_MAX = 200_000;
const FICHES_ENV = 'TIMON_MCP_FICHES_DIR';
export const SESSION_MAX = 8;
/** Detail reads of todo_write, newest first, before the walk stops. */
export const TODO_READ_MAX = 24;
/** One page of tool spans. A full page without `total` may hide older writes. */
export const SPAN_PAGE_LIMIT = 100;
const SPAN_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const TASK_STATUSES = ['DONE', 'IN_PROGRESS', 'PENDING', 'BLOCKED'];

/**
 * @param {object} options
 * @param {{ request: Function }} options.client
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {() => number} [options.now]
 * @param {Function} [options.github]
 */
export function createViews(options) {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const client = options.client;
  const github = options.github ?? createViewGithub(now);

  return {
    /**
     * @param {Record<string, unknown>} args
     */
    async realise(args) {
      const window = parseDepuis(args.depuis, now());
      const loaded = await load(client, env);
      const scope = resolveScope(args, loaded.workspaces);
      await attachGithub(github, loaded, scope);
      return viewResult(buildRealise(viewInput(loaded, scope, window, now())), args.format);
    },
    /**
     * @param {Record<string, unknown>} args
     */
    async enCours(args) {
      const loaded = await load(client, env);
      const scope = resolveScope(args, loaded.workspaces);
      await attachGithub(github, loaded, scope);
      await enrichSessions(client, loaded, scope);
      return viewResult(buildEnCours(viewInput(loaded, scope, undefined, now())), args.format);
    },
    /**
     * @param {Record<string, unknown>} args
     */
    async plan(args) {
      const loaded = await load(client, env);
      const scope = resolveScope(args, loaded.workspaces);
      return viewResult(buildPlan(viewInput(loaded, scope, undefined, now())), args.format);
    },
  };
}

/**
 * @param {{ request: Function }} client
 * @param {NodeJS.ProcessEnv} env
 */
async function load(client, env) {
  const [tasks, projects, workspaces, missions, cards] = await Promise.all([
    listTasks(client),
    listProjects(client),
    listWorkspaces(client),
    listRunning(client),
    listCards(client),
  ]);
  /** @type {string[]} */
  const unread = [...tasks.unread];
  if (!projects.ok) unread.push('projets illisibles');
  if (!workspaces.ok) unread.push('workspaces illisibles');
  if (!missions.ok) unread.push('missions illisibles');
  else if (missions.partial === true) unread.push('missions partielles');
  if (!cards.ok) unread.push('cartes en attente illisibles');
  const fiches = loadFiches(env);
  if (!fiches.ok) unread.push('fiches illisibles');
  const catalog = projects.rows.map(({ slug, name, workspace }) => ({ slug, name, workspace }));
  return {
    unread,
    tasks: tasks.rows,
    sources: projects.rows,
    // Same buckets the views render, including a slug the catalog omitted.
    projects: withTaskProjects({ projects: catalog, tasks: tasks.rows }),
    workspaces: workspaces.rows,
    missions: missions.rows,
    cards: cards.rows,
    fiches: fiches.rows,
    fichesUnreadable: fiches.ok === false && fiches.failed.length === 0,
    ficheFailures: fiches.failed,
    openPulls: [],
    mergedPulls: [],
    github: 'ok',
  };
}

/**
 * GitHub is read after the scope, and only for repositories an in-scope project uses.
 * Every project is still named on its origin, so a shared repository keeps every slug.
 * @param {Function} github
 * @param {object} loaded
 * @param {{ slug: string | null, miss: boolean, projet: string | null }} scope
 */
async function attachGithub(github, loaded, scope) {
  const fetchSlugs = sourcesInScope(loaded, scope).map((project) => project.slug);
  if (scope.miss || fetchSlugs.length === 0) {
    // No origin was resolved. Leaving github at ok would print "PR absente".
    if (loaded.unread.includes('projets illisibles')) loaded.github = 'inconnu';
    return;
  }
  const branches = commentBranches(loaded.tasks.filter((task) => taskVisible(task, loaded, scope)));
  try {
    const snap = await github(
      loaded.sources.map((project) => ({ slug: project.slug, cwd: project.cwd })),
      { branches, fetchSlugs },
    );
    loaded.openPulls = Array.isArray(snap.open) ? snap.open : [];
    loaded.mergedPulls = Array.isArray(snap.merged) ? snap.merged : [];
    loaded.github = snap.state === 'indisponible' || snap.state === 'partiel' ? snap.state : 'ok';
  } catch {
    loaded.github = 'indisponible';
  }
}

/**
 * Heads whose Codex comments are worth reading.
 * `matchPull` accepts the stored branch and `timon/task/<id>`.
 * @param {object[]} tasks
 */
function commentBranches(tasks) {
  /** @type {string[]} */
  const branches = [];
  const seen = new Set();
  for (const task of tasks) {
    /** @type {string[]} */
    const names = [];
    if (typeof task.branch === 'string' && task.branch !== '') names.push(task.branch);
    if (typeof task.id === 'string' && task.id !== '') names.push(`timon/task/${task.id}`);
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      branches.push(name);
    }
  }
  return branches;
}

/**
 * @param {object} loaded
 * @param {{ slug: string | null, miss: boolean, projet: string | null }} scope
 */
function sourcesInScope(loaded, scope) {
  if (scope.miss) return [];
  return loaded.sources.filter((project) => {
    if (scope.projet && project.slug !== scope.projet) return false;
    if (!scope.slug) return true;
    return projectInWorkspace(project, scope.slug, loaded.workspaces);
  });
}

/**
 * Membership uses the project list the views render. That list includes a
 * fallback bucket when the catalog omits a slug a task still names.
 * `loaded.sources` stays the catalog: only those rows have a checkout.
 * @param {object} task
 * @param {object} loaded
 * @param {{ slug: string | null, miss: boolean, projet: string | null }} scope
 */
function taskVisible(task, loaded, scope) {
  if (scope.miss) return false;
  if (!task.project) return !scope.slug && !scope.projet;
  if (scope.projet && task.project !== scope.projet) return false;
  if (!scope.slug) return true;
  const project = (loaded.projects || []).find((item) => item.slug === task.project);
  if (!project) return false;
  return projectInWorkspace(project, scope.slug, loaded.workspaces);
}

/**
 * @param {{ slug: string, workspace?: string }} project
 * @param {string} workspaceSlug
 * @param {{ slug: string, name?: string, projects?: string[] }[]} workspaces
 */
function projectInWorkspace(project, workspaceSlug, workspaces) {
  const workspace = workspaces.find((item) => item.slug === workspaceSlug);
  if (!workspace) return false;
  const field = typeof project.workspace === 'string' ? project.workspace.trim().toLowerCase() : '';
  if (field) {
    const owner = workspaces.find((item) => item.slug.toLowerCase() === field
      || (item.name && item.name.toLowerCase() === field));
    if (owner) return owner.slug === workspaceSlug;
  }
  return Array.isArray(workspace.projects) && workspace.projects.includes(project.slug);
}

/**
 * @param {object} loaded
 * @param {{ slug: string | null, miss: boolean }} scope
 * @param {object | undefined} window
 * @param {number} now
 */
function viewInput(loaded, scope, window, now) {
  return {
    now,
    window,
    workspaceSlug: scope.slug,
    workspaceMiss: scope.miss,
    projet: scope.projet,
    github: loaded.github,
    unread: loaded.unread,
    workspaces: loaded.workspaces,
    projects: loaded.projects,
    tasks: loaded.tasks,
    missions: loaded.missions,
    cards: loaded.cards,
    fiches: loaded.fiches,
    fichesUnreadable: loaded.fichesUnreadable === true,
    ficheFailures: Array.isArray(loaded.ficheFailures) ? loaded.ficheFailures : [],
    openPulls: loaded.openPulls,
    mergedPulls: loaded.mergedPulls,
  };
}

/**
 * @param {Record<string, unknown>} args
 * @param {{ slug: string, name?: string }[]} workspaces
 */
function resolveScope(args, workspaces) {
  const projet = typeof args.projet === 'string' ? args.projet : null;
  if (typeof args.workspace !== 'string') return { slug: null, miss: false, projet };
  const text = args.workspace.trim().toLowerCase();
  const hit = workspaces.find((workspace) => workspace.slug.toLowerCase() === text
    || (workspace.name && workspace.name.toLowerCase() === text));
  if (!hit) return { slug: null, miss: true, projet };
  return { slug: hit.slug, miss: false, projet };
}

/**
 * @param {{ request: Function }} client
 */
async function listTasks(client) {
  /** @type {object[]} */
  const rows = [];
  /** @type {string[]} */
  const unread = [];
  for (const status of TASK_STATUSES) {
    const read = await readJson(client, 'GET', '/api/tasks', { status });
    if (!read.ok || !Array.isArray(read.json.tasks)) {
      unread.push(`tâches ${status} illisibles`);
      continue;
    }
    for (const row of read.json.tasks) {
      const task = projectTask(row);
      if (task) rows.push(task);
    }
  }
  return { rows, unread };
}

/**
 * @param {unknown} row
 */
function projectTask(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  if (typeof record.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(record.id)) return null;
  const status = typeof record.status === 'string' && TASK_STATUSES.includes(record.status) ? record.status : '';
  if (!status) return null;
  const project = typeof record.project === 'string' && PROJECT_NAME.test(record.project) ? record.project : '';
  return {
    id: record.id,
    title: clip(record.title, 120),
    status,
    agent: shownAgent(record.agent_name ?? record.agent) || '',
    project,
    priority: Number.isInteger(record.priority) ? record.priority : null,
    updated_at: stamp(record.updated_at),
    created_at: stamp(record.created_at),
    merged_sha: sha40(record.merged_commit_sha),
    branch: safeBranch(record.branch_name),
    blocked_reason: clip(record.blocked_reason, 80),
    type: typeof record.type === 'string' ? record.type.slice(0, 20) : '',
  };
}

/**
 * @param {{ request: Function }} client
 */
async function listProjects(client) {
  const read = await readJson(client, 'GET', '/api/projects');
  if (!read.ok || !Array.isArray(read.json.projects)) return { ok: false, rows: [] };
  /** @type {object[]} */
  const rows = [];
  for (const row of read.json.projects) {
    const project = projectRow(row);
    if (project) rows.push(project);
  }
  return { ok: true, rows };
}

/**
 * @param {unknown} row
 */
function projectRow(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  if (typeof record.slug !== 'string' || !PROJECT_NAME.test(record.slug)) return null;
  return {
    slug: record.slug,
    name: clip(record.name, 80) || record.slug,
    workspace: safeWorkspace(record.workspace),
    cwd: safeCwd(record.cwd),
  };
}

/**
 * @param {{ request: Function }} client
 */
async function listWorkspaces(client) {
  const read = await readJson(client, 'GET', '/api/workspaces');
  if (!read.ok || !Array.isArray(read.json.workspaces)) return { ok: false, rows: [] };
  /** @type {object[]} */
  const rows = [];
  for (const row of read.json.workspaces) {
    const workspace = workspaceRow(row);
    if (workspace) rows.push(workspace);
  }
  return { ok: true, rows };
}

/**
 * @param {unknown} row
 */
function workspaceRow(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  if (typeof record.slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(record.slug)) return null;
  const name = safeWorkspace(record.name) || record.slug;
  const accepted = Array.isArray(record.projects)
    ? record.projects.filter((item) => typeof item === 'string' && PROJECT_NAME.test(item))
    : [];
  const projects = accepted.slice(0, 100);
  const projected = { slug: record.slug, name, projects };
  // The daemon cap, or a list this reader had to cut. A filter cannot tell a
  // missing slug from one that was left out.
  if (record.projects_truncated === true || accepted.length > projects.length) projected.projects_truncated = true;
  return projected;
}

/**
 * @param {{ request: Function }} client
 */
async function listRunning(client) {
  /** @type {object[]} */
  const rows = [];
  let before = '';
  for (let page = 0; page < 5; page += 1) {
    /** @type {Record<string, string>} */
    const query = { status: 'running', limit: '100' };
    if (before) query.before = before;
    const read = await readJson(client, 'GET', '/api/missions', query);
    if (!read.ok || !Array.isArray(read.json.missions)) return { ok: false, rows };
    for (const row of read.json.missions) {
      const mission = projectMission(row);
      if (mission) rows.push(mission);
    }
    if (read.json.has_more !== true) return { ok: true, rows };
    const next = typeof read.json.next_before === 'string' ? read.json.next_before : '';
    // No usable cursor, same as stopping at the page cap: the rows stay and the read is partial.
    if (!next || next === before || !/^(?:[A-Za-z0-9_-]{1,200}|[1-9][0-9]{0,14})$/.test(next)) {
      return { ok: true, partial: true, rows };
    }
    before = next;
  }
  // Five pages is the budget. Stopping while a page still says there is more
  // is a partial read: the rows stay, and the view says the list is incomplete.
  return { ok: true, partial: true, rows };
}

/**
 * @param {unknown} row
 */
function projectMission(row) {
  if (!row || typeof row !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (row);
  if (!isMissionId(record.id) || record.status !== 'running') return null;
  const agent = shownAgent(record.agent_name ?? record.agent);
  if (!agent) return null;
  const taskId = typeof record.task_id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(record.task_id) ? record.task_id : '';
  return {
    id: record.id,
    agent,
    task_id: taskId,
    project: projectOfAgent(agent),
    liveness: typeof record.liveness === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(record.liveness) ? record.liveness : '',
    tour: null,
    steps: null,
    lastAction: '',
    lastAt: stamp(record.last_event_at) || stamp(record.turn_since),
  };
}

/**
 * @param {string} agent
 */
function projectOfAgent(agent) {
  if (!agent.includes('.')) return '';
  const slug = agent.slice(0, agent.indexOf('.'));
  return PROJECT_NAME.test(slug) ? slug : '';
}

/**
 * @param {{ request: Function }} client
 * @param {{ missions: object[], tasks: object[], unread: string[] }} loaded
 * @param {{ slug: string | null, miss: boolean, projet: string | null }} scope
 */
async function enrichSessions(client, loaded, scope) {
  if (scope.miss) return;
  const visible = loaded.missions.filter((mission) => missionInScope(mission, loaded, scope));
  const wanted = [];
  for (const mission of visible) {
    const task = loaded.tasks.find((item) => item.id === mission.task_id);
    if (task && (task.status === 'IN_PROGRESS' || task.status === 'PENDING')) wanted.push(mission);
  }
  for (const mission of visible) {
    if (wanted.length >= SESSION_MAX) break;
    if (!wanted.includes(mission)) wanted.push(mission);
  }
  const note = `détail non lu, limite ${SESSION_MAX}`;
  /** @type {Set<object>} */
  const enriched = new Set();
  let spanGap = false;
  for (const mission of wanted.slice(0, SESSION_MAX)) {
    enriched.add(mission);
    const extra = await readSession(client, mission.id);
    if (Number.isInteger(extra.tour)) mission.tour = extra.tour;
    if (extra.steps) mission.steps = extra.steps;
    if (extra.lastAction) mission.lastAction = extra.lastAction;
    if (typeof extra.lastAt === 'number') mission.lastAt = extra.lastAt;
    if (extra.partial === true) {
      mission.partial = true;
      spanGap = true;
    }
  }
  const skipped = visible.filter((mission) => !enriched.has(mission));
  for (const mission of skipped) {
    mission.detailLimited = true;
    mission.detailNote = note;
  }
  if ((spanGap || skipped.length > 0) && !loaded.unread.includes('sessions partielles')) {
    loaded.unread.push('sessions partielles');
  }
}

/**
 * @param {object} mission
 * @param {object} loaded
 * @param {{ slug: string | null, miss: boolean, projet: string | null }} scope
 */
function missionInScope(mission, loaded, scope) {
  const task = loaded.tasks.find((item) => item.id === mission.task_id);
  if (task) return taskVisible(task, loaded, scope);
  const projectSlug = mission.project || '';
  if (!projectSlug) return !scope.slug && !scope.projet;
  if (scope.projet && projectSlug !== scope.projet) return false;
  if (!scope.slug) return true;
  const project = (loaded.projects || []).find((item) => item.slug === projectSlug);
  if (!project) return false;
  return projectInWorkspace(project, scope.slug, loaded.workspaces);
}

/**
 * The daemon returns the newest span page in ascending order: the tail is the latest.
 * @param {{ request: Function }} client
 * @param {string} id
 */
async function readSession(client, id) {
  /** @type {{ tour: number | null, steps: object | null, lastAction: string, lastAt: number | null, partial: boolean }} */
  const out = { tour: null, steps: null, lastAction: '', lastAt: null, partial: false };
  const turns = await readJson(client, 'GET', `/api/missions/${id}/spans`, { kind: 'turn', limit: '1' });
  // A non-ok read, a network error, or a body with no integer total drops the
  // advertised turn count. The session stays partial even when tool spans succeed.
  if (turns.ok && Number.isInteger(turns.json.total)) out.tour = turns.json.total;
  else out.partial = true;
  const tools = await readJson(client, 'GET', `/api/missions/${id}/spans`, { kind: 'tool', limit: String(SPAN_PAGE_LIMIT) });
  if (!tools.ok || !Array.isArray(tools.json.spans)) {
    out.partial = true;
    return out;
  }
  const spans = tools.json.spans.filter((span) => span && typeof span === 'object');
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index];
    if (typeof span.name === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(span.name)) {
      out.lastAction = span.name;
      out.lastAt = stamp(span.ended_at) || stamp(span.started_at);
      break;
    }
  }
  // Newest first. Stop at the first replacement, or at TODO_READ_MAX.
  // Every parsed write is replayed. The count is partial when a detail before
  // that replacement could not be read, or when no replacement was seen and
  // the walk hit the bound or the span page may be incomplete.
  /** @type {string[]} */
  const todoIds = [];
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index];
    if (span.name !== 'todo_write' || typeof span.id !== 'string' || !SPAN_ID.test(span.id) || span.id.includes('..')) continue;
    if (todoIds.includes(span.id)) continue;
    todoIds.push(span.id);
  }
  /** @type {{ merge: boolean, todos: object[] }[]} */
  const newestFirst = [];
  let sawReplacement = false;
  let unreadable = false;
  let reads = 0;
  for (const spanId of todoIds) {
    if (reads >= TODO_READ_MAX) break;
    reads += 1;
    const detail = await readJson(client, 'GET', `/api/missions/${id}/spans/${spanId}`);
    if (!detail.ok) {
      unreadable = true;
      continue;
    }
    const body = detail.json.span && typeof detail.json.span === 'object' ? detail.json.span : detail.json;
    const parsed = todosFromInput(body.input);
    if (!parsed) {
      unreadable = true;
      continue;
    }
    newestFirst.push(parsed);
    if (parsed.merge !== true) {
      sawReplacement = true;
      break;
    }
  }
  const pageShort = Number.isInteger(tools.json.total)
    ? tools.json.total > tools.json.spans.length
    : tools.json.spans.length >= SPAN_PAGE_LIMIT;
  const partial = unreadable || (!sawReplacement && (reads >= TODO_READ_MAX || pageShort));
  const events = newestFirst.reverse();
  if (events.length || partial) {
    const steps = replayTodos(events);
    if (partial) steps.partial = true;
    out.steps = steps;
  }
  return out;
}

/**
 * @param {unknown} input
 */
function todosFromInput(input) {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(record.todos)) return null;
  // A missing merge replaces the list, same as false. Only an explicit true merges by id.
  return { merge: record.merge === true, todos: record.todos };
}

/**
 * @param {{ request: Function }} client
 */
async function listCards(client) {
  const read = await readJson(client, 'GET', '/api/permissions');
  if (!read.ok || !Array.isArray(read.json.pending)) return { ok: false, rows: [] };
  /** @type {object[]} */
  const rows = [];
  for (const raw of read.json.pending) {
    const card = projectListedCard(raw);
    if (!card || typeof card.type !== 'string') continue;
    const subject = cardSubject(card);
    rows.push({
      kind: card.type,
      agent: typeof card.agent === 'string' ? card.agent : '',
      project: projectOfAgent(typeof card.agent === 'string' ? card.agent : ''),
      subject,
    });
  }
  return { ok: true, rows };
}

/**
 * @param {Record<string, unknown>} card
 */
function cardSubject(card) {
  if (card.type === 'question' && Array.isArray(card.questions) && card.questions[0] && typeof card.questions[0].question === 'string') {
    return clip(card.questions[0].question, 80);
  }
  if (card.type === 'series_plan' && card.plan && typeof card.plan === 'object' && typeof card.plan.title === 'string') {
    return clip(card.plan.title, 80);
  }
  if (card.type === 'approval') {
    const command = typeof card.command === 'string' ? card.command : '';
    if (!command || /[/\\]/.test(command)) return typeof card.tool_name === 'string' ? card.tool_name : 'approbation';
    return clip(command, 60);
  }
  return '';
}

/**
 * An absent directory stays an empty source, so plan may still say the fiche is to write.
 * A path that is present but unreadable, or not a directory, is a failed source.
 * One fiche that cannot be read does not drop the others, and is not treated as absent.
 * A .md that is not a regular file, or that is above FICHE_MAX, was not read: it is a
 * failure. A file that was read and that parseFiche rejects stays absent.
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: boolean, rows: { stem: string, fiche: object }[], failed: string[] }}
 */
function loadFiches(env) {
  const configured = typeof env[FICHES_ENV] === 'string' ? env[FICHES_ENV].trim() : '';
  const dir = configured || join(homedir(), '.agents', 'var', 'timon', 'fiches');
  const source = readFicheDirectory(dir);
  if (source.missing) return { ok: true, rows: [], failed: [] };
  if (!source.ok) return { ok: false, rows: [], failed: [] };
  /** @type {{ stem: string, fiche: object }[]} */
  const rows = [];
  /** @type {string[]} */
  const failed = [];
  for (const name of source.names) {
    if (!name.endsWith('.md') || name === 'GABARIT.md') continue;
    if (name.includes('..') || name.includes('/') || name.includes('\\')) continue;
    const stem = name.slice(0, -3);
    try {
      const file = join(dir, name);
      const info = statSync(file);
      if (!info.isFile() || info.size > FICHE_MAX) {
        failed.push(stem);
        continue;
      }
      const text = readFileSync(file, 'utf8');
      if (text.length > FICHE_MAX) {
        failed.push(stem);
        continue;
      }
      const fiche = parseFiche(text);
      if (!fiche) continue;
      rows.push({ stem, fiche });
    } catch {
      // One fiche must not drop the view. Its workspace is not a fiche to write.
      failed.push(stem);
    }
  }
  return { ok: failed.length === 0, rows, failed };
}

/**
 * @param {string} dir
 * @returns {{ ok: boolean, missing: boolean, names: string[] }}
 */
function readFicheDirectory(dir) {
  let info;
  try {
    info = statSync(dir);
  } catch (error) {
    // stat follows links. ENOENT is absence only when the path itself is not there.
    if (error && error.code === 'ENOENT' && !fichePathExists(dir)) return { ok: true, missing: true, names: [] };
    return { ok: false, missing: false, names: [] };
  }
  if (!info.isDirectory()) return { ok: false, missing: false, names: [] };
  try {
    return { ok: true, missing: false, names: readdirSync(dir) };
  } catch {
    return { ok: false, missing: false, names: [] };
  }
}

/**
 * True when the path is present, including a link whose target cannot be read.
 * @param {string} dir
 */
function fichePathExists(dir) {
  try {
    lstatSync(dir);
    return true;
  } catch (error) {
    return Boolean(error && error.code && error.code !== 'ENOENT');
  }
}

/**
 * @param {{ request: Function }} client
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string>} [query]
 */
async function readJson(client, method, path, query) {
  try {
    const result = await client.request(method, path, undefined, query);
    if (!result || result.status !== 200 || !result.json || typeof result.json !== 'object') return { ok: false, json: null };
    return { ok: true, json: result.json };
  } catch {
    return { ok: false, json: null };
  }
}

/**
 * @param {unknown} value
 */
function safeCwd(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || value.includes('..')) return '';
  return value;
}

/**
 * @param {unknown} value
 */
function safeWorkspace(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 80 || text.startsWith('/') || text.includes('..') || text.includes('\\')) return '';
  return text;
}

/**
 * @param {unknown} value
 */
function safeBranch(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > 160 || text.startsWith('/') || text.includes('..') || text.includes('\\')) return '';
  if (!/^[A-Za-z0-9._/-]+$/.test(text)) return '';
  return text;
}

/**
 * @param {unknown} value
 */
function sha40(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : '';
}

/**
 * @param {unknown} value
 */
function stamp(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} value
 * @param {number} max
 */
function clip(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}
