import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { matchDaemonRoute } from '../../host/daemon.js';
import { publishedHostTools } from '../../host/mission-tools.js';
import { GITHUB_CACHE_MS } from '../../host/report.js';
import { createViewGithub, parseMergedPulls, parseOpenPulls } from '../../host/view-github.js';
import { VIEW_TOOLS } from '../../host/view-tools.js';
import { FICHE_MAX, SESSION_MAX, SPAN_PAGE_LIMIT, TODO_READ_MAX, createViews } from '../../host/views.js';
import { publishedPluginTools } from '../../lib/mcp/index.js';
import { validateInput } from '../../lib/mcp/tools.js';
import {
  buildEnCours,
  buildPlan,
  buildRealise,
  classifyChecks,
  codexFromComments,
  finOutcome,
  parseCodexState,
  parseDepuis,
  parseFiche,
  replayTodos,
  scrubText,
  viewResult,
} from '../../lib/mcp/views.js';
import { openStack } from '../helpers/standalone.js';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const SHA_A = 'aa3cd42ea3f4cff8f2122daa382cf6591fae055d';
const SHA_B = `1234567${'a'.repeat(33)}`;
const SHA_C = `${'c'.repeat(7)}${'d'.repeat(33)}`;

test('depuis defaults to seven days and rejects a calendar date that does not exist', () => {
  const parsed = parseDepuis(undefined, NOW);
  assert.equal(parsed.empty, 'rien sur les 7 derniers jours');
  assert.equal(parsed.sinceMs, NOW - 7 * 86_400_000);
  assert.equal(parseDepuis('2d', NOW).empty, 'rien sur les 2 derniers jours');
  assert.equal(parseDepuis('2026-12-02', NOW).sinceMs, Date.UTC(2026, 11, 2));
  assert.throws(() => parseDepuis('2026-02-31', NOW), (err) => err.name === 'ViewInputError' && err.message === 'depuis invalide');
});

test('a fiche names permanent levels, ephemeral goals, the scale, and what waits', () => {
  const fiche = parseFiche([
    '# Fiche du workspace Workspace · acteur workspace-app.main',
    '## Projets permanents (niveau à tenir)',
    '| Projet | Fonction maintenue | Niveau à tenir | État constaté |',
    '| --- | --- | --- | --- |',
    '| Entretien | correctifs | CI verte | écart connu |',
    '## Projets éphémères (fini quand)',
    '| Projet | Né de | Malaise | Fini quand | Avancement | Issues / PR |',
    '| --- | --- | --- | --- | --- | --- |',
    '| Ontologie du cocon | Ontologies | dispersion | v1 validée | atteint le 09/12 | #682 |',
    '## Échelle de préférences proposée',
    '1. **Ontologie du cocon** (#682). Décision déjà prise.',
    'Ressources : quota Grok, attention de Guillaume.',
    '## Ce qui attend Guillaume (⛔)',
    '- ⛔ Valider la v1',
  ].join('\n'));
  assert.equal(fiche.name, 'Workspace');
  assert.equal(fiche.permanent[0].niveau, 'CI verte');
  assert.equal(fiche.ephemeral[0].finiQuand, 'v1 validée');
  assert.equal(fiche.scale[0].resources, 'quota Grok, attention de Guillaume');
  assert.deepEqual(fiche.waiting, ['Valider la v1']);
});

test('the Codex block is pass, findings, or stale against the pull head', () => {
  const body = `<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' },
  })} -->`;
  assert.equal(parseCodexState(body, SHA_A), 'pass');
  assert.equal(parseCodexState(body, `${'b'.repeat(40)}`), 'périmé');
  assert.equal(parseCodexState(body, SHA_A.slice(0, 7)), 'périmé');
  assert.equal(parseCodexState(body, 'a'), 'périmé');
  assert.equal(parseCodexState('no marker', SHA_A), null);
  const findings = body.replace('"has_unresolved_findings":false', '"has_unresolved_findings":true');
  const stale = body.replace(SHA_A, `${'b'.repeat(40)}`);
  assert.equal(codexFromComments([
    { login: 'chatgpt-codex-connector[bot]', body },
    { login: 'chatgpt-codex-connector[bot]', body: findings },
  ], SHA_A), 'à traiter');
  assert.equal(codexFromComments([
    { login: 'chatgpt-codex-connector[bot]', body },
    { login: 'chatgpt-codex-connector[bot]', body: stale },
  ], SHA_A), 'périmé');
  assert.equal(codexFromComments([{ login: 'chatgpt-codex-connector[bot]', body: findings }], SHA_A), 'à traiter');
  assert.equal(codexFromComments([{ login: 'someone', body }], SHA_A), 'absent');
});

test('checks and a merged pull page keep only the fields the view prints', () => {
  assert.equal(classifyChecks([]), 'inconnue');
  assert.equal(classifyChecks([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }]), 'verte');
  assert.equal(classifyChecks([{ conclusion: 'SUCCESS' }, { state: 'FAILURE' }]), 'rouge');
  assert.equal(classifyChecks([{ conclusion: 'PENDING' }]), 'en cours');
  const merged = parseMergedPulls(JSON.stringify([
    { number: 41, title: 'Doctrine', mergedAt: '2026-12-09T08:15:56Z', mergeCommit: { oid: SHA_A }, headRefName: 'timon/task/doctrine' },
  ]));
  assert.equal(merged.error, false);
  assert.equal(merged.pulls[0].sha, SHA_A);
  assert.equal(merged.pulls[0].headRefName, 'timon/task/doctrine');
  const opened = parseOpenPulls(JSON.stringify([
    { number: 693, title: 'Lot 3', isDraft: false, headRefName: 'timon/task/lot3', headRefOid: SHA_A, statusCheckRollup: [{ conclusion: 'SUCCESS' }] },
  ]));
  assert.equal(opened.pulls[0].draft, false);
  assert.equal(opened.pulls[0].ci, 'verte');
});

test('todo writes replay from oldest to newest and keep a step name', () => {
  const steps = replayTodos([
    { merge: false, todos: [{ id: '1', status: 'completed', content: 'Lire' }, { id: '2', status: 'pending', content: 'Écrire' }] },
    { merge: true, todos: [{ id: '2', status: 'in_progress' }] },
  ]);
  assert.deepEqual(steps, { done: 1, total: 2, current: 'Écrire' });
});

test('realise lists delivered lots, merged pulls, and the gap', () => {
  const built = buildRealise(realiseInput());
  assert.equal(built.text, [
    'Workspace',
    '  workspace-app',
    '    ✓ Doctrine dans le client · DONE · 09/12 UTC · aa3cd42 · PR #41 fusionnée · 09/12 UTC',
    '    ✓ PR #40 fusionnée · 08/12 UTC · 1234567 · Ancienne note',
    '  ✓ fin Ontologie du cocon atteinte · écart lots 1 et 2 fusionnés',
    '(sans projet)',
    '  ✓ Tâche orpheline · DONE · 08/12 UTC · ccccccc',
  ].join('\n'));
  assert.equal(built.data.workspaces[0].projects[0].lots[0].pr, 41);
  assert.equal(built.text.includes('Vieux lot'), false);
  const filtered = buildRealise({ ...realiseInput(), projet: 'cocon-semantique' });
  assert.equal(filtered.text.includes('Doctrine'), false);
  assert.equal(filtered.text.includes('(sans projet)'), false);
  assert.equal(filtered.text.includes('Ontologie du cocon'), true);
  assert.equal(viewResult(built, 'text').data, undefined);
  assert.equal(viewResult(built, 'json').data.view, 'realise');
});

test('en_cours puts what waits first and drops what is finished', () => {
  const built = buildEnCours(enCoursInput());
  assert.equal(built.text, [
    '⛔ Décision de fusion · BLOCKED · attend Guillaume',
    '⛔ question · workspace-app.main · Valider la v1',
    '⛔ approbation · workspace-app.coder · shell',
    'Workspace',
    '  cocon-semantique',
    '    ◐ Lot 3 · workspace-app.coder · PR #693 prête · CI verte · Codex pass',
    '      ◐ 7ed86bdd · tour 4 · étapes 6/8 · Attendre le verdict CI · todo_write · il y a 4 min',
  ].join('\n'));
  assert.equal(built.text.includes('Lot 4'), false);
  assert.equal(built.text.includes('Déjà livré'), false);
  assert.equal(built.text.startsWith('⛔'), true);
});

test('plan ranks lots by priority and keeps the unfinished ends', () => {
  const built = buildPlan(planInput());
  assert.equal(built.text, [
    '⛔ Décision de fusion · BLOCKED · attend Guillaume',
    '⛔ question · workspace-app.main · Valider la v1',
    '⛔ approbation · workspace-app.coder · shell',
    '⛔ Fusionner la branche d\'ontologie',
    'Workspace',
    '  workspace-app',
    '    ○ Relancer CI · priorité 1',
    '    ○ Tri des PR · priorité 5',
    '  cocon-semantique',
    '    ◐ Lot 3 · priorité 3',
    '    ○ Lot 4 · priorité 4',
    '  fins',
    '    2. SEO/GEO Audit Suite · fini quand pilote bout en bout · ressources tenant jetable',
    '    3. Migration · fiche à écrire',
    '    Entretien · niveau CI verte sur main',
  ].join('\n'));
  assert.equal(built.text.includes('Ontologie du cocon'), false);
  assert.equal(built.text.includes('Déjà livré'), false);
});

test('a missing checkout does not call gh', async () => {
  let calls = 0;
  const github = createViewGithub(() => NOW, {
    run() {
      calls += 1;
      return Promise.resolve({ code: 0, out: '[]', timedOut: false });
    },
  });
  const snap = await github([{ slug: 'alpha', cwd: join(tmpdir(), 'timon-mcp-no-such-checkout') }]);
  assert.equal(calls, 0);
  assert.equal(snap.state, 'indisponible');
});

test('span reads are on the closed daemon list and a dotted span id is one segment', () => {
  assert.equal(matchDaemonRoute('GET', '/api/missions/abc/spans').name, 'missions.spans');
  assert.equal(matchDaemonRoute('GET', '/api/missions/abc/spans/178178.117529').name, 'missions.span');
  assert.equal(matchDaemonRoute('GET', '/api/missions/abc/spans/..'), null);
});

test('the three views are host tools and stay off the daemon list', () => {
  const plugin = new Set(publishedPluginTools().map((tool) => tool.name));
  const host = new Set(publishedHostTools().map((tool) => tool.name));
  for (const name of ['realise', 'en_cours', 'plan']) {
    assert.equal(plugin.has(name), false, name);
    assert.equal(host.has(name), true, name);
  }
  assert.equal(plugin.size, 15);
  assert.equal(host.size, 73);
});

test('the host tools render frozen daemon rows and drop secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stack = await openStack(t, { env: { TIMON_MCP_FICHES_DIR: dir }, now: () => NOW });
  stack.daemon.setTaskList((status) => {
    if (status !== 'DONE') return { tasks: [] };
    return {
      tasks: [{
        id: 'task-doctrine',
        title: 'Doctrine client',
        status: 'DONE',
        project: 'alpha',
        agent_name: 'alpha.coder',
        updated_at: NOW - 1000,
        merged_commit_sha: SHA_A,
        description: 'SECRET DESCRIPTION',
        worktree_path: '/secret/wt',
        branch_name: 'timon/task/doctrine',
      }],
    };
  });
  const done = await call(stack, 'realise', { format: 'json' });
  assert.equal(done.body.result.isError, false);
  assert.equal(done.body.result.structuredContent.data.workspaces[0].projects[0].lots[0].sha, 'aa3cd42');
  assert.equal(done.body.result.structuredContent.text.includes('Doctrine client'), true);
  assert.equal(done.body.result.structuredContent.text.includes('SECRET'), false);
  assert.equal(done.body.result.structuredContent.text.includes('/secret'), false);
  const plain = await call(stack, 'realise', {});
  assert.equal(Object.hasOwn(plain.body.result.structuredContent, 'data'), false);
  const bad = await call(stack, 'realise', { depuis: '2026-02-31' });
  assert.equal(bad.body.error.code, -32602);
  assert.equal(bad.body.error.message, 'depuis invalide');
});

test('en_cours and plan stay readable when GitHub and the spans are down', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stack = await openStack(t, { env: { TIMON_MCP_FICHES_DIR: dir }, now: () => NOW });
  const current = await call(stack, 'en_cours', {});
  assert.equal(current.body.result.isError, false);
  const text = current.body.result.structuredContent.text;
  assert.equal(text.includes('GitHub indisponible'), true);
  assert.equal(text.includes('FULL PROMPT'), false);
  assert.equal(text.includes('/secret'), false);
  assert.equal(text.includes('hidden-backend'), false);
  assert.equal(text.includes('hidden-owner'), false);
  const plan = await call(stack, 'plan', { workspace: 'Alpha' });
  assert.equal(plan.body.result.isError, false);
  const planText = plan.body.result.structuredContent.text;
  assert.equal(planText.includes('Ephemeral task'), true);
  assert.equal(planText.includes('fiche à écrire'), true);
  assert.equal(planText.includes('/secret'), false);
  assert.equal(planText.includes('SECRET'), false);
});

test('the session loader keeps the newest step and the last action', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hour = NOW - 60 * 60 * 1000;
  /** @type {object[]} */
  const spans = [];
  const details = new Map();
  for (let index = 0; index < 12; index += 1) {
    const id = `old-${index}`;
    spans.push({ id, name: 'todo_write', ended_at: hour });
    details.set(id, {
      merge: false,
      todos: [
        { id: 'a', status: 'pending', content: 'Lire le code' },
        { id: 'b', status: 'pending', content: 'Ecrire le test' },
      ],
    });
  }
  spans.push({ id: 'done-a', name: 'todo_write', ended_at: NOW - 2 * 60 * 1000 });
  details.set('done-a', { merge: true, todos: [{ id: 'a', status: 'completed', content: 'Lire le code' }] });
  spans.push({ id: 'edit-1', name: 'Edit', ended_at: NOW - 60 * 1000 });
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [{
          id: 'task-lot',
          title: 'Lot',
          status: 'IN_PROGRESS',
          project: 'alpha',
          agent_name: 'alpha.coder',
          priority: 1,
          branch_name: 'timon/task/task-lot',
        }],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha', cwd: dir }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
      missions: [{ id: 'alpha01', status: 'running', agent_name: 'alpha.coder', task_id: 'task-lot', liveness: 'working' }],
      spans: { alpha01: spans },
      spanInput: { alpha01: details },
      turns: { alpha01: 2 },
    }),
    env: { TIMON_MCP_FICHES_DIR: dir },
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  const built = await views.enCours({});
  assert.equal(built.text.includes('étapes 1/2 · Ecrire le test · Edit · il y a 1 min'), true);
  assert.equal(built.text.includes('étapes 0/2'), false);
  assert.equal(built.text.includes('Lire le code'), false);
  assert.equal(built.text.includes('todo_write'), false);
  assert.equal(built.text.includes('il y a 1 h'), false);
});

test('fourteen todo writes replay from the third replacement', async (t) => {
  const replaced = [
    { id: 'a', status: 'completed', content: 'Lire' },
    { id: 'b', status: 'in_progress', content: 'Ecrire' },
    { id: 'c', status: 'pending', content: 'Relire' },
    { id: 'd', status: 'pending', content: 'Livrer' },
  ];
  const mergeStep = { merge: true, todos: [{ id: 'b', status: 'in_progress' }] };
  // The third write omits merge, so it replaces. The two before it name a step that must disappear.
  const events = [
    { merge: true, todos: [{ id: 'ghost', status: 'in_progress', content: 'Fantome' }] },
    { merge: true, todos: [{ id: 'ghost', status: 'pending', content: 'Fantome' }] },
    { todos: replaced },
    ...Array.from({ length: 11 }, () => mergeStep),
  ];
  assert.equal(events.length, 14);
  assert.deepEqual(replayTodos(events), { done: 1, total: 4, current: 'Ecrire' });

  const kept = await loadTodoSession(t, events);
  assert.equal(kept.text.includes('étapes 1/4'), true, kept.text);
  assert.equal(kept.text.includes('Ecrire'), true, kept.text);
  assert.equal(kept.text.includes('Fantome'), false, kept.text);
  assert.equal(kept.text.includes('étapes ≥'), false, kept.text);
  assert.equal(sessionSteps(kept).partial, undefined);

  // The newest twelve still contain a merge that names a live step, then a
  // replacement that omits merge. That step must not stay in the count.
  const inside = [
    { merge: true, todos: [{ id: 'old', status: 'pending', content: 'Vieux' }] },
    { merge: true, todos: [{ id: 'old', status: 'pending' }] },
    { merge: true, todos: [{ id: 'ghost', status: 'in_progress', content: 'Fantome' }] },
    { todos: replaced },
    ...Array.from({ length: 10 }, () => mergeStep),
  ];
  assert.equal(inside.length, 14);
  const mixed = await loadTodoSession(t, inside);
  assert.equal(mixed.text.includes('étapes 1/4'), true, mixed.text);
  assert.equal(mixed.text.includes('Fantome'), false, mixed.text);
  assert.equal(mixed.text.includes('étapes ≥'), false, mixed.text);
  assert.deepEqual(sessionSteps(mixed), { done: 1, total: 4, current: 'Ecrire' });

  // The replacement is older than the newest twelve. Later writes only merge one step.
  const early = [
    { merge: false, todos: replaced },
    mergeStep,
    ...Array.from({ length: 12 }, () => mergeStep),
  ];
  assert.equal(early.length, 14);
  const dropped = await loadTodoSession(t, early);
  assert.equal(dropped.text.includes('étapes 1/4'), true, dropped.text);
  assert.equal(dropped.text.includes('étapes ≥'), false, dropped.text);
  assert.deepEqual(sessionSteps(dropped), { done: 1, total: 4, current: 'Ecrire' });
});

test('fourteen merges on a complete page keep an exact step count', async (t) => {
  const events = [
    { merge: true, todos: [{ id: 'c', status: 'pending', content: 'Relire' }, { id: 'd', status: 'pending', content: 'Livrer' }] },
    { merge: true, todos: [{ id: 'c', status: 'pending' }] },
  ];
  for (let index = 0; index < 11; index += 1) {
    events.push({ merge: true, todos: [{ id: 'a', status: 'pending', content: 'Lire' }] });
  }
  events.push({
    merge: true,
    todos: [{ id: 'a', status: 'completed', content: 'Lire' }, { id: 'b', status: 'in_progress', content: 'Ecrire' }],
  });
  assert.equal(events.length, 14);
  assert.ok(events.length < TODO_READ_MAX);
  const built = await loadTodoSession(t, events);
  assert.equal(built.text.includes('étapes 1/4'), true, built.text);
  assert.equal(built.text.includes('étapes ≥'), false, built.text);
  assert.equal(built.text.includes('Ecrire'), true, built.text);
  const steps = sessionSteps(built);
  assert.equal(steps.partial, undefined);
  assert.equal(steps.done, 1);
  assert.equal(steps.total, 4);
  assert.equal(steps.current, 'Ecrire');
  assert.equal(JSON.stringify(built.data).includes('"partial":true'), false);
});

test('a full span page of merges without a replacement marks steps partial', async (t) => {
  const events = [
    { merge: true, todos: [{ id: 'a', status: 'pending', content: 'Lire' }] },
    { merge: true, todos: [{ id: 'a', status: 'completed', content: 'Lire' }] },
    { merge: true, todos: [{ id: 'b', status: 'in_progress', content: 'Ecrire' }] },
  ];
  const built = await loadTodoSession(t, events, { pad: SPAN_PAGE_LIMIT - events.length });
  assert.equal(built.text.includes('étapes ≥ 1/2'), true, built.text);
  assert.equal(built.text.includes('étapes 1/2'), false, built.text);
  assert.equal(built.text.includes('Ecrire'), true, built.text);
  const steps = sessionSteps(built);
  assert.equal(steps.partial, true);
  assert.equal(steps.done, 1);
  assert.equal(steps.total, 2);
  assert.equal(JSON.stringify(built.data).includes('"partial":true'), true);

  const counted = await loadTodoSession(t, events, { total: events.length + 5 });
  assert.equal(counted.text.includes('étapes ≥ 1/2'), true, counted.text);
  assert.equal(counted.text.includes('étapes 1/2'), false, counted.text);
  assert.equal(sessionSteps(counted).partial, true);
  assert.equal(sessionSteps(counted).total, 2);
});

test('thirty merges without a replacement stop at the read bound', async (t) => {
  /** @type {object[]} */
  const events = [];
  for (let index = 0; index < 6; index += 1) {
    events.push({ merge: true, todos: [{ id: 'old', status: 'pending', content: 'Ancien' }] });
  }
  events.push({ merge: true, todos: [{ id: 'kept', status: 'pending', content: 'Garder' }] });
  for (let index = 0; index < 22; index += 1) {
    events.push({ merge: true, todos: [{ id: 'a', status: 'pending', content: 'Lire' }] });
  }
  events.push({
    merge: true,
    todos: [{ id: 'a', status: 'completed', content: 'Lire' }, { id: 'b', status: 'in_progress', content: 'Ecrire' }],
  });
  assert.equal(events.length, 30);
  assert.ok(TODO_READ_MAX < events.length);
  const reads = { details: 0 };
  const built = await loadTodoSession(t, events, { reads });
  // One detail GET per merge would be 30. The walk stops at 24.
  assert.equal(TODO_READ_MAX, 24);
  assert.equal(reads.details, 24);
  assert.equal(reads.details, TODO_READ_MAX);
  assert.ok(reads.details < events.length);
  assert.equal(built.text.includes('étapes ≥ 1/3'), true, built.text);
  assert.equal(built.text.includes('étapes 1/3'), false, built.text);
  assert.equal(built.text.includes('Ecrire'), true, built.text);
  assert.equal(built.text.includes('Ancien'), false, built.text);
  const steps = sessionSteps(built);
  assert.equal(steps.partial, true);
  assert.equal(steps.done, 1);
  assert.equal(steps.total, 3);
  assert.equal(steps.current, 'Ecrire');
});

test('an unreadable todo detail before the replacement marks steps partial', async (t) => {
  const replaced = [
    { id: 'a', status: 'completed', content: 'Lire' },
    { id: 'b', status: 'in_progress', content: 'Ecrire' },
    { id: 'c', status: 'pending', content: 'Relire' },
    { id: 'd', status: 'pending', content: 'Livrer' },
  ];
  const events = [
    { todos: replaced },
    { merge: true, todos: [{ id: 'b', status: 'in_progress', content: 'Ecrire' }] },
    { merge: true, todos: [{ id: 'b', status: 'in_progress', content: 'Ecrire' }] },
  ];
  const refused = await loadTodoSession(t, events, { unreadable: [1] });
  assert.equal(refused.text.includes('étapes ≥ 1/4'), true, refused.text);
  assert.equal(refused.text.includes('étapes 1/4'), false, refused.text);
  assert.equal(sessionSteps(refused).partial, true);
  assert.equal(sessionSteps(refused).done, 1);
  assert.equal(sessionSteps(refused).total, 4);
  assert.equal(sessionSteps(refused).current, 'Ecrire');

  const blank = await loadTodoSession(t, events, { unparsed: [1] });
  assert.equal(blank.text.includes('étapes ≥ 1/4'), true, blank.text);
  assert.equal(sessionSteps(blank).partial, true);
  assert.equal(sessionSteps(blank).total, 4);
});

test('a replacement before the bound stays exact when the span page is incomplete', async (t) => {
  const replaced = [
    { id: 'a', status: 'completed', content: 'Lire' },
    { id: 'b', status: 'in_progress', content: 'Ecrire' },
    { id: 'c', status: 'pending', content: 'Relire' },
    { id: 'd', status: 'pending', content: 'Livrer' },
  ];
  const events = [
    { merge: true, todos: [{ id: 'ghost', status: 'in_progress', content: 'Fantome' }] },
    { todos: replaced },
    { merge: true, todos: [{ id: 'b', status: 'in_progress', content: 'Ecrire' }] },
  ];
  const reads = { details: 0 };
  const built = await loadTodoSession(t, events, { total: events.length + 40, reads });
  assert.ok(reads.details < TODO_READ_MAX);
  assert.equal(reads.details, 2);
  assert.equal(built.text.includes('étapes 1/4'), true, built.text);
  assert.equal(built.text.includes('étapes ≥'), false, built.text);
  assert.equal(built.text.includes('Fantome'), false, built.text);
  assert.equal(built.text.includes('Ecrire'), true, built.text);
  const steps = sessionSteps(built);
  assert.equal(steps.partial, undefined);
  assert.equal(steps.done, 1);
  assert.equal(steps.total, 4);
  assert.equal(steps.current, 'Ecrire');
});

test('a blocked task with no project leads en_cours and sits under sans projet', () => {
  const input = enCoursInput();
  input.tasks.push({
    id: 'task-loose',
    title: 'Secret à trier',
    status: 'BLOCKED',
    project: '',
    priority: 0,
    blocked_reason: 'attend un projet',
  });
  const built = buildEnCours(input);
  const lines = built.text.split('\n');
  assert.equal(lines[0], '⛔ Secret à trier · BLOCKED · attend un projet');
  const at = lines.indexOf('(sans projet)');
  assert.equal(lines[at + 1], '  ⛔ Secret à trier · BLOCKED · attend un projet');
  assert.equal(buildEnCours({ ...input, projet: 'workspace-app' }).text.includes('Secret à trier'), false);
  assert.equal(buildEnCours({ ...input, workspaceSlug: 'workspace' }).text.includes('Secret à trier'), false);
});

test('json scrubs a path and a bearer value the way the text does', () => {
  const input = enCoursInput();
  const lot = input.tasks.find((task) => task.id === 'task-lot3');
  lot.title = 'Lot 3 /home/ubuntu/secret bearer abcdefghijklmnop';
  const built = buildEnCours(input);
  const blob = JSON.stringify(viewResult(built, 'json').data);
  assert.equal(blob.includes('/home/ubuntu'), false);
  assert.equal(blob.includes('abcdefghijklmnop'), false);
  assert.equal(blob.includes('bearer'), false);
  assert.equal(built.text.includes('/home/ubuntu'), false);
  assert.equal(built.text.includes('abcdefghijklmnop'), false);
  assert.equal(blob.includes('Lot 3'), true);
});

test('a workspace name with a path and a bearer value is scrubbed in text and json', () => {
  const dirty = 'Atelier /home/ubuntu/secret bearer abcdefghijklmnop';
  const views = [buildRealise, buildEnCours, buildPlan].map((build) => {
    const input = build === buildPlan ? planInput() : (build === buildEnCours ? enCoursInput() : realiseInput());
    input.workspaces[0].name = dirty;
    return build(input);
  });
  for (const view of views) {
    const blob = JSON.stringify(viewResult(view, 'json').data);
    assert.equal(view.text.includes('Atelier'), true);
    assert.equal(view.text.includes('/home/ubuntu'), false);
    assert.equal(view.text.includes('abcdefghijklmnop'), false);
    assert.equal(view.text.includes('bearer'), false);
    assert.equal(blob.includes('/home/ubuntu'), false);
    assert.equal(blob.includes('abcdefghijklmnop'), false);
    assert.equal(blob.includes('bearer'), false);
    assert.equal(view.data.workspaces[0].name, 'Atelier');
    assert.equal(view.data.workspaces[0].slug, 'workspace');
  }
});

test('absolute paths outside the listed roots stay out of every free field', () => {
  const mark = (label) => `${label} /srv/x /mnt/y`;
  const realise = realiseInput();
  realise.workspaces[0].name = mark('Atelier');
  realise.tasks[0].title = mark('Doctrine');
  realise.tasks[0].agent = mark('coder');
  realise.unread = [mark('nonlu')];
  realise.mergedPulls[1].title = mark('Ancienne');
  const fin = realise.fiches[0].fiche.ephemeral[0];
  fin.name = mark('Ontologie');
  fin.finiQuand = 'v1 validée';
  fin.constat = '';
  fin.avancement = mark('atteint le 09/12');
  const current = enCoursInput();
  current.workspaces[0].name = mark('Atelier');
  current.tasks[0].title = mark('Decision');
  current.tasks[0].blocked_reason = mark('raison');
  current.tasks[1].title = mark('Lot');
  current.tasks[1].agent = mark('coder');
  current.missions[0].steps.current = mark('etape');
  current.missions[0].lastAction = mark('derniere');
  current.cards[0].subject = mark('sujet');
  current.cards[0].agent = mark('pilote');
  current.unread = [mark('nonlu')];
  const plan = planInput();
  plan.workspaces[0].name = mark('Atelier');
  plan.tasks[0].title = mark('Decision');
  plan.tasks[0].blocked_reason = mark('raison');
  plan.tasks.find((task) => task.id === 'task-ci').title = mark('Relancer');
  plan.cards[0].subject = mark('sujet');
  plan.cards[0].agent = mark('pilote');
  plan.unread = [mark('nonlu')];
  plan.fiches[0].fiche.waiting = [mark('attente')];
  plan.fiches[0].fiche.ephemeral[1].name = mark('Audit');
  plan.fiches[0].fiche.ephemeral[1].finiQuand = mark('pilote');
  plan.fiches[0].fiche.scale[1].name = mark('Audit');
  plan.fiches[0].fiche.scale[1].resources = mark('tenant');
  plan.fiches[0].fiche.permanent[0].name = mark('Entretien');
  plan.fiches[0].fiche.permanent[0].niveau = mark('niveau');
  const steps = replayTodos([{ merge: false, todos: [{ id: '1', status: 'in_progress', content: mark('Lire') }] }]);
  assert.equal(steps.current.includes('/srv/'), false);
  assert.equal(steps.current.includes('/mnt/'), false);
  assert.equal(steps.current.includes('Lire'), true);
  const parsed = parseFiche([
    '# Fiche du workspace Alpha',
    '## Ce qui attend Guillaume',
    `- ${mark('note')}`,
  ].join('\n'));
  assert.equal(parsed.waiting.join(' ').includes('/srv/'), false);
  assert.equal(parsed.waiting.join(' ').includes('/mnt/'), false);
  const views = [buildRealise(realise), buildEnCours(current), buildPlan(plan)];
  for (const view of views) {
    const blob = `${view.text}\n${JSON.stringify(view.data)}`;
    assert.equal(blob.includes('/srv/'), false, view.text);
    assert.equal(blob.includes('/mnt/'), false, view.text);
    assert.equal(blob.includes('Atelier'), true, view.text);
    assert.equal(blob.includes('nonlu'), true, view.text);
  }
  const realised = `${views[0].text}\n${JSON.stringify(views[0].data)}`;
  for (const token of ['Doctrine', 'coder', 'Ancienne', 'Ontologie', 'atteint le 09/12']) {
    assert.equal(realised.includes(token), true, token);
  }
  const running = `${views[1].text}\n${JSON.stringify(views[1].data)}`;
  for (const token of ['Decision', 'raison', 'Lot', 'coder', 'etape', 'derniere', 'sujet', 'pilote']) {
    assert.equal(running.includes(token), true, token);
  }
  const planned = `${views[2].text}\n${JSON.stringify(views[2].data)}`;
  for (const token of ['Decision', 'raison', 'Relancer', 'sujet', 'pilote', 'attente', 'Audit', 'tenant', 'Entretien', 'niveau']) {
    assert.equal(planned.includes(token), true, token);
  }
});

test('a path glued to a colon is scrubbed in text and json', () => {
  const input = enCoursInput();
  const lot = input.tasks.find((task) => task.status === 'BLOCKED');
  lot.blocked_reason = [
    'ENOENT:/home/ubuntu/.timon/agents/x',
    'scp vps:/home/ubuntu/.config/secrets/a.env',
    'voir file:///home/ubuntu/x/y',
    'C:/Users/bob/x',
    'cwd:~/secrets/k',
    'voir https://github.com/a/b/pull/43',
    'marque 6/8',
    'jour 09/12',
  ].join(' ');
  const built = buildEnCours(input);
  const blob = `${built.text}\n${JSON.stringify(viewResult(built, 'json').data)}`;
  for (const leaked of ['/home/ubuntu', '.timon/agents', '.config/secrets', 'file://', 'Users/bob', 'cwd:~', 'secrets/k']) {
    assert.equal(blob.includes(leaked), false, leaked);
  }
  for (const kept of ['https://github.com/a/b/pull/43', 'marque 6/8', 'jour 09/12']) {
    assert.equal(blob.includes(kept), true, kept);
  }
});

/** @type {{ text: string, absent?: string[], keep?: boolean }[]} */
const PATH_SCRUB_ROWS = [
  { text: 'ENOENT:/home/ubuntu/.timon/agents/x', absent: ['/home/ubuntu', '.timon/agents'] },
  { text: 'scp vps:/home/ubuntu/.config/secrets/a.env', absent: ['/home/ubuntu', '.config/secrets'] },
  { text: 'voir file:///home/ubuntu/x/y', absent: ['file://', '/home/ubuntu'] },
  { text: 'C:/Users/bob/x', absent: ['Users/bob'] },
  { text: 'cwd:~/secrets/k', absent: ['~/', 'secrets/k'] },
  { text: '/srv/x', absent: ['/srv/'] },
  { text: '/mnt/y', absent: ['/mnt/'] },
  { text: 'raison bearer abcdefghijklmnop', absent: ['bearer', 'abcdefghijklmnop'] },
  { text: 'git -C/home/ubuntu/harness status', absent: ['/home/ubuntu', 'harness'] },
  { text: 'gcc -I/home/ubuntu/inc', absent: ['/home/ubuntu', 'ubuntu/inc'] },
  { text: '//home/ubuntu/.config/secrets/a.env', absent: ['/home/ubuntu', '.config/secrets'] },
  { text: '/srv//home/ubuntu/x', absent: ['/home/ubuntu', '/srv/'] },
  { text: 'ssh://vps/home/ubuntu/x', absent: ['/home/ubuntu'] },
  { text: 'x_/home/ubuntu/x', absent: ['/home/ubuntu'] },
  { text: 'a_/etc/passwd', absent: ['/etc/'] },
  { text: 'a_/opt/app', absent: ['/opt/'] },
  { text: 'a_/tmp/x', absent: ['/tmp/'] },
  { text: 'a_/var/log', absent: ['/var/'] },
  { text: 'a_/usr/bin', absent: ['/usr/'] },
  { text: 'a_/root/secret', absent: ['/root/'] },
  { text: 'a_/Users/ada', absent: ['/Users/'] },
  { text: 'HKLM:\\Software\\Secret\\k', absent: ['Software', 'Secret'] },
  { text: 'cert:\\CurrentUser\\My', absent: ['CurrentUser'] },
  { text: 'xC:\\Users\\bob\\k', absent: ['Users', 'bob'] },
  { text: 'a~//Z', absent: ['~//'] },
  { text: 'x~/a//b', absent: ['~/'] },
  { text: '/~//ubuntu', absent: ['ubuntu', '~/'] },
  { text: 'réalisé/prévu', keep: true },
  { text: 'validé/refusé', keep: true },
  { text: 'santé/sécurité', keep: true },
  { text: 'https://github.com/a/b/pull/43', keep: true },
  { text: '6/8', keep: true },
  { text: '09/12', keep: true },
  { text: '1/2', keep: true },
  { text: 'CI/CD', keep: true },
  { text: 'et/ou', keep: true },
];

test('path scrubbing is the union of the listed roots and the general rule', () => {
  const roots = ['/home/', '/Users/', '/root/'];
  for (const row of PATH_SCRUB_ROWS) {
    const input = enCoursInput();
    const lot = input.tasks.find((task) => task.status === 'BLOCKED');
    lot.blocked_reason = row.text;
    const built = buildEnCours(input);
    const json = JSON.stringify(viewResult(built, 'json').data);
    for (const surface of [built.text, json]) {
      for (const root of roots) {
        assert.equal(surface.includes(root), false, `${row.text} leaked ${root}`);
      }
      if (row.keep) {
        assert.equal(surface.includes(`BLOCKED · ${row.text}`), true, row.text);
      } else {
        for (const leak of row.absent) {
          assert.equal(surface.includes(leak), false, `${row.text} leaked ${leak}`);
        }
      }
    }
  }
});

/**
 * Frozen copy of `scrubText` at 7eb5097 (`lib/mcp/views.js`). The live mask
 * must still remove every character this copy removes.
 * @param {unknown} value
 */
function scrubText7eb5097(value) {
  return String(value || '')
    .replace(/bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, '')
    .replace(/(?:\/(?:home|Users|etc|opt|tmp|var|usr)\/\S+|~\/\S+|[A-Za-z]:\\\S+)/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[0-9a-f]{32,}\b/gi, '')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

test('the live scrub removes every character the 7eb5097 scrub removed', () => {
  /** @type {string[]} */
  const samples = PATH_SCRUB_ROWS.map((row) => row.text);
  const alphabet = ['/', '\\', '~', ':', ' ',
    ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
    ...'0123456789',
    ...'àâäéèêëïîôùûüçÀÂÄÉÈÊËÏÎÔÙÛÜÇ'];
  let state = 0x7eb5097;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
  for (let index = 0; index < 4000; index += 1) {
    const length = (next() % 48) + 1;
    let sample = '';
    for (let at = 0; at < length; at += 1) sample += alphabet[next() % alphabet.length];
    samples.push(sample);
  }
  for (const sample of samples) {
    assert.equal(scrubText(sample), scrubText(scrubText7eb5097(sample)), sample);
  }
});

test('a negated finish stays open for plan and out of realise', () => {
  for (const phrase of [
    'pas atteint', 'non atteint', 'pas encore atteint', 'Pas Encore Atteint', "n'est pas atteint", 'pas clos', 'non clôturé', 'pas abandonné',
    'pas encore été atteint', "n'a pas encore été atteint", 'non-atteint', 'non encore atteint', 'jamais atteint', 'pas du tout atteint', 'pas tout à fait clos',
  ]) {
    assert.equal(finOutcome(phrase), 'ouvert', phrase);
  }
  assert.equal(finOutcome('atteint'), 'atteint');
  assert.equal(finOutcome('atteint le 09/12'), 'atteint');
  assert.equal(finOutcome('clos'), 'atteint');
  assert.equal(finOutcome('abandonné'), 'abandonné');
  for (const phrase of [
    'pas atteint', 'pas encore atteint',
    'pas encore été atteint', "n'a pas encore été atteint", 'non-atteint', 'non encore atteint', 'jamais atteint', 'pas du tout atteint', 'pas tout à fait clos',
  ]) {
    const input = planInput();
    input.window = parseDepuis(undefined, NOW);
    input.fiches[0].fiche.ephemeral[0].avancement = phrase;
    assert.equal(buildPlan(input).text.includes('Ontologie du cocon'), true, phrase);
    assert.equal(buildRealise(input).text.includes('Ontologie du cocon atteinte'), false, phrase);
  }
});

test('the noun clôture does not close a finish', () => {
  assert.equal(finOutcome('clôture prévue le 15/12'), 'ouvert');
  assert.equal(finOutcome('en cours de clôture'), 'ouvert');
  assert.equal(finOutcome('clos'), 'atteint');
  assert.equal(finOutcome('clôturé'), 'atteint');
  assert.equal(finOutcome('atteint'), 'atteint');
  assert.equal(finOutcome('abandonné'), 'abandonné');
  for (const phrase of ['clôture prévue le 15/12', 'en cours de clôture']) {
    const input = planInput();
    input.window = parseDepuis(undefined, NOW);
    input.fiches[0].fiche.ephemeral[0].avancement = phrase;
    assert.equal(buildPlan(input).text.includes('Ontologie du cocon'), true, phrase);
    assert.equal(buildRealise(input).text.includes('Ontologie du cocon atteinte'), false, phrase);
  }
  const closed = planInput();
  closed.window = parseDepuis(undefined, NOW);
  closed.fiches[0].fiche.ephemeral[0].avancement = 'clôturé';
  assert.equal(buildRealise(closed).text.includes('Ontologie du cocon atteinte'), true);
  assert.equal(buildPlan(closed).text.includes('Ontologie du cocon'), false);
});

test('a workspace filter keeps tasks, sessions, pulls, fiches, and waits inside it', () => {
  const input = { ...scopeInput(), workspaceSlug: 'wsa' };
  assertScope(buildRealise(input), ['WsAlpha', 'Lot SIGALPHA livre', 'Fin SIGALPHA close', 'PR #11'], ['SIGBETA', 'WsBeta', 'SIGLOOSE', 'PR #22']);
  assertScope(buildEnCours(input), ['WsAlpha', 'Lot SIGALPHA cours', 'etape SIGALPHA', 'raison SIGALPHA', 'question SIGALPHA', 'PR #31'], ['SIGBETA', 'WsBeta', 'SIGLOOSE', 'PR #32']);
  assertScope(buildPlan(input), ['WsAlpha', 'Lot SIGALPHA plan', 'attente SIGALPHA', 'Fin SIGALPHA ouverte', 'niveau SIGALPHA'], ['SIGBETA', 'WsBeta', 'SIGLOOSE']);
});

test('a project filter keeps tasks, sessions, pulls, fiches, and waits in that project workspace', () => {
  const input = { ...scopeInput(), projet: 'alpha' };
  assertScope(buildRealise(input), ['WsAlpha', 'Lot SIGALPHA livre', 'Fin SIGALPHA close', 'PR #11'], ['SIGBETA', 'WsBeta', 'SIGLOOSE', 'PR #22']);
  assertScope(buildEnCours(input), ['WsAlpha', 'Lot SIGALPHA cours', 'etape SIGALPHA', 'raison SIGALPHA', 'question SIGALPHA', 'PR #31'], ['SIGBETA', 'WsBeta', 'SIGLOOSE', 'PR #32']);
  assertScope(buildPlan(input), ['WsAlpha', 'Lot SIGALPHA plan', 'attente SIGALPHA', 'Fin SIGALPHA ouverte', 'niveau SIGALPHA'], ['SIGBETA', 'WsBeta', 'SIGLOOSE']);
  const outside = { ...scopeInput(), workspaceSlug: 'wsa', projet: 'beta' };
  assertEmptyScope(outside);
});

test('an unknown workspace adds nothing from tasks, sessions, pulls, fiches, or waits', () => {
  assertEmptyScope({ ...scopeInput(), workspaceMiss: true, workspaceSlug: null });
  assertEmptyScope({ ...scopeInput(), workspaceMiss: true, workspaceSlug: null, projet: 'alpha' });
});

test('an unknown project adds nothing from tasks, sessions, pulls, fiches, or waits', () => {
  assertEmptyScope({ ...scopeInput(), projet: 'no-such' });
});

test('a project listed in two workspaces is listed once under sans projet', () => {
  const base = scopeInput();
  base.workspaces = [
    { slug: 'wsa', name: 'WsAlpha', projects: ['alpha', 'dual'] },
    { slug: 'wsb', name: 'WsBeta', projects: ['beta', 'dual'] },
  ];
  base.projects.push({ slug: 'dual', name: 'Dual' });
  base.tasks.push(
    { id: 'd-done', title: 'Lot SIGDUAL livre', status: 'DONE', project: 'dual', updated_at: NOW - 1000, merged_sha: 'd'.repeat(40) },
    { id: 'd-go', title: 'Lot SIGDUAL cours', status: 'IN_PROGRESS', agent: 'dual.coder', project: 'dual', priority: 2 },
    { id: 'd-plan', title: 'Lot SIGDUAL plan', status: 'PENDING', project: 'dual', priority: 1 },
  );
  const note = 'dual · ambigu, rattaché à plusieurs workspaces';
  for (const build of [buildRealise, buildEnCours, buildPlan]) {
    const view = build(base);
    const parts = view.text.split('(sans projet)');
    assert.equal(parts.length, 2, view.text);
    assert.equal(parts[0].includes('SIGDUAL'), false, view.text);
    assert.equal(parts[1].includes('SIGDUAL'), true, view.text);
    assert.equal(parts[1].includes(note), true, view.text);
    assert.equal(view.data.workspaces.some((ws) => ws.projects.some((project) => project.slug === 'dual')), false);
    assert.equal(view.data.unassigned.some((lot) => String(lot.title).includes('SIGDUAL')), true);
  }
  const filtered = { ...base, projet: 'dual' };
  for (const build of [buildRealise, buildEnCours, buildPlan]) {
    const view = build(filtered);
    assert.equal(view.text.includes('WsAlpha'), false, view.text);
    assert.equal(view.text.includes('WsBeta'), false, view.text);
    assert.equal(view.text.includes('(sans projet)'), true, view.text);
    assert.equal(view.text.includes(note), true, view.text);
    assert.equal(view.text.includes('SIGDUAL'), true, view.text);
    assert.equal(view.data.workspaces.some((ws) => ws.projects.some((project) => project.slug === 'dual')), false);
  }
  const scoped = buildEnCours({ ...base, workspaceSlug: 'wsa' });
  assert.equal(scoped.text.includes('SIGDUAL'), false, scoped.text);
  assert.equal(scoped.text.includes(note), false, scoped.text);
});

test('a project with no resolved workspace stays visible under sans projet', async (t) => {
  const input = {
    now: NOW,
    window: parseDepuis(undefined, NOW),
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    workspaces: [{ slug: 'wsa', name: 'WsAlpha', projects: ['alpha'] }],
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'wsa' },
      { slug: 'gamma', name: 'Gamma' },
    ],
    tasks: [
      { id: 'g-done', title: 'Lot SIGGAMMA livre', status: 'DONE', project: 'gamma', updated_at: NOW - 1000, merged_sha: 'e'.repeat(40) },
      { id: 'g-go', title: 'Lot SIGGAMMA cours', status: 'IN_PROGRESS', agent: 'gamma.coder', project: 'gamma', priority: 2 },
      { id: 'g-plan', title: 'Lot SIGGAMMA plan', status: 'PENDING', project: 'gamma', priority: 1 },
    ],
    missions: [],
    cards: [],
    fiches: [],
    openPulls: [],
    mergedPulls: [],
  };
  const note = 'gamma · sans workspace';
  for (const build of [buildRealise, buildEnCours, buildPlan]) {
    const view = build(input);
    const parts = view.text.split('(sans projet)');
    assert.equal(parts.length, 2, view.text);
    assert.equal(parts[0].includes('SIGGAMMA'), false, view.text);
    assert.equal(parts[1].includes('SIGGAMMA'), true, view.text);
    assert.equal(parts[1].includes(note), true, view.text);
    assert.equal(view.data.workspaces.some((ws) => ws.projects.some((project) => project.slug === 'gamma')), false);
    assert.equal(view.data.unassigned.some((lot) => String(lot.title).includes('SIGGAMMA')), true);
  }
  const filtered = buildPlan({ ...input, projet: 'gamma' });
  assert.equal(filtered.text.includes('WsAlpha'), false, filtered.text);
  assert.equal(filtered.text.includes(note), true, filtered.text);
  assert.equal(filtered.text.includes('Lot SIGGAMMA plan'), true, filtered.text);
  const hidden = buildEnCours({ ...input, workspaceSlug: 'wsa' });
  assert.equal(hidden.text.includes('SIGGAMMA'), false, hidden.text);
  const unreadList = buildRealise({ ...input, workspaces: [] });
  assert.equal(unreadList.text.includes('Lot SIGGAMMA livre'), true, unreadList.text);
  assert.equal(unreadList.text.includes(note), true, unreadList.text);
  const views = createViews({
    client: fakeDaemon({
      workspacesStatus: 500,
      tasks: {
        IN_PROGRESS: [{
          id: 'task-gamma',
          title: 'Lot SIGGAMMA cours',
          status: 'IN_PROGRESS',
          project: 'gamma',
          agent_name: 'gamma.coder',
          priority: 1,
        }],
      },
      projects: [{ slug: 'gamma', name: 'Gamma', workspace: 'gamma' }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  const hosted = await views.enCours({ format: 'json' });
  assert.equal(hosted.text.includes('workspaces illisibles'), true, hosted.text);
  assert.equal(hosted.text.includes('Lot SIGGAMMA cours'), true, hosted.text);
  assert.equal(hosted.text.includes(note), true, hosted.text);
});

test('a capped running-mission list is marked partial', async (t) => {
  const quiet = emptyFiches(t);
  const github = async () => ({ open: [], merged: [], state: 'ok' });
  const project = {
    projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
    workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
  };

  /**
   * @param {number} fetched
   * @param {boolean} moreAfter
   */
  function pages(fetched, moreAfter) {
    /** @type {string[]} */
    const calls = [];
    const total = fetched + (moreAfter ? 1 : 0);
    const client = fakeDaemon({
      ...project,
      tasks: {
        PENDING: Array.from({ length: total }, (_, index) => {
          const id = `m${String(index + 1).padStart(3, '0')}`;
          return {
            id: `task-${id}`,
            title: `Lot ${id}`,
            status: 'PENDING',
            project: 'alpha',
            agent_name: 'alpha.coder',
            priority: 1,
          };
        }),
      },
      missionsPage(query) {
        const before = query.before || '';
        calls.push(before);
        const index = before === '' ? 0 : Number(before.slice(1));
        const id = `m${String(index + 1).padStart(3, '0')}`;
        const last = index + 1 >= fetched;
        const hasMore = moreAfter || !last;
        return {
          missions: [{ id, status: 'running', agent_name: 'alpha.coder', task_id: `task-${id}`, liveness: 'working' }],
          has_more: hasMore && index + 1 < total,
          next_before: hasMore && index + 1 < total ? id : null,
        };
      },
    });
    return { client, calls };
  }

  const capped = pages(5, true);
  const views = createViews({ client: capped.client, env: quiet, now: () => NOW, github });
  const built = await views.enCours({ format: 'json' });
  assert.equal(capped.calls.length, 5, capped.calls.join(','));
  assert.equal(built.text.includes('missions partielles'), true, built.text);
  assert.equal(built.data.unread.includes('missions partielles'), true);
  assert.equal(built.text.includes('Lot m001'), true, built.text);
  assert.equal(built.text.includes('Lot m006'), false, built.text);

  const complete = pages(5, false);
  const done = createViews({ client: complete.client, env: quiet, now: () => NOW, github });
  const full = await done.enCours({ format: 'json' });
  assert.equal(complete.calls.length, 5, complete.calls.join(','));
  assert.equal(full.text.includes('missions partielles'), false, full.text);
  assert.equal(full.text.includes('Lot m001'), true, full.text);
  assert.equal(full.text.includes('Lot m005'), true, full.text);
});

test('a mission page that cannot be continued is marked partial', async (t) => {
  const quiet = emptyFiches(t);
  const github = async () => ({ open: [], merged: [], state: 'ok' });
  const project = {
    projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
    workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
  };
  const mission = { id: 'm001', status: 'running', agent_name: 'alpha.coder', task_id: 'task-m001', liveness: 'working' };
  const task = {
    id: 'task-m001',
    title: 'Lot m001',
    status: 'PENDING',
    project: 'alpha',
    agent_name: 'alpha.coder',
    priority: 1,
  };

  /**
   * @param {(query: Record<string, string>) => { missions: object[], has_more: boolean, next_before?: string | null }} page
   */
  async function read(page) {
    const views = createViews({
      client: fakeDaemon({ ...project, tasks: { PENDING: [task] }, missionsPage: page }),
      env: quiet,
      now: () => NOW,
      github,
    });
    return views.enCours({ format: 'json' });
  }

  const missing = await read(() => ({ missions: [mission], has_more: true }));
  assert.equal(missing.text.includes('missions partielles'), true, missing.text);
  assert.equal(missing.data.unread.includes('missions partielles'), true);
  assert.equal(missing.text.includes('Lot m001'), true, missing.text);

  const invalid = await read(() => ({ missions: [mission], has_more: true, next_before: 'bad cursor' }));
  assert.equal(invalid.text.includes('missions partielles'), true, invalid.text);

  /** @type {string[]} */
  const calls = [];
  const repeated = await read((query) => {
    calls.push(query.before || '');
    return { missions: [mission], has_more: true, next_before: 'm001' };
  });
  assert.deepEqual(calls, ['', 'm001']);
  assert.equal(repeated.text.includes('missions partielles'), true, repeated.text);
  assert.equal(repeated.text.includes('Lot m001'), true, repeated.text);

  const done = await read(() => ({ missions: [mission], has_more: false, next_before: null }));
  assert.equal(done.text.includes('missions partielles'), false, done.text);
  assert.equal(done.text.includes('Lot m001'), true, done.text);
});

test('a pull on a shared origin follows its task, and an unmatched pull is listed once', () => {
  const input = realiseInput();
  input.workspaces = [{ slug: 'workspace', name: 'Workspace', projects: ['app', 'cocon'] }];
  input.projects = [
    { slug: 'app', name: 'App', workspace: 'Workspace' },
    { slug: 'cocon', name: 'Cocon', workspace: 'Workspace' },
  ];
  input.fiches = [];
  input.tasks = [{
    id: 'task-a',
    title: 'Lot A',
    status: 'DONE',
    project: 'app',
    updated_at: Date.UTC(2026, 11, 9, 8, 0),
    branch: 'feat/known',
    merged_sha: '',
  }];
  input.mergedPulls = [
    { slug: '', slugs: ['app', 'cocon'], number: 12, title: 'Lot A', mergedAt: '2026-12-09T08:00:00Z', sha: SHA_A, headRefName: 'feat/known' },
    { slug: '', slugs: ['app', 'cocon'], number: 9, title: 'Note orpheline', mergedAt: '2026-12-08T10:00:00Z', sha: SHA_B, headRefName: 'docs/note' },
  ];
  const built = buildRealise(input);
  assert.equal(built.text.includes('PR #12 fusionnée'), true);
  assert.equal(built.text.includes('cocon'), false);
  const split = built.text.split('PR sans tâche');
  assert.equal(split.length, 2);
  assert.equal(split[0].includes('Note orpheline'), false);
  assert.equal(split[1].includes('Note orpheline'), true);
  assert.equal(split[1].includes('PR #9'), true);
  assert.equal(buildRealise({ ...input, projet: 'app' }).text.includes('Note orpheline'), false);
  const across = buildRealise({
    ...input,
    tasks: [],
    projects: [
      { slug: 'app', name: 'App', workspace: 'One' },
      { slug: 'hermes', name: 'Hermes', workspace: 'Two' },
    ],
    workspaces: [
      { slug: 'one', name: 'One', projects: ['app'] },
      { slug: 'two', name: 'Two', projects: ['hermes'] },
    ],
    mergedPulls: [{ slug: '', slugs: ['app', 'hermes'], number: 9, title: 'Note orpheline', mergedAt: '2026-12-08T10:00:00Z', sha: SHA_B, headRefName: 'docs/note' }],
  });
  assert.equal(across.text.includes('Note orpheline'), false);
  assert.equal(across.text.includes('PR #9'), false);
});

test('en_cours attaches a shared pull by timon/task or by the recorded branch', () => {
  const input = enCoursInput();
  input.workspaces = [{ slug: 'workspace', name: 'Workspace', projects: ['app', 'cocon'] }];
  input.projects = [
    { slug: 'app', name: 'App', workspace: 'Workspace' },
    { slug: 'cocon', name: 'Cocon', workspace: 'Workspace' },
  ];
  input.cards = [];
  input.missions = [];
  input.tasks = [
    { id: 'task-a', title: 'Lot A', status: 'IN_PROGRESS', agent: 'app.coder', project: 'app', priority: 1, branch: 'feat/known' },
    { id: 'task-c', title: 'Lot C', status: 'IN_PROGRESS', agent: 'app.coder', project: 'app', priority: 2, branch: '' },
    { id: 'task-b', title: 'Lot B', status: 'IN_PROGRESS', agent: 'cocon.coder', project: 'cocon', priority: 3, branch: 'timon/task/task-b' },
  ];
  input.openPulls = [
    { slug: '', slugs: ['app', 'cocon'], number: 12, title: 'Lot A', draft: false, headRefName: 'feat/known', headSha: SHA_A, ci: 'verte', codex: 'pass' },
    { slug: '', slugs: ['app', 'cocon'], number: 13, title: 'Lot C', draft: true, headRefName: 'timon/task/task-c', headSha: SHA_B, ci: 'en cours', codex: 'absent' },
  ];
  const built = buildEnCours(input);
  assert.equal(built.text.includes('◐ Lot A · app.coder · PR #12 prête · CI verte · Codex pass'), true);
  assert.equal(built.text.includes('◐ Lot C · app.coder · PR #13 brouillon · CI en cours · Codex absent'), true);
  assert.equal(built.text.includes('◐ Lot B · cocon.coder · PR absente'), true);
});

test('two projects on one origin keep both slugs and the pull follows the task', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  const appDir = join(root, 'app');
  const coconDir = join(root, 'cocon');
  mkdirSync(appDir);
  mkdirSync(coconDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @type {string[][]} */
  const ghArgs = [];
  let openLists = 0;
  const github = createViewGithub(() => NOW, {
    run(cmd, args) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      ghArgs.push(args);
      if (args[0] === 'pr' && args.includes('open')) {
        openLists += 1;
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: 12,
            title: 'Lot A',
            isDraft: false,
            headRefName: 'timon/task/task-a',
            headRefOid: SHA_A,
            statusCheckRollup: [{ conclusion: 'SUCCESS' }],
          }]),
          timedOut: false,
        });
      }
      if (args[0] === 'pr' && args.includes('merged')) {
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([
            { number: 8, title: 'Lot livre', mergedAt: '2026-12-09T08:00:00Z', mergeCommit: { oid: SHA_A }, headRefName: 'timon/task/task-done' },
            { number: 9, title: 'Note orpheline', mergedAt: '2026-12-08T10:00:00Z', mergeCommit: { oid: SHA_B }, headRefName: 'docs/note' },
          ]),
          timedOut: false,
        });
      }
      return Promise.resolve({
        code: 0,
        out: JSON.stringify([{
          login: 'chatgpt-codex-connector[bot]',
          body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' } })} -->`,
        }]),
        timedOut: false,
      });
    },
  });
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [{
          id: 'task-a',
          title: 'Lot A',
          status: 'IN_PROGRESS',
          project: 'app',
          agent_name: 'app.coder',
          priority: 1,
          branch_name: 'timon/task/task-a',
        }],
        DONE: [{
          id: 'task-done',
          title: 'Lot livre',
          status: 'DONE',
          project: 'app',
          agent_name: 'app.coder',
          updated_at: NOW - 1000,
          branch_name: 'timon/task/task-done',
        }],
      },
      projects: [
        { slug: 'app', name: 'App', workspace: 'Workspace', cwd: appDir },
        { slug: 'cocon', name: 'Cocon', workspace: 'Workspace', cwd: coconDir },
      ],
      workspaces: [{ slug: 'workspace', name: 'Workspace', projects: ['app', 'cocon'] }],
      missions: [],
    }),
    env: { TIMON_MCP_FICHES_DIR: root },
    now: () => NOW,
    github,
  });
  const current = await views.enCours({});
  assert.equal(current.text.includes('◐ Lot A · app.coder · PR #12 prête · CI verte · Codex pass'), true);
  assert.equal(current.text.includes('PR absente'), false);
  assert.equal(current.text.includes('cocon'), false);
  const done = await views.realise({});
  assert.equal(openLists, 1);
  assert.equal(done.text.includes('cocon'), false);
  const parts = done.text.split('PR sans tâche');
  assert.equal(parts.length, 2);
  assert.equal(parts[0].includes('PR #8'), true);
  assert.equal(parts[0].includes('Note orpheline'), false);
  assert.equal(parts[1].includes('Note orpheline'), true);
  assert.equal(ghArgs.some((args) => args[0] === 'api' && args.some((part) => String(part).includes('per_page=100'))), true);
  const snap = await github([
    { slug: 'app', cwd: appDir },
    { slug: 'cocon', cwd: coconDir },
  ]);
  assert.deepEqual([...(snap.open[0].slugs || [])].sort(), ['app', 'cocon']);
});

test('a fresh codex cache is not reused when the pull head changes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000;
  let head = SHA_A;
  let commentReads = 0;
  const github = createViewGithub(() => now, {
    run(cmd, args) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      if (args[0] === 'pr' && args.includes('merged')) return Promise.resolve({ code: 0, out: '[]', timedOut: false });
      if (args[0] === 'pr' && args.includes('open')) {
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: 12,
            title: 'Lot',
            isDraft: false,
            headRefName: 'timon/task/lot',
            headRefOid: head,
            statusCheckRollup: [{ conclusion: 'SUCCESS' }],
          }]),
          timedOut: false,
        });
      }
      commentReads += 1;
      return Promise.resolve({
        code: 0,
        out: JSON.stringify([{
          login: 'chatgpt-codex-connector[bot]',
          body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' } })} -->`,
        }]),
        timedOut: false,
      });
    },
  });
  const projects = [{ slug: 'alpha', cwd: dir }];
  await github(projects, { branches: [] });
  assert.equal(commentReads, 0);
  now += GITHUB_CACHE_MS - 60_000;
  const warm = await github(projects, { branches: ['timon/task/lot'] });
  assert.equal(warm.open[0].headSha, SHA_A);
  assert.equal(warm.open[0].codex, 'pass');
  assert.equal(commentReads, 1);
  const same = await github(projects, { branches: ['timon/task/lot'] });
  assert.equal(same.open[0].codex, 'pass');
  assert.equal(commentReads, 1);
  now += 60_000 + 1;
  head = SHA_B;
  const moved = await github(projects, { branches: ['timon/task/lot'] });
  assert.equal(moved.open[0].headSha, SHA_B);
  assert.equal(moved.open[0].codex, 'périmé');
  assert.equal(commentReads, 2);
});

test('the newest codex comment page wins when the first page is full', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stale = `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_B, has_unresolved_findings: false, status: 'completed' } })} -->`;
  const fresh = `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' } })} -->`;
  const page1 = Array.from({ length: 100 }, (_, index) => ({
    login: index === 0 ? 'chatgpt-codex-connector[bot]' : 'octocat',
    body: index === 0 ? stale : `note ${index}`,
  }));
  const page2 = [{ login: 'chatgpt-codex-connector[bot]', body: fresh }];
  let commentCalls = 0;
  const github = createViewGithub(() => NOW, {
    run(cmd, args) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      if (args[0] === 'pr' && args.includes('merged')) return Promise.resolve({ code: 0, out: '[]', timedOut: false });
      if (args[0] === 'pr' && args.includes('open')) {
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: 12,
            title: 'Lot',
            isDraft: false,
            headRefName: 'timon/task/lot',
            headRefOid: SHA_A,
            statusCheckRollup: [{ conclusion: 'SUCCESS' }],
          }]),
          timedOut: false,
        });
      }
      commentCalls += 1;
      const endpoint = args.find((part) => String(part).includes('/comments'));
      const page = /[?&]page=(\d+)/.exec(String(endpoint || ''))?.[1] || '1';
      const rows = page === '2' ? page2 : (page === '1' ? page1 : []);
      return Promise.resolve({ code: 0, out: JSON.stringify(rows), timedOut: false });
    },
  });
  const snap = await github([{ slug: 'alpha', cwd: dir }], { branches: ['timon/task/lot'] });
  assert.equal(snap.open[0].codex, 'pass');
  assert.equal(commentCalls, 2);
});

test('a full tenth comment page is an unknown verdict, and a short one is kept', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pass = `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' } })} -->`;
  /**
   * @param {number} lastLength
   */
  function githubFor(lastLength) {
    let commentCalls = 0;
    const github = createViewGithub(() => NOW, {
      run(cmd, args) {
        if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
        if (args[0] === 'pr' && args.includes('merged')) return Promise.resolve({ code: 0, out: '[]', timedOut: false });
        if (args[0] === 'pr' && args.includes('open')) {
          return Promise.resolve({
            code: 0,
            out: JSON.stringify([{
              number: 12,
              title: 'Lot',
              isDraft: false,
              headRefName: 'timon/task/lot',
              headRefOid: SHA_A,
              statusCheckRollup: [{ conclusion: 'SUCCESS' }],
            }]),
            timedOut: false,
          });
        }
        commentCalls += 1;
        const endpoint = args.find((part) => String(part).includes('/comments'));
        const page = Number(/[?&]page=(\d+)/.exec(String(endpoint || ''))?.[1] || '1');
        const length = page === 10 ? lastLength : 100;
        const rows = Array.from({ length }, (_, index) => ({
          login: index === length - 1 ? 'chatgpt-codex-connector[bot]' : 'octocat',
          body: index === length - 1 ? pass : `note ${page}-${index}`,
        }));
        return Promise.resolve({ code: 0, out: JSON.stringify(rows), timedOut: false });
      },
    });
    return { github, calls: () => commentCalls };
  }
  const capped = githubFor(100);
  const hidden = await capped.github([{ slug: 'alpha', cwd: dir }], { branches: ['timon/task/lot'] });
  assert.equal(capped.calls(), 10);
  assert.equal(hidden.open[0].codex, 'inconnu');
  assert.equal(hidden.state, 'partiel');
  const again = await capped.github([{ slug: 'alpha', cwd: dir }], { branches: ['timon/task/lot'] });
  assert.equal(capped.calls(), 10);
  assert.equal(again.open[0].codex, 'inconnu');
  assert.equal(again.state, 'partiel');

  const finished = githubFor(99);
  const kept = await finished.github([{ slug: 'alpha', cwd: dir }], { branches: ['timon/task/lot'] });
  assert.equal(finished.calls(), 10);
  assert.equal(kept.open[0].codex, 'pass');
  assert.equal(kept.state, 'ok');
});

test('github lists stay cached for five minutes and a budget cut is fetched again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000;
  let ghCalls = 0;
  const cached = createViewGithub(() => now, {
    run(cmd) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      ghCalls += 1;
      return Promise.resolve({ code: 0, out: '[]', timedOut: false });
    },
  });
  await cached([{ slug: 'alpha', cwd: dir }]);
  const first = ghCalls;
  await cached([{ slug: 'alpha', cwd: dir }]);
  assert.equal(ghCalls, first);
  now += GITHUB_CACHE_MS;
  await cached([{ slug: 'alpha', cwd: dir }]);
  assert.equal(ghCalls, first + 2);

  let cutCalls = 0;
  const cut = createViewGithub(() => now, {
    budgetMs: 40,
    run(cmd, args, timeout, signal) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      cutCalls += 1;
      return new Promise((resolve) => {
        const giveUp = setTimeout(() => resolve({ code: -1, out: '', timedOut: true }), 500);
        const finish = () => {
          clearTimeout(giveUp);
          resolve({ code: -1, out: '', timedOut: true });
        };
        if (signal?.aborted) {
          finish();
          return;
        }
        signal?.addEventListener('abort', finish, { once: true });
      });
    },
  });
  const failed = await cut([{ slug: 'alpha', cwd: dir }]);
  assert.equal(failed.state, 'partiel');
  const duringCut = cutCalls;
  await cut([{ slug: 'alpha', cwd: dir }]);
  assert.equal(cutCalls > duringCut, true);
});

test('a workspace filter skips other repositories and other sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'timon-mcp-scope-'));
  const alphaDir = join(root, 'alpha');
  const betaDir = join(root, 'beta');
  mkdirSync(alphaDir);
  mkdirSync(betaDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @type {string[]} */
  const repos = [];
  /** @type {string[]} */
  const spanPaths = [];
  const betaTasks = [];
  const betaMissions = [];
  for (let index = 0; index < 8; index += 1) {
    const id = `beta${index}`;
    betaTasks.push({
      id: `task-${id}`,
      title: `Lot ${id}`,
      status: 'IN_PROGRESS',
      project: 'beta',
      agent_name: 'beta.coder',
      priority: 3,
      branch_name: `timon/task/task-${id}`,
    });
    betaMissions.push({ id, status: 'running', agent_name: 'beta.coder', task_id: `task-${id}`, liveness: 'working' });
  }
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [
          ...betaTasks,
          {
            id: 'task-alpha',
            title: 'Lot alpha',
            status: 'IN_PROGRESS',
            project: 'alpha',
            agent_name: 'alpha.coder',
            priority: 1,
            branch_name: 'timon/task/task-alpha',
          },
        ],
      },
      projects: [
        { slug: 'alpha', name: 'Alpha', workspace: 'Alpha', cwd: alphaDir },
        { slug: 'beta', name: 'Beta', workspace: 'Beta', cwd: betaDir },
      ],
      workspaces: [
        { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
        { slug: 'beta', name: 'Beta', projects: ['beta'] },
      ],
      missions: [
        ...betaMissions,
        { id: 'alpha1', status: 'running', agent_name: 'alpha.coder', task_id: 'task-alpha', liveness: 'working' },
      ],
      spans: { alpha1: [{ id: 'edit-1', name: 'Edit', ended_at: NOW - 60 * 1000 }] },
      onSpan(path) { spanPaths.push(path); },
    }),
    env: { TIMON_MCP_FICHES_DIR: root },
    now: () => NOW,
    github: createViewGithub(() => NOW, {
      run(cmd, args) {
        if (cmd === 'git') {
          const cwd = args[args.indexOf('-C') + 1];
          const leaf = String(cwd).split(/[/\\]/).pop();
          return Promise.resolve({ code: 0, out: `https://github.com/acme/${leaf}.git\n`, timedOut: false });
        }
        const at = args.indexOf('--repo');
        if (at >= 0) repos.push(args[at + 1]);
        return Promise.resolve({ code: 0, out: '[]', timedOut: false });
      },
    }),
  });
  const built = await views.enCours({ workspace: 'Alpha' });
  assert.equal(built.text.includes('Lot alpha'), true);
  assert.equal(built.text.includes('Lot beta'), false);
  assert.equal(built.text.includes('Edit'), true);
  assert.equal(spanPaths.some((path) => path.includes('alpha1')), true);
  assert.equal(spanPaths.some((path) => path.includes('beta')), false);
  assert.equal(repos.includes('acme/alpha'), true);
  assert.equal(repos.includes('acme/beta'), false);
});

test('view tests do not point fiche fixtures at a fixed shared directory', () => {
  const source = readFileSync(new URL('./views.test.js', import.meta.url), 'utf8');
  const name = 'timon-mcp-no-fiches';
  assert.equal(source.includes(`'/tmp/${name}'`), false);
  assert.equal(source.includes(`"/tmp/${name}"`), false);
});

test('an empty fiche fixture ignores a fiche left in the shared directory', async (t) => {
  const shared = join(tmpdir(), 'timon-mcp-no-fiches');
  mkdirSync(shared, { recursive: true });
  const leak = join(shared, 'alpha.md');
  writeFileSync(leak, [
    '# Fiche du workspace Alpha',
    '## Projets permanents (niveau à tenir)',
    '| Projet | Niveau à tenir | État constaté |',
    '| --- | --- | --- |',
    '| SIGLEAK | tenue | ok |',
  ].join('\n'));
  t.after(() => rmSync(leak, { force: true }));
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        PENDING: [{ id: 'task-a', title: 'Lot alpha', status: 'PENDING', project: 'alpha', priority: 1 }],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  const built = await views.plan({ format: 'json' });
  assert.equal(built.text.includes('Lot alpha'), true, built.text);
  assert.equal(built.text.includes('SIGLEAK'), false, built.text);
});

test('an unreadable fiche source is not offered as a fiche to write', async (t) => {
  /** @type {string[]} */
  const kept = [];
  /**
   * @param {string} dir
   */
  function track(dir) {
    kept.push(dir);
    return dir;
  }
  t.after(() => {
    for (const dir of kept) {
      try { chmodSync(dir, 0o700); } catch { /* already open, or not a directory */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const absentRoot = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  const empty = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  // Mode 0 does not stop root, so the directory stays readable and the case
  // cannot prove an unreadable source. A path through a file fails for every uid.
  const blocked = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  const blockedFile = join(blocked, 'not-a-directory');
  writeFileSync(blockedFile, '');
  const blockedSource = join(blockedFile, 'fiches');
  const fileRoot = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  const fileSource = join(fileRoot, 'source');
  writeFileSync(fileSource, 'not a directory');
  const loopRoot = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  const loopSource = join(loopRoot, 'source');
  symlinkSync('source', loopSource);
  const danglingRoot = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  const dangling = join(danglingRoot, 'source');
  symlinkSync(join(danglingRoot, 'missing-target'), dangling);
  const mixed = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  symlinkSync('alpha.md', join(mixed, 'alpha.md'));
  writeFileSync(join(mixed, 'gamma.md'), [
    '# Fiche du workspace Gamma',
    '## Projets permanents (niveau à tenir)',
    '| Projet | Niveau à tenir | État constaté |',
    '| --- | --- | --- |',
    '| SIGGAMMA | tenue | ok |',
  ].join('\n'));
  const alpha = {
    tasks: {
      PENDING: [{ id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 }],
    },
    projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
    workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
  };
  /**
   * @param {object} spec
   * @param {string} dir
   */
  function open(spec, dir) {
    return createViews({
      client: fakeDaemon(spec),
      env: { TIMON_MCP_FICHES_DIR: dir },
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
  }
  /**
   * @param {{ data: { workspaces: { slug?: string, fins?: { line: string }[] }[] }, text: string }} view
   * @param {string} slug
   */
  function finLines(view, slug) {
    const workspace = view.data.workspaces.find((item) => item.slug === slug);
    assert.equal(workspace && workspace.slug, slug, view.text);
    return (workspace.fins || []).map((fin) => fin.line);
  }
  /**
   * @param {string} text
   * @param {string} heading
   */
  function section(text, heading) {
    const lines = text.split('\n');
    const start = lines.indexOf(heading);
    assert.equal(start >= 0, true, text);
    /** @type {string[]} */
    const rest = [];
    for (let index = start + 1; index < lines.length; index += 1) {
      if (lines[index] !== '' && !lines[index].startsWith(' ')) break;
      rest.push(lines[index]);
    }
    return rest.join('\n');
  }

  const missing = await open(alpha, join(absentRoot, 'missing')).plan({ format: 'json' });
  assert.equal(missing.text.includes('Lot SIGALPHA'), true, missing.text);
  assert.equal(missing.text.includes('fiche à écrire'), true, missing.text);
  assert.equal(missing.text.includes('fiches illisibles'), false, missing.text);
  assert.equal(JSON.stringify(missing.data).includes('fiche à écrire'), true);
  assert.equal(JSON.stringify(missing.data).includes('fiches illisibles'), false);
  assert.deepEqual(finLines(missing, 'alpha'), ['fiche à écrire']);

  const quiet = await open(alpha, empty).plan({ format: 'json' });
  assert.equal(quiet.text.includes('fiche à écrire'), true, quiet.text);
  assert.equal(quiet.text.includes('fiches illisibles'), false, quiet.text);
  assert.deepEqual(finLines(quiet, 'alpha'), ['fiche à écrire']);

  for (const dir of [blockedSource, fileSource, loopSource, dangling]) {
    const views = open(alpha, dir);
    for (const name of ['realise', 'enCours', 'plan']) {
      const view = await views[name]({ format: 'json' });
      const blob = `${view.text}\n${JSON.stringify(view.data)}`;
      assert.equal(view.text.includes('fiches illisibles'), true, `${name}\n${view.text}`);
      assert.equal(view.data.unread.includes('fiches illisibles'), true, blob);
      assert.equal(blob.includes('fiche à écrire'), false, blob);
    }
    const planned = await views.plan({ format: 'json' });
    assert.equal(planned.text.includes('Lot SIGALPHA'), true, planned.text);
    assert.deepEqual(finLines(planned, 'alpha'), ['fiches illisibles']);
  }

  const mixedViews = open({
    tasks: {
      PENDING: [
        { id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 },
        { id: 'task-beta', title: 'Lot SIGBETA', status: 'PENDING', project: 'beta', priority: 2 },
        { id: 'task-gamma', title: 'Lot SIGGAMMA', status: 'PENDING', project: 'gamma', priority: 3 },
      ],
    },
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
      { slug: 'beta', name: 'Beta', workspace: 'beta' },
      { slug: 'gamma', name: 'Gamma', workspace: 'gamma' },
    ],
    workspaces: [
      { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
      { slug: 'beta', name: 'Beta', projects: ['beta'] },
      { slug: 'gamma', name: 'Gamma', projects: ['gamma'] },
    ],
  }, mixed);
  const planned = await mixedViews.plan({ format: 'json' });
  assert.equal(planned.text.includes('Lot SIGALPHA'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGBETA'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGGAMMA'), true, planned.text);
  assert.equal(planned.text.includes('fiches illisibles'), true, planned.text);
  assert.equal(planned.data.unread.includes('fiches illisibles'), true);
  assert.deepEqual(finLines(planned, 'alpha'), ['fiches illisibles']);
  assert.deepEqual(finLines(planned, 'beta'), ['fiche à écrire']);
  assert.deepEqual(finLines(planned, 'gamma'), ['SIGGAMMA · niveau tenue']);
  assert.equal(section(planned.text, 'Alpha').includes('fiche à écrire'), false, planned.text);
  assert.equal(section(planned.text, 'Beta').includes('fiches illisibles'), false, planned.text);
  assert.equal(section(planned.text, 'Gamma').includes('fiche à écrire'), false, planned.text);
  assert.equal(section(planned.text, 'Gamma').includes('fiches illisibles'), false, planned.text);
  const current = await mixedViews.enCours({ format: 'json' });
  const realised = await mixedViews.realise({ format: 'json' });
  for (const view of [current, realised]) {
    assert.equal(view.text.includes('fiches illisibles'), true, view.text);
    assert.equal(view.data.unread.includes('fiches illisibles'), true);
    assert.equal(`${view.text}\n${JSON.stringify(view.data)}`.includes('fiche à écrire'), false, view.text);
  }
});

test('an unreadable fiche whose file name matches no workspace is not a fiche to write', () => {
  const orphan = buildPlan({
    now: NOW,
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    fichesUnreadable: false,
    ficheFailures: ['fiche-alpha'],
    workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
    tasks: [{ id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 }],
    missions: [],
    cards: [],
    fiches: [],
    openPulls: [],
    mergedPulls: [],
  });
  assert.equal(orphan.text.includes('Lot SIGALPHA'), true, orphan.text);
  assert.equal(orphan.text.includes('fiche à écrire'), false, orphan.text);
  assert.equal(orphan.text.includes('fiches illisibles'), true, orphan.text);
  assert.equal(orphan.data.unread.includes('fiches illisibles'), true);
  assert.deepEqual(listedFins(orphan, 'alpha'), ['fiches illisibles']);

  const named = buildPlan({
    now: NOW,
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    fichesUnreadable: false,
    ficheFailures: ['beta'],
    workspaces: [
      { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
      { slug: 'beta', name: 'Beta', projects: ['beta'] },
    ],
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
      { slug: 'beta', name: 'Beta', workspace: 'beta' },
    ],
    tasks: [
      { id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 },
      { id: 'task-beta', title: 'Lot SIGBETA', status: 'PENDING', project: 'beta', priority: 2 },
    ],
    missions: [],
    cards: [],
    fiches: [],
    openPulls: [],
    mergedPulls: [],
  });
  assert.deepEqual(listedFins(named, 'alpha'), ['fiche à écrire']);
  assert.deepEqual(listedFins(named, 'beta'), ['fiches illisibles']);
  assert.equal(named.data.unread.includes('fiches illisibles'), true);
});

test('a fiche present on disk but not read is not offered as a fiche to write', async (t) => {
  /** @type {string[]} */
  const kept = [];
  /**
   * @param {string} dir
   */
  function track(dir) {
    kept.push(dir);
    return dir;
  }
  t.after(() => {
    for (const dir of kept) rmSync(dir, { recursive: true, force: true });
  });
  const asDir = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  mkdirSync(join(asDir, 'alpha.md'));
  const huge = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  writeFileSync(join(huge, 'alpha.md'), Buffer.alloc(FICHE_MAX + 1, 0x61));
  const titled = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  mkdirSync(join(titled, 'fiche-alpha.md'));
  const blank = track(mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-')));
  writeFileSync(join(blank, 'alpha.md'), '   \n');
  const spec = {
    tasks: {
      PENDING: [{ id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 }],
    },
    projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
    workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
  };
  /**
   * @param {string} dir
   */
  function open(dir) {
    return createViews({
      client: fakeDaemon(spec),
      env: { TIMON_MCP_FICHES_DIR: dir },
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
  }
  for (const dir of [asDir, huge, titled]) {
    const views = open(dir);
    for (const name of ['realise', 'enCours', 'plan']) {
      const view = await views[name]({ format: 'json' });
      const blob = `${view.text}\n${JSON.stringify(view.data)}`;
      assert.equal(view.data.unread.includes('fiches illisibles'), true, `${name} ${dir}\n${view.text}`);
      assert.equal(blob.includes('fiche à écrire'), false, `${name} ${dir}\n${blob}`);
    }
    const planned = await views.plan({ format: 'json' });
    assert.equal(planned.text.includes('Lot SIGALPHA'), true, planned.text);
    assert.deepEqual(listedFins(planned, 'alpha'), ['fiches illisibles']);
  }
  const read = await open(blank).plan({ format: 'json' });
  assert.equal(read.text.includes('Lot SIGALPHA'), true, read.text);
  assert.equal(read.text.includes('fiche à écrire'), true, read.text);
  assert.equal(read.text.includes('fiches illisibles'), false, read.text);
  assert.equal(read.data.unread.includes('fiches illisibles'), false);
  assert.deepEqual(listedFins(read, 'alpha'), ['fiche à écrire']);
});

test('a fiche failure whose name has no slug blocks every ending without a fiche', () => {
  const workspaces = [
    { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
    { slug: 'beta', name: 'Beta', projects: ['beta'] },
  ];
  const projects = [
    { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
    { slug: 'beta', name: 'Beta', workspace: 'beta' },
  ];
  const tasks = [
    { id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 },
    { id: 'task-beta', title: 'Lot SIGBETA', status: 'PENDING', project: 'beta', priority: 2 },
  ];
  /**
   * @param {string[]} failures
   * @param {object[]} fiches
   * @param {string[]} unread
   */
  function plan(failures, fiches, unread) {
    return buildPlan({
      now: NOW,
      workspaceSlug: null,
      workspaceMiss: false,
      projet: null,
      github: 'ok',
      unread,
      fichesUnreadable: false,
      ficheFailures: failures,
      workspaces,
      projects,
      tasks,
      missions: [],
      cards: [],
      fiches,
      openPulls: [],
      mergedPulls: [],
    });
  }
  for (const name of ['Работа', '日本', '___', '—']) {
    const blocked = plan([name], [], []);
    assert.equal(blocked.text.includes('fiche à écrire'), false, `${name}\n${blocked.text}`);
    assert.equal(blocked.data.unread.includes('fiches illisibles'), true, name);
    assert.deepEqual(listedFins(blocked, 'alpha'), ['fiches illisibles'], name);
    assert.deepEqual(listedFins(blocked, 'beta'), ['fiches illisibles'], name);
  }
  const noted = plan(['Работа'], [], ['fiches illisibles']);
  assert.equal(noted.text.includes('fiche à écrire'), false, noted.text);
  assert.deepEqual(listedFins(noted, 'alpha'), ['fiches illisibles']);
  assert.deepEqual(noted.data.unread, ['fiches illisibles']);
  const kept = plan(['Работа'], [{
    stem: 'beta',
    fiche: {
      name: 'Beta',
      permanent: [{ name: 'SIGBETA', niveau: 'tenue', etat: 'ok' }],
      ephemeral: [],
      scale: [],
      waiting: [],
    },
  }], []);
  assert.deepEqual(listedFins(kept, 'alpha'), ['fiches illisibles']);
  assert.deepEqual(listedFins(kept, 'beta'), ['SIGBETA · niveau tenue']);
  assert.equal(kept.data.unread.includes('fiches illisibles'), true);
});

test('a non-latin irregular fiche file is not offered as a fiche to write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Работа.md'));
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        PENDING: [{ id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 }],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    }),
    env: { TIMON_MCP_FICHES_DIR: dir },
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  for (const name of ['realise', 'enCours', 'plan']) {
    const view = await views[name]({ format: 'json' });
    const blob = `${view.text}\n${JSON.stringify(view.data)}`;
    assert.equal(view.data.unread.includes('fiches illisibles'), true, `${name}\n${view.text}`);
    assert.equal(blob.includes('fiche à écrire'), false, `${name}\n${blob}`);
  }
  const planned = await views.plan({ format: 'json' });
  assert.equal(planned.text.includes('Lot SIGALPHA'), true, planned.text);
  assert.deepEqual(listedFins(planned, 'alpha'), ['fiches illisibles']);
});

test('a read fiche with no ending is not unread because another file failed', () => {
  const plan = buildPlan({
    now: NOW,
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    fichesUnreadable: false,
    ficheFailures: ['fiche-alpha'],
    workspaces: [
      { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
      { slug: 'beta', name: 'Beta', projects: ['beta'] },
    ],
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
      { slug: 'beta', name: 'Beta', workspace: 'beta' },
    ],
    tasks: [
      { id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 },
      { id: 'task-beta', title: 'Lot SIGBETA', status: 'PENDING', project: 'beta', priority: 2 },
    ],
    missions: [],
    cards: [],
    fiches: [{
      stem: 'alpha',
      fiche: { name: 'Alpha', permanent: [], ephemeral: [], scale: [], waiting: [] },
    }],
    openPulls: [],
    mergedPulls: [],
  });
  assert.deepEqual(listedFins(plan, 'alpha'), ['fiche à écrire']);
  assert.deepEqual(listedFins(plan, 'beta'), ['fiches illisibles']);
  assert.equal(plan.data.unread.includes('fiches illisibles'), true);
  const alphaAt = plan.text.indexOf('Alpha');
  const betaAt = plan.text.indexOf('Beta');
  assert.equal(alphaAt >= 0 && betaAt > alphaAt, true, plan.text);
  const alphaSection = plan.text.slice(alphaAt, betaAt);
  assert.equal(alphaSection.includes('fiches illisibles'), false, plan.text);
  assert.equal(alphaSection.includes('fiche à écrire'), true, plan.text);
});

test('a read fiche with no ending is unreadable when a failure names its workspace', () => {
  const workspaces = [
    { slug: 'alpha', name: 'Alpha', projects: ['alpha'] },
    { slug: 'beta', name: 'Beta', projects: ['beta'] },
  ];
  const projects = [
    { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
    { slug: 'beta', name: 'Beta', workspace: 'beta' },
  ];
  const tasks = [
    { id: 'task-alpha', title: 'Lot SIGALPHA', status: 'PENDING', project: 'alpha', priority: 1 },
    { id: 'task-beta', title: 'Lot SIGBETA', status: 'PENDING', project: 'beta', priority: 2 },
  ];
  /**
   * @param {string[]} failures
   * @param {object} fiche
   */
  function plan(failures, fiche) {
    return buildPlan({
      now: NOW,
      workspaceSlug: null,
      workspaceMiss: false,
      projet: null,
      github: 'ok',
      unread: [],
      fichesUnreadable: false,
      ficheFailures: failures,
      workspaces,
      projects,
      tasks,
      missions: [],
      cards: [],
      fiches: [{ stem: 'notes', fiche }],
      openPulls: [],
      mergedPulls: [],
    });
  }
  const empty = { name: 'Alpha', permanent: [], ephemeral: [] };
  const named = plan(['alpha'], empty);
  assert.equal(named.text.includes('Lot SIGALPHA'), true, named.text);
  assert.deepEqual(listedFins(named, 'alpha'), ['fiches illisibles']);
  assert.deepEqual(listedFins(named, 'beta'), ['fiche à écrire']);
  assert.equal(named.data.unread.includes('fiches illisibles'), true);
  const alphaAt = named.text.indexOf('Alpha');
  const betaAt = named.text.indexOf('Beta');
  assert.equal(alphaAt >= 0 && betaAt > alphaAt, true, named.text);
  const alphaSection = named.text.slice(alphaAt, betaAt);
  assert.equal(alphaSection.includes('fiche à écrire'), false, named.text);
  assert.equal(alphaSection.includes('fiches illisibles'), true, named.text);
  const betaSection = named.text.slice(betaAt);
  assert.equal(betaSection.includes('fiches illisibles'), false, named.text);

  const orphan = plan(['Работа'], empty);
  assert.deepEqual(listedFins(orphan, 'alpha'), ['fiche à écrire']);
  assert.deepEqual(listedFins(orphan, 'beta'), ['fiches illisibles']);
  assert.equal(orphan.data.unread.includes('fiches illisibles'), true);

  const kept = plan(['alpha'], {
    name: 'Alpha',
    permanent: [{ name: 'SIGALPHA', niveau: 'tenue', etat: 'ok' }],
    ephemeral: [],
  });
  assert.deepEqual(listedFins(kept, 'alpha'), ['SIGALPHA · niveau tenue']);
  assert.deepEqual(listedFins(kept, 'beta'), ['fiche à écrire']);
});

test('en_cours json includes stray sessions already shown in the text', () => {
  const input = {
    now: NOW,
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    workspaces: [
      { slug: 'one', name: 'One', projects: ['alpha', 'dual'] },
      { slug: 'two', name: 'Two', projects: ['dual'] },
    ],
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'one' },
      { slug: 'dual', name: 'Dual' },
    ],
    tasks: [],
    missions: [
      { id: 'strayloose01', task_id: '', project: '', tour: 2, steps: null, lastAction: 'SIGLOOSESTRAY', lastAt: NOW },
      { id: 'strayambig01', task_id: '', project: 'dual', tour: 3, steps: null, lastAction: 'SIGAMBIGSTRAY', lastAt: NOW },
    ],
    cards: [],
    fiches: [],
    openPulls: [],
    mergedPulls: [],
  };
  const built = buildEnCours(input);
  assert.equal(built.text.includes('SIGLOOSESTRAY'), true, built.text);
  assert.equal(built.text.includes('SIGAMBIGSTRAY'), true, built.text);
  const blob = JSON.stringify(built.data.unassigned);
  assert.equal(blob.includes('SIGLOOSESTRAY'), true, blob);
  assert.equal(blob.includes('SIGAMBIGSTRAY'), true, blob);
});

test('tasks stay in the three views when the project list cannot be read', async (t) => {
  const views = createViews({
    client: fakeDaemon({
      projectsStatus: 500,
      tasks: {
        DONE: [{
          id: 'task-done',
          title: 'Lot SIGREAD',
          status: 'DONE',
          project: 'alpha',
          agent_name: 'alpha.coder',
          updated_at: NOW - 1000,
        }],
        IN_PROGRESS: [{
          id: 'task-run',
          title: 'Lot SIGRUN',
          status: 'IN_PROGRESS',
          project: 'alpha',
          agent_name: 'alpha.coder',
          priority: 1,
        }],
        PENDING: [{
          id: 'task-wait',
          title: 'Lot SIGWAIT',
          status: 'PENDING',
          project: 'beta',
          agent_name: 'beta.coder',
          priority: 2,
        }],
      },
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  const realised = await views.realise({ format: 'json' });
  const current = await views.enCours({ format: 'json' });
  const planned = await views.plan({ format: 'json' });
  for (const view of [realised, current, planned]) {
    assert.equal(view.text.includes('projets illisibles'), true, view.text);
    assert.equal(view.data.unread.includes('projets illisibles'), true);
  }
  assert.equal(realised.text.includes('Lot SIGREAD'), true, realised.text);
  assert.equal(current.text.includes('Lot SIGRUN'), true, current.text);
  assert.equal(planned.text.includes('Lot SIGWAIT'), true, planned.text);
  assert.equal(planned.text.includes('beta · sans workspace'), true, planned.text);
  const filtered = await views.enCours({ workspace: 'alpha', format: 'json' });
  assert.equal(filtered.text.includes('Lot SIGRUN'), true, filtered.text);
  assert.equal(filtered.text.includes('Lot SIGWAIT'), false, filtered.text);
  const named = await views.plan({ projet: 'beta', format: 'json' });
  assert.equal(named.text.includes('Lot SIGWAIT'), true, named.text);
});

test('an unreadable project list leaves the pull status unknown', async (t) => {
  let githubCalls = 0;
  const views = createViews({
    client: fakeDaemon({
      projectsStatus: 500,
      tasks: {
        DONE: [{
          id: 'task-done',
          title: 'Lot SIGDONE',
          status: 'DONE',
          project: 'alpha',
          agent_name: 'alpha.coder',
          updated_at: NOW - 1000,
          branch_name: 'timon/task/task-done',
        }],
        IN_PROGRESS: [{
          id: 'task-run',
          title: 'Lot SIGACTIVE',
          status: 'IN_PROGRESS',
          project: 'alpha',
          agent_name: 'alpha.coder',
          priority: 1,
          branch_name: 'timon/task/task-run',
        }],
      },
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => {
      githubCalls += 1;
      return { open: [], merged: [], state: 'ok' };
    },
  });
  const current = await views.enCours({ format: 'json' });
  const realised = await views.realise({ format: 'json' });
  assert.equal(githubCalls, 0);
  for (const view of [current, realised]) {
    const blob = `${view.text}\n${JSON.stringify(view.data)}`;
    assert.equal(blob.includes('PR absente'), false, view.text);
    assert.equal(blob.includes('projets illisibles'), true, view.text);
    assert.equal(view.data.github, 'inconnu');
  }
  assert.equal(current.text.includes('Lot SIGACTIVE'), true, current.text);
  const line = current.text.split('\n').find((row) => row.includes('Lot SIGACTIVE'));
  assert.equal(line.includes('PR inconnue'), true, line);
  assert.equal(realised.text.includes('Lot SIGDONE'), true, realised.text);
});

test('a successful project list that omits a slug keeps that slug in the three views', async (t) => {
  /** @type {string[][]} */
  const fetches = [];
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        DONE: [
          { id: 'kept-done', title: 'Lot SIGKEPTDONE', status: 'DONE', project: 'alpha', agent_name: 'alpha.coder', updated_at: NOW - 1000 },
          { id: 'gamma-done', title: 'Lot SIGGAMMADONE', status: 'DONE', project: 'gamma', agent_name: 'gamma.coder', updated_at: NOW - 1000 },
        ],
        IN_PROGRESS: [
          { id: 'task-alpha', title: 'Lot SIGKEPT', status: 'IN_PROGRESS', project: 'alpha', agent_name: 'alpha.coder', priority: 1, branch_name: 'timon/task/task-alpha' },
          { id: 'delta-run', title: 'Lot SIGDELTARUN', status: 'IN_PROGRESS', project: 'delta', agent_name: 'delta.coder', priority: 2 },
          { id: 'gamma-run', title: 'Lot SIGGAMMARUN', status: 'IN_PROGRESS', project: 'gamma', agent_name: 'gamma.coder', priority: 3 },
        ],
        PENDING: [
          { id: 'kept-plan', title: 'Lot SIGKEPTPLAN', status: 'PENDING', project: 'alpha', agent_name: 'alpha.coder', priority: 1 },
          { id: 'epsilon-plan', title: 'Lot SIGEPSILONPLAN', status: 'PENDING', project: 'epsilon', agent_name: 'epsilon.coder', priority: 2 },
          { id: 'gamma-plan', title: 'Lot SIGGAMMAPLAN', status: 'PENDING', project: 'gamma', agent_name: 'gamma.coder', priority: 3 },
        ],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha', 'delta'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async (_sources, options) => {
      fetches.push(options && options.fetchSlugs);
      return {
        open: [{
          slug: 'alpha',
          slugs: ['alpha'],
          number: 12,
          title: 'Lot SIGKEPT',
          draft: false,
          headRefName: 'timon/task/task-alpha',
          headSha: SHA_A,
          ci: 'verte',
          codex: 'pass',
        }],
        merged: [],
        state: 'ok',
      };
    },
  });
  const realised = await views.realise({ format: 'json' });
  const current = await views.enCours({ format: 'json' });
  const planned = await views.plan({ format: 'json' });
  for (const view of [realised, current, planned]) {
    assert.equal(view.text.includes('projets illisibles'), false, view.text);
  }
  assert.equal(realised.text.includes('Lot SIGKEPTDONE'), true, realised.text);
  assert.equal(realised.text.includes('Lot SIGGAMMADONE'), true, realised.text);
  assert.equal(JSON.stringify(realised.data).includes('Lot SIGGAMMADONE'), true);
  assert.equal(current.text.includes('Lot SIGKEPT · alpha.coder · PR #12 prête · CI verte · Codex pass'), true, current.text);
  assert.equal(current.text.includes('Lot SIGDELTARUN'), true, current.text);
  assert.equal(current.text.includes('Lot SIGGAMMARUN'), true, current.text);
  assert.equal(JSON.stringify(current.data).includes('Lot SIGGAMMARUN'), true);
  assert.equal(planned.text.includes('Lot SIGKEPTPLAN'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGGAMMAPLAN'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGGAMMARUN'), true, planned.text);
  assert.equal(JSON.stringify(planned.data).includes('Lot SIGEPSILONPLAN'), true);
  const epsilonAt = planned.text.indexOf('epsilon · sans workspace');
  const gammaAt = planned.text.indexOf('gamma · sans workspace');
  assert.equal(epsilonAt >= 0 && gammaAt > epsilonAt, true, planned.text);
  const loose = current.text.split('(sans projet)');
  assert.equal(loose.length, 2, current.text);
  assert.equal(loose[0].includes('Lot SIGDELTARUN'), true, current.text);
  assert.equal(loose[1].includes('Lot SIGDELTARUN'), false, current.text);
  assert.equal(loose[1].includes('gamma · sans workspace'), true, current.text);
  assert.equal(fetches.every((slugs) => Array.isArray(slugs) && slugs.length === 1 && slugs[0] === 'alpha'), true, JSON.stringify(fetches));
  const filtered = await views.enCours({ workspace: 'alpha', format: 'json' });
  assert.equal(filtered.text.includes('Lot SIGKEPT'), true, filtered.text);
  assert.equal(filtered.text.includes('Lot SIGDELTARUN'), true, filtered.text);
  assert.equal(filtered.text.includes('Lot SIGGAMMARUN'), false, filtered.text);
  assert.equal(filtered.text.includes('Lot SIGEPSILONPLAN'), false, filtered.text);
  const named = await views.plan({ projet: 'gamma', format: 'json' });
  assert.equal(named.text.includes('Lot SIGGAMMAPLAN'), true, named.text);
  assert.equal(named.text.includes('gamma · sans workspace'), true, named.text);
  assert.equal(named.text.includes('Lot SIGKEPTPLAN'), false, named.text);
  assert.equal(named.text.includes('Lot SIGDELTARUN'), false, named.text);
  assert.equal(named.text.includes('Lot SIGEPSILONPLAN'), false, named.text);
});

test('a unicode workspace name passes the schema and selects that workspace', async (t) => {
  for (const name of ['realise', 'en_cours', 'plan']) {
    const tool = VIEW_TOOLS.find((item) => item.name === name);
    const schema = tool.inputSchema;
    const accepted = validateInput(schema, { workspace: 'Équipe' });
    assert.equal(accepted.ok, true, `${name} ${accepted.ok ? '' : accepted.message}`);
    assert.equal(validateInput(schema, { workspace: 'ÉQUIPE' }).ok, true, name);
    assert.equal(validateInput(schema, { workspace: 'Alpha' }).ok, true, name);
    assert.equal(validateInput(schema, { workspace: 'Équipe design' }).ok, true, name);
    for (const bad of ['/secret', 'a\\b', 'foo..bar', 'Équipe\nsecret', `${'É'.repeat(81)}`]) {
      assert.equal(validateInput(schema, { workspace: bad }).ok, false, `${name} ${bad}`);
    }
  }
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [
          { id: 'task-eq', title: 'Lot SIGEQUIPE', status: 'IN_PROGRESS', project: 'alpha', agent_name: 'alpha.coder', priority: 1 },
          { id: 'task-autre', title: 'Lot SIGAUTRE', status: 'IN_PROGRESS', project: 'beta', agent_name: 'beta.coder', priority: 1 },
        ],
        DONE: [
          { id: 'done-eq', title: 'Lot SIGEQUIPEDONE', status: 'DONE', project: 'alpha', agent_name: 'alpha.coder', updated_at: NOW - 1000 },
        ],
        PENDING: [
          { id: 'plan-eq', title: 'Lot SIGEQUIPEPLAN', status: 'PENDING', project: 'alpha', agent_name: 'alpha.coder', priority: 1 },
        ],
      },
      projects: [
        { slug: 'alpha', name: 'Alpha', workspace: 'Équipe' },
        { slug: 'beta', name: 'Beta', workspace: 'Autre' },
      ],
      workspaces: [
        { slug: 'equipe', name: 'Équipe', projects: ['alpha'] },
        { slug: 'autre', name: 'Autre', projects: ['beta'] },
      ],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  for (const args of [{ workspace: 'Équipe' }, { workspace: 'ÉQUIPE' }, { workspace: 'equipe' }]) {
    const current = await views.enCours(args);
    assert.equal(current.text.includes('Lot SIGEQUIPE'), true, current.text);
    assert.equal(current.text.includes('Lot SIGAUTRE'), false, current.text);
    assert.equal(current.text.includes('Équipe'), true, current.text);
  }
  const realised = await views.realise({ workspace: 'Équipe' });
  assert.equal(realised.text.includes('Lot SIGEQUIPEDONE'), true, realised.text);
  assert.equal(realised.text.includes('Lot SIGAUTRE'), false, realised.text);
  const planned = await views.plan({ workspace: 'Équipe' });
  assert.equal(planned.text.includes('Lot SIGEQUIPEPLAN'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGAUTRE'), false, planned.text);
});

test('a fallback project the catalog omits keeps its pull status unknown', async (t) => {
  /** @type {string[][]} */
  const fetches = [];
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [
          { id: 'task-alpha', title: 'Lot SIGCAT', status: 'IN_PROGRESS', project: 'alpha', agent_name: 'alpha.coder', priority: 1 },
          { id: 'task-delta', title: 'Lot SIGDELTA', status: 'IN_PROGRESS', project: 'delta', agent_name: 'delta.coder', priority: 2 },
          { id: 'task-gamma', title: 'Lot SIGMISS', status: 'IN_PROGRESS', project: 'gamma', agent_name: 'gamma.coder', priority: 3 },
        ],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha', 'delta'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async (_sources, options) => {
      fetches.push([...(options.fetchSlugs || [])]);
      return { open: [], merged: [], state: 'ok' };
    },
  });
  const current = await views.enCours({ format: 'json' });
  const cat = current.text.split('\n').find((row) => row.includes('Lot SIGCAT'));
  const delta = current.text.split('\n').find((row) => row.includes('Lot SIGDELTA'));
  const miss = current.text.split('\n').find((row) => row.includes('Lot SIGMISS'));
  assert.equal(cat.includes('PR absente'), true, cat);
  assert.equal(delta.includes('PR inconnue'), true, delta);
  assert.equal(delta.includes('PR absente'), false, delta);
  assert.equal(miss.includes('PR inconnue'), true, miss);
  assert.equal(miss.includes('PR absente'), false, miss);
  const loose = current.text.split('(sans projet)');
  assert.equal(loose[0].includes('Lot SIGDELTA'), true, current.text);
  assert.equal(loose[1].includes('Lot SIGMISS'), true, current.text);
  assert.equal(fetches.every((slugs) => slugs.length === 1 && slugs[0] === 'alpha'), true, JSON.stringify(fetches));
  assert.equal(current.data.github, 'ok');
  const planned = await views.plan({});
  assert.equal(planned.text.includes('Lot SIGMISS'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGDELTA'), true, planned.text);
});

test('a workspace filter enriches the session of a fallback project', async (t) => {
  /** @type {string[]} */
  const spanPaths = [];
  /**
   * @param {{ spanList?: Function }} [extra]
   */
  function viewsFor(extra = {}) {
    return createViews({
      client: fakeDaemon({
        tasks: {
          IN_PROGRESS: [
            {
              id: 'task-delta',
              title: 'Lot SIGDELTA',
              status: 'IN_PROGRESS',
              project: 'delta',
              agent_name: 'delta.coder',
              priority: 1,
            },
            {
              id: 'task-beta',
              title: 'Lot SIGBETA',
              status: 'IN_PROGRESS',
              project: 'beta',
              agent_name: 'beta.coder',
              priority: 2,
            },
          ],
        },
        projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
        workspaces: [
          { slug: 'alpha', name: 'Alpha', projects: ['alpha', 'delta'] },
          { slug: 'beta', name: 'Beta', projects: ['beta'] },
        ],
        missions: [
          {
            id: 'delta01',
            status: 'running',
            agent_name: 'delta.coder',
            task_id: 'task-delta',
            liveness: 'working',
            last_event_at: NOW - 60_000,
          },
          {
            id: 'beta01',
            status: 'running',
            agent_name: 'beta.coder',
            task_id: 'task-beta',
            liveness: 'working',
            last_event_at: NOW - 60_000,
          },
        ],
        spans: {
          delta01: [
            { id: 'todo-1', name: 'todo_write', ended_at: NOW - 120_000 },
            { id: 'edit-1', name: 'Edit', ended_at: NOW - 60_000 },
          ],
          beta01: [{ id: 'edit-beta', name: 'Edit', ended_at: NOW - 60_000 }],
        },
        spanInput: {
          delta01: new Map([['todo-1', {
            merge: false,
            todos: [
              { id: 'a', status: 'completed', content: 'Lire' },
              { id: 'b', status: 'pending', content: 'Ecrire' },
            ],
          }]]),
        },
        turns: { delta01: 4, beta01: 9 },
        onSpan(path) { spanPaths.push(path); },
        ...extra,
      }),
      env: emptyFiches(t),
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
  }
  const built = await viewsFor().enCours({ workspace: 'alpha', format: 'json' });
  assert.equal(built.text.includes('Lot SIGDELTA'), true, built.text);
  assert.equal(built.text.includes('Lot SIGBETA'), false, built.text);
  assert.equal(built.text.includes('tour 4'), true, built.text);
  assert.equal(built.text.includes('étapes 1/2'), true, built.text);
  assert.equal(built.text.includes('Ecrire'), true, built.text);
  assert.equal(built.text.includes('Edit'), true, built.text);
  assert.equal(built.text.includes('lecture partielle'), false, built.text);
  assert.equal(built.data.unread.includes('sessions partielles'), false);
  const session = built.data.workspaces[0].projects
    .flatMap((project) => project.lots)
    .flatMap((lot) => lot.sessions)[0];
  assert.equal(session.tour, 4);
  assert.deepEqual(session.steps, { done: 1, total: 2, current: 'Ecrire' });
  assert.equal(session.lastAction, 'Edit');
  assert.equal(session.partial, undefined);
  assert.equal(spanPaths.some((path) => path.includes('delta01')), true);
  assert.equal(spanPaths.some((path) => path.includes('beta01')), false);

  const failed = await viewsFor({
    spanList: (_id, query) => (query.kind === 'tool' ? { status: 503, json: null } : null),
  }).enCours({ workspace: 'alpha', format: 'json' });
  assert.equal(failed.text.includes('lecture partielle'), true, failed.text);
  assert.equal(failed.text.includes('Edit'), false, failed.text);
  assert.equal(failed.data.unread.includes('sessions partielles'), true);
  const gap = failed.data.workspaces[0].projects
    .flatMap((project) => project.lots)
    .flatMap((lot) => lot.sessions)[0];
  assert.equal(gap.partial, true);
  assert.equal(gap.tour, 4);
  assert.equal(gap.steps, null);
  assert.equal(gap.lastAction, '');
});

test('a task without a stored branch still recovers the Codex verdict', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let commentCalls = 0;
  const github = createViewGithub(() => NOW, {
    run(cmd, args) {
      if (cmd === 'git') return Promise.resolve({ code: 0, out: 'https://github.com/acme/app.git\n', timedOut: false });
      if (args[0] === 'pr' && args.includes('merged')) return Promise.resolve({ code: 0, out: '[]', timedOut: false });
      if (args[0] === 'pr' && args.includes('open')) {
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: 12,
            title: 'Lot inféré',
            isDraft: false,
            headRefName: 'timon/task/task-inferred',
            headRefOid: SHA_A,
            statusCheckRollup: [{ conclusion: 'SUCCESS' }],
          }]),
          timedOut: false,
        });
      }
      commentCalls += 1;
      return Promise.resolve({
        code: 0,
        out: JSON.stringify([{
          login: 'chatgpt-codex-connector[bot]',
          body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: SHA_A, has_unresolved_findings: false, status: 'completed' } })} -->`,
        }]),
        timedOut: false,
      });
    },
  });
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [{
          id: 'task-inferred',
          title: 'Lot SIGINFER',
          status: 'IN_PROGRESS',
          project: 'alpha',
          agent_name: 'alpha.coder',
          priority: 1,
        }],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha', cwd: dir }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github,
  });
  const current = await views.enCours({});
  assert.equal(commentCalls, 1);
  assert.equal(current.text.includes('◐ Lot SIGINFER · alpha.coder · PR #12 prête · CI verte · Codex pass'), true, current.text);
  assert.equal(current.text.includes('Codex absent'), false, current.text);
});

test('a failed session span read marks the session and the view partial', async (t) => {
  /**
   * @param {{ spanList?: Function }} [extra]
   */
  function viewsFor(extra = {}) {
    return createViews({
      client: fakeDaemon({
        tasks: {
          IN_PROGRESS: [{
            id: 'task-lot',
            title: 'Lot SIGSPAN',
            status: 'IN_PROGRESS',
            project: 'alpha',
            agent_name: 'alpha.coder',
            priority: 1,
          }],
        },
        projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
        workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
        missions: [{
          id: 'alpha01',
          status: 'running',
          agent_name: 'alpha.coder',
          task_id: 'task-lot',
          liveness: 'working',
          last_event_at: NOW - 60_000,
        }],
        spans: { alpha01: [{ id: 'edit-1', name: 'Edit', ended_at: NOW - 60_000 }] },
        turns: { alpha01: 3 },
        ...extra,
      }),
      env: emptyFiches(t),
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
  }
  for (const spanList of [
    (_id, query) => (query.kind === 'tool' ? { status: 503, json: null } : null),
    () => { throw new Error('network'); },
  ]) {
    const built = await viewsFor({ spanList }).enCours({ format: 'json' });
    assert.equal(built.text.includes('lecture partielle'), true, built.text);
    assert.equal(built.text.includes('Edit'), false, built.text);
    assert.equal(built.data.unread.includes('sessions partielles'), true, built.text);
    const session = built.data.workspaces[0].projects[0].lots[0].sessions[0];
    assert.equal(session.partial, true);
    assert.equal(session.steps, null);
    assert.equal(JSON.stringify(built.data).includes('"partial":true'), true);
  }
  const kept = await viewsFor().enCours({ format: 'json' });
  assert.equal(kept.text.includes('Edit'), true, kept.text);
  assert.equal(kept.text.includes('lecture partielle'), false, kept.text);
  assert.equal(kept.data.unread.includes('sessions partielles'), false);
  assert.equal(kept.data.workspaces[0].projects[0].lots[0].sessions[0].partial, undefined);
});

test('a failed or non-integer turn count marks the session and the view partial', async (t) => {
  /**
   * @param {{ spanList?: Function, turns?: Record<string, unknown> }} [extra]
   */
  function viewsFor(extra = {}) {
    return createViews({
      client: fakeDaemon({
        tasks: {
          IN_PROGRESS: [{
            id: 'task-lot',
            title: 'Lot SIGTURN',
            status: 'IN_PROGRESS',
            project: 'alpha',
            agent_name: 'alpha.coder',
            priority: 1,
          }],
        },
        projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
        workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
        missions: [{
          id: 'alpha01',
          status: 'running',
          agent_name: 'alpha.coder',
          task_id: 'task-lot',
          liveness: 'working',
          last_event_at: NOW - 60_000,
        }],
        spans: { alpha01: [{ id: 'edit-1', name: 'Edit', ended_at: NOW - 60_000 }] },
        turns: { alpha01: 3 },
        ...extra,
      }),
      env: emptyFiches(t),
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
  }

  /** @type {{ name: string, extra: { spanList?: Function, turns?: Record<string, unknown> } }[]} */
  const incomplete = [
    {
      name: 'status',
      extra: { spanList: (_id, query) => (query.kind === 'turn' ? { status: 503, json: null } : null) },
    },
    {
      name: 'network',
      extra: {
        spanList: (_id, query) => {
          if (query.kind === 'turn') throw new Error('network');
          return null;
        },
      },
    },
    {
      name: 'absent',
      extra: { spanList: (_id, query) => (query.kind === 'turn' ? { status: 200, json: { spans: [] } } : null) },
    },
    { name: 'null', extra: { turns: { alpha01: null } } },
    { name: 'string', extra: { turns: { alpha01: '3' } } },
    { name: 'float', extra: { turns: { alpha01: 1.5 } } },
  ];
  for (const row of incomplete) {
    const built = await viewsFor(row.extra).enCours({ format: 'json' });
    assert.equal(built.text.includes('lecture partielle'), true, row.name);
    assert.equal(built.text.includes('sessions partielles'), true, row.name);
    assert.equal(built.text.includes('tour '), false, `${row.name}\n${built.text}`);
    assert.equal(built.text.includes('Edit'), true, `${row.name}\n${built.text}`);
    assert.equal(built.data.unread.includes('sessions partielles'), true, row.name);
    const session = built.data.workspaces[0].projects[0].lots[0].sessions[0];
    assert.equal(session.partial, true, row.name);
    assert.equal(session.tour, null, row.name);
    assert.equal(session.lastAction, 'Edit', row.name);
    assert.equal(JSON.stringify(built.data).includes('"partial":true'), true, row.name);
  }

  for (const total of [0, 3]) {
    const built = await viewsFor({ turns: { alpha01: total } }).enCours({ format: 'json' });
    assert.equal(built.text.includes(`tour ${total}`), true, String(total));
    assert.equal(built.text.includes('lecture partielle'), false, String(total));
    assert.equal(built.text.includes('sessions partielles'), false, String(total));
    assert.equal(built.data.unread.includes('sessions partielles'), false, String(total));
    const session = built.data.workspaces[0].projects[0].lots[0].sessions[0];
    assert.equal(session.partial, undefined, String(total));
    assert.equal(session.tour, total, String(total));
    assert.equal(session.lastAction, 'Edit', String(total));
  }
});

test('prefixed credentials stay out of free-form text and json', () => {
  const needleFor = (name, index) => `q${index}q${name}`.replace(/[^a-z0-9]/gi, 'q').padEnd(28, 'q');
  /** @type {{ name: string, secret: string, needle: string }[]} */
  const cases = [];
  let index = 0;
  const add = (name, secret, needle) => {
    cases.push({ name, secret, needle });
  };
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    const needle = needleFor(prefix, index);
    index += 1;
    add(prefix, `${prefix}${needle}_${needle}`, needle);
  }
  for (const prefix of ['sk-', 'sk-ant-', 'sk-proj-', 'xai-', 'glpat-']) {
    const needle = needleFor(prefix, index);
    index += 1;
    add(prefix, `${prefix}${needle}`, needle);
  }
  for (const prefix of ['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-']) {
    const needle = needleFor(prefix, index);
    index += 1;
    add(prefix, `${prefix}${needle}-${needle}`, needle);
  }
  add('AKIA', `AKIA${'Z9'.repeat(8)}`, 'Z9'.repeat(8));
  add('ASIA', `ASIA${'Y8'.repeat(8)}`, 'Y8'.repeat(8));
  const jwtNeedle = needleFor('jwt', index);
  add('jwt', `eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.${jwtNeedle}`, jwtNeedle);
  for (const row of cases) {
    const currentInput = enCoursInput();
    const lot = currentInput.tasks.find((task) => task.id === 'task-lot3');
    lot.title = `Titre ${row.secret} visible`;
    const blocked = currentInput.tasks.find((task) => task.status === 'BLOCKED');
    blocked.blocked_reason = `motif ${row.secret} garde`;
    currentInput.missions[0].steps.current = `etape ${row.secret} suite`;
    currentInput.missions[0].lastAction = `note ${row.secret}`;
    const planSource = planInput();
    planSource.fiches[0].fiche.waiting = [`attente ${row.secret} reste`];
    planSource.fiches[0].fiche.ephemeral[0].finiQuand = `but ${row.secret} tenu`;
    const surfaces = [buildEnCours(currentInput), buildPlan(planSource)];
    for (const view of surfaces) {
      const blob = `${view.text}\n${JSON.stringify(viewResult(view, 'json').data)}`;
      assert.equal(blob.includes(row.secret), false, row.name);
      assert.equal(blob.includes(row.needle), false, `${row.name} needle`);
    }
    assert.equal(surfaces[0].text.includes('visible'), true, row.name);
    assert.equal(surfaces[0].text.includes('garde'), true, row.name);
    assert.equal(surfaces[0].text.includes('suite'), true, row.name);
    assert.equal(surfaces[1].text.includes('reste'), true, row.name);
    assert.equal(JSON.stringify(viewResult(surfaces[0], 'json').data).includes('visible'), true, row.name);
  }
});

test('sessions beyond the enrichment cap are marked partial', async (t) => {
  /**
   * @param {number} count
   */
  function stack(count) {
    /** @type {object[]} */
    const tasks = [];
    /** @type {object[]} */
    const missions = [];
    /** @type {Record<string, object[]>} */
    const spans = {};
    /** @type {Record<string, number>} */
    const turns = {};
    /** @type {string[]} */
    const spanIds = [];
    for (let index = 1; index <= count; index += 1) {
      const id = `sess${String(index).padStart(2, '0')}`;
      tasks.push({
        id: `task-${id}`,
        title: `Lot ${id}`,
        status: 'IN_PROGRESS',
        project: 'alpha',
        agent_name: 'alpha.coder',
        priority: 1,
      });
      missions.push({ id, status: 'running', agent_name: 'alpha.coder', task_id: `task-${id}`, liveness: 'working' });
      spans[id] = [{ id: `edit-${id}`, name: 'Edit', ended_at: NOW - 60_000 }];
      turns[id] = index;
    }
    const views = createViews({
      client: fakeDaemon({
        tasks: { IN_PROGRESS: tasks },
        projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha' }],
        workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
        missions,
        spans,
        turns,
        onSpan(path) {
          const id = path.split('/')[3];
          if (id && !spanIds.includes(id)) spanIds.push(id);
        },
      }),
      env: emptyFiches(t),
      now: () => NOW,
      github: async () => ({ open: [], merged: [], state: 'ok' }),
    });
    return { views, spanIds };
  }

  const over = stack(SESSION_MAX + 1);
  const built = await over.views.enCours({ format: 'json' });
  assert.equal(over.spanIds.length, SESSION_MAX, over.spanIds.join(','));
  assert.equal(over.spanIds.includes('sess09'), false);
  assert.equal(built.text.includes('sessions partielles'), true, built.text);
  assert.equal(built.data.unread.includes('sessions partielles'), true);
  const skippedLine = built.text.split('\n').find((line) => line.includes('◐ sess09'));
  assert.equal(typeof skippedLine, 'string');
  assert.equal(skippedLine.includes('détail non lu'), true, skippedLine);
  assert.equal(skippedLine.includes(`limite ${SESSION_MAX}`), true, skippedLine);
  assert.equal(skippedLine.includes('tour'), false, skippedLine);
  assert.equal(skippedLine.includes('Edit'), false, skippedLine);
  const skipped = built.data.workspaces
    .flatMap((workspace) => workspace.projects)
    .flatMap((project) => project.lots)
    .flatMap((lot) => lot.sessions)
    .find((session) => session.id === 'sess09');
  assert.equal(skipped.partial, true);
  assert.equal(skipped.tour, null);
  assert.equal(skipped.steps, null);
  assert.equal(skipped.lastAction, '');
  const kept = built.data.workspaces
    .flatMap((workspace) => workspace.projects)
    .flatMap((project) => project.lots)
    .flatMap((lot) => lot.sessions)
    .find((session) => session.id === 'sess01');
  assert.equal(kept.partial, undefined);
  assert.equal(kept.tour, 1);
  assert.equal(kept.lastAction, 'Edit');

  const under = stack(SESSION_MAX);
  const full = await under.views.enCours({ format: 'json' });
  assert.equal(under.spanIds.length, SESSION_MAX, under.spanIds.join(','));
  assert.equal(full.text.includes('sessions partielles'), false, full.text);
  assert.equal(full.text.includes('détail non lu'), false, full.text);
  assert.equal(full.text.includes('Lot sess08'), true, full.text);
  assert.equal(full.text.includes('tour 8'), true, full.text);
});

test('a truncated workspace membership is named when a filter cannot see every project', async (t) => {
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        DONE: [
          { id: 'a-done', title: 'Lot SIGKEPTDONE', status: 'DONE', project: 'alpha', agent_name: 'alpha.coder', updated_at: NOW - 1000 },
          { id: 'g-done', title: 'Lot SIGCUTDONE', status: 'DONE', project: 'gamma', agent_name: 'gamma.coder', updated_at: NOW - 1000 },
        ],
        IN_PROGRESS: [
          { id: 'a-go', title: 'Lot SIGKEPT', status: 'IN_PROGRESS', project: 'alpha', agent_name: 'alpha.coder', priority: 1 },
          { id: 'g-go', title: 'Lot SIGCUT', status: 'IN_PROGRESS', project: 'gamma', agent_name: 'gamma.coder', priority: 2 },
        ],
        PENDING: [
          { id: 'g-plan', title: 'Lot SIGCUTPLAN', status: 'PENDING', project: 'gamma', agent_name: 'gamma.coder', priority: 1 },
        ],
      },
      projects: [
        { slug: 'alpha', name: 'Alpha', workspace: 'alpha' },
        { slug: 'gamma', name: 'Gamma' },
      ],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'], projects_truncated: true }],
    }),
    env: emptyFiches(t),
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  const current = await views.enCours({ workspace: 'alpha', format: 'json' });
  assert.equal(current.text.includes('Lot SIGKEPT'), true, current.text);
  assert.equal(current.text.includes('Lot SIGCUT'), false, current.text);
  assert.equal(current.text.includes('appartenance partielle'), true, current.text);
  assert.equal(current.data.unread.includes('appartenance partielle'), true);
  assert.equal(current.data.workspaces.some((workspace) => workspace.projects_truncated === true), true);
  const realised = await views.realise({ workspace: 'alpha', format: 'json' });
  assert.equal(realised.text.includes('Lot SIGKEPTDONE'), true, realised.text);
  assert.equal(realised.text.includes('Lot SIGCUTDONE'), false, realised.text);
  assert.equal(realised.text.includes('appartenance partielle'), true, realised.text);
  assert.equal(realised.data.workspaces.some((workspace) => workspace.projects_truncated === true), true);
  const planned = await views.plan({ workspace: 'alpha', format: 'json' });
  assert.equal(planned.text.includes('Lot SIGKEPT'), true, planned.text);
  assert.equal(planned.text.includes('Lot SIGCUTPLAN'), false, planned.text);
  assert.equal(planned.text.includes('appartenance partielle'), true, planned.text);
  const open = await views.enCours({ format: 'json' });
  assert.equal(open.text.includes('Lot SIGCUT'), true, open.text);
  assert.equal(open.text.includes('gamma · sans workspace'), true, open.text);
  assert.equal(open.text.includes('appartenance partielle'), true, open.text);
  assert.equal(open.data.workspaces.some((workspace) => workspace.projects_truncated === true), true);
});

/**
 * A private empty directory. The historical shared path is not a fixture.
 * @param {import('node:test').TestContext} t
 */
function emptyFiches(t) {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-no-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { TIMON_MCP_FICHES_DIR: dir };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {object[]} events oldest first
 * @param {{ pad?: number, total?: number, unreadable?: number[], unparsed?: number[], reads?: { details: number } }} [options]
 */
async function loadTodoSession(t, events, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'timon-mcp-fiches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  /** @type {object[]} */
  const spans = [];
  const details = new Map();
  const refused = new Set(options.unreadable || []);
  const blank = new Set(options.unparsed || []);
  events.forEach((input, index) => {
    const id = `todo-${index}`;
    spans.push({ id, name: 'todo_write', ended_at: NOW - (events.length - index) * 1000 });
    if (refused.has(index) || blank.has(index)) return;
    details.set(id, input);
  });
  const pad = options.pad || 0;
  for (let index = 0; index < pad; index += 1) {
    spans.unshift({ id: `pad-${index}`, name: 'Edit', ended_at: NOW - (events.length + index + 1) * 1000 });
  }
  const views = createViews({
    client: fakeDaemon({
      tasks: {
        IN_PROGRESS: [{
          id: 'task-lot',
          title: 'Lot',
          status: 'IN_PROGRESS',
          project: 'alpha',
          agent_name: 'alpha.coder',
          priority: 1,
          branch_name: 'timon/task/task-lot',
        }],
      },
      projects: [{ slug: 'alpha', name: 'Alpha', workspace: 'alpha', cwd: dir }],
      workspaces: [{ slug: 'alpha', name: 'Alpha', projects: ['alpha'] }],
      missions: [{ id: 'alpha01', status: 'running', agent_name: 'alpha.coder', task_id: 'task-lot', liveness: 'working' }],
      spans: { alpha01: spans },
      spanInput: { alpha01: details },
      spanErrors: refused.size ? { alpha01: new Set([...refused].map((index) => `todo-${index}`)) } : {},
      spanTotals: options.total === undefined ? {} : { alpha01: options.total },
      turns: { alpha01: 2 },
      onDetail() {
        if (options.reads) options.reads.details += 1;
      },
    }),
    env: { TIMON_MCP_FICHES_DIR: dir },
    now: () => NOW,
    github: async () => ({ open: [], merged: [], state: 'ok' }),
  });
  return views.enCours({ format: 'json' });
}

/**
 * @param {{ data: { workspaces: { projects: { lots: { sessions: { steps: object }[] }[] }[] }[] } }} built
 */
function sessionSteps(built) {
  return built.data.workspaces[0].projects[0].lots[0].sessions[0].steps;
}

/**
 * @param {object} spec
 */
function fakeDaemon(spec) {
  const tasks = spec.tasks || {};
  const spans = spec.spans || {};
  const spanInput = spec.spanInput || {};
  const spanErrors = spec.spanErrors || {};
  const spanTotals = spec.spanTotals || {};
  const turns = spec.turns || {};
  return {
    /**
     * @param {string} method
     * @param {string} path
     * @param {unknown} body
     * @param {Record<string, string>} [query]
     */
    async request(method, path, body, query = {}) {
      if (path === '/api/tasks') return { status: 200, json: { tasks: tasks[query.status] || [] } };
      if (path === '/api/projects') {
        if (spec.projectsStatus && spec.projectsStatus !== 200) return { status: spec.projectsStatus, json: null };
        return { status: 200, json: { projects: spec.projects || [] } };
      }
      if (path === '/api/workspaces') {
        if (spec.workspacesStatus && spec.workspacesStatus !== 200) return { status: spec.workspacesStatus, json: null };
        return { status: 200, json: { workspaces: spec.workspaces || [] } };
      }
      if (path === '/api/missions') {
        if (spec.missionsPage) return { status: 200, json: spec.missionsPage(query) };
        return { status: 200, json: { missions: spec.missions || [], has_more: false } };
      }
      if (path === '/api/permissions') return { status: 200, json: { pending: [] } };
      const list = path.match(/^\/api\/missions\/([^/]+)\/spans$/);
      if (list) {
        if (spec.onSpan) spec.onSpan(path);
        if (typeof spec.spanList === 'function') {
          const custom = spec.spanList(list[1], query);
          if (custom) return custom;
        }
        if (query.kind === 'turn') return { status: 200, json: { total: turns[list[1]] ?? null, spans: [] } };
        const body = { spans: spans[list[1]] || [] };
        if (Object.hasOwn(spanTotals, list[1])) body.total = spanTotals[list[1]];
        return { status: 200, json: body };
      }
      const one = path.match(/^\/api\/missions\/([^/]+)\/spans\/([^/]+)$/);
      if (one) {
        if (spec.onDetail) spec.onDetail(one[2]);
        const errors = spanErrors[one[1]];
        if (errors && errors.has(one[2])) return { status: 500, json: null };
        const input = spanInput[one[1]] && spanInput[one[1]].get(one[2]);
        return { status: 200, json: { span: { input } } };
      }
      return { status: 404, json: null };
    },
  };
}

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function call(stack, name, args) {
  const response = await fetch(`${stack.host.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${stack.bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  return { httpStatus: response.status, text, body: JSON.parse(text) };
}

function viewBlob(view) {
  return `${view.text}\n${JSON.stringify(view.data)}`;
}

/**
 * @param {{ text: string, data: { workspaces: { slug?: string, fins?: { line: string }[] }[] } }} view
 * @param {string} slug
 */
function listedFins(view, slug) {
  const workspace = view.data.workspaces.find((item) => item.slug === slug);
  assert.equal(workspace && workspace.slug, slug, view.text);
  return (workspace.fins || []).map((fin) => fin.line);
}

function assertScope(view, present, absent) {
  const blob = viewBlob(view);
  for (const token of present) assert.equal(blob.includes(token), true, `missing ${token}\n${view.text}`);
  for (const token of absent) assert.equal(blob.includes(token), false, `leaked ${token}\n${view.text}`);
}

function assertEmptyScope(input) {
  const realise = buildRealise(input);
  const current = buildEnCours(input);
  const plan = buildPlan(input);
  for (const view of [realise, current, plan]) {
    const blob = viewBlob(view);
    for (const token of ['SIGALPHA', 'SIGBETA', 'SIGLOOSE', 'WsAlpha', 'WsBeta']) {
      assert.equal(blob.includes(token), false, `${token}\n${view.text}`);
    }
  }
  assert.equal(realise.text.includes('rien sur les 7 derniers jours'), true, realise.text);
  assert.equal(current.text.includes('rien en cours'), true, current.text);
  assert.equal(plan.text.includes('rien à planifier'), true, plan.text);
}

function scopeInput() {
  return {
    now: NOW,
    window: parseDepuis(undefined, NOW),
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    workspaces: [
      { slug: 'wsa', name: 'WsAlpha', projects: ['alpha'] },
      { slug: 'wsb', name: 'WsBeta', projects: ['beta'] },
    ],
    projects: [
      { slug: 'alpha', name: 'Alpha', workspace: 'wsa' },
      { slug: 'beta', name: 'Beta', workspace: 'wsb' },
    ],
    tasks: [
      { id: 'a-done', title: 'Lot SIGALPHA livre', status: 'DONE', project: 'alpha', updated_at: NOW - 1000, merged_sha: 'a'.repeat(40), branch: 'timon/task/a-done' },
      { id: 'a-go', title: 'Lot SIGALPHA cours', status: 'IN_PROGRESS', agent: 'alpha.coder', project: 'alpha', priority: 2, branch: 'timon/task/a-go' },
      { id: 'a-plan', title: 'Lot SIGALPHA plan', status: 'PENDING', project: 'alpha', priority: 1 },
      { id: 'a-block', title: 'Lot SIGALPHA bloque', status: 'BLOCKED', project: 'alpha', priority: 1, blocked_reason: 'raison SIGALPHA' },
      { id: 'b-done', title: 'Lot SIGBETA livre', status: 'DONE', project: 'beta', updated_at: NOW - 1000, merged_sha: 'b'.repeat(40), branch: 'timon/task/b-done' },
      { id: 'b-go', title: 'Lot SIGBETA cours', status: 'IN_PROGRESS', agent: 'beta.coder', project: 'beta', priority: 2, branch: 'timon/task/b-go' },
      { id: 'b-plan', title: 'Lot SIGBETA plan', status: 'PENDING', project: 'beta', priority: 1 },
      { id: 'b-block', title: 'Lot SIGBETA bloque', status: 'BLOCKED', project: 'beta', priority: 1, blocked_reason: 'raison SIGBETA' },
      { id: 'loose-done', title: 'Lot SIGLOOSE livre', status: 'DONE', project: '', updated_at: NOW - 1000, merged_sha: 'c'.repeat(40) },
      { id: 'loose-block', title: 'Lot SIGLOOSE bloque', status: 'BLOCKED', project: '', priority: 0, blocked_reason: 'raison SIGLOOSE' },
    ],
    missions: [
      { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', task_id: 'a-go', project: 'alpha', agent: 'alpha.coder', tour: 1, steps: { done: 1, total: 2, current: 'etape SIGALPHA' }, lastAction: 'edit SIGALPHA', lastAt: NOW - 60_000 },
      { id: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', task_id: 'b-go', project: 'beta', agent: 'beta.coder', tour: 1, steps: { done: 1, total: 2, current: 'etape SIGBETA' }, lastAction: 'edit SIGBETA', lastAt: NOW - 60_000 },
    ],
    cards: [
      { kind: 'question', agent: 'alpha.main', project: 'alpha', subject: 'question SIGALPHA' },
      { kind: 'question', agent: 'beta.main', project: 'beta', subject: 'question SIGBETA' },
    ],
    fiches: [
      {
        stem: 'wsa',
        fiche: {
          name: 'WsAlpha',
          permanent: [{ name: 'Perm SIGALPHA', niveau: 'niveau SIGALPHA', etat: '' }],
          ephemeral: [
            { name: 'Fin SIGALPHA close', finiQuand: 'but SIGALPHA', avancement: 'atteint', constat: 'constat SIGALPHA' },
            { name: 'Fin SIGALPHA ouverte', finiQuand: 'suite SIGALPHA', avancement: 'ouvert', constat: '' },
          ],
          scale: [],
          waiting: ['attente SIGALPHA'],
        },
      },
      {
        stem: 'wsb',
        fiche: {
          name: 'WsBeta',
          permanent: [{ name: 'Perm SIGBETA', niveau: 'niveau SIGBETA', etat: '' }],
          ephemeral: [
            { name: 'Fin SIGBETA close', finiQuand: 'but SIGBETA', avancement: 'atteint', constat: 'constat SIGBETA' },
            { name: 'Fin SIGBETA ouverte', finiQuand: 'suite SIGBETA', avancement: 'ouvert', constat: '' },
          ],
          scale: [],
          waiting: ['attente SIGBETA'],
        },
      },
    ],
    openPulls: [
      { slug: 'alpha', number: 31, title: 'PR SIGALPHA', draft: false, headRefName: 'timon/task/a-go', headSha: 'a'.repeat(40), ci: 'verte', codex: 'pass' },
      { slug: 'beta', number: 32, title: 'PR SIGBETA', draft: false, headRefName: 'timon/task/b-go', headSha: 'b'.repeat(40), ci: 'verte', codex: 'pass' },
    ],
    mergedPulls: [
      { slug: 'alpha', number: 11, title: 'merge SIGALPHA', mergedAt: '2026-12-09T10:00:00Z', sha: 'a'.repeat(40), headRefName: 'timon/task/a-done' },
      { slug: 'beta', number: 22, title: 'merge SIGBETA', mergedAt: '2026-12-09T10:00:00Z', sha: 'b'.repeat(40), headRefName: 'timon/task/b-done' },
    ],
  };
}

function realiseInput() {
  return {
    now: NOW,
    window: parseDepuis(undefined, NOW),
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    workspaces: [{ slug: 'workspace', name: 'Workspace', projects: ['workspace-app', 'cocon-semantique'] }],
    projects: [
      { slug: 'workspace-app', name: 'Workspace', workspace: 'Workspace' },
      { slug: 'cocon-semantique', name: 'Cocon', workspace: 'Workspace' },
    ],
    tasks: [
      {
        id: 'task-doctrine',
        title: 'Doctrine dans le client',
        status: 'DONE',
        agent: 'timon-mcp.coder',
        project: 'workspace-app',
        updated_at: Date.UTC(2026, 11, 9, 8, 15),
        merged_sha: SHA_A,
        branch: 'timon/task/doctrine',
      },
      {
        id: 'task-old',
        title: 'Vieux lot',
        status: 'DONE',
        project: 'workspace-app',
        updated_at: Date.UTC(2026, 10, 1),
        merged_sha: SHA_B,
        branch: 'timon/task/old',
      },
      {
        id: 'task-orphan',
        title: 'Tâche orpheline',
        status: 'DONE',
        project: '',
        updated_at: Date.UTC(2026, 11, 8, 10),
        merged_sha: SHA_C,
        branch: '',
      },
    ],
    missions: [],
    cards: [],
    fiches: [{
      stem: 'workspace',
      fiche: {
        name: 'Workspace',
        permanent: [],
        ephemeral: [{
          name: 'Ontologie du cocon',
          finiQuand: 'v1 validée',
          avancement: 'atteint le 09/12',
          constat: 'lots 1 et 2 fusionnés',
        }],
        scale: [],
        waiting: [],
      },
    }],
    openPulls: [],
    mergedPulls: [
      { slug: 'workspace-app', number: 41, title: 'doctrine', mergedAt: '2026-12-09T08:15:56Z', sha: SHA_A, headRefName: 'timon/task/doctrine' },
      { slug: 'workspace-app', number: 40, title: 'Ancienne note', mergedAt: '2026-12-08T10:00:00Z', sha: SHA_B, headRefName: 'docs/note' },
    ],
  };
}

function enCoursInput() {
  return {
    now: NOW,
    workspaceSlug: null,
    workspaceMiss: false,
    projet: null,
    github: 'ok',
    unread: [],
    workspaces: [{ slug: 'workspace', name: 'Workspace', projects: ['workspace-app', 'cocon-semantique'] }],
    projects: [
      { slug: 'workspace-app', name: 'Workspace', workspace: 'Workspace' },
      { slug: 'cocon-semantique', name: 'Cocon', workspace: 'Workspace' },
    ],
    tasks: [
      { id: 'task-block', title: 'Décision de fusion', status: 'BLOCKED', agent: 'timon-mcp.merger', project: 'workspace-app', priority: 1, blocked_reason: 'attend Guillaume' },
      { id: 'task-lot3', title: 'Lot 3', status: 'IN_PROGRESS', agent: 'workspace-app.coder', project: 'cocon-semantique', priority: 3, branch: 'timon/task/lot3' },
      { id: 'task-lot4', title: 'Lot 4', status: 'PENDING', agent: 'workspace-app.coder', project: 'cocon-semantique', priority: 4, branch: '' },
      { id: 'task-done', title: 'Déjà livré', status: 'DONE', agent: 'workspace-app.coder', project: 'cocon-semantique', priority: 2, updated_at: NOW },
    ],
    missions: [{
      id: '7ed86bdd-180c-46cd-85ce-34eeba936b82',
      task_id: 'task-lot3',
      agent: 'workspace-app.coder',
      project: 'cocon-semantique',
      tour: 4,
      steps: { done: 6, total: 8, current: 'Attendre le verdict CI' },
      lastAction: 'todo_write',
      lastAt: NOW - 4 * 60_000,
    }],
    cards: [
      { kind: 'question', agent: 'workspace-app.main', project: 'workspace-app', subject: 'Valider la v1' },
      { kind: 'approval', agent: 'workspace-app.coder', project: 'workspace-app', subject: 'shell' },
    ],
    fiches: [],
    openPulls: [{
      slug: 'cocon-semantique',
      number: 693,
      title: 'Lot 3',
      draft: false,
      headRefName: 'timon/task/lot3',
      headSha: SHA_A,
      ci: 'verte',
      codex: 'pass',
    }],
    mergedPulls: [],
  };
}

function planInput() {
  return {
    ...enCoursInput(),
    github: 'ok',
    tasks: [
      ...enCoursInput().tasks,
      { id: 'task-ci', title: 'Relancer CI', status: 'PENDING', project: 'workspace-app', priority: 1 },
      { id: 'task-tri', title: 'Tri des PR', status: 'PENDING', project: 'workspace-app', priority: 5 },
    ],
    fiches: [{
      stem: 'workspace',
      fiche: {
        name: 'Workspace',
        permanent: [{ name: 'Entretien', niveau: 'CI verte sur main', etat: '' }],
        ephemeral: [
          { name: 'Ontologie du cocon', finiQuand: 'v1 validée', avancement: 'atteint', constat: '' },
          { name: 'SEO/GEO Audit Suite', finiQuand: 'pilote bout en bout', avancement: 'ouvert', constat: '' },
          { name: 'Migration', finiQuand: '', avancement: 'PR en brouillon', constat: '' },
        ],
        scale: [
          { rank: 1, name: 'Ontologie du cocon', resources: 'quota Grok' },
          { rank: 2, name: 'SEO/GEO Audit Suite', resources: 'tenant jetable' },
          { rank: 3, name: 'Migration', resources: '' },
        ],
        waiting: ['Fusionner la branche d\'ontologie'],
      },
    }],
  };
}
