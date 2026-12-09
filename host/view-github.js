/**
 * Open and merged pull requests for the three views.
 * A missing checkout is an outage and does not call `gh`.
 * Lists are cached for five minutes. A read cut by the budget is not cached.
 * Comments are fetched only for branches the caller names, and only from
 * `chatgpt-codex-connector[bot]`. Issue comments are oldest first, so a pull
 * with more than one page is read forward, at most ten pages, and the newest
 * block wins. A full tenth page is an incomplete read: the verdict stays
 * unknown and the snapshot is partial, because a newer block may sit past
 * the cap. The verdict cache key includes the pull head, so a pass for an
 * older commit is not shown after the head moves.
 * Several Timon projects may share one origin:
 * every slug is kept, and `gh` runs only for origins `fetchSlugs` names.
 */
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { GITHUB_BUDGET_MS, GITHUB_CACHE_MS, GITHUB_PARALLEL, GITHUB_PR_LIMIT, githubRepo } from './report.js';
import { classifyChecks, codexFromComments } from '../lib/mcp/views.js';

const COMMENT_CAP = 8;
const COMMENT_PAGE_CAP = 10;

/**
 * @param {() => number} [now]
 * @param {{ run?: typeof runCommand, budgetMs?: number, parallel?: number }} [deps]
 */
export function createViewGithub(now = Date.now, deps = {}) {
  const run = deps.run ?? runCommand;
  const budgetMs = deps.budgetMs ?? GITHUB_BUDGET_MS;
  const parallel = deps.parallel ?? GITHUB_PARALLEL;
  /** @type {Map<string, { at: number, repo: string | null, outage: boolean }>} */
  const origins = new Map();
  /** @type {Map<string, { at: number, open: object[], merged: object[], error: boolean, full: boolean }>} */
  const lists = new Map();
  /** @type {Map<string, { at: number, codex: string, partial: boolean }>} */
  const comments = new Map();

  /**
   * @param {{ slug: string, cwd?: string }[]} projects
   * @param {{ branches?: string[], fetchSlugs?: string[] }} [options]
   */
  return async function snapshot(projects, options = {}) {
    const branches = new Set(Array.isArray(options.branches) ? options.branches.filter((item) => typeof item === 'string') : []);
    const fetchSet = Array.isArray(options.fetchSlugs) ? new Set(options.fetchSlugs.filter((item) => typeof item === 'string')) : null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    /** @type {Map<string, { slugs: string[], repo: string }>} */
    const repos = new Map();
    let outage = false;
    let quiet = 0;
    let scopedRepo = false;
    /** @type {object[]} */
    const open = [];
    /** @type {object[]} */
    const merged = [];
    let full = false;
    try {
      await mapLimit(projects, parallel, async (project) => {
        const slug = project && typeof project.slug === 'string' ? project.slug : '';
        const cwd = project && typeof project.cwd === 'string' ? project.cwd : '';
        if (!slug) return;
        const counted = !fetchSet || fetchSet.has(slug);
        const known = await originOf(cwd, origins, run, ac.signal, now);
        if (known.outage) {
          if (counted) outage = true;
          return;
        }
        if (!known.repo) {
          if (counted) quiet += 1;
          return;
        }
        let entry = repos.get(known.repo);
        if (!entry) {
          entry = { slugs: [], repo: known.repo };
          repos.set(known.repo, entry);
        }
        if (!entry.slugs.includes(slug)) entry.slugs.push(slug);
        if (counted) scopedRepo = true;
      });
      const toRead = [...repos.values()].filter((item) => !fetchSet || item.slugs.some((slug) => fetchSet.has(slug)));
      await mapLimit(toRead, parallel, async (item) => {
        if (ac.signal.aborted) {
          outage = true;
          return;
        }
        const hit = lists.get(item.repo);
        if (hit && now() - hit.at < GITHUB_CACHE_MS) {
          if (hit.error) outage = true;
          return;
        }
        const read = await readLists(item.repo, run, ac.signal);
        if (ac.signal.aborted) {
          outage = true;
          return;
        }
        lists.set(item.repo, { at: now(), ...read });
        if (read.error) outage = true;
      });
      for (const item of toRead) {
        const hit = lists.get(item.repo);
        if (!hit || hit.error) continue;
        if (hit.full) full = true;
        const stamp = { slug: item.slugs.length === 1 ? item.slugs[0] : '', slugs: item.slugs.slice(), repo: item.repo };
        for (const pull of hit.open) open.push({ ...pull, ...stamp });
        for (const pull of hit.merged) merged.push({ ...pull, ...stamp });
      }
      let commentsRead = 0;
      if (!ac.signal.aborted) {
        const wanted = open.filter((pull) => pull.headRefName && branches.has(pull.headRefName)).slice(0, COMMENT_CAP);
        await mapLimit(wanted, parallel, async (pull) => {
          if (ac.signal.aborted || commentsRead >= COMMENT_CAP || !pull.repo) return;
          const key = `${pull.repo}#${pull.number}#${pull.headSha}`;
          const cached = comments.get(key);
          if (cached && now() - cached.at < GITHUB_CACHE_MS) {
            pull.codex = cached.codex;
            if (cached.partial) outage = true;
            return;
          }
          commentsRead += 1;
          const read = await readComments(pull.repo, pull.number, run, ac.signal);
          if (ac.signal.aborted) {
            outage = true;
            return;
          }
          const partial = read.partial === true;
          const codex = read.error || partial ? 'inconnu' : codexFromComments(read.comments, pull.headSha);
          comments.set(key, { at: now(), codex, partial });
          pull.codex = codex;
          if (read.error || partial) outage = true;
        });
      }
    } finally {
      clearTimeout(timer);
    }
    for (const pull of open) {
      if (!pull.codex) pull.codex = pull.headRefName && branches.has(pull.headRefName) ? 'inconnu' : 'absent';
    }

    let state = 'ok';
    if (!scopedRepo && outage) state = 'indisponible';
    else if (outage || full || ac.signal.aborted) state = scopedRepo ? 'partiel' : 'indisponible';
    if (!scopedRepo && !outage && quiet === 0 && (!projects || projects.length === 0)) state = 'ok';
    return { open, merged, state };
  };
}

/**
 * @param {string} text
 */
export function parseOpenPulls(text) {
  const parsed = parseJsonArray(text);
  if (!parsed) return { pulls: [], error: true, full: false };
  /** @type {object[]} */
  const pulls = [];
  for (const row of parsed) {
    if (!row || typeof row !== 'object' || !Number.isInteger(row.number) || row.number < 1) continue;
    pulls.push({
      number: row.number,
      title: typeof row.title === 'string' ? row.title.slice(0, 120) : '',
      draft: row.isDraft === true,
      headRefName: safeBranch(row.headRefName),
      headSha: sha40(row.headRefOid),
      ci: classifyChecks(row.statusCheckRollup),
      codex: '',
    });
  }
  return { pulls, error: false, full: parsed.length >= GITHUB_PR_LIMIT };
}

/**
 * @param {string} text
 */
export function parseMergedPulls(text) {
  const parsed = parseJsonArray(text);
  if (!parsed) return { pulls: [], error: true, full: false };
  /** @type {object[]} */
  const pulls = [];
  for (const row of parsed) {
    if (!row || typeof row !== 'object' || !Number.isInteger(row.number) || row.number < 1) continue;
    const commit = row.mergeCommit && typeof row.mergeCommit === 'object' ? row.mergeCommit.oid : '';
    pulls.push({
      number: row.number,
      title: typeof row.title === 'string' ? row.title.slice(0, 120) : '',
      mergedAt: typeof row.mergedAt === 'string' ? row.mergedAt : '',
      sha: sha40(commit),
      headRefName: safeBranch(row.headRefName),
    });
  }
  return { pulls, error: false, full: parsed.length >= GITHUB_PR_LIMIT };
}

/**
 * @param {string} cwd
 * @param {Map<string, { at: number, repo: string | null, outage: boolean }>} origins
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 * @param {() => number} now
 */
async function originOf(cwd, origins, run, signal, now) {
  if (!cwd) return { repo: null, outage: false };
  const cached = origins.get(cwd);
  if (cached && now() - cached.at < GITHUB_CACHE_MS) return cached;
  const looked = await repoOf(cwd, run, signal);
  if (signal.aborted) return { repo: null, outage: true };
  const known = { at: now(), repo: looked.repo, outage: looked.outage === true };
  origins.set(cwd, known);
  return known;
}

/**
 * @param {string} cwd
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 */
async function repoOf(cwd, run, signal) {
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0') || cwd.includes('..')) {
    return { repo: null, outage: true };
  }
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return { repo: null, outage: true };
  } catch {
    return { repo: null, outage: true };
  }
  if (signal.aborted) return { repo: null, outage: true };
  let remote;
  try {
    remote = await run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], 4000, signal);
  } catch {
    return { repo: null, outage: true };
  }
  if (!remote || remote.timedOut || remote.code === -1 || remote.code !== 0) {
    if (remote && remote.code === 2) return { repo: null, outage: false };
    return { repo: null, outage: true };
  }
  const repo = githubRepo(typeof remote.out === 'string' ? remote.out.trim() : '');
  if (!repo) return { repo: null, outage: false };
  return { repo, outage: false };
}

/**
 * @param {string} repo
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 */
async function readLists(repo, run, signal) {
  const open = await gh(run, signal, [
    'pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(GITHUB_PR_LIMIT),
    '--json', 'number,title,isDraft,headRefName,headRefOid,statusCheckRollup',
  ]);
  const merged = await gh(run, signal, [
    'pr', 'list', '--repo', repo, '--state', 'merged', '--limit', String(GITHUB_PR_LIMIT),
    '--json', 'number,title,mergedAt,mergeCommit,headRefName',
  ]);
  if (open.error || merged.error) {
    return { open: [], merged: [], error: true, full: false };
  }
  const opened = parseOpenPulls(open.out);
  const closed = parseMergedPulls(merged.out);
  return {
    open: opened.pulls,
    merged: closed.pulls,
    error: opened.error || closed.error,
    full: opened.full || closed.full,
  };
}

/**
 * @param {string} repo
 * @param {number} number
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 */
async function readComments(repo, number, run, signal) {
  /** @type {{ login: string, body: string }[]} */
  const comments = [];
  for (let page = 1; page <= COMMENT_PAGE_CAP; page += 1) {
    if (signal.aborted) return { comments: [], error: true };
    const ran = await gh(run, signal, [
      'api', `repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      '--jq', '[.[] | {login: .user.login, body: .body}]',
    ]);
    // A later page that cannot be read would hide a newer verdict behind an older one.
    if (ran.error) return { comments: [], error: true };
    const parsed = parseCommentRows(ran.out);
    if (!parsed) return { comments: [], error: true };
    comments.push(...parsed.rows);
    if (!parsed.full) break;
    // Issue comments are oldest first. A full page at the cap can hide a newer verdict.
    if (page === COMMENT_PAGE_CAP) return { comments: [], error: false, partial: true };
  }
  return { comments, error: false };
}

/**
 * A full page is 100 rows before dropping a row with no login, so one empty
 * login does not hide the next page.
 * @param {unknown} text
 * @returns {{ rows: { login: string, body: string }[], full: boolean } | null}
 */
function parseCommentRows(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text).replace(/\u001b\[[0-9;]*m/g, ''));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return {
    full: parsed.length >= 100,
    rows: parsed.filter((row) => row && typeof row.login === 'string').map((row) => ({
      login: row.login,
      body: typeof row.body === 'string' ? row.body : '',
    })),
  };
}

/**
 * @param {typeof runCommand} run
 * @param {AbortSignal} signal
 * @param {string[]} args
 */
async function gh(run, signal, args) {
  if (signal.aborted) return { out: '', error: true };
  let ran;
  try {
    ran = await run('gh', args, 8000, signal);
  } catch {
    return { out: '', error: true };
  }
  if (!ran || ran.timedOut || ran.code !== 0) return { out: '', error: true };
  return { out: ran.out, error: false };
}

/**
 * @param {string} text
 */
function parseJsonArray(text) {
  const cleaned = String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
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
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/i.test(value)) return '';
  return value.toLowerCase();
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
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 */
function runCommand(cmd, args, timeoutMs, signal) {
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
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], env });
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
