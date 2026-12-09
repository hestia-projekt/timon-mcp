/**
 * Pure text for the three doctrine views. No filesystem, no daemon, no GitHub.
 * The host loader fills the input. A line is one element, indented as a tree.
 * Smaller kanban priority is earlier (the daemon default is 3). That integer
 * is the ordinal rank these views use.
 */

const DAY_MS = 86_400_000;
const LINE_MAX = 180;

export class ViewInputError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'ViewInputError';
  }
}

/**
 * @param {unknown} raw
 * @param {number} now
 * @returns {{ sinceMs: number, label: string, empty: string }}
 */
export function parseDepuis(raw, now) {
  if (raw === undefined) {
    return { sinceMs: now - 7 * DAY_MS, label: 'les 7 derniers jours', empty: 'rien sur les 7 derniers jours' };
  }
  if (typeof raw !== 'string') throw new ViewInputError('depuis invalide');
  const duration = /^([1-9][0-9]{0,3})([mhd])$/.exec(raw);
  if (duration) {
    const count = Number(duration[1]);
    const unit = duration[2] === 'm' ? 60_000 : duration[2] === 'h' ? 3_600_000 : DAY_MS;
    const label = durationLabel(count, duration[2]);
    return { sinceMs: now - count * unit, label, empty: `rien sur ${label}` };
  }
  const date = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(raw);
  if (!date) throw new ViewInputError('depuis invalide');
  const year = Number(date[1]);
  const month = Number(date[2]);
  const day = Number(date[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new ViewInputError('depuis invalide');
  }
  const label = `le ${pad(day)}/${pad(month)} UTC`;
  return { sinceMs: utc, label, empty: `rien depuis ${label}` };
}

/**
 * @param {number} count
 * @param {string} unit
 */
function durationLabel(count, unit) {
  if (unit === 'm') return count === 1 ? 'la dernière minute' : `les ${count} dernières minutes`;
  if (unit === 'h') return count === 1 ? 'la dernière heure' : `les ${count} dernières heures`;
  return count === 1 ? 'le dernier jour' : `les ${count} derniers jours`;
}

/**
 * @param {number} value
 */
function pad(value) {
  return String(value).padStart(2, '0');
}

/**
 * @param {unknown} value
 */
export function slugify(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * @param {string} text
 * @returns {{ name: string, permanent: object[], ephemeral: object[], scale: object[], waiting: string[] } | null}
 */
export function parseFiche(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const heading = text.match(/^#\s+Fiche du workspace\s+([^\n·]+)/m);
  const name = heading ? heading[1].trim() : '';
  const sections = splitSections(text);
  return {
    name,
    permanent: tableProjects(sections.permanent, 'permanent'),
    ephemeral: tableProjects(sections.ephemeral, 'ephemeral'),
    scale: parseScale(sections.scale),
    waiting: parseWaiting(sections.waiting),
  };
}

/**
 * @param {string} text
 */
function splitSections(text) {
  /** @type {Record<string, string>} */
  const out = { permanent: '', ephemeral: '', scale: '', waiting: '' };
  let current = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) {
      const title = line.slice(3).toLowerCase();
      if (title.includes('permanent')) current = 'permanent';
      else if (title.includes('phémère') || title.includes('ephemere')) current = 'ephemeral';
      else if (title.includes('chelle') || title.includes('férence')) current = 'scale';
      else if (title.includes('attend')) current = 'waiting';
      else current = '';
      continue;
    }
    if (current) out[current] += `${line}\n`;
  }
  return out;
}

/**
 * @param {string} section
 * @param {'permanent' | 'ephemeral'} kind
 */
function tableProjects(section, kind) {
  const lines = section.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('|'));
  if (lines.length < 2) return [];
  const headers = splitRow(lines[0]).map((cell) => cell.toLowerCase());
  /** @type {object[]} */
  const rows = [];
  for (const line of lines.slice(1)) {
    const cells = splitRow(line);
    if (cells.every((cell) => /^[-: ]*$/.test(cell))) continue;
    /** @type {Record<string, string>} */
    const row = {};
    headers.forEach((header, index) => {
      row[header] = cells[index] || '';
    });
    const name = column(row, 'projet');
    if (!name) continue;
    if (kind === 'permanent') {
      rows.push({
        name,
        niveau: column(row, 'niveau'),
        etat: column(row, 'état', 'etat'),
      });
    } else {
      rows.push({
        name,
        finiQuand: column(row, 'fini'),
        avancement: column(row, 'avancement'),
        constat: '',
      });
    }
  }
  return rows;
}

/**
 * @param {string} line
 */
function splitRow(line) {
  return line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

/**
 * @param {Record<string, string>} row
 * @param {...string} needles
 */
function column(row, ...needles) {
  for (const key of Object.keys(row)) {
    if (needles.some((needle) => key.includes(needle))) return row[key];
  }
  return '';
}

/**
 * @param {string} section
 */
function parseScale(section) {
  /** @type {{ rank: number, name: string, text: string }[]} */
  const blocks = [];
  /** @type {{ rank: number, name: string, text: string } | null} */
  let current = null;
  for (const raw of section.split('\n')) {
    const line = raw.trim();
    const match = /^(\d+)\.\s+\*\*(.+?)\*\*\s*(.*)$/.exec(line);
    if (match) {
      if (current) blocks.push(current);
      current = {
        rank: Number(match[1]),
        name: match[2].replace(/\s*\(#\d+\)\s*$/, '').trim(),
        text: match[3] || '',
      };
      continue;
    }
    if (current && line) current.text += ` ${line}`;
  }
  if (current) blocks.push(current);
  return blocks.map((block) => {
    const parts = block.text.split(/ressources\s*:/i);
    return {
      rank: block.rank,
      name: block.name,
      resources: parts.length > 1 ? tidy(parts.slice(1).join(' ')) : '',
    };
  });
}

/**
 * @param {string} section
 */
function parseWaiting(section) {
  /** @type {string[]} */
  const lines = [];
  for (const raw of section.split('\n')) {
    let line = raw.trim().replace(/^[-*]\s*/, '').replace(/^⛔\s*/, '').trim();
    if (!line || line.startsWith('#')) continue;
    line = clip(scrubText(line), 160);
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * @param {string} left
 * @param {string} right
 */
function sameName(left, right) {
  const a = slugify(left);
  const b = slugify(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return short.length >= 8 && long.startsWith(`${short}-`);
}

/**
 * @param {{ stem?: string, fiche?: { name?: string } }} entry
 * @param {{ slug?: string, name?: string }} workspace
 */
export function ficheMatches(entry, workspace) {
  const targets = [slugify(workspace.slug), slugify(workspace.name)].filter(Boolean);
  const fiche = entry && entry.fiche ? entry.fiche : {};
  const keys = [slugify(entry && entry.stem), slugify(fiche.name)].filter(Boolean);
  return targets.some((target) => keys.includes(target));
}

/**
 * @param {string} avancement
 * @returns {'atteint' | 'abandonné' | 'ouvert'}
 */
export function finOutcome(avancement) {
  const text = String(avancement || '').toLowerCase();
  // "pas atteint" contains "atteint", so a negation is decided first.
  // Up to three words may sit between the negation and the participle.
  if (/(?:^|[^a-zà-ÿ])(?:pas|non|jamais|ni)(?:[\s-]+[a-zà-ÿ]+){0,3}[\s-]+(?:atteint|clos|clotur|clôtur|abandonn)/.test(text)) return 'ouvert';
  if (text.includes('abandonn')) return 'abandonné';
  // The noun "clôture" is not a finish. Only the participles count.
  if (/(?:^|[^a-zà-ÿ])(?:atteint|clos|cl[oô]turé)e?s?(?![a-zà-ÿ])/.test(text)) return 'atteint';
  return 'ouvert';
}

/**
 * @param {unknown} body
 * @param {unknown} headSha
 * @returns {'pass' | 'à traiter' | 'périmé' | null}
 */
export function parseCodexState(body, headSha) {
  const json = extractCodex(body);
  if (!json) return null;
  const code = json.code_review && typeof json.code_review === 'object' ? json.code_review : null;
  if (!code) return null;
  const sha = typeof code.commit_sha === 'string' ? code.commit_sha.trim().toLowerCase() : '';
  const head = typeof headSha === 'string' ? headSha.trim().toLowerCase() : '';
  // The whole head. A one-character prefix used to count as the same commit.
  const same = /^[0-9a-f]{40}$/.test(sha) && sha === head;
  if (!same) return 'périmé';
  if (code.has_unresolved_findings === true) return 'à traiter';
  if (code.has_unresolved_findings === false && code.status === 'completed') return 'pass';
  return 'à traiter';
}

/**
 * @param {unknown} comments
 * @param {unknown} headSha
 * @returns {'pass' | 'à traiter' | 'périmé' | 'absent' | 'inconnu'}
 */
export function codexFromComments(comments, headSha) {
  if (!Array.isArray(comments)) return 'inconnu';
  const mine = comments.filter((comment) => comment && comment.login === 'chatgpt-codex-connector[bot]');
  if (mine.length === 0) return 'absent';
  for (let index = mine.length - 1; index >= 0; index -= 1) {
    const verdict = parseCodexState(mine[index].body, headSha);
    if (verdict) return verdict;
  }
  return 'absent';
}

/**
 * @param {unknown} body
 */
function extractCodex(body) {
  if (typeof body !== 'string') return null;
  const at = body.indexOf('codex-review-state:v1');
  if (at < 0) return null;
  const start = body.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < body.length; index += 1) {
    const ch = body[index];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(body.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * @param {unknown} rollup
 * @returns {'verte' | 'rouge' | 'en cours' | 'inconnue'}
 */
export function classifyChecks(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'inconnue';
  let pending = false;
  let green = false;
  for (const item of rollup) {
    if (!item || typeof item !== 'object') return 'inconnue';
    const record = /** @type {Record<string, unknown>} */ (item);
    const raw = typeof record.conclusion === 'string' ? record.conclusion : (typeof record.state === 'string' ? record.state : '');
    const conclusion = raw.toUpperCase();
    if (['FAILURE', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'ERROR', 'STARTUP_FAILURE'].includes(conclusion)) return 'rouge';
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) green = true;
    else pending = true;
  }
  if (pending) return 'en cours';
  if (green) return 'verte';
  return 'inconnue';
}

/**
 * Oldest first. A write replaces the list when `merge` is false or absent.
 * `merge: true` updates by id and keeps the previous content when the write omits it.
 * @param {{ merge?: boolean, todos?: { id?: unknown, status?: unknown, content?: unknown }[] }[]} events
 */
export function replayTodos(events) {
  /** @type {Map<string, { id: string, status: string, content: string }>} */
  const byId = new Map();
  /** @type {string[]} */
  const order = [];
  for (const event of Array.isArray(events) ? events : []) {
    const todos = event && Array.isArray(event.todos) ? event.todos : [];
    if (event && event.merge !== true) {
      byId.clear();
      order.length = 0;
    }
    for (const todo of todos) {
      if (!todo || (typeof todo.id !== 'string' && typeof todo.id !== 'number')) continue;
      const id = String(todo.id);
      const prev = byId.get(id);
      const content = typeof todo.content === 'string' && todo.content.trim()
        ? clip(scrubText(todo.content), 80)
        : (prev ? prev.content : '');
      const status = typeof todo.status === 'string' ? todo.status : (prev ? prev.status : 'pending');
      if (!byId.has(id)) order.push(id);
      byId.set(id, { id, status, content });
    }
  }
  const list = order.map((id) => byId.get(id)).filter(Boolean);
  const done = list.filter((todo) => todo.status === 'completed' || todo.status === 'cancelled').length;
  const current = list.find((todo) => todo.status === 'in_progress') || list.find((todo) => todo.status === 'pending');
  return {
    done,
    total: list.length,
    current: current && current.content ? current.content : '',
  };
}

/**
 * @param {unknown} value
 */
export function shortSha(value) {
  if (typeof value !== 'string') return '';
  const hex = value.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(hex)) return '';
  return hex.slice(0, 7);
}

/**
 * @param {unknown} value
 */
export function shortId(value) {
  const compact = String(value || '').replace(/-/g, '');
  if (/^[0-9a-f]{8}/i.test(compact)) return compact.slice(0, 8).toLowerCase();
  return compact.slice(0, 8);
}

/**
 * @param {unknown} then
 * @param {number} now
 */
export function ago(then, now) {
  if (typeof then !== 'number' || !Number.isFinite(then)) return '';
  const minutes = Math.round(Math.max(0, now - then) / 60_000);
  if (minutes < 1) return 'il y a moins d\'une minute';
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `il y a ${hours} h`;
  return `il y a ${Math.round(hours / 24)} j`;
}

/**
 * @param {unknown} value
 */
export function scrubText(value) {
  return String(value || '')
    .replace(/bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, '')
    // Two passes so the mask stays monotone: the 7eb5097 expression first (root added, flag i), then the general rule, which only removes more. à-ÿ keeps réalisé/prévu, a digit keeps 6/8, file:// uses * so pass 1 cannot leave the prefix, and :/ stays under the lookbehind so https:// remains.
    .replace(/(?:\/(?:home|Users|etc|opt|tmp|var|usr|root)\/\S+|~\/\S+|[A-Za-z]:\\\S+)/gi, '')
    .replace(/(?:file:\/\/\S*|(?<![\wà-ÿ/])(?:\/[^\s/]+(?:\/[^\s/]+)*\/?|~\/\S+|[A-Za-z]:\/\S+))/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[0-9a-f]{32,}\b/gi, '')
    // Prefixed credentials already refused by the voice list. This pass only removes more.
    .replace(/\b(?:github_pat_|ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{16,}\b/g, '')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, '')
    .replace(/\bxai-[A-Za-z0-9_-]{16,}\b/g, '')
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '')
    .replace(/\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g, '')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '')
    .replace(/\beyJ[A-Za-z0-9_-]{2,}={0,2}\.[A-Za-z0-9_-]{2,}={0,2}\.[A-Za-z0-9_-]{2,}={0,2}/g, '')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {object} built
 * @param {unknown} format
 */
export function viewResult(built, format) {
  const body = { text: built.text };
  if (format === 'json') body.data = built.data;
  return body;
}

/**
 * The daemon name may carry a path or a bearer-like value. `safeWorkspace`
 * lets those through, so both the heading and the JSON name use this label.
 * @param {{ name?: string, slug?: string }} workspace
 */
function workspaceLabel(workspace) {
  const name = scrubText(workspace && workspace.name);
  const slug = scrubText(workspace && workspace.slug);
  return clip(name || slug, LINE_MAX);
}

/**
 * Keeps the daemon cap on the workspace row. A later filter reads it.
 * @param {{ workspace: { slug?: string, name?: string, projects_truncated?: boolean } }} group
 * @param {object} fields
 */
function workspaceData(group, fields) {
  const row = {
    name: workspaceLabel(group.workspace),
    slug: group.workspace.slug,
    ...fields,
  };
  if (group.workspace && group.workspace.projects_truncated === true) row.projects_truncated = true;
  return row;
}

const MEMBERSHIP_NOTE = 'appartenance partielle';

/**
 * A catalog that cannot be read, or a successful one that omits a slug, still
 * carries that slug on each task. Rebuild those buckets so the three views
 * keep the rows. A capped workspace list cannot prove where a project without
 * a workspace field belongs: say so instead of dropping its tasks under a filter.
 * @param {object} input
 */
function prepare(input) {
  const projects = withTaskProjects(input);
  let next = projects === input.projects ? input : { ...input, projects };
  // Any unread file counts, including one whose name yields no slug.
  if (next.fichesUnreadable === true || failureNames(next).length > 0) {
    next = appendUnread(next, 'fiches illisibles');
  }
  if (!membershipUncertain(next)) return next;
  const unread = Array.isArray(next.unread) ? next.unread.filter((item) => typeof item === 'string') : [];
  if (unread.includes(MEMBERSHIP_NOTE)) return next;
  return { ...next, unread: [...unread, MEMBERSHIP_NOTE] };
}

/**
 * @param {object} input
 * @param {string} note
 */
function appendUnread(input, note) {
  const unread = Array.isArray(input.unread) ? input.unread : [];
  if (unread.includes(note)) return input;
  return { ...input, unread: [...unread, note] };
}

/**
 * One fallback bucket per task slug the catalog does not list.
 * French slug order, so the same tasks always land in the same place.
 * The listed array is returned unchanged when every slug is already there.
 * @param {object} input
 */
export function withTaskProjects(input) {
  const listed = Array.isArray(input.projects) ? input.projects : [];
  const known = new Set();
  for (const project of listed) {
    if (project && typeof project.slug === 'string' && project.slug !== '') known.add(project.slug);
  }
  /** @type {{ slug: string, name: string }[]} */
  const extra = [];
  for (const task of input.tasks || []) {
    const slug = task && typeof task.project === 'string' ? task.project : '';
    if (!slug || known.has(slug)) continue;
    known.add(slug);
    // The catalog did not name this slug, so its origin was not queried.
    extra.push({ slug, name: slug, originChecked: false });
  }
  if (extra.length === 0) return listed;
  extra.sort((a, b) => a.slug.localeCompare(b.slug, 'fr'));
  return listed.filter((project) => project && typeof project.slug === 'string' && project.slug !== '').concat(extra);
}

/**
 * @param {object} input
 */
function membershipUncertain(input) {
  if (!input || input.workspaceMiss === true) return false;
  const workspaces = Array.isArray(input.workspaces) ? input.workspaces : [];
  const truncated = workspaces.some((workspace) => workspace && workspace.projects_truncated === true
    && (!input.workspaceSlug || workspace.slug === input.workspaceSlug));
  if (!truncated) return false;
  for (const project of input.projects || []) {
    if (!project || typeof project.slug !== 'string' || project.slug === '') continue;
    if (input.projet && project.slug !== input.projet) continue;
    const field = typeof project.workspace === 'string' ? project.workspace.trim() : '';
    if (field) continue;
    const listed = workspaces.some((workspace) => Array.isArray(workspace.projects) && workspace.projects.includes(project.slug));
    if (listed) continue;
    return true;
  }
  return false;
}

/**
 * @param {object} input
 */
export function buildRealise(input) {
  input = prepare(input);
  const clock = clockOf(input);
  const lines = [];
  const data = skeleton('realise', input);
  pushNotes(lines, input, data);
  if (input.workspaceMiss === true) return pack(lines, data, input.window.empty, false);
  const scope = scoped(input);
  const claimed = claimedPulls(input.mergedPulls, input.tasks, input.window.sinceMs);
  let body = false;
  for (const group of scope.groups) {
    const projects = [];
    /** @type {string[]} */
    const block = [];
    for (const project of group.projects) {
      const lots = realiseLots(project, input, clock);
      if (lots.length === 0) continue;
      block.push(indent(1, project.slug));
      for (const lot of lots) block.push(indent(2, lot.line));
      projects.push({ slug: project.slug, lots: lots.map(publicLot), sessions: [] });
    }
    const orphans = sharedOrphanPulls(group, input, claimed);
    if (orphans.length) {
      block.push(indent(1, 'PR sans tâche'));
      for (const pull of orphans) block.push(indent(2, pullLine(pull)));
      projects.push({
        slug: 'PR sans tâche',
        lots: orphans.map((pull) => publicLot({
          title: pull.title || '',
          status: 'DONE',
          agent: '',
          pr: pull.number,
          sha: shortSha(pull.sha),
        })),
        sessions: [],
      });
    }
    const fins = finLines(group.fiche, 'closed').map((fin) => ({ ...fin, line: `✓ ${fin.line}` }));
    if (block.length === 0 && fins.length === 0) continue;
    const label = workspaceLabel(group.workspace);
    lines.push(label);
    lines.push(...block);
    for (const fin of fins) lines.push(indent(1, fin.line));
    data.workspaces.push(workspaceData(group, {
      projects,
      fins: fins.map(publicFin),
    }));
    body = true;
  }
  const looseRealise = !input.workspaceSlug && !input.projet ? realiseLots({ slug: null }, input, clock) : [];
  const ambiguousRealise = ambiguousBlocks(input, (project) => realiseLots(project, input, clock));
  if (looseRealise.length || ambiguousRealise.length) {
    lines.push('(sans projet)');
    for (const lot of looseRealise) lines.push(indent(1, lot.line));
    for (const block of ambiguousRealise) {
      lines.push(indent(1, block.note));
      for (const lot of block.lots) lines.push(indent(2, lot.line));
    }
    data.unassigned = [...looseRealise, ...ambiguousRealise.flatMap((block) => block.lots)].map(publicLot);
    body = true;
  }
  return pack(lines, data, input.window.empty, body);
}

/**
 * @param {object} input
 */
export function buildEnCours(input) {
  input = prepare(input);
  const lines = [];
  const data = skeleton('en_cours', input);
  const waiting = waitingLines(input, { fiche: false });
  for (const item of waiting) lines.push(item);
  data.waiting = waiting;
  pushNotes(lines, input, data);
  if (input.workspaceMiss === true) return pack(lines, data, 'rien en cours', waiting.length > 0);
  const scope = scoped(input);
  let body = waiting.length > 0;
  for (const group of scope.groups) {
    const projects = [];
    /** @type {string[]} */
    const block = [];
    for (const project of group.projects) {
      const lots = enCoursLots(project, input);
      const stray = straySessions(project, input, lots);
      if (lots.length === 0 && stray.length === 0) continue;
      block.push(indent(1, project.slug));
      /** @type {object[]} */
      const publicLots = [];
      for (const lot of lots) {
        block.push(indent(2, lot.line));
        for (const session of lot.sessions) block.push(indent(3, session.line));
        publicLots.push({ ...publicLot(lot), sessions: lot.sessions.map(publicSession) });
      }
      for (const session of stray) block.push(indent(2, session.line));
      projects.push({
        slug: project.slug,
        lots: publicLots,
        sessions: stray.map(publicSession),
      });
    }
    if (block.length === 0) continue;
    const label = workspaceLabel(group.workspace);
    lines.push(label);
    lines.push(...block);
    data.workspaces.push(workspaceData(group, {
      projects,
      fins: [],
    }));
    body = true;
  }
  const showLoose = !input.workspaceSlug && !input.projet;
  const looseCurrent = showLoose ? enCoursLots({ slug: null }, input) : [];
  const looseStray = showLoose ? straySessions({ slug: null }, input, looseCurrent) : [];
  const looseBlocked = showLoose
    ? (input.tasks || []).filter((task) => task && task.status === 'BLOCKED' && !task.project).sort(byPriority)
    : [];
  const ambiguousCurrent = [];
  for (const project of ambiguousProjects(input)) {
    const lots = enCoursLots(project, input);
    const stray = straySessions(project, input, lots);
    if (lots.length === 0 && stray.length === 0) continue;
    ambiguousCurrent.push({ note: ambiguityNote(project, input.workspaces || []), lots, stray });
  }
  if (looseCurrent.length || looseStray.length || looseBlocked.length || ambiguousCurrent.length) {
    lines.push('(sans projet)');
    for (const task of looseBlocked) lines.push(indent(1, blockedLine(task, input)));
    for (const lot of looseCurrent) {
      lines.push(indent(1, lot.line));
      for (const session of lot.sessions) lines.push(indent(2, session.line));
    }
    for (const session of looseStray) lines.push(indent(1, session.line));
    for (const block of ambiguousCurrent) {
      lines.push(indent(1, block.note));
      for (const lot of block.lots) {
        lines.push(indent(2, lot.line));
        for (const session of lot.sessions) lines.push(indent(3, session.line));
      }
      for (const session of block.stray) lines.push(indent(2, session.line));
    }
    data.unassigned = [
      ...looseBlocked.map((task) => publicLot({ ...task, pr: null, sha: '' })),
      ...looseCurrent.map((lot) => ({ ...publicLot(lot), sessions: lot.sessions.map(publicSession) })),
      ...looseStray.map(publicSession),
      ...ambiguousCurrent.flatMap((block) => [
        ...block.lots.map((lot) => ({ ...publicLot(lot), sessions: lot.sessions.map(publicSession) })),
        ...block.stray.map(publicSession),
      ]),
    ];
    body = true;
  }
  return pack(lines, data, 'rien en cours', body);
}

/**
 * @param {object} input
 */
export function buildPlan(input) {
  input = prepare(input);
  const lines = [];
  const data = skeleton('plan', input);
  const waiting = waitingLines(input, { fiche: true });
  for (const item of waiting) lines.push(item);
  data.waiting = waiting;
  pushNotes(lines, input, data);
  if (input.workspaceMiss === true) return pack(lines, data, 'rien à planifier', waiting.length > 0);
  const scope = scoped(input);
  let body = waiting.length > 0;
  for (const group of scope.groups) {
    const ranked = group.projects
      .map((project) => ({ project, lots: planLots(project, input) }))
      .filter((entry) => entry.lots.length > 0)
      .sort((a, b) => bestPriority(a.lots) - bestPriority(b.lots) || a.project.slug.localeCompare(b.project.slug, 'fr'));
    const fins = planFins(group);
    if (ranked.length === 0 && fins.length === 0 && !group.ficheMissing && !group.ficheUnreadable) continue;
    const label = workspaceLabel(group.workspace);
    lines.push(label);
    /** @type {object[]} */
    const projects = [];
    for (const entry of ranked) {
      lines.push(indent(1, entry.project.slug));
      for (const lot of entry.lots) lines.push(indent(2, lot.line));
      projects.push({ slug: entry.project.slug, lots: entry.lots.map(publicLot), sessions: [] });
    }
    const unreadFiche = group.ficheUnreadable ? { name: '', line: 'fiches illisibles' } : null;
    const missingFiche = group.ficheMissing ? { name: '', line: 'fiche à écrire' } : null;
    const extra = unreadFiche || missingFiche;
    if (fins.length || extra) {
      lines.push(indent(1, 'fins'));
      for (const fin of fins) lines.push(indent(2, fin.line));
      if (extra) lines.push(indent(2, extra.line));
    }
    data.workspaces.push(workspaceData(group, {
      projects,
      fins: fins.map(publicFin).concat(extra ? [publicFin(extra)] : []),
    }));
    body = true;
  }
  const loosePlan = !input.workspaceSlug && !input.projet ? planLots({ slug: null }, input) : [];
  const ambiguousPlan = ambiguousBlocks(input, (project) => planLots(project, input));
  if (loosePlan.length || ambiguousPlan.length) {
    lines.push('(sans projet)');
    for (const lot of loosePlan) lines.push(indent(1, lot.line));
    for (const block of ambiguousPlan) {
      lines.push(indent(1, block.note));
      for (const lot of block.lots) lines.push(indent(2, lot.line));
    }
    data.unassigned = [...loosePlan, ...ambiguousPlan.flatMap((block) => block.lots)].map(publicLot);
    body = true;
  }
  return pack(lines, data, 'rien à planifier', body);
}

/**
 * @param {object} input
 */
function clockOf(input) {
  return typeof input.now === 'number' ? input.now : Date.now();
}

/**
 * @param {string} view
 * @param {object} input
 */
function skeleton(view, input) {
  return {
    view,
    github: input.github || 'ok',
    unread: (Array.isArray(input.unread) ? input.unread : [])
      .filter((item) => typeof item === 'string')
      .map((item) => scrubText(item))
      .filter(Boolean),
    waiting: [],
    workspaces: [],
    unassigned: [],
  };
}

/**
 * @param {string[]} lines
 * @param {object} input
 * @param {object} data
 */
function pushNotes(lines, input, data) {
  if (input.github === 'indisponible') lines.push('GitHub indisponible');
  else if (input.github === 'partiel') lines.push('GitHub partiel');
  for (const note of data.unread) {
    const text = scrubText(note);
    if (text) lines.push(clip(text, LINE_MAX));
  }
}

/**
 * @param {string[]} lines
 * @param {object} data
 * @param {string} empty
 * @param {boolean} body
 */
function pack(lines, data, empty, body) {
  if (!body) lines.push(empty);
  return { text: lines.join('\n'), data };
}

/**
 * @param {object} input
 * @param {{ fiche: boolean }} options
 */
function waitingLines(input, options) {
  if (input.workspaceMiss === true) return [];
  /** @type {string[]} */
  const lines = [];
  const tasks = tasksInScope(input).filter((task) => task.status === 'BLOCKED').sort(byPriority);
  for (const task of tasks) lines.push(blockedLine(task, input));
  for (const card of input.cards || []) {
    if (!cardInScope(card, input)) continue;
    const kind = card.kind === 'approval' ? 'approbation' : (card.kind === 'series_plan' ? 'plan' : 'question');
    lines.push(marked('⛔', [kind, card.agent || '', card.subject || '']));
  }
  if (options.fiche) {
    for (const group of scoped(input).groups) {
      const waiting = group.fiche && Array.isArray(group.fiche.waiting) ? group.fiche.waiting : [];
      for (const item of waiting) lines.push(marked('⛔', [item]));
    }
  }
  return lines;
}

/**
 * @param {object} input
 */
function scoped(input) {
  if (input.workspaceMiss === true) return { groups: [] };
  const workspaces = (input.workspaces || [])
    .filter((workspace) => !input.workspaceSlug || workspace.slug === input.workspaceSlug)
    .slice()
    .sort((a, b) => String(a.name || a.slug).localeCompare(String(b.name || b.slug), 'fr'));
  const groups = workspaces.map((workspace) => {
    const projects = (input.projects || []).filter((project) => {
      if (input.projet && project.slug !== input.projet) return false;
      return belongs(project, workspace, input.workspaces || []);
    }).sort((a, b) => a.slug.localeCompare(b.slug, 'fr'));
    const ficheEntry = (input.fiches || []).find((entry) => ficheMatches(entry, workspace));
    const fiche = ficheEntry ? ficheEntry.fiche : null;
    const noFiche = !fiche;
    const readEmpty = !noFiche && (fiche.permanent || []).length === 0 && (fiche.ephemeral || []).length === 0;
    const noFins = noFiche || readEmpty;
    // A source that was not read must not look like a fiche still to write.
    // A fiche that was read and has no ending stays to write, unless a failure
    // names this workspace. An orphan failure does not apply once it was read.
    const blocked = noFiche ? ficheBlocked(input, workspace) : readEmpty && failureNamesWorkspace(input, workspace);
    return {
      workspace,
      projects,
      fiche: noFins ? null : fiche,
      ficheMissing: noFins && !blocked,
      ficheUnreadable: blocked,
    };
  }).filter((group) => {
    // A project filter keeps the workspaces that contain it. A fiche elsewhere does not.
    if (input.projet) return group.projects.length > 0;
    return group.projects.length > 0 || group.fiche || input.workspaceSlug;
  });
  return { groups };
}

/**
 * A project belongs to a workspace only when that workspace is its single home.
 * An explicit workspace field wins. Otherwise one entry in `projects` wins.
 * Two entries are ambiguous: the same rule as `workspaceSlugOf`, which refuses.
 * The project is then listed under (sans projet), not under both workspaces.
 * @param {{ slug: string, workspace?: string }} project
 * @param {{ slug: string, name?: string, projects?: string[] }} workspace
 * @param {{ slug: string, name?: string }[]} all
 */
function belongs(project, workspace, all) {
  const hits = workspaceHits(project, all);
  return hits.length === 1 && hits[0].slug === workspace.slug;
}

/**
 * @param {{ slug: string, workspace?: string }} project
 * @param {{ slug: string, name?: string, projects?: string[] }[]} all
 */
function workspaceHits(project, all) {
  const field = typeof project.workspace === 'string' ? project.workspace.trim().toLowerCase() : '';
  if (field) {
    const owner = all.find((item) => item.slug.toLowerCase() === field || (item.name && item.name.toLowerCase() === field));
    if (owner) return [owner];
  }
  return all.filter((workspace) => Array.isArray(workspace.projects) && workspace.projects.includes(project.slug));
}

/**
 * Projects with no single home, when no workspace filter is set.
 * More than one home is ambiguous. None is unresolved, including when the
 * workspace list could not be read. A `projet` filter keeps the named project.
 * @param {object} input
 */
function ambiguousProjects(input) {
  if (input.workspaceMiss === true || input.workspaceSlug) return [];
  const all = input.workspaces || [];
  return (input.projects || []).filter((project) => {
    if (!project || typeof project.slug !== 'string' || project.slug === '') return false;
    if (input.projet && project.slug !== input.projet) return false;
    return workspaceHits(project, all).length !== 1;
  }).sort((a, b) => a.slug.localeCompare(b.slug, 'fr'));
}

/**
 * @param {{ slug: string, workspace?: string }} project
 * @param {{ slug: string, name?: string, projects?: string[] }[]} all
 */
function ambiguityNote(project, all) {
  if (workspaceHits(project, all).length > 1) {
    return `${project.slug} · ambigu, rattaché à plusieurs workspaces`;
  }
  return `${project.slug} · sans workspace`;
}

/**
 * @param {object} input
 * @param {(project: { slug: string }) => object[]} lotsOf
 */
function ambiguousBlocks(input, lotsOf) {
  /** @type {{ note: string, lots: object[] }[]} */
  const blocks = [];
  for (const project of ambiguousProjects(input)) {
    const lots = lotsOf(project);
    if (lots.length === 0) continue;
    blocks.push({ note: ambiguityNote(project, input.workspaces || []), lots });
  }
  return blocks;
}

/**
 * @param {object} input
 */
function tasksInScope(input) {
  const slugs = new Set();
  if (input.workspaceMiss === true) return [];
  for (const group of scoped(input).groups) {
    for (const project of group.projects) slugs.add(project.slug);
  }
  const open = !input.workspaceSlug && !input.projet;
  return (input.tasks || []).filter((task) => {
    if (!task) return false;
    if (!task.project) return open;
    if (input.projet && task.project !== input.projet) return false;
    if (input.workspaceSlug) return slugs.has(task.project);
    return true;
  });
}

/**
 * @param {object} task
 * @param {object} input
 */
function blockedLine(task, input) {
  const reason = scrubText(task.blocked_reason || '');
  const session = (input.missions || []).find((mission) => mission.task_id === task.id);
  const parts = [task.title || 'lot', 'BLOCKED'];
  if (reason) parts.push(reason);
  if (session) parts.push(`session ${shortId(session.id)}`);
  return marked('⛔', parts);
}

/**
 * @param {{ kind?: string, agent?: string, project?: string }} card
 * @param {object} input
 */
function cardInScope(card, input) {
  if (input.workspaceMiss === true) return false;
  const project = card.project || projectOfAgent(card.agent);
  if (!input.workspaceSlug && !input.projet) return true;
  if (!project) return false;
  if (input.projet && project !== input.projet) return false;
  if (!input.workspaceSlug) return true;
  return scoped(input).groups.some((group) => group.projects.some((item) => item.slug === project));
}

/**
 * @param {string | undefined} agent
 */
function projectOfAgent(agent) {
  if (typeof agent !== 'string' || !agent.includes('.')) return '';
  const slug = agent.slice(0, agent.indexOf('.'));
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug) ? slug : '';
}

/**
 * @param {{ slug: string | null }} project
 * @param {object} input
 * @param {number} now
 */
function realiseLots(project, input, now) {
  const since = input.window.sinceMs;
  const tasks = (input.tasks || []).filter((task) => {
    if (task.status !== 'DONE') return false;
    const stamp = typeof task.updated_at === 'number' ? task.updated_at : task.created_at;
    if (typeof stamp !== 'number' || stamp < since) return false;
    if (project.slug === null) return !task.project;
    return task.project === project.slug;
  }).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0) || String(a.title).localeCompare(String(b.title), 'fr'));
  const used = new Set();
  /** @type {object[]} */
  const lots = tasks.map((task) => {
    const pull = matchPull(task, input.mergedPulls || []);
    if (pull) used.add(pull);
    return { ...task, line: doneLine(task, pull), pr: pull ? pull.number : null, sha: shortSha(task.merged_sha) || (pull ? shortSha(pull.sha) : '') };
  });
  if (project.slug !== null) {
    const extras = (input.mergedPulls || []).filter((pull) => soleOwner(pull) === project.slug && !used.has(pull) && mergedInWindow(pull, since));
    extras.sort((a, b) => Date.parse(b.mergedAt || '') - Date.parse(a.mergedAt || ''));
    for (const pull of extras) {
      lots.push({
        title: pull.title || '',
        status: 'DONE',
        line: pullLine(pull),
        pr: pull.number,
        sha: shortSha(pull.sha),
        agent: '',
      });
    }
  }
  return lots;
}

/**
 * @param {object} task
 * @param {object[]} pulls
 */
/**
 * `timon/task/<id>` names the task. Any other head must be the branch the task records.
 * The pull's projects are every Timon project that shares the GitHub origin.
 * @param {object} task
 * @param {object[]} pulls
 */
function matchPull(task, pulls) {
  if (!task || !task.project) return null;
  const hits = (pulls || []).filter((pull) => pullMatchesTask(pull, task) && pullSlugs(pull).includes(task.project));
  hits.sort((a, b) => b.number - a.number);
  return hits[0] || null;
}

/**
 * @param {object} pull
 * @param {object} task
 */
function pullMatchesTask(pull, task) {
  const head = typeof pull.headRefName === 'string' ? pull.headRefName : '';
  if (!head) return false;
  if (typeof task.id === 'string' && task.id && head === `timon/task/${task.id}`) return true;
  return typeof task.branch === 'string' && task.branch !== '' && head === task.branch;
}

/**
 * @param {object} pull
 * @returns {string[]}
 */
function pullSlugs(pull) {
  if (Array.isArray(pull.slugs)) {
    const slugs = pull.slugs.filter((slug) => typeof slug === 'string' && slug);
    if (slugs.length) return slugs;
  }
  return typeof pull.slug === 'string' && pull.slug ? [pull.slug] : [];
}

/**
 * A pull with one project on its origin. A shared origin has no single owner.
 * @param {object} pull
 */
function soleOwner(pull) {
  const slugs = pullSlugs(pull);
  return slugs.length === 1 ? slugs[0] : '';
}

/**
 * Pulls already printed on a DONE task inside the window. An older task does
 * not hide a merged pull: that pull stays an extra under its single project.
 * @param {object[] | undefined} pulls
 * @param {object[] | undefined} tasks
 * @param {number} since
 */
function claimedPulls(pulls, tasks, since) {
  const used = new Set();
  for (const task of tasks || []) {
    if (!task || task.status !== 'DONE') continue;
    const at = typeof task.updated_at === 'number' ? task.updated_at : task.created_at;
    if (typeof at !== 'number' || at < since) continue;
    const pull = matchPull(task, pulls || []);
    if (pull) used.add(pull);
  }
  return used;
}

/**
 * Unmatched pulls of an origin shared by several projects of one workspace.
 * Shown once, under that workspace, never under a project picked at random.
 * An origin shared across workspaces is left out: it would land in the wrong one.
 * A `projet` filter does not claim them either.
 * @param {object} group
 * @param {object} input
 * @param {Set<object>} claimed
 */
function sharedOrphanPulls(group, input, claimed) {
  if (input.projet) return [];
  const since = input.window && typeof input.window.sinceMs === 'number' ? input.window.sinceMs : 0;
  const here = new Set((group.projects || []).map((project) => project.slug));
  /** @type {object[]} */
  const out = [];
  for (const pull of input.mergedPulls || []) {
    if (claimed.has(pull) || !mergedInWindow(pull, since)) continue;
    if (sharedHome(pull, input) !== group.workspace.slug) continue;
    if (!pullSlugs(pull).some((slug) => here.has(slug))) continue;
    out.push(pull);
  }
  out.sort((a, b) => Date.parse(b.mergedAt || '') - Date.parse(a.mergedAt || '') || b.number - a.number);
  return out;
}

/**
 * @param {object} pull
 * @param {object} input
 * @returns {string}
 */
function sharedHome(pull, input) {
  const slugs = pullSlugs(pull);
  if (slugs.length < 2) return '';
  const homes = new Set();
  for (const slug of slugs) {
    const project = (input.projects || []).find((item) => item.slug === slug);
    if (!project) return '';
    const owner = workspaceSlugOf(project, input);
    if (!owner) return '';
    homes.add(owner);
  }
  return homes.size === 1 ? [...homes][0] : '';
}

/**
 * @param {{ slug: string, workspace?: string }} project
 * @param {object} input
 */
function workspaceSlugOf(project, input) {
  const hits = workspaceHits(project, input.workspaces || []);
  return hits.length === 1 ? hits[0].slug : '';
}

/**
 * @param {object} pull
 * @param {number} since
 */
function mergedInWindow(pull, since) {
  const at = Date.parse(pull.mergedAt || '');
  return Number.isFinite(at) && at >= since;
}

/**
 * @param {object} task
 * @param {object | null} pull
 */
function doneLine(task, pull) {
  const when = dayUtc(task.updated_at || task.created_at);
  const parts = [task.title || 'lot', 'DONE', when];
  const sha = shortSha(task.merged_sha) || (pull ? shortSha(pull.sha) : '');
  if (sha) parts.push(sha);
  if (pull) {
    parts.push(`PR #${pull.number} fusionnée`);
    const merged = dayUtc(Date.parse(pull.mergedAt || ''));
    if (merged) parts.push(merged);
  }
  return marked('✓', parts);
}

/**
 * @param {object} pull
 */
function pullLine(pull) {
  const parts = [`PR #${pull.number} fusionnée`, dayUtc(Date.parse(pull.mergedAt || ''))];
  const sha = shortSha(pull.sha);
  if (sha) parts.push(sha);
  if (pull.title) parts.push(pull.title);
  return marked('✓', parts);
}

/**
 * @param {{ slug: string | null }} project
 * @param {object} input
 */
function enCoursLots(project, input) {
  const missions = input.missions || [];
  const active = new Set(missions.map((mission) => mission.task_id).filter(Boolean));
  const tasks = (input.tasks || []).filter((task) => {
    if (project.slug === null) {
      if (task.project) return false;
    } else if (task.project !== project.slug) return false;
    if (task.status === 'IN_PROGRESS') return true;
    return task.status === 'PENDING' && active.has(task.id);
  }).sort(byPriority);
  const github = project && project.originChecked === false && input.github === 'ok' ? 'inconnu' : input.github;
  return tasks.map((task) => {
    const pull = matchPull(task, input.openPulls || []);
    const sessions = missions.filter((mission) => mission.task_id === task.id).map((mission) => sessionOf(mission, input));
    return {
      ...task,
      line: progressLine(task, pull, github),
      pr: pull ? pull.number : null,
      sha: '',
      sessions,
    };
  });
}

/**
 * Sessions whose task is not already printed under this project.
 * @param {{ slug: string | null }} project
 * @param {object} input
 * @param {object[]} lots
 */
function straySessions(project, input, lots) {
  const shown = new Set(lots.flatMap((lot) => (lot.sessions || []).map((session) => session.id)));
  const blocked = new Set((input.tasks || []).filter((task) => task.status === 'BLOCKED').map((task) => task.id));
  return (input.missions || []).filter((mission) => {
    if (shown.has(mission.id) || blocked.has(mission.task_id)) return false;
    const task = (input.tasks || []).find((item) => item.id === mission.task_id);
    if (task && task.status === 'DONE') return projectOf(task) === project.slug;
    if (task && (task.status === 'IN_PROGRESS' || task.status === 'PENDING')) return false;
    if (project.slug === null) return !mission.project && !task;
    return mission.project === project.slug;
  }).map((mission) => sessionOf(mission, input));
}

/**
 * @param {object} task
 */
function projectOf(task) {
  return task.project || null;
}

/**
 * @param {object} task
 * @param {object | null} pull
 * @param {string} github
 */
function progressLine(task, pull, github) {
  const parts = [task.title || 'lot'];
  if (task.agent) parts.push(task.agent);
  if (pull) {
    parts.push(`PR #${pull.number} ${pull.draft ? 'brouillon' : 'prête'}`);
    parts.push(`CI ${pull.ci || 'inconnue'}`);
    parts.push(`Codex ${pull.codex || 'absent'}`);
  } else if (github === 'ok') {
    parts.push('PR absente');
  } else {
    parts.push('PR inconnue');
  }
  return marked('◐', parts);
}

/**
 * @param {object} mission
 * @param {object} input
 */
function sessionOf(mission, input) {
  const now = clockOf(input);
  const parts = [shortId(mission.id)];
  if (Number.isInteger(mission.tour)) parts.push(`tour ${mission.tour}`);
  if (mission.steps && (mission.steps.total > 0 || mission.steps.partial === true)) {
    const ratio = `${mission.steps.done}/${mission.steps.total}`;
    parts.push(mission.steps.partial === true ? `étapes ≥ ${ratio}` : `étapes ${ratio}`);
  }
  if (mission.steps && mission.steps.current) parts.push(mission.steps.current);
  if (mission.lastAction) parts.push(mission.lastAction);
  if (mission.partial === true) parts.push('lecture partielle');
  if (mission.detailLimited === true) parts.push(mission.detailNote || 'détail non lu');
  const when = ago(mission.lastAt, now);
  if (when) parts.push(when);
  else if (parts.length === 1 && mission.liveness) parts.push(mission.liveness);
  const row = {
    id: mission.id,
    line: marked('◐', parts),
    tour: Number.isInteger(mission.tour) ? mission.tour : null,
    steps: mission.steps || null,
    lastAction: mission.lastAction || '',
  };
  if (mission.detailLimited === true || mission.partial === true) row.partial = true;
  return row;
}

/**
 * @param {{ slug: string | null }} project
 * @param {object} input
 */
function planLots(project, input) {
  return (input.tasks || []).filter((task) => {
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') return false;
    if (project.slug === null) return !task.project;
    return task.project === project.slug;
  }).sort(byPriority).map((task) => ({
    ...task,
    line: marked(task.status === 'IN_PROGRESS' ? '◐' : '○', [task.title || 'lot', priorityWord(task.priority)]),
    pr: null,
    sha: '',
    sessions: [],
  }));
}

/**
 * @param {object[]} lots
 */
function bestPriority(lots) {
  const ranks = lots.map((lot) => lot.priority).filter((value) => Number.isInteger(value));
  if (ranks.length === 0) return 1e9;
  return Math.min(...ranks);
}

/**
 * @param {object} a
 * @param {object} b
 */
function byPriority(a, b) {
  const left = Number.isInteger(a.priority) ? a.priority : 1e9;
  const right = Number.isInteger(b.priority) ? b.priority : 1e9;
  if (left !== right) return left - right;
  return String(a.title || '').localeCompare(String(b.title || ''), 'fr');
}

/**
 * @param {unknown} priority
 */
function priorityWord(priority) {
  return Number.isInteger(priority) ? `priorité ${priority}` : '';
}

/**
 * @param {object | null} fiche
 * @param {'closed' | 'open'} mode
 */
function finLines(fiche, mode) {
  if (!fiche) return [];
  /** @type {object[]} */
  const lines = [];
  for (const fin of orderedFins(fiche)) {
    const outcome = fin.kind === 'ephemeral' ? finOutcome(fin.avancement) : 'ouvert';
    if (mode === 'closed') {
      if (fin.kind !== 'ephemeral' || outcome === 'ouvert') continue;
      const word = outcome === 'abandonné' ? 'abandonnée' : 'atteinte';
      lines.push({ name: fin.name, outcome, line: `fin ${fin.name} ${word} · ${ecartText(fin)}` });
    }
  }
  return lines;
}

/**
 * The directory could not be listed, this workspace's file could not be read,
 * or a failure names no workspace. A name that yields no slug (Работа, 日本,
 * ___, —) names no workspace too. That is decided on the raw list, before
 * empty slugs are dropped. A readable fiche also matches by its title, so a
 * stem that matches nothing may still be that fiche: no workspace without
 * one may then say the fiche is to write.
 * @param {object} input
 * @param {{ slug?: string, name?: string }} workspace
 */
function ficheBlocked(input, workspace) {
  if (input.fichesUnreadable === true) return true;
  const names = failureNames(input);
  if (names.length === 0) return false;
  if (names.some((name) => !slugify(name))) return true;
  if (failureNamesWorkspace(input, workspace)) return true;
  const failed = names.map((name) => slugify(name)).filter(Boolean);
  const catalog = Array.isArray(input.workspaces) ? input.workspaces : [];
  return failed.some((stem) => !catalog.some((item) => workspaceKeys(item).includes(stem)));
}

/**
 * True when a failure stem is this workspace's slug or its name.
 * A name that yields no slug, and a stem that matches no workspace, do not.
 * @param {object} input
 * @param {{ slug?: string, name?: string }} workspace
 */
function failureNamesWorkspace(input, workspace) {
  const own = workspaceKeys(workspace);
  if (own.length === 0) return false;
  return failureNames(input).some((name) => {
    const stem = slugify(name);
    return stem !== '' && own.includes(stem);
  });
}

/**
 * Raw failure names. Slugs are compared later: an empty one must not vanish first.
 * @param {object} input
 * @returns {unknown[]}
 */
function failureNames(input) {
  if (!input || !Array.isArray(input.ficheFailures)) return [];
  return input.ficheFailures;
}

/**
 * @param {{ slug?: string, name?: string } | null | undefined} workspace
 * @returns {string[]}
 */
function workspaceKeys(workspace) {
  return [slugify(workspace && workspace.slug), slugify(workspace && workspace.name)].filter(Boolean);
}

/**
 * @param {{ fiche: object | null, ficheMissing: boolean }} group
 */
function planFins(group) {
  if (!group.fiche) return [];
  /** @type {object[]} */
  const lines = [];
  for (const fin of orderedFins(group.fiche)) {
    if (fin.kind === 'ephemeral') {
      const outcome = finOutcome(fin.avancement);
      if (outcome !== 'ouvert') continue;
      const rank = fin.rank ? `${fin.rank}. ` : '';
      if (!written(fin.finiQuand)) {
        lines.push({ name: fin.name, line: `${rank}${fin.name} · fiche à écrire`.trim() });
        continue;
      }
      const resources = fin.resources ? fin.resources : 'non précisées';
      lines.push({
        name: fin.name,
        line: `${rank}${fin.name} · fini quand ${fin.finiQuand} · ressources ${resources}`.trim(),
      });
    } else {
      const rank = fin.rank ? `${fin.rank}. ` : '';
      const niveau = written(fin.niveau) ? fin.niveau : 'non précisé';
      lines.push({ name: fin.name, line: `${rank}${fin.name} · niveau ${niveau}`.trim() });
    }
  }
  return lines;
}

/**
 * @param {object} fiche
 */
function orderedFins(fiche) {
  const pool = [
    ...(fiche.ephemeral || []).map((item) => ({ ...item, kind: 'ephemeral' })),
    ...(fiche.permanent || []).map((item) => ({ ...item, kind: 'permanent' })),
  ];
  /** @type {object[]} */
  const ordered = [];
  const used = new Set();
  for (const step of fiche.scale || []) {
    const hit = pool.find((item) => !used.has(item) && sameName(item.name, step.name));
    if (!hit) continue;
    used.add(hit);
    ordered.push({ ...hit, rank: step.rank, resources: step.resources || '' });
  }
  for (const item of pool) {
    if (used.has(item)) continue;
    ordered.push({ ...item, rank: null, resources: '' });
  }
  return ordered;
}

/**
 * @param {object} fin
 */
function ecartText(fin) {
  const goal = fact(fin.finiQuand);
  const seen = fact(fin.constat || fin.etat || fin.avancement);
  if (goal && seen) return `écart ${seen}`;
  return 'écart inconnu';
}

/**
 * @param {unknown} value
 */
function fact(value) {
  const text = clip(scrubText(value), 80);
  if (!text) return '';
  if (/^(atteint|atteinte|abandonn\w*|clos|cl[oô]tur\w*|ouvert|ouverte)$/i.test(text)) return '';
  if (/^non écrit/i.test(text)) return '';
  return text;
}

/**
 * @param {unknown} value
 */
function written(value) {
  const text = scrubText(value);
  return Boolean(text) && !/^non écrit/i.test(text);
}

/**
 * @param {object} lot
 */
function publicLot(lot) {
  return {
    title: scrubText(lot.title || ''),
    status: lot.status || '',
    agent: scrubText(lot.agent || ''),
    pr: lot.pr ?? null,
    sha: lot.sha || '',
  };
}

/**
 * @param {object} session
 */
function publicSession(session) {
  const steps = session.steps && typeof session.steps === 'object'
    ? {
      done: session.steps.done,
      total: session.steps.total,
      current: scrubText(session.steps.current || ''),
      ...(session.steps.partial === true ? { partial: true } : {}),
    }
    : (session.steps || null);
  const row = {
    id: shortId(session.id),
    tour: session.tour,
    steps,
    lastAction: scrubText(session.lastAction || ''),
  };
  if (session.partial === true) row.partial = true;
  return row;
}

/**
 * @param {object} fin
 */
function publicFin(fin) {
  return { name: scrubText(fin.name || ''), line: scrubText(fin.line || '') };
}

/**
 * @param {string[]} parts
 */
function joinParts(parts) {
  return clip(scrubText(parts.filter((part) => part !== null && part !== undefined && String(part).trim() !== '').join(' · ')), LINE_MAX);
}

/**
 * A status symbol stays outside the dotted fields: "◐ titre · agent".
 * @param {string} symbol
 * @param {string[]} parts
 */
function marked(symbol, parts) {
  const body = joinParts(parts);
  return clip(body ? `${symbol} ${body}` : symbol, LINE_MAX);
}

/**
 * @param {number} level
 * @param {string} text
 */
function indent(level, text) {
  const body = clip(scrubText(text), LINE_MAX - level * 2);
  return `${'  '.repeat(level)}${body}`;
}

/**
 * @param {string} text
 * @param {number} max
 */
function clip(text, max) {
  if (text.length <= max) return text;
  if (max <= 3) return text.slice(0, max);
  return `${text.slice(0, max - 3)}...`;
}

/**
 * @param {string} text
 */
function tidy(text) {
  return text.replace(/\s+/g, ' ').replace(/[.]+\s*$/, '').trim();
}

/**
 * @param {unknown} value
 */
function dayUtc(value) {
  const at = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)} UTC`;
}
