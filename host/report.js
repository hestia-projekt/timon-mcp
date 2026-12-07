/**
 * Spoken briefing and the decision queue.
 *
 * The host reads missions, tasks, projects, and waiting cards through the
 * closed daemon client, and open pull requests through `gh`. A failure to
 * reach GitHub does not drop the briefing. Paths, tokens, and message
 * bodies are not logged and are not copied into `spoken`.
 *
 * Handles (`point-1`) are remembered in sqlite for a short session so the
 * same object keeps the same marker across `activity_report`,
 * `next_decision`, and `decide`. The object key itself never leaves sqlite.
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { DECISION_TOOLS } from './decision-tools.js';
import { PluginMissionError } from './errors.js';
import { KANBAN_TOOLS } from './kanban-tools.js';
import { isProject } from './names.js';
import { validateInput, TOOLS } from '../lib/mcp/tools.js';

/** How long a marker stays pinned to one object. */
export const REPORT_TTL_MS = 30 * 60 * 1000;

/** GitHub list cache. A miss still returns the rest of the briefing. */
export const GITHUB_CACHE_MS = 5 * 60 * 1000;

export const GITHUB_SENTENCE = 'Les revues GitHub ne sont pas joignables pour le moment.';

const SPOKEN_POINTS = 6;
const ITEM_CAP = 24;
const WORDS = Object.freeze([
  'zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf',
  'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize',
]);
const OPTION_KEYS = Object.freeze(['un', 'deux', 'trois', 'quatre', 'cinq', 'six']);
const LEAK_RE = /(?:bearer\s+\S+|[0-9a-f]{32,})/i;

const RANK = Object.freeze({
  question: 0,
  series_plan: 0,
  approval: 0,
  mission_failed: 1,
  task_blocked: 2,
  pr_ready: 3,
  pr_review: 4,
  mission_running: 5,
  task_active: 6,
  task_pending: 7,
  mission_done: 8,
});

const PRIORITY = Object.freeze({
  question: 'urgent',
  series_plan: 'urgent',
  approval: 'urgent',
  mission_failed: 'urgent',
  task_blocked: 'urgent',
  pr_ready: 'important',
  pr_review: 'important',
  mission_running: 'info',
  task_active: 'info',
  task_pending: 'info',
  mission_done: 'info',
});

const STATE = Object.freeze({
  question: 'en attente',
  series_plan: 'en attente',
  approval: 'en attente',
  mission_failed: 'en échec',
  task_blocked: 'bloquée',
  pr_ready: 'prête',
  pr_review: 'en revue',
  mission_running: 'en cours',
  task_active: 'en cours',
  task_pending: 'en attente',
  mission_done: 'terminée',
});

const CAPS = Object.freeze({
  question: 20,
  series_plan: 10,
  approval: 20,
  mission_failed: 8,
  task_blocked: 8,
  pr_ready: 6,
  pr_review: 6,
  mission_running: 6,
  task_active: 6,
  task_pending: 6,
  mission_done: 3,
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {number} n
 */
export function numberWord(n) {
  if (Number.isInteger(n) && n >= 0 && n < WORDS.length) return WORDS[n];
  return String(n);
}

/**
 * Drops identifiers a voice must not read. The result is a short phrase.
 * @param {unknown} value
 * @param {number} [max]
 */
export function speakable(value, max = 80) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ')
    .replace(/\btimon\/[A-Za-z0-9._/-]+/g, ' ')
    .replace(/\b[0-9a-f]{7,40}\b/gi, ' ')
    .replace(/(?:^|[\s«"])\/[A-Za-z0-9._/-]+/g, ' ')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || LEAK_RE.test(cleaned)) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trim()}…` : cleaned;
}

/**
 * True when a spoken string still carries an id, a SHA, a URL, or a branch.
 * @param {string} text
 */
export function spokenLeak(text) {
  return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)
    || /https?:\/\//i.test(text)
    || /\b[0-9a-f]{7,40}\b/i.test(text)
    || /\btimon\/[A-Za-z0-9._/-]+/.test(text);
}

/**
 * @param {unknown} raw
 * @param {number} now
 */
export function parseSince(raw, now) {
  if (raw === undefined) return now - 24 * 60 * 60 * 1000;
  if (typeof raw !== 'string') throw new PluginMissionError('invalid', 'since is invalid');
  const duration = /^(\d{1,4})(m|h|d)$/.exec(raw);
  if (duration) {
    const count = Number(duration[1]);
    const unit = duration[2] === 'm' ? 60_000 : duration[2] === 'h' ? 3_600_000 : 86_400_000;
    if (count < 1) throw new PluginMissionError('invalid', 'since is invalid');
    return now - count * unit;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new PluginMissionError('invalid', 'since is invalid');
  return parsed;
}

/**
 * @param {Record<string, unknown>} args
 * @returns {{ scope: 'global' | 'workspace' | 'project', slug: string | null }}
 */
export function parseScope(args) {
  const scope = args.scope === undefined ? 'global' : args.scope;
  if (scope !== 'global' && scope !== 'workspace' && scope !== 'project') {
    throw new PluginMissionError('invalid', 'scope is invalid');
  }
  const slug = args.slug === undefined ? null : args.slug;
  if (slug !== null && (typeof slug !== 'string' || slug.includes('..') || slug.includes('/') || slug.includes('\\'))) {
    throw new PluginMissionError('invalid', 'slug is invalid');
  }
  if (scope === 'global') return { scope, slug: null };
  if (!slug) throw new PluginMissionError('invalid', 'slug is required');
  if (scope === 'project' && !isProject(slug)) throw new PluginMissionError('invalid', 'slug is invalid');
  return { scope, slug };
}

/**
 * @param {unknown} value
 */
function stampMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (!Number.isSafeInteger(value) && !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded < 1e12 ? rounded * 1000 : rounded;
}

/**
 * @param {string | null} agent
 */
function projectOfAgent(agent) {
  if (typeof agent !== 'string' || !agent.includes('.')) return null;
  const slug = agent.slice(0, agent.indexOf('.'));
  return isProject(slug) ? slug : null;
}

/**
 * @param {unknown} value
 */
function safeName(value) {
  const text = speakable(value, 60);
  if (!text || text.includes('/') || text.includes('\\')) return '';
  return text;
}

/**
 * @param {unknown} value
 */
function safeWorkspace(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 80 || text.includes('/') || text.includes('\\') || text.includes('..')) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(text)) return null;
  return text;
}

/**
 * @param {{ slug: string, name: string, workspace: string | null } | undefined} project
 */
function placeOf(project) {
  if (!project) return { project: null, workspace: null, place: 'le pilote', name: 'le pilote' };
  return {
    project: project.slug,
    workspace: project.workspace,
    place: `projet ${project.name}`,
    name: project.name,
  };
}

/**
 * @param {string} key
 * @param {string} label
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @param {'answer' | 'note' | 'deny' | null} [fill]
 * @param {string} [question]
 */
function option(key, label, tool, args, fill = null, question = '') {
  return {
    key,
    label_spoken: speakable(label, 80) || 'ce choix',
    tool,
    arguments: args,
    fill,
    question,
  };
}

/**
 * @param {Record<string, unknown>} card
 * @param {ReturnType<typeof placeOf>} place
 */
function decisionOptions(card, place) {
  const id = String(card.id);
  const relay = { id, relay_channel: 'hermes' };
  if (card.type === 'approval') {
    return [
      option('un', 'autoriser', 'resolve_approval', { ...relay, behavior: 'allow' }, 'note'),
      option('deux', 'refuser', 'resolve_approval', { id, behavior: 'deny', relay_channel: 'hermes' }, 'deny'),
    ];
  }
  if (card.type === 'series_plan') {
    return [
      option('lancer', 'lancer le chantier', 'answer_question', {
        id,
        plan: { mode: 'kanban-full', roles: {} },
        relay_channel: 'hermes',
      }, 'note'),
      option('annuler', 'annuler', 'answer_question', { id, cancel: true, relay_channel: 'hermes' }),
    ];
  }
  const questions = Array.isArray(card.questions) ? card.questions.filter(isPlain) : [];
  const cancel = option('annuler', 'annuler', 'answer_question', { id, cancel: true, relay_channel: 'hermes' });
  if (questions.length !== 1) return [cancel];
  const question = questions[0];
  const text = typeof question.question === 'string' ? question.question : '';
  if (!text) return [cancel];
  const labels = (Array.isArray(question.options) ? question.options : [])
    .filter(isPlain)
    .map((entry) => (typeof entry.label === 'string' ? entry.label : ''))
    .filter((label) => label.trim() !== '');
  if (labels.length === 0) {
    return [
      option('texte', 'dicter la réponse', 'answer_question', {
        id,
        answers: { [text]: ' ' },
        relay_channel: 'hermes',
      }, 'answer', text),
      cancel,
    ];
  }
  /** @type {ReturnType<typeof option>[]} */
  const choices = [];
  for (let i = 0; i < labels.length && i < OPTION_KEYS.length; i += 1) {
    choices.push(option(OPTION_KEYS[i], labels[i], 'answer_question', {
      id,
      answers: { [text]: labels[i] },
      relay_channel: 'hermes',
    }, 'note'));
  }
  choices.push(cancel);
  return choices;
}

/**
 * @param {ReturnType<typeof option>[]} options
 */
function publicActions(options) {
  return options
    .filter((entry) => entry.fill !== 'answer')
    .map((entry) => ({
      label_spoken: entry.label_spoken,
      tool: entry.tool,
      arguments: entry.arguments,
    }));
}

/**
 * @param {string} project
 * @param {string} message
 */
function pilotAction(project, message) {
  if (!isProject(project)) return [];
  return [option('lancer', 'demander au pilote', 'ask_main', { project, message })];
}

/**
 * @param {object} input
 * @param {number} input.now
 * @param {number} input.sinceMs
 * @param {{ slug: string, name: string, workspace: string | null }[]} input.projects
 * @param {Record<string, unknown>[]} input.missions
 * @param {Record<string, unknown>[]} input.tasks
 * @param {Record<string, unknown>[]} input.cards
 * @param {{ slug: string, number: number, title: string, ready: boolean }[]} input.pulls
 */
export function buildItems(input) {
  const projects = new Map(input.projects.map((project) => [project.slug, project]));
  /** @type {Record<string, number>} */
  const used = {};
  /** @type {object[]} */
  const items = [];

  /**
   * @param {string} kind
   */
  function room(kind) {
    const cap = CAPS[kind] ?? 6;
    used[kind] = used[kind] ?? 0;
    if (used[kind] >= cap) return false;
    used[kind] += 1;
    return true;
  }

  /**
   * @param {string | null} slug
   */
  function project(slug) {
    if (!slug) return undefined;
    return projects.get(slug);
  }

  for (const card of input.cards) {
    if (!isPlain(card) || typeof card.id !== 'string') continue;
    const kind = card.type === 'series_plan' || card.type === 'approval' || card.type === 'question'
      ? card.type
      : '';
    if (!kind || !room(kind)) continue;
    const slug = projectOfAgent(typeof card.agent === 'string' ? card.agent : null);
    const where = placeOf(project(slug));
    const options = decisionOptions(card, where);
    const title = kind === 'series_plan'
      ? speakable(isPlain(card.plan) ? card.plan.title : '', 80)
      : speakable(Array.isArray(card.questions) && isPlain(card.questions[0]) ? card.questions[0].question : '', 80);
    const why = kind === 'series_plan'
      ? 'Un chantier attend un go.'
      : kind === 'approval'
        ? 'Une autorisation attend un choix.'
        : (Array.isArray(card.questions) && card.questions.length > 1
          ? 'Un formulaire attend une réponse.'
          : 'Une question attend une réponse.');
    items.push(item(`card:${card.id}`, kind, where, title, why, options, true));
  }

  for (const mission of input.missions) {
    if (!isPlain(mission) || typeof mission.id !== 'string' || !mission.id) continue;
    const status = typeof mission.status === 'string' ? mission.status : '';
    const when = stampMs(mission.ended_at) ?? stampMs(mission.started_at);
    const fresh = when !== null && when >= input.sinceMs;
    let kind = '';
    if (status === 'failed' && fresh) kind = 'mission_failed';
    else if (status === 'running') kind = 'mission_running';
    else if ((status === 'completed' || status === 'terminated') && fresh) kind = 'mission_done';
    if (!kind || !room(kind)) continue;
    const slug = projectOfAgent(typeof mission.agent_name === 'string' ? mission.agent_name : null);
    const where = placeOf(project(slug));
    const title = speakable(mission.title, 80);
    /** @type {ReturnType<typeof option>[]} */
    let options = [];
    let why = 'Un travail est en cours.';
    if (kind === 'mission_failed') {
      why = 'Une mission est en échec.';
      options = pilotAction(where.project ?? '', `Reprends le travail en échec du projet ${where.name}.`);
    } else if (kind === 'mission_done') {
      why = 'Une mission est terminée.';
    } else if (/^[A-Za-z0-9_-]{1,200}$/.test(mission.id)) {
      options = [option('arreter', 'arrêter ce travail', 'stop_mission', { mission_id: mission.id })];
    }
    items.push(item(`mission:${mission.id}`, kind, where, title, why, options, false));
  }

  for (const task of input.tasks) {
    if (!isPlain(task) || typeof task.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(task.id)) continue;
    const status = typeof task.status === 'string' ? task.status : '';
    const kind = status === 'BLOCKED' ? 'task_blocked' : status === 'IN_PROGRESS' ? 'task_active' : status === 'PENDING' ? 'task_pending' : '';
    if (!kind || !room(kind)) continue;
    const slug = typeof task.project === 'string' && isProject(task.project) ? task.project : null;
    const where = placeOf(project(slug));
    const title = speakable(task.title, 80);
    /** @type {ReturnType<typeof option>[]} */
    let options = [];
    let why = kind === 'task_pending' ? 'Une tâche attend d\'être lancée.' : 'Une tâche est en cours.';
    if (kind === 'task_blocked') {
      why = 'Une tâche est bloquée.';
      options = [
        option('relancer', 'relancer la tâche', 'move_task', { task_id: task.id, status: 'PENDING' }),
        ...pilotAction(where.project ?? '', `Une tâche est bloquée sur le projet ${where.name}. Relance le travail.`),
      ];
    }
    items.push(item(`task:${task.id}`, kind, where, title, why, options, false));
  }

  for (const pull of input.pulls) {
    if (!pull || !isProject(pull.slug) || !Number.isInteger(pull.number) || pull.number < 1) continue;
    const kind = pull.ready ? 'pr_ready' : 'pr_review';
    if (!room(kind)) continue;
    const where = placeOf(project(pull.slug));
    const title = speakable(pull.title, 80);
    const why = pull.ready ? 'Une demande de fusion est prête.' : 'Une demande attend une revue.';
    const message = pull.ready
      ? `Le projet ${where.name} a une demande de fusion prête, numéro ${pull.number}. Fusionne-la si la revue est passée.`
      : `Le projet ${where.name} a une demande en revue, numéro ${pull.number}. Fais avancer la revue.`;
    items.push(item(`pr:${pull.slug}#${pull.number}`, kind, where, title, why, pilotAction(pull.slug, message), false));
  }

  items.sort((a, b) => a.rank - b.rank || String(a.object_key).localeCompare(String(b.object_key)));
  return items.slice(0, ITEM_CAP);
}

/**
 * @param {string} objectKey
 * @param {string} kind
 * @param {ReturnType<typeof placeOf>} where
 * @param {string} title
 * @param {string} why
 * @param {ReturnType<typeof option>[]} options
 * @param {boolean} decision
 */
function item(objectKey, kind, where, title, why, options, decision) {
  return {
    object_key: objectKey,
    rank: RANK[kind] ?? 9,
    decision,
    priority: PRIORITY[kind] ?? 'info',
    project: where.project,
    workspace: where.workspace,
    kind,
    title_spoken: title,
    why,
    state: STATE[kind] ?? 'en cours',
    place: where.place,
    name: where.name,
    options,
  };
}

/**
 * @param {ReturnType<typeof buildItems>} items
 * @param {{ object_key: string, handle: string, consumed: number }[]} rows
 * @param {number} now
 */
export function assignHandles(items, rows, now) {
  const live = rows.filter((row) => now - row.updated_at <= REPORT_TTL_MS || row.updated_at === undefined);
  const byKey = new Map(live.map((row) => [row.object_key, row]));
  const used = new Set(live.map((row) => row.handle));
  let max = 0;
  for (const handle of used) {
    const n = Number(String(handle).slice('point-'.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return items.map((entry) => {
    const prev = byKey.get(entry.object_key);
    let handle = prev ? prev.handle : '';
    if (!handle) {
      do {
        max += 1;
        handle = `point-${max}`;
      } while (used.has(handle));
      used.add(handle);
    }
    return { ...entry, handle, consumed: prev ? prev.consumed === 1 : false };
  });
}

/**
 * @param {{ scope: string, slug: string | null }} filter
 * @param {{ project: string | null, workspace: string | null }} entry
 */
function inScope(filter, entry) {
  if (filter.scope === 'global') return true;
  if (filter.scope === 'project') return entry.project === filter.slug;
  return entry.workspace !== null && entry.workspace.localeCompare(filter.slug ?? '', undefined, { sensitivity: 'accent' }) === 0;
}

/**
 * @param {number} n
 */
function closing(n) {
  if (n === 0) return 'Aucune décision ne vous attend.';
  if (n === 1) return 'Une décision vous attend ; dites « décision suivante ».';
  const word = numberWord(n);
  const head = word.charAt(0).toUpperCase() + word.slice(1);
  return `${head} décisions vous attendent ; dites « décision suivante ».`;
}

/**
 * @param {string} priority
 */
function priorityWord(priority) {
  if (priority === 'urgent') return 'urgent';
  if (priority === 'important') return 'important';
  return 'pour information';
}

/**
 * @param {object[]} items Decisions and the rest, already scoped, consumed dropped.
 * @param {string | null} githubNote
 */
export function renderSpoken(items, githubNote) {
  const decisions = items.filter((entry) => entry.decision).length;
  /** @type {Record<string, number>} */
  const totals = countOf(items);
  /** @type {string[]} */
  const bits = ['Voici le bilan.'];
  const summary = [];
  if (totals.decisions) summary.push(totals.decisions === 1 ? 'une décision attend' : `${numberWord(totals.decisions)} décisions attendent`);
  if (totals.failed) summary.push(totals.failed === 1 ? 'une mission est en échec' : `${numberWord(totals.failed)} missions sont en échec`);
  if (totals.blocked) summary.push(totals.blocked === 1 ? 'une tâche est bloquée' : `${numberWord(totals.blocked)} tâches sont bloquées`);
  if (totals.ready) summary.push(totals.ready === 1 ? 'une demande de fusion est prête' : `${numberWord(totals.ready)} demandes de fusion sont prêtes`);
  if (totals.active) summary.push(totals.active === 1 ? 'un travail est en cours' : `${numberWord(totals.active)} travaux sont en cours`);
  if (summary.length === 0) bits.push('Rien à signaler sur la période.');
  else bits.push(`${summary[0].charAt(0).toUpperCase()}${summary[0].slice(1)}${summary.length > 1 ? `, ${summary.slice(1).join(', ')}` : ''}.`);
  const spokenItems = items.slice(0, SPOKEN_POINTS);
  for (const entry of spokenItems) {
    const n = String(entry.handle).slice('point-'.length);
    const title = entry.title_spoken ? ` : ${entry.title_spoken}` : '';
    bits.push(`Point ${n}, ${priorityWord(entry.priority)}, ${entry.place}. ${entry.why.replace(/\.$/, '')}${title}.`);
  }
  if (items.length > spokenItems.length) {
    const rest = items.length - spokenItems.length;
    bits.push(rest === 1 ? 'Et un autre point.' : `Et ${numberWord(rest)} autres points.`);
  }
  if (githubNote) bits.push(githubNote);
  bits.push(closing(decisions));
  return bits.join(' ');
}

/**
 * @param {object[]} items
 */
function countOf(items) {
  /** @type {Record<string, number>} */
  const totals = { decisions: 0, failed: 0, blocked: 0, ready: 0, review: 0, active: 0, done: 0, points: items.length };
  for (const entry of items) {
    if (entry.decision) totals.decisions += 1;
    if (entry.kind === 'mission_failed') totals.failed += 1;
    if (entry.kind === 'task_blocked') totals.blocked += 1;
    if (entry.kind === 'pr_ready') totals.ready += 1;
    if (entry.kind === 'pr_review') totals.review += 1;
    if (entry.kind === 'mission_running' || entry.kind === 'task_active' || entry.kind === 'task_pending') totals.active += 1;
    if (entry.kind === 'mission_done') totals.done += 1;
  }
  return totals;
}

/**
 * @param {object[]} items
 */
function counts(items) {
  /** @type {Record<string, Record<string, number>>} */
  const projects = {};
  for (const entry of items) {
    const key = entry.project || 'pilot';
    if (!projects[key]) {
      projects[key] = { decisions: 0, failed: 0, blocked: 0, ready: 0, review: 0, active: 0, done: 0 };
    }
    const row = projects[key];
    if (entry.decision) row.decisions += 1;
    if (entry.kind === 'mission_failed') row.failed += 1;
    if (entry.kind === 'task_blocked') row.blocked += 1;
    if (entry.kind === 'pr_ready') row.ready += 1;
    if (entry.kind === 'pr_review') row.review += 1;
    if (entry.kind === 'mission_running' || entry.kind === 'task_active' || entry.kind === 'task_pending') row.active += 1;
    if (entry.kind === 'mission_done') row.done += 1;
  }
  return { totals: countOf(items), projects };
}

/**
 * @param {object} entry
 * @param {number} index
 * @param {number} total
 */
export function renderDecision(entry, index, total) {
  const options = entry.options.map((choice) => `${choice.key}, ${choice.label_spoken}`).join(' ; ');
  const spoken = `Décision ${index} sur ${total}, ${entry.place}. ${entry.why} Options : ${options}.`;
  return {
    spoken,
    handle: entry.handle,
    options: entry.options.map((choice) => ({ key: choice.key, label_spoken: choice.label_spoken })),
    remaining: total,
  };
}

/**
 * @param {object[]} scoped
 */
function queue(scoped) {
  return scoped.filter((entry) => entry.decision && !entry.consumed);
}

/**
 * @param {object} entry
 */
function publicItem(entry) {
  return {
    handle: entry.handle,
    priority: entry.priority,
    project: entry.project,
    workspace: entry.workspace,
    kind: entry.kind,
    title_spoken: entry.title_spoken,
    why: entry.why,
    state: entry.state,
    actions: publicActions(entry.options),
  };
}

/**
 * @param {string} text
 */
function commentOk(text) {
  return !LEAK_RE.test(text) && !text.includes('\u0000');
}

/**
 * @param {Record<string, unknown>} args
 * @param {ReturnType<typeof option>} choice
 * @param {string | undefined} comment
 */
function applyComment(args, choice, comment) {
  const copy = { ...args };
  if (!comment) {
    if (choice.fill === 'answer') throw new PluginMissionError('invalid', 'a comment is required for this choice');
    return copy;
  }
  const note = comment.trim();
  if (!note || !commentOk(note)) throw new PluginMissionError('invalid', 'comment is invalid');
  if (choice.fill === 'answer') {
    copy.answers = { [choice.question]: note };
    return copy;
  }
  if (choice.tool === 'answer_question' && copy.cancel === true) return copy;
  if (choice.tool === 'answer_question' && isPlain(copy.answers)) copy.note = note;
  if (choice.tool === 'answer_question' && isPlain(copy.plan)) {
    copy.plan = { ...copy.plan, note };
  }
  if (choice.tool === 'resolve_approval' && copy.behavior === 'deny') copy.message = note;
  if (choice.tool === 'ask_main' && typeof copy.message === 'string') {
    copy.message = `${copy.message} Précision : ${note}`.slice(0, 20_000);
  }
  return copy;
}

/**
 * @param {{ slug: string, cwd: string | null }[]} projects
 * @param {() => number} now
 */
export function createGithubPulls(now = Date.now) {
  /** @type {Map<string, { at: number, pulls: object[], error: boolean }>} */
  const cache = new Map();
  /** @type {Map<string, { at: number, repo: string | null }>} */
  const origins = new Map();
  return async function pulls(projects) {
    /** @type {object[]} */
    const found = [];
    let failed = false;
    const repos = [];
    for (const project of projects) {
      const cwd = project && typeof project.cwd === 'string' ? project.cwd : '';
      let known = cwd ? origins.get(cwd) : undefined;
      if (!known || now() - known.at >= GITHUB_CACHE_MS) {
        const repo = await repoOf(cwd || null);
        known = { at: now(), repo };
        if (cwd) origins.set(cwd, known);
      }
      if (known.repo) repos.push({ slug: project.slug, repo: known.repo });
    }
    for (const entry of repos) {
      const hit = cache.get(entry.repo);
      if (hit && now() - hit.at < GITHUB_CACHE_MS) {
        if (hit.error) failed = true;
        found.push(...hit.pulls.map((pull) => ({ ...pull, slug: entry.slug })));
        continue;
      }
      const read = await listPulls(entry.repo);
      cache.set(entry.repo, { at: now(), pulls: read.pulls, error: read.error });
      if (read.error) failed = true;
      found.push(...read.pulls.map((pull) => ({ ...pull, slug: entry.slug })));
    }
    return { pulls: found, unavailable: failed };
  };
}

/**
 * @param {string | null} cwd
 */
async function repoOf(cwd) {
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0') || cwd.includes('..')) return null;
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return null;
  } catch {
    return null;
  }
  const remote = await runCommand('git', ['-C', cwd, 'remote', 'get-url', 'origin'], 4000);
  if (remote.code !== 0) return null;
  return githubRepo(remote.out.trim());
}

/**
 * @param {string} url
 */
function githubRepo(url) {
  const https = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (https) return `${https[1]}/${https[2]}`;
  const ssh = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  return null;
}

/**
 * @param {string} repo
 */
async function listPulls(repo) {
  const ran = await runCommand('gh', [
    'pr', 'list', '--repo', repo, '--state', 'open', '--limit', '20',
    '--json', 'number,title,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup',
  ], 8000);
  if (ran.code !== 0) return { pulls: [], error: true };
  return parseGhPulls(ran.out);
}

/**
 * `gh` may wrap JSON in color when the parent forces it. Color is not a failure.
 * @param {string} text
 * @returns {{ pulls: object[], error: boolean }}
 */
export function parseGhPulls(text) {
  const cleaned = String(text).replace(/\u001b\[[0-9;]*m/g, '');
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { pulls: [], error: true };
  }
  if (!Array.isArray(parsed)) return { pulls: [], error: true };
  /** @type {object[]} */
  const pulls = [];
  for (const row of parsed) {
    if (!isPlain(row) || !Number.isInteger(row.number) || row.isDraft === true) continue;
    const ready = row.reviewDecision === 'APPROVED'
      && row.mergeStateStatus === 'CLEAN'
      && checksGreen(row.statusCheckRollup);
    const review = !ready && (row.reviewDecision === 'REVIEW_REQUIRED' || row.reviewDecision === 'CHANGES_REQUESTED');
    if (!ready && !review) continue;
    pulls.push({
      number: row.number,
      title: typeof row.title === 'string' ? row.title.slice(0, 200) : '',
      ready,
    });
  }
  return { pulls, error: false };
}

/**
 * @param {unknown} rollup
 */
function checksGreen(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return true;
  return rollup.every((item) => {
    if (!isPlain(item)) return false;
    const conclusion = typeof item.conclusion === 'string' ? item.conclusion : (typeof item.state === 'string' ? item.state : '');
    return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion.toUpperCase());
  });
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 */
function runCommand(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    const env = { ...process.env, NO_COLOR: '1', CLICOLOR: '0' };
    delete env.FORCE_COLOR;
    delete env.CLICOLOR_FORCE;
    delete env.GH_FORCE_TTY;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], env });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ code: -1, out: '' });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (out.length < 200_000) out += chunk;
    });
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, out: '' });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, out });
    });
  });
}

/**
 * Tool runners the decision may call. Built once, without importing the
 * mission tool module (that module mounts this report).
 * @param {Map<string, { inputSchema: object, run: Function }>} runners
 */
function runnerMap(extra) {
  const map = new Map();
  for (const tool of [...TOOLS, ...KANBAN_TOOLS, ...DECISION_TOOLS, ...extra]) {
    map.set(tool.name, tool);
  }
  return map;
}

/**
 * @param {object} options
 * @param {{ request: Function }} options.client
 * @param {{ prepare: Function }} options.sql
 * @param {() => number} [options.now]
 * @param {(message: string) => void} [options.log]
 * @param {(projects: { slug: string }[]) => Promise<{ pulls: object[], unavailable: boolean }>} [options.github]
 * @param {object[]} [options.runners] Mission tools, passed in to avoid a cycle.
 * @param {object} options.ctx
 */
export function createVocalReport(options) {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const github = options.github ?? createGithubPulls(now);
  const runners = runnerMap(options.runners ?? []);
  const forget = options.sql.prepare('DELETE FROM host_report_handles WHERE updated_at < ?');
  const listed = options.sql.prepare('SELECT object_key, handle, consumed, updated_at FROM host_report_handles');
  const save = options.sql.prepare(`
    INSERT INTO host_report_handles (object_key, handle, consumed, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(object_key) DO UPDATE SET
      handle = excluded.handle,
      updated_at = excluded.updated_at
  `);
  const consume = options.sql.prepare('UPDATE host_report_handles SET consumed = 1, updated_at = ? WHERE object_key = ?');

  /**
   * @param {Record<string, unknown>} [args]
   */
  async function load(args = {}) {
    const clock = now();
    forget.run(clock - REPORT_TTL_MS);
    const filter = parseScope(args);
    const sinceMs = parseSince(args.since, clock);
    const snapshot = await gather(clock, sinceMs);
    const built = buildItems({ ...snapshot, now: clock, sinceMs });
    const rows = listed.all();
    const stored = Array.isArray(rows) ? rows : [];
    const assigned = assignHandles(built, stored, clock);
    for (const entry of assigned) {
      const prev = stored.find((row) => row.object_key === entry.object_key);
      save.run(entry.object_key, entry.handle, prev && Number(prev.consumed) === 1 ? 1 : 0, clock);
    }
    const visible = assigned.filter((entry) => inScope(filter, entry) && !entry.consumed);
    return { visible, note: snapshot.note };
  }

  /**
   * @param {number} clock
   * @param {number} sinceMs
   */
  async function gather(clock, sinceMs) {
    const projects = await loadProjects(options.client);
    const [missions, tasks, cards, pulls] = await Promise.all([
      loadMissions(options.ctx),
      loadTasks(options.ctx, log),
      loadCards(options.ctx),
      loadPulls(github, projects, log),
    ]);
    return {
      projects: projects.map(({ slug, name, workspace }) => ({ slug, name, workspace })),
      missions,
      tasks,
      cards,
      pulls: pulls.pulls,
      note: pulls.unavailable ? GITHUB_SENTENCE : null,
      sinceMs,
      now: clock,
    };
  }

  return {
    /**
     * @param {Record<string, unknown>} args
     */
    async activity(args) {
      const { visible, note } = await load(args);
      const spoken = renderSpoken(visible, note);
      return {
        spoken,
        items: visible.map(publicItem),
        counts: counts(visible),
      };
    },
    /**
     * @param {Record<string, unknown>} args
     */
    async next(args) {
      const { visible } = await load(args);
      const waiting = queue(visible);
      if (waiting.length === 0) {
        return { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 };
      }
      return renderDecision(waiting[0], 1, waiting.length);
    },
    /**
     * @param {Record<string, unknown>} args
     * @param {{ kind?: string, subject?: string }} caller
     */
    async decide(args, caller) {
      const { visible } = await load(args);
      const waiting = queue(visible);
      const entry = waiting.find((item) => item.handle === args.handle)
        ?? visible.find((item) => item.handle === args.handle);
      if (!entry) throw new PluginMissionError('invalid', 'unknown handle');
      const choice = entry.options.find((item) => item.key === args.choice);
      if (!choice) throw new PluginMissionError('invalid', 'unknown choice');
      const comment = typeof args.comment === 'string' ? args.comment : undefined;
      const filled = applyComment(choice.arguments, choice, comment);
      const tool = runners.get(choice.tool);
      if (!tool) throw new PluginMissionError('invalid', 'unknown action');
      const validated = validateInput(tool.inputSchema, filled);
      if (!validated.ok) throw new PluginMissionError('invalid', validated.message);
      const result = await tool.run(options.ctx, validated.value, caller);
      consume.run(now(), entry.object_key);
      const again = await load(args);
      const rest = queue(again.visible);
      const next = rest.length === 0
        ? { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 }
        : renderDecision(rest[0], 1, rest.length);
      return { spoken: resultSentence(result, choice), next };
    },
  };
}

/**
 * @param {unknown} result
 * @param {ReturnType<typeof option>} choice
 */
function resultSentence(result, choice) {
  const row = isPlain(result) ? result : {};
  if (choice.key === 'annuler') return 'C\'est annulé.';
  if (choice.key === 'lancer' && choice.tool === 'answer_question') return 'Le chantier est lancé.';
  if (row.status === 'answered' || row.status === 'allow') {
    return choice.tool === 'resolve_approval' ? 'C\'est autorisé.' : 'C\'est répondu.';
  }
  if (row.status === 'cancelled') return 'C\'est annulé.';
  if (row.status === 'deny') return 'C\'est refusé.';
  if (choice.tool === 'stop_mission') return 'La mission est arrêtée.';
  if (choice.tool === 'move_task') return 'La tâche est relancée.';
  if (choice.tool === 'ask_main') return 'Le pilote est lancé.';
  return 'C\'est fait.';
}

/**
 * @param {{ request: Function }} client
 */
async function loadProjects(client) {
  /** @type {{ status: number, json: unknown }} */
  let result;
  try {
    result = await client.request('GET', '/api/projects');
  } catch {
    throw new PluginMissionError('failed', 'daemon is unreachable');
  }
  if (!result || result.status !== 200 || !isPlain(result.json) || !Array.isArray(result.json.projects)) {
    throw new PluginMissionError('failed', 'daemon is unreachable');
  }
  /** @type {{ slug: string, name: string, workspace: string | null, cwd: string | null }[]} */
  const projects = [];
  for (const row of result.json.projects) {
    if (!isPlain(row) || !isProject(row.slug)) continue;
    projects.push({
      slug: row.slug,
      name: safeName(row.name) || safeName(row.slug) || 'ce projet',
      workspace: safeWorkspace(row.workspace),
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
    });
  }
  return projects;
}

/**
 * @param {object} ctx
 */
async function loadMissions(ctx) {
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  for (const status of ['running', 'failed', 'completed', 'terminated']) {
    const list = await ctx.missions.listAll({ status, limit: 100 });
    if (Array.isArray(list)) rows.push(...list);
  }
  return rows;
}

/**
 * @param {object} ctx
 * @param {(message: string) => void} log
 */
async function loadTasks(ctx, log) {
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  for (const status of ['BLOCKED', 'PENDING', 'IN_PROGRESS']) {
    try {
      const list = await ctx.kanban.listAll({ status, limit: 100 });
      if (Array.isArray(list)) rows.push(...list);
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'too_large') {
        log('report task list is too large');
        continue;
      }
      throw err;
    }
  }
  return rows;
}

/**
 * @param {object} ctx
 */
async function loadCards(ctx) {
  const cards = await ctx.pending.list({ limit: 100 });
  return Array.isArray(cards) ? cards : [];
}

/**
 * @param {Function} github
 * @param {{ slug: string, cwd: string | null }[]} projects
 * @param {(message: string) => void} log
 */
async function loadPulls(github, projects, log) {
  try {
    const result = await github(projects);
    return {
      pulls: Array.isArray(result?.pulls) ? result.pulls : [],
      unavailable: result?.unavailable === true,
    };
  } catch {
    log('report github unavailable');
    return { pulls: [], unavailable: true };
  }
}
