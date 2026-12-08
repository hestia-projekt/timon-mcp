/**
 * Spoken briefing and the decision queue.
 *
 * The host reads missions, tasks, projects, and waiting cards through the
 * closed daemon client, and open pull requests through `gh`. A failure to
 * read one source, or to reach GitHub, does not drop the briefing. Paths,
 * tokens, and message bodies are not logged and are not copied into `spoken`.
 *
 * Handles (`point-1`) are remembered in sqlite for a short session so the
 * same object keeps the same marker across `activity_report`,
 * `next_decision`, and `decide`. The period (`since`) and the emitting
 * scope travel with the marker, so `decide` reloads the briefing that
 * issued it. The pull row is stored on that marker too: a restart drops
 * the in-memory map, and `decide` still does not call GitHub. A later read
 * that is unavailable or partial does not replace the last complete pull
 * snapshot, in memory or in sqlite. When a live pull marker is missing from
 * that memory, `decide` uses the stored row. A marker is read from its
 * object, not from the capped list.
 * A consumed marker does not take a seat under the kind caps or the 24.
 * `decide` claims that marker before the action. The claim is released when
 * the failure is raised before `fetch` has a response: a refused route, an
 * unreadable token, or a refused connection. A success response followed by
 * a failure, or a cut after the request was sent, keeps the claim. Once
 * that call has returned, a later read that fails keeps the marker consumed
 * and answers with a warning and the produced id when there is one.
 * The object key itself never leaves sqlite.
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { DECISION_TOOLS } from './decision-tools.js';
import { isEffectUnknown, PluginMissionError } from './errors.js';
import { KANBAN_TOOLS } from './kanban-tools.js';
import { isProject } from './names.js';
import { validateInput, TOOLS } from '../lib/mcp/tools.js';

/** How long a marker stays pinned to one object. */
export const REPORT_TTL_MS = 30 * 60 * 1000;

/** GitHub list cache. A miss still returns the rest of the briefing. */
export const GITHUB_CACHE_MS = 5 * 60 * 1000;

/** Repository reads in flight at once. The rest wait for a free slot. */
export const GITHUB_PARALLEL = 4;

/**
 * Wall-clock budget for every repository read of one briefing.
 * Past this, the pulls that arrived are kept and GitHub is marked down.
 */
export const GITHUB_BUDGET_MS = 10_000;

export const GITHUB_SENTENCE = 'Les revues GitHub ne sont pas joignables pour le moment.';

/** Spoken when several project origins are not recognized GitHub URLs. One project names itself. */
export const UNRECOGNIZED_MANY = 'Des dépôts ne sont pas reconnus : leurs demandes de fusion sont absentes du bilan.';

/** Spoken when an approval command and its tool name cannot be read aloud. */
export const UNREADABLE_COMMAND = 'commande non lisible à la voix';

/**
 * Spoken when part of an approval command was removed or cut.
 * What remains follows, after a colon. `autoriser` is not offered.
 */
export const ABBREVIATED_COMMAND = 'Commande abrégée, la cible n\'est pas lisible à la voix';

const SPOKEN_POINTS = 6;
/** Points kept after the scope filter. Other scopes do not take these places. */
export const ITEM_CAP = 24;

/**
 * Spoken when a status-filtered task list exceeds the daemon body cap.
 * The briefing says this aloud and returns it in `omissions`.
 */
export const TASK_UNREAD = Object.freeze({
  BLOCKED: 'Les tâches bloquées n\'ont pas pu être lues.',
  PENDING: 'Les tâches en attente n\'ont pas pu être lues.',
  IN_PROGRESS: 'Les tâches en cours n\'ont pas pu être lues.',
});

/**
 * Spoken when a mission page comes back full. The daemon may have more rows.
 * `completed` and `terminated` share one sentence: both are finished work.
 */
export const MISSION_UNREAD = Object.freeze({
  running: 'Les missions en cours n\'ont pas toutes été lues.',
  failed: 'Les missions en échec n\'ont pas toutes été lues.',
  completed: 'Les missions terminées n\'ont pas toutes été lues.',
  terminated: 'Les missions terminées n\'ont pas toutes été lues.',
});

/** Spoken when `GET /api/permissions` cannot be read. Questions and approvals are that list. */
export const CARD_UNREAD = 'Les demandes en attente n\'ont pas pu être lues.';

/** Spoken when `GET /api/projects` cannot be read. The other sources still return. */
export const PROJECT_UNREAD = 'Les projets n\'ont pas pu être lus.';

/** Spoken when a repository returns as many pull requests as `gh` was asked for. */
export const PULL_UNREAD = 'Certaines demandes de fusion n\'ont pas toutes été lues.';

/** Spoken once when an in-scope cap leaves points out of the briefing. */
export const BRIEFING_CUT = 'Certains points de cette portée ne sont pas dans le bilan.';

/** `gh pr list --limit`. A full page may hide later pull requests of that repository. */
export const GITHUB_PR_LIMIT = 20;

/**
 * Page size of `GET /api/missions`. The daemon applies `project` and `status`
 * before this cut. A full page is not proof that the page is complete.
 */
export const MISSION_PAGE = 100;

const MISSION_STATUSES = Object.freeze(['running', 'failed', 'completed', 'terminated']);
const WORDS = Object.freeze([
  'zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf',
  'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize',
]);
const OPTION_KEYS = Object.freeze(['un', 'deux', 'trois', 'quatre', 'cinq', 'six']);
const LEAK_RE = /(?:bearer\s+\S+|[0-9a-f]{32,})/i;

/**
 * Credentials a voice must not read. One list for every command and every title.
 * A hit is removed before `spoken`, `items`, `next_decision`, or `decide` is built,
 * and that removal makes the command partial.
 * An assignment matches the keyword inside a name (`DB_PASSWORD`, `GITHUB_TOKEN`,
 * `PGPASSWORD`) and removes a quoted value whole. `Bearer` or `Basic` after the
 * separator belongs to that value: if the assignment stopped on the scheme, the
 * token would be left behind and the next word would be eaten.
 * A flag takes its own argument: `--password`, `--token`, a secret `--header`,
 * `curl -u user:pass`, mysql `-p<value>`, and npm `_authToken`.
 * Long hex and long base64 stay here with the prefixed forms. A shorter SHA stays
 * with the other identifiers, so `deadbeef1` is still only a partial command.
 */
const SECRET_VALUE = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const SECRET_NAME = String.raw`[A-Za-z0-9_-]*(?:password|passwd|pwd|token|secret|api[_-]?key|authorization|auth)[A-Za-z0-9_-]*`;
const SECRET_PATTERNS = Object.freeze([
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/gi,
  new RegExp(String.raw`(?:^|\s)(?:--header|-H)(?:=|\s*)(?:"[^"]*(?:authorization|bearer|basic)[^"]*"|'[^']*(?:authorization|bearer|basic)[^']*'|\S*(?:authorization|bearer|basic)\S*)`, 'gi'),
  new RegExp(String.raw`(?:^|\s)(?:--user(?:=|\s+)|-u(?!-)(?:=|\s*))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|\S*:\S+)`, 'gi'),
  new RegExp(String.raw`(?:^|\s)-p(?!-)(?:"[^"]*"|'[^']*'|\S+)`, 'gi'),
  new RegExp(String.raw`(?:^|\s)--[A-Za-z0-9_-]*(?:password|passwd|pwd|token|secret|api[_-]?key|authorization|auth(?![A-Za-z]))[A-Za-z0-9_-]*(?:=|\s+)${SECRET_VALUE}`, 'gi'),
  new RegExp(String.raw`(?:^|\s)\S*_authToken(?:=|\s+)${SECRET_VALUE}`, 'gi'),
  new RegExp(String.raw`${SECRET_NAME}\s*[=:]\s*(?:(?:bearer|basic)\b\s+)?${SECRET_VALUE}`, 'gi'),
  new RegExp(String.raw`\bbearer\b(?:\s+${SECRET_VALUE})?|\bbasic\s+${SECRET_VALUE}`, 'gi'),
  /\b(?:github_pat_|ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{16,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bxai-[A-Za-z0-9_-]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{2,}={0,2}\.[A-Za-z0-9_-]{2,}={0,2}\.[A-Za-z0-9_-]{2,}={0,2}/g,
  /\b[0-9a-f]{32,}\b/gi,
  /\b[A-Za-z0-9+/]{32,}={0,2}\b/g,
]);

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
 * Absolute and relative paths go before branch names. `/secret/cwd` would
 * otherwise leave the leading slash and look like a branch `secret/cwd`.
 * `~/…`, `./…`, and `../…` are paths too. A plain pair such as `et/ou` has
 * none of these prefixes and is left for the branch pass.
 * @param {string} value
 */
function stripPaths(value) {
  return value
    .replace(/(?:^|[\s«"(=])(?:\.\.\/|\.\/|~\/)[A-Za-z0-9._~/-]*/g, ' ')
    .replace(/(?:^|[\s«"(=])\/[A-Za-z0-9._~/-]+/g, ' ');
}

/**
 * Known branch prefixes. A plain pair such as `client/serveur` or `et/ou`
 * is not one. `feature/login` must not match `feat/` alone: the slash is
 * part of the prefix.
 */
const BRANCH_PREFIX = /^(?:feat|feature|fix|bugfix|chore|docs|refactor|test|hotfix|release|timon|codex|claude|dependabot)\//i;

/**
 * A slash token the voice must not read: a known branch prefix, two slashes
 * or more, or a pair that carries a digit, a hyphen, or a dot
 * (`login/forgot-password` looks like a branch). `client/serveur`, `CI/CD`,
 * and `et/ou` are not hidden.
 * @param {string} token
 */
function slashTokenHidden(token) {
  if (BRANCH_PREFIX.test(token)) return true;
  const parts = token.split('/');
  if (parts.length >= 3) return true;
  return /[0-9.-]/.test(token);
}

/**
 * @param {string} value
 * @param {boolean} keepPlain When true, a plain pair keeps both words and the slash becomes a space.
 */
function mapSlashTokens(value, keepPlain) {
  return value.replace(/\b[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+\b/g, (token) => {
    if (slashTokenHidden(token)) return ' ';
    if (!keepPlain) return token;
    return token.replaceAll('/', ' ');
  });
}

/**
 * @param {string} text
 */
function hasHiddenSlash(text) {
  const re = /\b[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+\b/g;
  let match = re.exec(text);
  while (match) {
    if (slashTokenHidden(match[0])) return true;
    match = re.exec(text);
  }
  return false;
}

/**
 * Drops the leading underscore and keeps the name (`_main` becomes `main`).
 * @param {string} value
 */
function dropLeadingUnderscore(value) {
  return value.replace(/(^|[\s«"(])_([A-Za-z][A-Za-z0-9_]*)/g, '$1$2');
}

/**
 * Any `scheme://` URI (`http`, `https`, `ssh`, `git`, `file`, `ftp`, and the
 * rest), plus `file:`, `ftp:`, `mailto:`, and `data:` when they have no
 * slashes, and `git@host:owner/repo(.git)`. The whole token goes, before a
 * slash token can leave `file:///etc` or `git@host:` behind. A fresh
 * expression each call: a shared `/g` keeps `lastIndex`.
 */
function remotePattern() {
  return /[a-z][a-z0-9+.-]*:\/\/\S*|\b(?:file|ftp|mailto|data):[^\s]*|\bgit@[^\s:@]+:[^\s@]*\/[^\s@]*/gi;
}

/**
 * @param {string} text
 */
function hasRemote(text) {
  return /[a-z][a-z0-9+.-]*:\/\//i.test(text)
    || /\b(?:file|ftp|mailto|data):/i.test(text)
    || /\bgit@[^\s:@]+:[^\s@]*\//i.test(text);
}

/**
 * Removes paths, URLs, ids, secrets, issue numbers, and branch tokens.
 * Commands and titles both pass through here, so a credential is masked once.
 * A plain word pair and a leading underscore are left for the cosmetic pass.
 * @param {string} value
 */
function stripRemoved(value) {
  const stripped = mapSlashTokens(stripPaths(maskSecrets(value))
    .replace(remotePattern(), ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' '), false)
    .replace(/\b[0-9a-f]{7,40}\b/gi, ' ')
    .replace(/\bRefs\s*#\d+\b|\(#\d+\)|#\d+/gi, ' ')
    .replace(/\[redacted\]/gi, ' ');
  return stripPaths(stripped);
}

/**
 * @param {string} value
 */
function maskSecrets(value) {
  let out = value;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, ' ');
  }
  return out;
}

/**
 * @param {string} value
 */
function containsSecret(value) {
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(value)) {
      pattern.lastIndex = 0;
      return true;
    }
  }
  return false;
}

/**
 * @param {string} value
 */
function collapsed(value) {
  return dropLeadingUnderscore(value).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * URLs, ids, SHAs, issue numbers, and branch tokens go.
 * A leading underscore is dropped but the name stays. A plain pair
 * (`client/serveur`, `CI/CD`) stays, and the slash is read as a space.
 * @param {string} value
 */
function stripIdentifiers(value) {
  return dropLeadingUnderscore(mapSlashTokens(stripRemoved(value), true)).replace(/[\u0000-\u001f]+/g, ' ');
}

/**
 * Whitespace, a leading list marker, and a leak check. No length cap.
 * @param {string} cleaned
 */
function preparePhrase(cleaned) {
  let text = cleaned.replace(/\s+/g, ' ').trim();
  text = text.replace(/^(?:\d{1,3}\.\s+)+/, '').replace(/^[:\s./-]+/, '').trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text) || LEAK_RE.test(text) || containsSecret(text)) return '';
  return text;
}

/**
 * @param {string} cleaned
 * @param {number} max
 */
function finishPhrase(cleaned, max) {
  const text = preparePhrase(cleaned);
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1).trim()}…` : text;
}

/**
 * Drops identifiers a voice must not read. The result is a short phrase.
 * @param {unknown} value
 * @param {number} [max]
 */
export function speakable(value, max = 80) {
  if (typeof value !== 'string') return '';
  return finishPhrase(stripIdentifiers(value), max);
}

/**
 * A short command a voice can read, and whether that reading dropped or cut something.
 * `partial` is true when a path, a token, a credential, a branch, or the length cap removed
 * part of the command, or when nothing speakable remains. A leading underscore
 * and a plain pair (`client/serveur`) are not partial: the name stays.
 * `text` is empty when the command cannot be read at all.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {{ text: string, partial: boolean }}
 */
export function speakCommand(value, max = 80) {
  if (typeof value !== 'string') return { text: '', partial: true };
  const prepared = preparePhrase(stripIdentifiers(value));
  const cut = prepared.length > max;
  const text = !prepared ? '' : (cut ? `${prepared.slice(0, max - 1).trim()}…` : prepared);
  if (!text || spokenLeak(text)) return { text: '', partial: true };
  const removed = collapsed(stripRemoved(value)) !== collapsed(value);
  return { text, partial: removed || cut };
}

/**
 * Absolute `/…` and relative `~/…`, `./…`, `../…`. A fresh test each call.
 * @param {string} text
 */
function hasPath(text) {
  return /(?:^|[\s«"(=])\/[A-Za-z0-9._~/-]+/.test(text)
    || /(?:^|[\s«"(=])(?:\.\.\/|\.\/|~\/)/.test(text);
}

/**
 * True when a spoken string still carries an id, a SHA, a URL, a path, a branch,
 * an issue number, a leading list marker, or a leading-underscore name.
 * Any `scheme://` URI counts, and so do `file:`, `ftp:`, `mailto:`, `data:`,
 * and `git@host:owner/repo(.git)`.
 * `~/…`, `./…`, `../…`, and a prefixed or hyphenated branch count too.
 * @param {string} text
 */
export function spokenLeak(text) {
  if (typeof text !== 'string' || text === '') return false;
  return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)
    || hasRemote(text)
    || /\b[0-9a-f]{7,40}\b/i.test(text)
    || hasHiddenSlash(text)
    || hasPath(text)
    || /#\d+/.test(text)
    || /\bRefs\s*#\d+\b/i.test(text)
    || /(^|[\s«"(])_[A-Za-z][A-Za-z0-9_]*/.test(text)
    || /(^|\s)\d{1,3}\.\s/.test(text)
    || containsSecret(text);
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
 * Moves the card to the end of the queue. No tool, no decision journal.
 */
function passOption() {
  const row = option('passer', 'passer cette décision', '', {});
  row.fill = 'skip';
  return row;
}

/**
 * How an approval is read aloud, and whether `autoriser` may be offered.
 * A whole command is the command itself. A partial one says the target
 * cannot be read. A missing command names the tool.
 * @param {Record<string, unknown>} card
 * @returns {{ subject: string, whole: boolean }}
 */
function approvalVoice(card) {
  const raw = card.command;
  if (typeof raw !== 'string' || raw.trim() === '') {
    const tool = speakable(card.tool_name, 40);
    const subject = tool ? `Outil ${tool}, ${UNREADABLE_COMMAND}` : UNREADABLE_COMMAND;
    return { subject, whole: false };
  }
  const read = speakCommand(raw);
  if (read.text && !read.partial) return { subject: read.text, whole: true };
  if (read.text) return { subject: `${ABBREVIATED_COMMAND} : ${read.text}`, whole: false };
  return { subject: UNREADABLE_COMMAND, whole: false };
}

/**
 * @param {Record<string, unknown>} card
 * @param {boolean} [commandWhole] True only when an approval command was read in full.
 */
function decisionOptions(card, commandWhole = false) {
  const id = String(card.id);
  const relay = { id, relay_channel: 'hermes' };
  const skip = passOption();
  if (card.type === 'approval') {
    const deny = option('deux', 'refuser', 'resolve_approval', { id, behavior: 'deny', relay_channel: 'hermes' }, 'deny');
    if (!commandWhole) return [deny, skip];
    return [
      option('un', 'autoriser', 'resolve_approval', { ...relay, behavior: 'allow' }, 'note'),
      deny,
      skip,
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
      skip,
    ];
  }
  const questions = Array.isArray(card.questions) ? card.questions.filter(isPlain) : [];
  const cancel = option('annuler', 'annuler', 'answer_question', { id, cancel: true, relay_channel: 'hermes' });
  if (questions.length !== 1) return [cancel, skip];
  const question = questions[0];
  const text = typeof question.question === 'string' ? question.question : '';
  if (!text) return [cancel, skip];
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
      skip,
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
  choices.push(cancel, skip);
  return choices;
}

/**
 * @param {ReturnType<typeof option>[]} options
 */
function publicActions(options) {
  return options
    .filter((entry) => entry.fill !== 'answer' && entry.fill !== 'skip')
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
 * @param {{ scope: string, slug: string | null }} [input.filter] Omitted means every scope.
 */
export function buildItems(input) {
  const scopeFilter = input.filter ?? { scope: 'global', slug: null };
  const projects = new Map(input.projects.map((project) => [project.slug, project]));
  /** @type {Record<string, number>} */
  const used = {};
  /** @type {Record<string, number>} */
  const dropped = {};
  /** @type {object[]} */
  const items = [];

  /**
   * Counts one in-scope row. Call only after `inScope`, so another scope
   * cannot fill the cap and hide a row this briefing asked for.
   * A row past the cap is counted in `dropped` and said aloud later.
   * @param {string} kind
   */
  function room(kind) {
    const cap = CAPS[kind] ?? 6;
    used[kind] = used[kind] ?? 0;
    if (used[kind] >= cap) {
      dropped[kind] = (dropped[kind] ?? 0) + 1;
      return false;
    }
    used[kind] += 1;
    return true;
  }

  /**
   * @param {string | null} slug
   */
  function project(slug) {
    if (!slug) return undefined;
    const found = projects.get(slug);
    if (found) return found;
    // The list itself failed. Keep the slug so the other sources still match
    // a project scope. The name is the same fallback a row without a name uses.
    if (input.projectsUnread === true && isProject(slug)) {
      return { slug, name: 'ce projet', workspace: null };
    }
    return undefined;
  }

  for (const card of input.cards) {
    if (!isPlain(card) || typeof card.id !== 'string') continue;
    const kind = card.type === 'series_plan' || card.type === 'approval' || card.type === 'question'
      ? card.type
      : '';
    if (!kind) continue;
    const slug = projectOfAgent(typeof card.agent === 'string' ? card.agent : null);
    const where = placeOf(project(slug));
    if (!inScope(scopeFilter, where)) continue;
    if (!room(kind)) continue;
    const voice = kind === 'approval' ? approvalVoice(card) : null;
    const options = decisionOptions(card, voice ? voice.whole : false);
    const questions = Array.isArray(card.questions) ? card.questions.filter(isPlain) : [];
    const firstQuestion = questions.length > 0 ? speakable(questions[0].question, 80) : '';
    let title = '';
    let why = 'Une question attend une réponse.';
    let subject = '';
    if (kind === 'series_plan') {
      title = speakable(isPlain(card.plan) ? card.plan.title : '', 80);
      why = 'Un chantier attend un go.';
      subject = title;
    } else if (kind === 'approval') {
      title = voice.subject;
      why = 'Une autorisation attend un choix.';
      subject = voice.subject;
    } else if (questions.length > 1) {
      title = firstQuestion;
      why = `Un formulaire de ${numberWord(questions.length)} questions se remplit dans l'application.`;
      subject = `Ce formulaire a ${numberWord(questions.length)} questions, il se remplit dans l'application.`;
      if (firstQuestion) subject = `${subject} ${firstQuestion}`;
    } else {
      title = firstQuestion;
      subject = firstQuestion;
    }
    items.push(item(`card:${card.id}`, kind, where, title, why, options, true, subject));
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
    if (!kind) continue;
    const slug = projectOfAgent(typeof mission.agent_name === 'string' ? mission.agent_name : null);
    const where = placeOf(project(slug));
    if (!inScope(scopeFilter, where)) continue;
    if (!room(kind)) continue;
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
    if (!kind) continue;
    const slug = typeof task.project === 'string' && isProject(task.project) ? task.project : null;
    const where = placeOf(project(slug));
    if (!inScope(scopeFilter, where)) continue;
    if (!room(kind)) continue;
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
    const where = placeOf(project(pull.slug));
    if (!inScope(scopeFilter, where)) continue;
    if (!room(kind)) continue;
    const title = speakable(pull.title, 80);
    const why = pull.ready ? 'Une demande de fusion est prête.' : 'Une demande attend une revue.';
    const message = pull.ready
      ? `Le projet ${where.name} a une demande de fusion prête, numéro ${pull.number}. Fusionne-la si la revue est passée.`
      : `Le projet ${where.name} a une demande en revue, numéro ${pull.number}. Fais avancer la revue.`;
    items.push(item(`pr:${pull.slug}#${pull.number}`, kind, where, title, why, pilotAction(pull.slug, message), false));
  }

  items.sort((a, b) => a.rank - b.rank || String(a.object_key).localeCompare(String(b.object_key)));
  items.dropped = dropped;
  return items;
}

/**
 * @param {string} objectKey
 * @param {string} kind
 * @param {ReturnType<typeof placeOf>} where
 * @param {string} title
 * @param {string} why
 * @param {ReturnType<typeof option>[]} options
 * @param {boolean} decision
 * @param {string} [subject]
 */
function item(objectKey, kind, where, title, why, options, decision, subject = '') {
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
    subject,
    state: STATE[kind] ?? 'en cours',
    place: where.place,
    name: where.name,
    options,
  };
}

/**
 * One source row for a stored object key. Kind caps and the 24-point cap
 * do not apply: the marker names this object, not a place in the list.
 * @param {object} snapshot
 * @param {string} objectKey
 */
function snapshotOf(snapshot, objectKey) {
  if (!snapshot || typeof objectKey !== 'string' || !objectKey) return null;
  const base = {
    projects: snapshot.projects,
    projectsUnread: snapshot.projectsUnread === true,
    missions: [],
    tasks: [],
    cards: [],
    pulls: [],
    sinceMs: snapshot.sinceMs,
    now: snapshot.now,
  };
  if (objectKey.startsWith('card:')) {
    const id = objectKey.slice('card:'.length);
    const card = (Array.isArray(snapshot.cards) ? snapshot.cards : []).find((row) => isPlain(row) && row.id === id);
    if (!card) return null;
    return { ...base, cards: [card] };
  }
  if (objectKey.startsWith('mission:')) {
    const id = objectKey.slice('mission:'.length);
    const mission = (Array.isArray(snapshot.missions) ? snapshot.missions : []).find((row) => isPlain(row) && row.id === id);
    if (!mission) return null;
    return { ...base, missions: [mission] };
  }
  if (objectKey.startsWith('task:')) {
    const id = objectKey.slice('task:'.length);
    const task = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).find((row) => isPlain(row) && row.id === id);
    if (!task) return null;
    return { ...base, tasks: [task] };
  }
  if (objectKey.startsWith('pr:')) {
    const body = objectKey.slice('pr:'.length);
    const mark = body.lastIndexOf('#');
    if (mark < 1) return null;
    const slug = body.slice(0, mark);
    const number = Number(body.slice(mark + 1));
    const pull = (Array.isArray(snapshot.pulls) ? snapshot.pulls : []).find((row) => row && row.slug === slug && row.number === number);
    if (!pull) return null;
    return { ...base, pulls: [pull] };
  }
  return null;
}

/**
 * The briefing item for a marker the capped list left out.
 * A consumed marker stays unresolved: the claim is not tried again.
 * @param {{ snapshot?: object, filter?: ReturnType<typeof parseScope>, stored?: object[], clock?: number }} loaded
 * @param {unknown} handle
 */
function entryFromObject(loaded, handle) {
  if (!loaded || typeof handle !== 'string') return null;
  const stored = Array.isArray(loaded.stored) ? loaded.stored : [];
  const row = stored.find((item) => item && item.handle === handle);
  if (!row || typeof row.object_key !== 'string') return null;
  const only = snapshotOf(loaded.snapshot, row.object_key) ?? storedPullSnapshot(loaded, row);
  if (!only) return null;
  const built = buildItems({ ...only, filter: loaded.filter });
  const found = built.find((item) => item.object_key === row.object_key);
  if (!found) return null;
  const [entry] = assignHandles([found], stored, loaded.clock);
  if (!entry || entry.consumed) return null;
  return entry;
}

/**
 * A live pull marker the in-memory snapshot does not list. The row stored
 * with the marker is enough, and only while that marker is still inside
 * the session window.
 * @param {{ snapshot?: object, clock?: number }} loaded
 * @param {{ object_key?: string, updated_at?: number, pull_json?: string }} row
 */
function storedPullSnapshot(loaded, row) {
  if (!row || typeof row.object_key !== 'string' || !row.object_key.startsWith('pr:')) return null;
  const clock = Number(loaded && loaded.clock);
  const at = Number(row.updated_at);
  if (!Number.isFinite(clock) || !Number.isFinite(at) || clock - at > REPORT_TTL_MS) return null;
  const pull = parseStoredPull(row.pull_json);
  if (!pull || `pr:${pull.slug}#${pull.number}` !== row.object_key) return null;
  const snapshot = loaded && loaded.snapshot ? loaded.snapshot : {};
  return {
    projects: snapshot.projects,
    projectsUnread: snapshot.projectsUnread === true,
    missions: [],
    tasks: [],
    cards: [],
    pulls: [pull],
    sinceMs: snapshot.sinceMs,
    now: snapshot.now,
  };
}

/**
 * @param {ReturnType<typeof buildItems>} items
 * @param {{ object_key: string, handle: string, consumed: number }[]} rows
 * @param {number} now
 */
export function assignHandles(items, rows, now) {
  const live = rows.filter((row) => now - Number(row.updated_at) <= REPORT_TTL_MS || row.updated_at === undefined);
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
    const deferred = prev ? deferredAt(prev.deferred_at) : 0;
    return { ...entry, handle, consumed: prev ? Number(prev.consumed) === 1 : false, deferred_at: deferred };
  });
}

/**
 * @param {unknown} value
 */
function deferredAt(value) {
  return positiveMs(value);
}

/**
 * A stored instant. Zero means the column is empty.
 * @param {unknown} value
 */
function positiveMs(value) {
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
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
 * @param {string[]} [notices] Sentences the voice must hear, such as an unread task list.
 */
export function renderSpoken(items, githubNote, notices = []) {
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
  if (totals.review) summary.push(totals.review === 1 ? 'une demande attend une revue' : `${numberWord(totals.review)} demandes attendent une revue`);
  if (totals.active) summary.push(totals.active === 1 ? 'un travail est en cours' : `${numberWord(totals.active)} travaux sont en cours`);
  if (totals.pending) summary.push(totals.pending === 1 ? 'un travail est en attente de démarrage' : `${numberWord(totals.pending)} travaux sont en attente de démarrage`);
  if (summary.length === 0) bits.push('Rien à signaler sur la période.');
  else bits.push(`${summary[0].charAt(0).toUpperCase()}${summary[0].slice(1)}${summary.length > 1 ? `, ${summary.slice(1).join(', ')}` : ''}.`);
  const spokenItems = items.slice(0, SPOKEN_POINTS);
  for (const entry of spokenItems) {
    const n = String(entry.handle).slice('point-'.length);
    const title = entry.title_spoken ? ` : ${entry.title_spoken}` : '';
    const body = `${entry.why.replace(/\.$/, '')}${title}`;
    const end = body.endsWith('…') ? '' : '.';
    bits.push(`Point ${n}, ${priorityWord(entry.priority)}, ${entry.place}. ${body}${end}`);
  }
  if (items.length > spokenItems.length) {
    const rest = items.length - spokenItems.length;
    bits.push(rest === 1 ? 'Et un autre point.' : `Et ${numberWord(rest)} autres points.`);
  }
  if (githubNote) bits.push(githubNote);
  for (const notice of notices) bits.push(notice);
  bits.push(closing(decisions));
  return bits.join(' ');
}

/**
 * @param {object[]} items
 */
function countOf(items) {
  /** @type {Record<string, number>} */
  const totals = {
    decisions: 0, failed: 0, blocked: 0, ready: 0, review: 0, active: 0, pending: 0, done: 0, points: items.length,
  };
  for (const entry of items) {
    if (entry.decision) totals.decisions += 1;
    if (entry.kind === 'mission_failed') totals.failed += 1;
    if (entry.kind === 'task_blocked') totals.blocked += 1;
    if (entry.kind === 'pr_ready') totals.ready += 1;
    if (entry.kind === 'pr_review') totals.review += 1;
    if (entry.kind === 'mission_running' || entry.kind === 'task_active') totals.active += 1;
    if (entry.kind === 'task_pending') totals.pending += 1;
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
      projects[key] = { decisions: 0, failed: 0, blocked: 0, ready: 0, review: 0, active: 0, pending: 0, done: 0 };
    }
    const row = projects[key];
    if (entry.decision) row.decisions += 1;
    if (entry.kind === 'mission_failed') row.failed += 1;
    if (entry.kind === 'task_blocked') row.blocked += 1;
    if (entry.kind === 'pr_ready') row.ready += 1;
    if (entry.kind === 'pr_review') row.review += 1;
    if (entry.kind === 'mission_running' || entry.kind === 'task_active') row.active += 1;
    if (entry.kind === 'task_pending') row.pending += 1;
    if (entry.kind === 'mission_done') row.done += 1;
  }
  return { totals: countOf(items), projects };
}

/**
 * @param {object} entry
 * @param {number} index
 * @param {number} total
 */
/**
 * @param {string} text
 */
function spokenSentence(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function renderDecision(entry, index, total) {
  const options = entry.options.map((choice) => `${choice.key}, ${choice.label_spoken}`).join(' ; ');
  const subject = spokenSentence(entry.subject || entry.title_spoken || entry.why);
  const spoken = `Décision ${index} sur ${total}, ${entry.place}. ${subject} Options : ${options}.`;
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
  const waiting = scoped.filter((entry) => entry.decision && !entry.consumed);
  const fresh = waiting.filter((entry) => !entry.deferred_at);
  const deferred = waiting
    .filter((entry) => entry.deferred_at)
    .sort((a, b) => a.deferred_at - b.deferred_at || String(a.object_key).localeCompare(String(b.object_key)));
  return [...fresh, ...deferred];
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
/**
 * @param {() => number} [now]
 * @param {{ run?: typeof runCommand, budgetMs?: number, parallel?: number }} [deps]
 */
export function createGithubPulls(now = Date.now, deps = {}) {
  const run = deps.run ?? runCommand;
  const budgetMs = deps.budgetMs ?? GITHUB_BUDGET_MS;
  const parallel = deps.parallel ?? GITHUB_PARALLEL;
  /** @type {Map<string, { at: number, pulls: object[], error: boolean, truncated?: boolean }>} */
  const cache = new Map();
  /** @type {Map<string, { at: number, repo: string | null, unrecognized: boolean }>} */
  const origins = new Map();
  return async function pulls(projects) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    /** @type {object[]} */
    const found = [];
    /** @type {{ slug: string }[]} */
    const unrecognized = [];
    /** @type {{ slug: string }[]} */
    const truncated = [];
    let failed = false;
    /** @type {Map<string, Promise<{ pulls: object[], error: boolean, timedOut: boolean }>>} */
    const reading = new Map();
    try {
      await mapLimit(projects, parallel, async (project) => {
        if (ac.signal.aborted) {
          failed = true;
          return;
        }
        const cwd = project && typeof project.cwd === 'string' ? project.cwd : '';
        let known = cwd ? origins.get(cwd) : undefined;
        if (!known || now() - known.at >= GITHUB_CACHE_MS) {
          const looked = await repoOf(cwd || null, run, ac.signal);
          if (looked.outage === true || looked.timedOut) {
            failed = true;
            return;
          }
          known = { at: now(), repo: looked.repo, unrecognized: looked.unrecognized === true };
          if (cwd) origins.set(cwd, known);
        }
        if (known.unrecognized) {
          if (project && typeof project.slug === 'string' && project.slug) unrecognized.push({ slug: project.slug });
          return;
        }
        if (!known.repo) return;
        const hit = cache.get(known.repo);
        if (hit && now() - hit.at < GITHUB_CACHE_MS) {
          if (hit.error) failed = true;
          if (hit.truncated) noteTruncated(truncated, project);
          found.push(...hit.pulls.map((pull) => ({ ...pull, slug: project.slug })));
          return;
        }
        if (ac.signal.aborted) {
          failed = true;
          return;
        }
        let pending = reading.get(known.repo);
        if (!pending) {
          pending = listPulls(known.repo, run, ac.signal);
          reading.set(known.repo, pending);
        }
        const read = await pending;
        reading.delete(known.repo);
        if (read.timedOut) {
          failed = true;
          return;
        }
        cache.set(known.repo, {
          at: now(),
          pulls: read.pulls,
          error: read.error,
          truncated: read.truncated === true,
        });
        if (read.error) failed = true;
        if (read.truncated === true) noteTruncated(truncated, project);
        found.push(...read.pulls.map((pull) => ({ ...pull, slug: project.slug })));
      });
    } finally {
      clearTimeout(timer);
    }
    if (ac.signal.aborted) failed = true;
    unrecognized.sort((a, b) => a.slug.localeCompare(b.slug));
    truncated.sort((a, b) => a.slug.localeCompare(b.slug));
    return { pulls: found, unavailable: failed, unrecognized, truncated };
  };
}

/**
 * A full pull page belongs to the project that owns the repository.
 * @param {{ slug: string }[]} truncated
 * @param {{ slug?: string }} project
 */
function noteTruncated(truncated, project) {
  if (!project || typeof project.slug !== 'string' || !project.slug) return;
  truncated.push({ slug: project.slug });
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} fn
 */
async function mapLimit(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return;
  let cursor = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      const current = cursor;
      cursor += 1;
      if (current >= items.length) return;
      await fn(items[current]);
    }
  }));
}

/**
 * Quiet only for a project with no configured cwd, or a repository whose
 * `origin` is absent (git exit 2). Every other miss is an outage, and the
 * briefing says GitHub could not be read.
 * @param {string | null} cwd
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 * @returns {Promise<{ repo: string | null, timedOut: boolean, unrecognized: boolean, outage: boolean }>}
 */
async function repoOf(cwd, run, signal) {
  const quiet = () => ({ repo: null, timedOut: false, unrecognized: false, outage: false });
  const outage = (timedOut = false) => ({ repo: null, timedOut, unrecognized: false, outage: true });
  if (cwd == null || cwd === '') return quiet();
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0') || cwd.includes('..')) {
    return outage();
  }
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return outage();
  } catch {
    return outage();
  }
  if (signal.aborted) return outage(true);
  let remote;
  try {
    remote = await run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], 4000, signal, cwd);
  } catch {
    return outage();
  }
  // `code` -1 with no deadline means `git` did not run (missing binary,
  // ENOENT, or a directory the process could not use). Same outage as a
  // timeout. Exit 2 is git's code for "No such remote". Any other status
  // failed to read the remote.
  if (!remote) return outage();
  if (remote.timedOut || remote.code === -1) return outage(true);
  if (remote.code === 2) return quiet();
  if (remote.code !== 0) return outage();
  const text = typeof remote.out === 'string' ? remote.out.trim() : '';
  const repo = githubRepo(text);
  return { repo, timedOut: false, unrecognized: repo === null, outage: false };
}

/**
 * `owner/repo` when the origin is GitHub. Null for any other remote.
 * `ssh://git@github.com/owner/repo.git` and `ssh://git@github.com:22/owner/repo` count.
 * @param {string} url
 * @returns {string | null}
 */
export function githubRepo(url) {
  const https = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (https) return `${https[1]}/${https[2]}`;
  const scp = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (scp) return `${scp[1]}/${scp[2]}`;
  const ssh = /^ssh:\/\/git@github\.com(?::\d+)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  return null;
}

/**
 * @param {string} repo
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 */
async function listPulls(repo, run, signal) {
  let ran;
  try {
    ran = await run('gh', [
      'pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(GITHUB_PR_LIMIT),
      '--json', 'number,title,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup',
    ], 8000, signal);
  } catch {
    return { pulls: [], error: true, timedOut: false };
  }
  if (!ran) return { pulls: [], error: true, timedOut: false };
  if (ran.timedOut) return { pulls: [], error: true, timedOut: true };
  if (ran.code !== 0) return { pulls: [], error: true, timedOut: false };
  return { ...parseGhPulls(ran.out), timedOut: false };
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
    return { pulls: [], error: true, truncated: false };
  }
  if (!Array.isArray(parsed)) return { pulls: [], error: true, truncated: false };
  const truncated = parsed.length >= GITHUB_PR_LIMIT;
  /** @type {object[]} */
  const pulls = [];
  for (const row of parsed) {
    if (!isPlain(row) || !Number.isInteger(row.number) || row.number < 1 || row.isDraft === true) continue;
    const decision = typeof row.reviewDecision === 'string' ? row.reviewDecision : '';
    const clean = row.mergeStateStatus === 'CLEAN' && checksGreen(row.statusCheckRollup);
    let ready = false;
    let review = false;
    if (decision === 'APPROVED') ready = clean;
    else if (decision === 'REVIEW_REQUIRED' || decision === 'CHANGES_REQUESTED') review = true;
    else if (decision === '') {
      ready = clean;
      review = !clean;
    }
    if (!ready && !review) continue;
    pulls.push({
      number: row.number,
      title: typeof row.title === 'string' ? row.title.slice(0, 200) : '',
      ready,
    });
  }
  return { pulls, error: false, truncated };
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
 * @param {AbortSignal} [signal]
 * @param {string} [cwd] Working directory. Unreadable there, `git` does not start.
 * @returns {Promise<{ code: number, out: string, timedOut: boolean }>}
 */
function runCommand(cmd, args, timeoutMs, signal, cwd) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, out: '', timedOut: true });
      return;
    }
    let settled = false;
    let out = '';
    const env = { ...process.env, NO_COLOR: '1', CLICOLOR: '0' };
    delete env.FORCE_COLOR;
    delete env.CLICOLOR_FORCE;
    delete env.GH_FORCE_TTY;
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      cwd: typeof cwd === 'string' && cwd ? cwd : undefined,
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      child.kill();
      finish({ code: -1, out: '', timedOut: true });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: -1, out: '', timedOut: true });
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      if (out.length < 200_000) out += chunk;
    });
    child.on('error', () => finish({ code: -1, out: '', timedOut: false }));
    child.on('close', (code) => finish({ code: code ?? -1, out, timedOut: false }));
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
  const listed = options.sql.prepare(
    'SELECT object_key, handle, consumed, updated_at, deferred_at, pull_json FROM host_report_handles',
  );
  const markerOf = options.sql.prepare(
    'SELECT object_key, since_ms, scope, slug FROM host_report_handles WHERE handle = ?',
  );
  const save = options.sql.prepare(`
    INSERT INTO host_report_handles (object_key, handle, consumed, updated_at, since_ms, scope, slug, pull_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(object_key) DO UPDATE SET
      handle = excluded.handle,
      since_ms = excluded.since_ms,
      scope = excluded.scope,
      slug = excluded.slug,
      pull_json = COALESCE(excluded.pull_json, host_report_handles.pull_json),
      updated_at = CASE
        WHEN host_report_handles.consumed = 1 THEN host_report_handles.updated_at
        ELSE excluded.updated_at
      END
  `);
  const storedPulls = options.sql.prepare(
    'SELECT object_key, scope, slug, updated_at, pull_json FROM host_report_handles WHERE pull_json IS NOT NULL',
  );
  const clearPull = options.sql.prepare(
    'UPDATE host_report_handles SET pull_json = NULL WHERE object_key = ?',
  );
  // One row, and only while it is still free. A second decide matches nothing.
  const claim = options.sql.prepare(
    'UPDATE host_report_handles SET consumed = 1, updated_at = ? WHERE object_key = ? AND consumed = 0',
  );
  const release = options.sql.prepare(
    'UPDATE host_report_handles SET consumed = 0 WHERE object_key = ? AND consumed = 1',
  );
  const defer = options.sql.prepare('UPDATE host_report_handles SET deferred_at = ? WHERE object_key = ? AND consumed = 0');
  /**
   * Pulls of each scope that actually called GitHub. A later, narrower
   * briefing must not erase the pulls a live handle from another scope needs.
   * `decide` reloads that scope and does not call GitHub again. The map is
   * empty after a restart; the pull row stored on the marker fills it.
   * `complete` is a read that reached GitHub and was not cut short. A later
   * unavailable or partial read leaves that list in place.
   * @type {Map<string, { at: number, pulls: object[], complete: boolean }>}
   */
  const pullMemory = new Map();

  /**
   * The period of this call, or the period stored with `handle` when the
   * call does not repeat `since`. `decide` finds a point from a longer briefing.
   * @param {Record<string, unknown>} args
   * @param {number} clock
   */
  function sinceFor(args, clock) {
    if (args.since !== undefined || typeof args.handle !== 'string') return parseSince(args.since, clock);
    const row = markerOf.get(args.handle);
    const stored = positiveMs(row ? row.since_ms : 0);
    return stored || parseSince(undefined, clock);
  }

  /**
   * The scope of this call, or the scope stored with `handle` when the call
   * names neither `scope` nor `slug`. `decide` stays in the briefing that
   * issued the marker.
   * @param {Record<string, unknown>} args
   */
  function scopeFor(args) {
    if (args.scope !== undefined || args.slug !== undefined || typeof args.handle !== 'string') {
      return parseScope(args);
    }
    const row = markerOf.get(args.handle);
    const scope = row && typeof row.scope === 'string' ? row.scope : '';
    if (scope !== 'global' && scope !== 'workspace' && scope !== 'project') return parseScope(args);
    if (scope === 'global') return { scope: 'global', slug: null };
    if (typeof row.slug !== 'string' || !row.slug) return parseScope(args);
    return parseScope({ scope, slug: row.slug });
  }

  /**
   * @param {Record<string, unknown>} [args]
   * @param {boolean} [readGithub] False for the decision queue: cards, missions, and tasks are enough.
   */
  async function load(args = {}, readGithub = true) {
    const clock = now();
    forget.run(clock - REPORT_TTL_MS);
    const filter = scopeFor(args);
    const sinceMs = sinceFor(args, clock);
    const snapshot = await gather(clock, sinceMs, readGithub, filter);
    const rows = listed.all();
    const stored = Array.isArray(rows) ? rows : [];
    // A consumed marker is already handled. Drop it before kind caps and the
    // 24 places, or the treated row keeps its seat until the marker expires
    // and the next point stays hidden.
    const open = omitConsumed(snapshot, consumedKeys(stored));
    const built = buildItems({ ...open, now: clock, sinceMs, filter });
    // Scope first, then the caps. Kind caps inside buildItems ignore other
    // scopes. This slice is the same rule for the 24 places. A cut is reported.
    const ranked = built.filter((entry) => inScope(filter, entry));
    const scoped = ranked.slice(0, ITEM_CAP);
    const assigned = assignHandles(scoped, stored, clock);
    for (const entry of assigned) {
      const prev = stored.find((row) => row.object_key === entry.object_key);
      // An incomplete read must not overwrite a pull row already stored.
      const kept = snapshot.pullsComplete !== true
        && prev
        && typeof prev.pull_json === 'string'
        && prev.pull_json;
      save.run(
        entry.object_key,
        entry.handle,
        prev && Number(prev.consumed) === 1 ? 1 : 0,
        clock,
        sinceMs,
        filter.scope,
        filter.slug,
        kept ? null : pullJsonOf(entry, snapshot.pulls),
      );
    }
    if (snapshot.pullsComplete === true) {
      dropAbsentPulls(filter, snapshot.pulls, snapshot.pullsTruncated);
    }
    const visible = assigned.filter((entry) => !entry.consumed);
    const unrecognized = scopeUnrecognized(snapshot.unrecognized, snapshot.projects, filter);
    const omissions = [
      ...(Array.isArray(snapshot.omissions) ? snapshot.omissions : []),
      ...capNotices(built.dropped, ranked.length - scoped.length),
    ];
    return {
      visible,
      note: snapshot.note,
      omissions,
      unrecognized,
      projects: snapshot.projects,
      snapshot,
      filter,
      stored,
      clock,
    };
  }

  /**
   * Object keys whose marker is already claimed.
   * @param {{ object_key?: string, consumed?: number }[]} stored
   */
  function consumedKeys(stored) {
    /** @type {Set<string>} */
    const keys = new Set();
    for (const row of stored) {
      if (!row || Number(row.consumed) !== 1 || typeof row.object_key !== 'string' || !row.object_key) continue;
      keys.add(row.object_key);
    }
    return keys;
  }

  /**
   * Source rows of consumed markers. Kind caps and the 24-place slice then
   * see only what is still open. The full snapshot stays available so a
   * marker can still be read from its object.
   * @param {object} snapshot
   * @param {Set<string>} taken
   */
  function omitConsumed(snapshot, taken) {
    if (taken.size === 0) return snapshot;
    return {
      ...snapshot,
      cards: omitKeyed(snapshot.cards, taken, (card) => (isPlain(card) && typeof card.id === 'string' ? `card:${card.id}` : '')),
      missions: omitKeyed(snapshot.missions, taken, (mission) => (
        isPlain(mission) && typeof mission.id === 'string' && mission.id ? `mission:${mission.id}` : ''
      )),
      tasks: omitKeyed(snapshot.tasks, taken, (task) => (isPlain(task) && typeof task.id === 'string' ? `task:${task.id}` : '')),
      pulls: omitKeyed(snapshot.pulls, taken, (pull) => (
        pull && typeof pull.slug === 'string' && Number.isInteger(pull.number) ? `pr:${pull.slug}#${pull.number}` : ''
      )),
    };
  }

  /**
   * @param {unknown} rows
   * @param {Set<string>} taken
   * @param {(row: object) => string} keyOf
   */
  function omitKeyed(rows, taken, keyOf) {
    if (!Array.isArray(rows)) return [];
    return rows.filter((row) => {
      const key = keyOf(row);
      return !key || !taken.has(key);
    });
  }

  /**
   * @param {number} clock
   * @param {number} sinceMs
   * @param {boolean} readGithub
   * @param {ReturnType<typeof parseScope>} filter
   */
  async function gather(clock, sinceMs, readGithub, filter) {
    const projectResult = await loadProjects(options.client, log);
    const projects = projectResult.projects;
    // Other scopes must not spend the shared GitHub budget before this one.
    const githubProjects = projects.filter((project) => inScope(filter, {
      project: project.slug,
      workspace: project.workspace ?? null,
    }));
    const pullPromise = readGithub ? loadPulls(github, githubProjects, log) : Promise.resolve(null);
    const [missionResult, taskResult, cardResult, pullResult] = await Promise.all([
      loadMissions(options.ctx, projects, filter, log),
      loadTasks(options.ctx, log),
      loadCards(options.ctx, log),
      pullPromise,
    ]);
    let pulls = [];
    let note = null;
    let pullsComplete = false;
    /** @type {{ source: string, slug: string, spoken: string }[]} */
    const pullOmissions = [];
    const remembered = pullMemory.get(pullKey(filter));
    if (pullResult) {
      const truncated = Array.isArray(pullResult.truncated) ? pullResult.truncated : [];
      const incomplete = pullResult.unavailable === true || truncated.length > 0;
      const previous = remembered
        && remembered.complete === true
        && clock - remembered.at <= REPORT_TTL_MS
        ? remembered
        : null;
      // Keep the last complete list. The outage or the cut page is only a note.
      if (incomplete && previous) {
        pulls = previous.pulls.slice();
        pullMemory.set(pullKey(filter), { at: clock, pulls, complete: true });
      } else {
        pulls = Array.isArray(pullResult.pulls) ? pullResult.pulls : [];
        pullsComplete = !incomplete;
        pullMemory.set(pullKey(filter), { at: clock, pulls, complete: pullsComplete });
      }
      note = pullResult.unavailable ? GITHUB_SENTENCE : null;
      const named = projects.map(({ slug, name, workspace }) => ({ slug, name, workspace }));
      for (const row of scopeUnrecognized(pullResult.truncated, named, filter)) {
        pullOmissions.push({ source: 'pulls', slug: row.slug, spoken: PULL_UNREAD });
      }
    } else if (remembered && clock - remembered.at <= REPORT_TTL_MS) {
      pulls = remembered.pulls;
    } else {
      pulls = pullsFromStore(filter, clock);
    }
    return {
      projects: projects.map(({ slug, name, workspace }) => ({ slug, name, workspace })),
      missions: missionResult.rows,
      tasks: taskResult.rows,
      omissions: [
        ...(projectResult.unavailable ? [{ source: 'projects', spoken: PROJECT_UNREAD }] : []),
        ...missionResult.omissions,
        ...taskResult.omissions,
        ...cardResult.omissions,
        ...pullOmissions,
      ],
      projectsUnread: projectResult.unavailable === true,
      cards: cardResult.cards,
      pulls,
      note,
      unrecognized: pullResult ? pullResult.unrecognized : [],
      pullsComplete,
      pullsTruncated: pullResult && Array.isArray(pullResult.truncated) ? pullResult.truncated : [],
      sinceMs,
      now: clock,
    };
  }

  /**
   * Pull rows saved with live markers of this scope. Used when the process
   * has no in-memory copy, which is every restart.
   * @param {ReturnType<typeof parseScope>} filter
   * @param {number} clock
   */
  function pullsFromStore(filter, clock) {
    const key = pullKey(filter);
    const rows = storedPulls.all();
    /** @type {object[]} */
    const pulls = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || pullKey({ scope: row.scope, slug: row.slug }) !== key) continue;
      if (clock - Number(row.updated_at) > REPORT_TTL_MS) continue;
      const pull = parseStoredPull(row.pull_json);
      if (pull) pulls.push(pull);
    }
    return pulls;
  }

  /**
   * A complete read is the new truth for this scope. A pull that was not
   * listed is no longer resolvable after a restart. The caller skips this
   * when the read was unavailable or the page was partial.
   * @param {ReturnType<typeof parseScope>} filter
   * @param {object[]} pulls
   * @param {{ slug?: string }[]} truncated
   */
  function dropAbsentPulls(filter, pulls, truncated) {
    const key = pullKey(filter);
    /** @type {Set<string>} */
    const live = new Set();
    for (const pull of Array.isArray(pulls) ? pulls : []) {
      if (!pull || !isProject(pull.slug) || !Number.isInteger(pull.number) || pull.number < 1) continue;
      live.add(`pr:${pull.slug}#${pull.number}`);
    }
    /** @type {Set<string>} */
    const skipped = new Set();
    for (const row of Array.isArray(truncated) ? truncated : []) {
      if (row && typeof row.slug === 'string' && row.slug) skipped.add(row.slug);
    }
    const rows = storedPulls.all();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.object_key !== 'string') continue;
      if (pullKey({ scope: row.scope, slug: row.slug }) !== key) continue;
      if (live.has(row.object_key)) continue;
      const mark = row.object_key.lastIndexOf('#');
      const slug = row.object_key.startsWith('pr:') && mark > 3 ? row.object_key.slice(3, mark) : '';
      if (skipped.has(slug)) continue;
      clearPull.run(row.object_key);
    }
  }

  /**
   * The next decision after this one, or the empty queue.
   * @param {Record<string, unknown>} args
   */
  async function following(args) {
    const again = await load(args, false);
    const rest = queue(again.visible);
    if (rest.length === 0) {
      return { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 };
    }
    return renderDecision(rest[0], 1, rest.length);
  }

  return {
    /**
     * @param {Record<string, unknown>} args
     */
    async activity(args) {
      const { visible, note, omissions, unrecognized, projects } = await load(args);
      const spoken = renderSpoken(
        visible,
        joinNotes(note, unrecognizedNote(unrecognized, projects)),
        uniqueSpoken(omissions),
      );
      return {
        spoken,
        items: visible.map(publicItem),
        counts: counts(visible),
        omissions,
        unrecognized,
      };
    },
    /**
     * @param {Record<string, unknown>} args
     */
    async next(args) {
      const { visible } = await load(args, false);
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
      const loaded = await load(args, false);
      const { visible } = loaded;
      const waiting = queue(visible);
      const entry = waiting.find((item) => item.handle === args.handle)
        ?? visible.find((item) => item.handle === args.handle)
        ?? entryFromObject(loaded, args.handle);
      if (!entry) throw new PluginMissionError('invalid', 'unknown handle');
      const choice = entry.options.find((item) => item.key === args.choice);
      if (!choice) throw new PluginMissionError('invalid', 'unknown choice');
      if (choice.fill === 'skip') {
        defer.run(now(), entry.object_key);
        const again = await load(args, false);
        const rest = queue(again.visible);
        const next = rest.length === 0
          ? { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 }
          : renderDecision(rest[0], 1, rest.length);
        return { spoken: 'C\'est passé.', next };
      }
      const comment = typeof args.comment === 'string' ? args.comment : undefined;
      const filled = applyComment(choice.arguments, choice, comment);
      const tool = runners.get(choice.tool);
      if (!tool) throw new PluginMissionError('invalid', 'unknown action');
      const validated = validateInput(tool.inputSchema, filled);
      if (!validated.ok) throw new PluginMissionError('invalid', validated.message);
      const claimed = claim.run(now(), entry.object_key);
      if (!claimed || Number(claimed.changes) !== 1) throw new PluginMissionError('invalid', 'unknown handle');
      let result;
      try {
        result = await tool.run(options.ctx, validated.value, caller);
      } catch (err) {
        // A throw from the mutator itself does not say whether it landed.
        if (isEffectUnknown(err)) {
          let next = { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 };
          try {
            next = await following(args);
          } catch {
            // The mutator may have landed. Keep that sentence, and the claim.
          }
          return { spoken: 'L\'action est peut-être partie.', next };
        }
        release.run(entry.object_key);
        throw err;
      }
      let next;
      let followUnread = false;
      try {
        next = await following(args);
      } catch {
        // The action has already returned. Keep the claim and say the result.
        followUnread = true;
        next = { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 };
      }
      const sentence = resultSentence(result, choice);
      /** @type {{ spoken: string, next: object, mission_id?: string }} */
      const payload = {
        spoken: followUnread
          ? `${sentence.replace(/\.$/, '')}. La décision suivante n'a pas pu être lue.`
          : sentence,
        next,
      };
      if (isPlain(result) && result.status_unread === true && typeof result.mission_id === 'string' && result.mission_id) {
        payload.mission_id = result.mission_id;
      }
      return payload;
    },
  };
}

/**
 * @param {unknown} result
 * @param {ReturnType<typeof option>} choice
 */
function resultSentence(result, choice) {
  const row = isPlain(result) ? result : {};
  let sentence = 'C\'est fait.';
  if (choice.key === 'annuler') sentence = 'C\'est annulé.';
  else if (choice.key === 'lancer' && choice.tool === 'answer_question') sentence = 'Le chantier est lancé.';
  else if (row.status === 'answered' || row.status === 'allow') {
    sentence = choice.tool === 'resolve_approval' ? 'C\'est autorisé.' : 'C\'est répondu.';
  } else if (row.status === 'cancelled') sentence = 'C\'est annulé.';
  else if (row.status === 'deny') sentence = 'C\'est refusé.';
  else if (choice.tool === 'stop_mission') sentence = 'La mission est arrêtée.';
  else if (choice.tool === 'move_task') sentence = 'La tâche est relancée.';
  else if (choice.tool === 'ask_main') sentence = 'Le pilote est lancé.';
  if (row.status_unread === true) {
    return `${sentence.replace(/\.$/, '')}, mais son statut n'a pas pu être lu.`;
  }
  return sentence;
}

/**
 * @param {{ request: Function }} client
 * @param {(message: string) => void} log
 * @returns {Promise<{ projects: { slug: string, name: string, workspace: string | null, cwd: string | null }[], unavailable: boolean }>}
 */
async function loadProjects(client, log) {
  /** @type {{ status: number, json: unknown }} */
  let result;
  try {
    result = await client.request('GET', '/api/projects');
  } catch {
    log('report project list is unreadable');
    return { projects: [], unavailable: true };
  }
  if (!result || result.status !== 200 || !isPlain(result.json) || !Array.isArray(result.json.projects)) {
    log('report project list is unreadable');
    return { projects: [], unavailable: true };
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
  return { projects, unavailable: false };
}

/**
 * One sentence per distinct wording. The data rows stay complete.
 * @param {{ spoken?: string }[]} omissions
 */
function uniqueSpoken(omissions) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(omissions) ? omissions : []) {
    const text = row && row.spoken;
    if (typeof text !== 'string' || !text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * In-scope points the kind caps or the 24-point cap left out.
 * @param {Record<string, number> | undefined} kindDropped
 * @param {number} itemDropped
 */
function capNotices(kindDropped, itemDropped) {
  /** @type {{ source: string, kind: string, dropped: number, spoken: string }[]} */
  const rows = [];
  const kinds = kindDropped && typeof kindDropped === 'object' ? Object.keys(kindDropped).sort() : [];
  for (const kind of kinds) {
    const dropped = kindDropped[kind];
    if (!Number.isInteger(dropped) || dropped < 1) continue;
    rows.push({ source: 'briefing', kind, dropped, spoken: BRIEFING_CUT });
  }
  if (Number.isInteger(itemDropped) && itemDropped > 0) {
    rows.push({ source: 'briefing', kind: 'items', dropped: itemDropped, spoken: BRIEFING_CUT });
  }
  return rows;
}

/**
 * Cache key for the pulls of one briefing scope.
 * @param {ReturnType<typeof parseScope>} filter
 */
function pullKey(filter) {
  if (!filter || filter.scope === 'global' || typeof filter.slug !== 'string' || !filter.slug) return 'global';
  return `${filter.scope}:${filter.slug}`;
}

/**
 * JSON stored on a pull marker. Other kinds store nothing.
 * @param {{ object_key?: string }} entry
 * @param {object[]} pulls
 */
function pullJsonOf(entry, pulls) {
  if (!entry || typeof entry.object_key !== 'string' || !entry.object_key.startsWith('pr:')) return null;
  const pull = (Array.isArray(pulls) ? pulls : []).find((row) => row && `pr:${row.slug}#${row.number}` === entry.object_key);
  if (!pull || !isProject(pull.slug) || !Number.isInteger(pull.number) || pull.number < 1) return null;
  return JSON.stringify({
    slug: pull.slug,
    number: pull.number,
    title: typeof pull.title === 'string' ? pull.title.slice(0, 200) : '',
    ready: pull.ready === true,
  });
}

/**
 * A stored pull row. Anything else is ignored, so a bad value cannot abort the briefing.
 * @param {unknown} text
 */
function parseStoredPull(text) {
  if (typeof text !== 'string' || !text) return null;
  let row;
  try {
    row = JSON.parse(text);
  } catch {
    return null;
  }
  if (!row || typeof row !== 'object') return null;
  if (!isProject(row.slug) || !Number.isInteger(row.number) || row.number < 1) return null;
  if (typeof row.ready !== 'boolean') return null;
  return {
    slug: row.slug,
    number: row.number,
    title: typeof row.title === 'string' ? row.title.slice(0, 200) : '',
    ready: row.ready,
  };
}

/**
 * One query per project in scope. The daemon filters on `project` before
 * `MISSION_PAGE`, so another project's rows cannot fill the page.
 * A global briefing has no project to send. A full page is then reported.
 * @param {object} ctx
 * @param {{ slug: string, workspace: string | null }[]} projects
 * @param {ReturnType<typeof parseScope>} filter
 * @param {(message: string) => void} log
 */
async function loadMissions(ctx, projects, filter, log) {
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  /** @type {{ source: string, status: string, project: string | null, spoken: string }[]} */
  const omissions = [];
  const seen = new Set();
  for (const project of missionTargets(projects, filter)) {
    for (const status of MISSION_STATUSES) {
      /** @type {{ status: string, limit: number, project?: string }} */
      const query = { status, limit: MISSION_PAGE };
      if (project) query.project = project;
      let list;
      try {
        list = await ctx.missions.listAll(query);
      } catch (err) {
        // The list route reports a body past 1 MiB as a failed read, the same
        // code as an unreachable daemon. One status must not drop the briefing.
        const code = err && typeof err === 'object' ? err.code : '';
        if (code !== 'failed' && code !== 'too_large') throw err;
        log('report mission list is unreadable');
        const spoken = MISSION_UNREAD[status];
        if (spoken) omissions.push({ source: 'missions', status, project, spoken });
        continue;
      }
      if (!Array.isArray(list)) continue;
      if (list.length >= MISSION_PAGE) {
        omissions.push({
          source: 'missions',
          status,
          project,
          spoken: MISSION_UNREAD[status],
        });
      }
      for (const row of list) {
        const id = isPlain(row) && typeof row.id === 'string' ? row.id : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
      }
    }
  }
  return { rows, omissions };
}

/**
 * `null` is the unfiltered global page. A workspace is one query per project.
 * @param {{ slug: string, workspace: string | null }[]} projects
 * @param {ReturnType<typeof parseScope>} filter
 * @returns {(string | null)[]}
 */
function missionTargets(projects, filter) {
  if (!filter || filter.scope === 'global') return [null];
  if (filter.scope === 'project') return [filter.slug];
  /** @type {string[]} */
  const slugs = [];
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || typeof project.slug !== 'string') continue;
    if (!inScope(filter, { project: project.slug, workspace: project.workspace ?? null })) continue;
    slugs.push(project.slug);
  }
  slugs.sort((a, b) => a.localeCompare(b));
  return slugs;
}

/**
 * `GET /api/tasks` already holds every row of one status, bounded in bytes.
 * `full` reads that page. Scope is applied afterwards, before the briefing caps.
 * @param {object} ctx
 * @param {(message: string) => void} log
 */
async function loadTasks(ctx, log) {
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  /** @type {{ status: string, spoken: string }[]} */
  const omissions = [];
  for (const status of ['BLOCKED', 'PENDING', 'IN_PROGRESS']) {
    try {
      const list = await ctx.kanban.listAll({ status, full: true });
      if (Array.isArray(list)) rows.push(...list);
    } catch (err) {
      // 500, a timeout, and a body that is not a task list are the same
      // omission as a page past the cap. One status must not drop the briefing.
      const code = err && typeof err === 'object' ? err.code : '';
      if (code !== 'too_large' && code !== 'invalid' && code !== 'failed' && code !== 'timeout') throw err;
      log(code === 'too_large' ? 'report task list is too large' : 'report task list is unreadable');
      const spoken = TASK_UNREAD[status];
      if (spoken) omissions.push({ status, spoken });
    }
  }
  return { rows, omissions };
}

/**
 * `GET /api/permissions` already holds every waiting card, bounded in bytes.
 * `full` reads that page. Scope is applied afterwards, before the briefing caps.
 * @param {object} ctx
 * @param {(message: string) => void} log
 */
async function loadCards(ctx, log) {
  try {
    const cards = await ctx.pending.list({ full: true });
    return { cards: Array.isArray(cards) ? cards : [], omissions: [] };
  } catch (err) {
    // Questions and approvals are this one list. A 500, a timeout, and a
    // body that is not the pending array are the same omission as the cap.
    const code = err && typeof err === 'object' ? err.code : '';
    if (code !== 'too_large' && code !== 'failed' && code !== 'invalid' && code !== 'timeout') throw err;
    log(code === 'too_large' ? 'report card list is too large' : 'report card list is unreadable');
    return { cards: [], omissions: [{ source: 'cards', spoken: CARD_UNREAD }] };
  }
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
      unrecognized: listedUnrecognized(result?.unrecognized),
      truncated: listedUnrecognized(result?.truncated),
    };
  } catch {
    log('report github unavailable');
    return { pulls: [], unavailable: true, unrecognized: [], truncated: [] };
  }
}

/**
 * Slugs the reader reported. Anything else is dropped.
 * @param {unknown} value
 * @returns {{ slug: string }[]}
 */
function listedUnrecognized(value) {
  if (!Array.isArray(value)) return [];
  /** @type {{ slug: string }[]} */
  const out = [];
  const seen = new Set();
  for (const row of value) {
    if (!isPlain(row) || typeof row.slug !== 'string' || !row.slug || seen.has(row.slug)) continue;
    seen.add(row.slug);
    out.push({ slug: row.slug });
  }
  return out;
}

/**
 * Origins outside the briefing's scope are not mentioned.
 * @param {{ slug: string }[]} rows
 * @param {{ slug: string, name: string, workspace: string | null }[]} projects
 * @param {ReturnType<typeof parseScope>} filter
 */
function scopeUnrecognized(rows, projects, filter) {
  const known = new Map((Array.isArray(projects) ? projects : []).map((project) => [project.slug, project]));
  /** @type {{ slug: string }[]} */
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || seen.has(row.slug)) continue;
    const project = known.get(row.slug);
    if (!project) continue;
    if (!inScope(filter, { project: project.slug, workspace: project.workspace })) continue;
    seen.add(row.slug);
    out.push({ slug: project.slug });
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

/**
 * @param {{ slug: string }[]} rows
 * @param {{ slug: string, name: string }[]} projects
 * @returns {string | null}
 */
function unrecognizedNote(rows, projects) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (rows.length === 1) {
    const project = Array.isArray(projects) ? projects.find((item) => item.slug === rows[0].slug) : undefined;
    const name = project && project.name ? project.name : 'ce projet';
    return `Le dépôt du projet ${name} n'est pas reconnu : ses demandes de fusion sont absentes du bilan.`;
  }
  return UNRECOGNIZED_MANY;
}

/**
 * @param {string | null} left
 * @param {string | null} right
 * @returns {string | null}
 */
function joinNotes(left, right) {
  if (left && right) return `${left} ${right}`;
  return left || right || null;
}
