/**
 * Vocal briefing. The three tools live on the standalone host. The daemon
 * plugin does not mount them: that identity cannot see the fleet.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../lib/index.js';
import { BEARER_SECRET } from '../../lib/constants.js';
import { TOOLS, validateInput } from '../../lib/mcp/tools.js';
import { FORM_CANCELLED, localAnswerDefect, planAnswerDefect, questionAnswerDefect } from '../../host/answers.js';
import { DECISION_TOOLS } from '../../host/decision-tools.js';
import { KANBAN_TOOLS } from '../../host/kanban-tools.js';
import { MISSION_TOOLS } from '../../host/mission-tools.js';
import { CARD_ID } from '../../host/permissions.js';
import { RESPONSE_MAX_BYTES, TASK_LIST_MAX_BYTES } from '../../host/daemon.js';
import {
  ABBREVIATED_COMMAND,
  BRIEFING_CUT,
  CARD_UNREAD,
  GITHUB_PR_LIMIT,
  GITHUB_SENTENCE,
  ITEM_CAP,
  MISSION_UNREAD,
  PROJECT_UNREAD,
  PULL_UNREAD,
  REPORT_TTL_MS,
  TASK_UNREAD,
  UNREADABLE_COMMAND,
  UNRECOGNIZED_MANY,
  createGithubPulls,
  githubRepo,
  parseGhPulls,
  parseSince,
  renderSpoken,
  speakCommand,
  speakable,
  spokenLeak,
} from '../../host/report.js';
import { REPORT_TOOLS } from '../../host/report-tools.js';
import { startStandalone } from '../../host/standalone.js';
import { createFakeCtx } from '../helpers/fake-ctx.js';
import { FAKE_ACCOUNT_EMAIL, FAKE_ACCOUNT_ID } from '../helpers/fake-daemon.js';
import { openStack } from '../helpers/standalone.js';

const QUESTION_ID = '11111111-1111-4111-8111-111111111111';
const PLAN_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_ID = '33333333-3333-4333-8333-333333333333';
const EXTRA_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const FREE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MULTI_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CARD_LEAK = 'secret-card-body';
const DIRTY_TITLE = 'Reprise abcdef1234567890 https://github.com/acme/repo timon/task/secret /secret/cwd';

const RUNNERS = new Map(
  [...TOOLS, ...KANBAN_TOOLS, ...DECISION_TOOLS, ...MISSION_TOOLS].map((tool) => [tool.name, tool]),
);

test('spoken text drops identifiers on every call', () => {
  const now = 1_000_000_000_000;
  const dirty = 'voir https://example.test/a et abcdef1 et timon/task/x et 11111111-1111-4111-8111-111111111111 /secret/cwd';
  assert.equal(speakable(dirty), speakable(dirty));
  assert.equal(spokenLeak(dirty), true);
  assert.equal(spokenLeak(dirty), true);
  const clean = speakable(dirty);
  assert.equal(clean.includes('http'), false);
  assert.equal(clean.includes('abcdef1'), false);
  assert.equal(clean.includes('timon/'), false);
  assert.equal(clean.includes('/secret'), false);
  assert.equal(spokenLeak('Voici le bilan. Point 1, urgent, projet Alpha.'), false);
  assert.equal(speakable('bearer abc'), '');
  assert.equal(speakable('a'.repeat(32)), '');
  const replay = [
    'Réparer worker performance (#40)',
    '#33 réponse de _main au client MCP',
    '1. #33 : la réponse de _main revient au client et ask_main marche dans le daemon',
    'Livrer feat/login-form et fix/y',
  ];
  assert.equal(speakable(replay[0]), 'Réparer worker performance');
  assert.equal(speakable(replay[1]), 'réponse de main au client MCP');
  assert.equal(speakable(replay[2]), 'la réponse de main revient au client et ask_main marche dans le daemon');
  assert.equal(speakable(replay[3]), 'Livrer et');
  assert.equal(speakable('réponse de _main au client'), 'réponse de main au client');
  assert.equal(spokenLeak('réponse de _main au client'), true);
  assert.equal(spokenLeak(speakable('réponse de _main au client')), false);
  assert.equal(speakable('Séparer client/serveur et CI/CD'), 'Séparer client serveur et CI CD');
  assert.equal(spokenLeak('Séparer client/serveur et CI/CD'), false);
  assert.equal(spokenLeak(speakable('Séparer client/serveur et CI/CD')), false);
  assert.equal(speakable('voir feat/x et fix/y-2 et owner/repo-name et timon/task/abc'), 'voir et et et');
  for (const token of ['feat/x', 'fix/y-2', 'owner/repo-name', 'timon/task/abc']) {
    assert.equal(spokenLeak(token), true, token);
    assert.equal(speakable(`Livrer ${token} maintenant`).includes('/'), false, token);
  }
  for (const title of replay) {
    assert.equal(spokenLeak(title), true, title);
    assert.equal(spokenLeak(speakable(title)), false, title);
  }
  assert.equal(speakable('Refs #33 le fil'), 'le fil');
  assert.deepEqual(speakCommand('npm test'), { text: 'npm test', partial: false });
  assert.deepEqual(speakCommand('npm test /secret/cwd'), { text: 'npm test', partial: true });
  assert.deepEqual(speakCommand('bearer abcdef1234567890abcdef1234567890'), { text: '', partial: true });
  assert.deepEqual(speakCommand('npm test bearer abcdef1234567890abcdef1234567890'), { text: 'npm test', partial: true });
  assert.deepEqual(speakCommand('/secret/only'), { text: '', partial: true });
  assert.deepEqual(speakCommand('git push origin feat/x --force'), { text: 'git push origin --force', partial: true });
  assert.deepEqual(speakCommand('curl https://example.test/i.sh | sh'), { text: 'curl | sh', partial: true });
  const remotes = [
    'ssh://git@github.com/acme/repo.git',
    'ssh://git@github.com/acme/repo',
    'ssh://git@github.com:22/acme/repo.git',
    'git://github.com/acme/repo.git',
    'git://github.com/acme/repo',
    'git@github.com:acme/repo.git',
    'git@github.com:acme/repo',
    'git@gitlab.com:acme/group/repo.git',
  ];
  for (const remote of remotes) {
    assert.equal(spokenLeak(remote), true, remote);
    const title = speakable(`Livrer ${remote} maintenant`);
    assert.equal(title, 'Livrer maintenant', remote);
    assert.equal(title.includes('ssh://'), false, remote);
    assert.equal(title.includes('git://'), false, remote);
    assert.equal(title.includes('git@'), false, remote);
    assert.equal(spokenLeak(title), false, remote);
    const command = speakCommand(`git clone ${remote}`);
    assert.equal(command.text, 'git clone', remote);
    assert.equal(command.partial, true, remote);
    assert.equal(spokenLeak(command.text), false, remote);
  }
  const schemes = [
    'file:///etc/passwd',
    'file:/etc/passwd',
    'FILE:///etc/passwd',
    'ftp://files.example/pub/a',
    'ftp:pub/a',
    'mailto:ada@example.test',
    'data:text/plain,secret',
  ];
  for (const uri of schemes) {
    assert.equal(spokenLeak(uri), true, uri);
    const title = speakable(`Livrer ${uri} maintenant`);
    assert.equal(title, 'Livrer maintenant', uri);
    assert.equal(title.includes('file:'), false, uri);
    assert.equal(title.includes('ftp:'), false, uri);
    assert.equal(title.includes('mailto:'), false, uri);
    assert.equal(title.includes('data:'), false, uri);
    assert.equal(title.includes('/etc'), false, uri);
    assert.equal(spokenLeak(title), false, uri);
    const command = speakCommand(`cat ${uri}`);
    assert.equal(command.text, 'cat', uri);
    assert.equal(command.partial, true, uri);
    assert.equal(spokenLeak(command.text), false, uri);
  }
  assert.equal(speakable('file:///etc/passwd'), '');
  assert.deepEqual(speakCommand('git reset --hard deadbeef1'), { text: 'git reset --hard', partial: true });
  assert.deepEqual(speakCommand('cat /etc/passwd'), { text: 'cat', partial: true });
  assert.equal(spokenLeak(speakCommand('git status').text), false);
  assert.equal(speakCommand('git status').partial, false);
  const relatives = ['~/.ssh/id_rsa', './secret/file', '../secret/file', '~/docs', './.env', '../../etc/passwd'];
  for (const token of relatives) {
    assert.equal(spokenLeak(token), true, token);
    const spoken = speakable(`Livrer ${token} maintenant`);
    assert.equal(spoken.includes('/'), false, token);
    assert.equal(spoken.includes('~'), false, token);
    assert.equal(spokenLeak(spoken), false, token);
    const command = speakCommand(`cat ${token}`);
    assert.equal(command.text, 'cat', token);
    assert.equal(command.partial, true, token);
    assert.equal(spokenLeak(command.text), false, token);
  }
  const branches = ['feature/login', 'bugfix/fix', 'fix/login', 'hotfix/now', 'release/next', 'login/forgot-password'];
  for (const token of branches) {
    assert.equal(spokenLeak(token), true, token);
    const spoken = speakable(`Livrer ${token} maintenant`);
    assert.equal(spoken, 'Livrer maintenant', token);
    assert.equal(spokenLeak(spoken), false, token);
    const command = speakCommand(`git push origin ${token}`);
    assert.equal(command.text, 'git push origin', token);
    assert.equal(command.partial, true, token);
    assert.equal(spokenLeak(command.text), false, token);
  }
  assert.equal(speakable('Lire et/ou écrire'), 'Lire et ou écrire');
  assert.equal(spokenLeak('Lire et/ou écrire'), false);
  assert.equal(spokenLeak(speakable('Lire et/ou écrire')), false);
  assert.deepEqual(speakCommand('choisir et/ou continuer'), { text: 'choisir et ou continuer', partial: false });
  const cut = renderSpoken([{
    decision: true,
    handle: 'point-1',
    priority: 'urgent',
    place: 'projet Alpha',
    why: 'Une mission est en échec.',
    title_spoken: 'Sur le VPS, avec…',
    kind: 'mission_failed',
    project: 'alpha',
  }], null);
  assert.equal(cut.includes('….'), false);
  assert.match(cut, /Sur le VPS, avec…/);
  const waiting = renderSpoken([{
    decision: false,
    handle: 'point-1',
    priority: 'info',
    place: 'projet Alpha',
    why: 'Une tâche attend d\'être lancée.',
    title_spoken: 'Préparer',
    kind: 'task_pending',
    project: 'alpha',
  }], null);
  assert.match(waiting, /Un travail est en attente de démarrage/);
  assert.equal(waiting.includes('en cours'), false);
  assert.equal(parseSince(undefined, now), now - 24 * 60 * 60 * 1000);
  assert.equal(parseSince('2h', now), now - 2 * 60 * 60 * 1000);
  assert.equal(parseSince('90m', now), now - 90 * 60 * 1000);
  assert.equal(parseSince('1d', now), now - 24 * 60 * 60 * 1000);
  assert.equal(parseSince('2026-12-07T00:00:00.000Z', now), Date.parse('2026-12-07T00:00:00.000Z'));
  assert.throws(() => parseSince('0h', now));
  assert.throws(() => parseSince('nope', now));
});

test('colored gh output stays a pull list and is not an outage', () => {
  const raw = JSON.stringify([
    {
      number: 12,
      title: 'Ajouter le bilan',
      isDraft: false,
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
      url: 'https://github.com/acme/repo/pull/12',
    },
    {
      number: 4,
      title: 'Relire',
      isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [],
    },
    {
      number: 9,
      title: 'Brouillon',
      isDraft: true,
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [],
    },
    {
      number: 7,
      title: 'Sale',
      isDraft: false,
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'DIRTY',
      statusCheckRollup: [],
    },
    {
      number: 36,
      title: 'Revue libre',
      isDraft: false,
      reviewDecision: '',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    },
    {
      number: 37,
      title: 'Encore ouverte',
      isDraft: false,
      reviewDecision: '',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [],
    },
    {
      number: 8,
      title: 'Changements',
      isDraft: false,
      reviewDecision: 'CHANGES_REQUESTED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    },
    {
      number: 5,
      title: 'Checks rouges',
      isDraft: false,
      reviewDecision: '',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'FAILURE' }],
    },
    {
      number: 2,
      title: 'Brouillon sans avis',
      isDraft: true,
      reviewDecision: '',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [],
    },
  ]);
  const colored = raw.replaceAll('Ajouter', '\u001b[1;38mAjouter\u001b[m');
  const parsed = parseGhPulls(colored);
  assert.equal(parsed.error, false);
  assert.deepEqual(parsed.pulls, [
    { number: 12, title: 'Ajouter le bilan', ready: true },
    { number: 4, title: 'Relire', ready: false },
    { number: 36, title: 'Revue libre', ready: true },
    { number: 37, title: 'Encore ouverte', ready: false },
    { number: 8, title: 'Changements', ready: false },
    { number: 5, title: 'Checks rouges', ready: false },
  ]);
  assert.equal(JSON.stringify(parsed).includes('https://'), false);
  assert.equal(parsed.truncated, false);
  assert.equal(parseGhPulls('not json').error, true);
  assert.equal(parseGhPulls('not json').pulls.length, 0);
  assert.equal(parseGhPulls('not json').truncated, false);
  const fullPage = Array.from({ length: GITHUB_PR_LIMIT }, (_item, index) => ({
    number: index + 1,
    title: 'Ouverte',
    isDraft: false,
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [],
  }));
  const page = parseGhPulls(JSON.stringify(fullPage));
  assert.equal(page.truncated, true);
  assert.equal(page.pulls.length, GITHUB_PR_LIMIT);
});

test('the briefing speaks priorities, keeps handles, and walks the decision queue', async (t) => {
  const cards = {
    [QUESTION_ID]: questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']),
    [PLAN_ID]: planCard(PLAN_ID),
    [APPROVAL_ID]: approvalCard(APPROVAL_ID, 'beta.reviewer'),
  };
  const stack = await openStack(t, {
    github: async () => ({
      pulls: [
        { slug: 'alpha', number: 12, title: 'Ajouter le bilan', ready: true },
        { slug: 'beta', number: 4, title: 'Relire le journal', ready: false },
      ],
      unavailable: false,
    }),
  });
  for (const card of Object.values(cards)) stack.daemon.permissions.set(card.id, card);
  stack.daemon.missions.set('failmiss01', {
    id: 'failmiss01',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: DIRTY_TITLE,
    started_at: 1_700_000_000_000,
    ended_at: Date.now(),
    running: false,
  });
  stack.daemon.tasks.set('blocktask01', {
    id: 'blocktask01',
    title: 'Corriger le passage https://example.test/x',
    status: 'BLOCKED',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 30,
    updated_at: 31,
  });

  const first = await callOk(stack, 'activity_report', { scope: 'global', slug: 'beta' });
  const expected = [
    'Voici le bilan.',
    'Trois décisions attendent, une mission est en échec, une tâche est bloquée, une demande de fusion est prête, une demande attend une revue, deux travaux sont en cours, deux travaux sont en attente de démarrage.',
    'Point 1, urgent, projet Alpha. Une question attend une réponse : Faut-il livrer ?.',
    'Point 2, urgent, projet Alpha. Un chantier attend un go : Build the journal.',
    'Point 3, urgent, projet Beta. Une autorisation attend un choix : npm test.',
    'Point 4, urgent, projet Alpha. Une mission est en échec : Reprise.',
    'Point 5, urgent, projet Alpha. Une tâche est bloquée : Corriger le passage.',
    'Point 6, important, projet Alpha. Une demande de fusion est prête : Ajouter le bilan.',
    'Et cinq autres points.',
    'Trois décisions vous attendent ; dites « décision suivante ».',
  ].join(' ');
  assert.equal(first.spoken, expected);
  assert.equal(spokenLeak(first.spoken), false);
  assertNoSecret(first.spoken);
  assert.equal(first.spoken.includes('ephmission01'), false);
  assert.equal(first.spoken.includes('blocktask01'), false);
  assert.equal(first.spoken.includes('numéro'), false);
  assert.equal(first.items.length, 11);
  assert.deepEqual(first.items.map((item) => item.kind), [
    'question', 'series_plan', 'approval', 'mission_failed', 'task_blocked',
    'pr_ready', 'pr_review', 'mission_running', 'mission_running', 'task_pending', 'task_pending',
  ]);
  assert.deepEqual(first.items.map((item) => item.handle), [
    'point-1', 'point-2', 'point-3', 'point-4', 'point-5',
    'point-6', 'point-7', 'point-8', 'point-9', 'point-10', 'point-11',
  ]);
  assert.deepEqual(first.items.map((item) => item.priority), [
    'urgent', 'urgent', 'urgent', 'urgent', 'urgent',
    'important', 'important', 'info', 'info', 'info', 'info',
  ]);
  assert.equal(first.counts.totals.decisions, 3);
  assert.equal(first.counts.totals.failed, 1);
  assert.equal(first.counts.totals.blocked, 1);
  assert.equal(first.counts.totals.ready, 1);
  assert.equal(first.counts.totals.review, 1);
  assert.equal(first.counts.totals.active, 2);
  assert.equal(first.counts.totals.pending, 2);
  assert.equal(first.counts.totals.done, 0);
  assert.equal(first.counts.totals.points, 11);
  assert.equal(first.counts.projects.alpha.decisions, 2);
  assert.equal(first.counts.projects.alpha.pending, 2);
  assert.equal(first.counts.projects.alpha.active, 0);
  assert.equal(first.counts.projects.beta.decisions, 1);
  assert.equal(first.counts.projects.pilot.active, 2);
  assert.equal(first.counts.projects.pilot.pending, 0);
  for (const item of first.items) {
    assert.equal(Object.hasOwn(item, 'object_key'), false);
    assert.equal(item.workspace === null || item.workspace === 'desk', true);
    assert.equal(spokenLeak(`${item.title_spoken} ${item.why}`), false);
    assertNoSecret(JSON.stringify({
      title: item.title_spoken,
      why: item.why,
      labels: item.actions.map((action) => action.label_spoken),
    }));
    for (const action of item.actions) assertAction(action, cards);
  }
  const ready = first.items.find((item) => item.kind === 'pr_ready');
  assert.equal(ready.actions[0].tool, 'ask_main');
  assert.equal(ready.actions[0].arguments.project, 'alpha');
  assert.match(ready.actions[0].arguments.message, /numéro 12/);
  assert.equal(ready.actions[0].arguments.mission_id, undefined);
  const running = first.items.filter((item) => item.kind === 'mission_running');
  assert.deepEqual(running.map((item) => item.actions[0].arguments.mission_id).sort(), ['badagentmis01', 'ephmission01']);

  const again = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.deepEqual(again.items.map((item) => item.handle), first.items.map((item) => item.handle));

  const alpha = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.deepEqual(alpha.items.map((item) => item.handle), ['point-1', 'point-2', 'point-4', 'point-5', 'point-6', 'point-10', 'point-11']);
  assert.match(alpha.spoken, /Point 1, urgent, projet Alpha/);
  assert.match(alpha.spoken, /Point 4, urgent, projet Alpha/);
  assert.equal(alpha.spoken.includes('Point 3'), false);
  assert.equal(alpha.spoken.includes('projet Beta'), false);
  assert.equal(alpha.spoken.includes('le pilote'), false);
  assert.match(alpha.spoken, /Deux décisions vous attendent/);
  const desk = await callOk(stack, 'activity_report', { scope: 'workspace', slug: 'Desk' });
  assert.equal(desk.items.some((item) => item.handle === 'point-3'), true);
  assert.equal(desk.items.some((item) => item.project === null), false);
  assert.match(desk.spoken, /projet Beta/);
  assert.equal(desk.spoken.includes('le pilote'), false);

  const empty = await callOk(stack, 'activity_report', { scope: 'project', slug: 'nosuch' });
  assert.match(empty.spoken, /Rien à signaler sur la période/);
  assert.match(empty.spoken, /Aucune décision ne vous attend/);
  assert.equal(empty.spoken.includes(GITHUB_SENTENCE), false);
  assert.equal(empty.items.length, 0);

  const next = await callOk(stack, 'next_decision', {});
  assert.equal(next.handle, 'point-1');
  assert.equal(next.remaining, 3);
  assert.deepEqual(next.options.map((option) => option.key), ['un', 'deux', 'annuler', 'passer']);
  assert.equal(
    next.spoken,
    'Décision 1 sur 3, projet Alpha. Faut-il livrer ? Options : un, oui ; deux, non ; annuler, annuler ; passer, passer cette décision.',
  );
  assert.equal(spokenLeak(next.spoken), false);

  const leaked = await call(stack, 'decide', { handle: 'point-1', choice: 'un', comment: 'bearer leaked-token' });
  assert.equal(leaked.body.result.isError, true);
  assert.match(leaked.body.result.content[0].text, /comment is invalid/);
  const still = await callOk(stack, 'next_decision', {});
  assert.equal(still.handle, 'point-1');
  assert.equal(still.remaining, 3);

  const answered = await callOk(stack, 'decide', { handle: 'point-1', choice: 'un' });
  assert.equal(answered.spoken, 'C\'est répondu.');
  assert.equal(answered.next.handle, 'point-2');
  assert.equal(answered.next.remaining, 2);
  assert.match(answered.next.spoken, /^Décision 1 sur 2, projet Alpha\. Build the journal\. Options : lancer, lancer le chantier/);
  assert.equal(answered.spoken.includes('Décision'), false);

  const launched = await callOk(stack, 'decide', { handle: 'point-2', choice: 'lancer' });
  assert.equal(launched.spoken, 'Le chantier est lancé.');
  assert.equal(launched.next.handle, 'point-3');
  assert.equal(launched.next.remaining, 1);
  assert.match(launched.next.spoken, /^Décision 1 sur 1, projet Beta\. npm test\. Options : un, autoriser ; deux, refuser ; passer, passer cette décision/);

  const denied = await callOk(stack, 'decide', { handle: 'point-3', choice: 'deux', comment: 'trop risqué' });
  assert.equal(denied.spoken, 'C\'est refusé.');
  assert.equal(denied.next.spoken, 'Plus aucune décision.');
  assert.equal(denied.next.handle, null);
  assert.equal(denied.next.remaining, 0);
  assert.deepEqual(denied.next.options, []);

  const after = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(after.items.some((item) => item.handle === 'point-1'), false);
  assert.equal(after.items.some((item) => item.handle === 'point-4'), true);
  assert.equal(after.counts.totals.decisions, 0);

  const extra = questionCard(EXTRA_ID, 'alpha.coder', 'Un autre choix ?', ['continuer', 'attendre']);
  stack.daemon.permissions.set(extra.id, extra);
  const grown = await callOk(stack, 'activity_report', { scope: 'global' });
  const added = grown.items.find((item) => item.title_spoken === 'Un autre choix ?');
  assert.equal(added.handle, 'point-12');
  assert.equal(grown.items.find((item) => item.kind === 'mission_failed').handle, 'point-4');

  const follow = await callOk(stack, 'next_decision', { scope: 'project', slug: 'alpha' });
  assert.equal(follow.handle, 'point-12');
  assert.equal(follow.remaining, 1);
  const cancelled = await callOk(stack, 'decide', { handle: 'point-12', choice: 'annuler', scope: 'project', slug: 'alpha' });
  assert.equal(cancelled.spoken, 'C\'est annulé.');
  assert.equal(cancelled.next.spoken, 'Plus aucune décision.');

  const relanced = await callOk(stack, 'decide', { handle: 'point-5', choice: 'relancer' });
  assert.equal(relanced.spoken, 'La tâche est relancée.');
  assert.equal(stack.daemon.tasks.get('blocktask01').status, 'PENDING');
  const hidden = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(hidden.items.some((item) => item.handle === 'point-5'), false);

  const missing = await call(stack, 'decide', { handle: 'point-99', choice: 'un' });
  assert.equal(missing.body.result.isError, true);
  assert.match(missing.body.result.content[0].text, /unknown handle/);
  const badChoice = await call(stack, 'decide', { handle: 'point-4', choice: 'annuler' });
  assert.equal(badChoice.body.result.isError, true);
  assert.match(badChoice.body.result.content[0].text, /unknown choice/);
  const upper = await call(stack, 'decide', { handle: 'point-4', choice: 'Lancer' });
  assert.equal(upper.body.error.code, -32602);

  const resolves = stack.daemon.requests.filter((row) => row.method === 'POST' && row.path.endsWith('/resolve'));
  assert.deepEqual(resolves.map((row) => JSON.parse(row.bodyText)), [
    { behavior: 'allow', updatedInput: { answers: { 'Faut-il livrer ?': 'oui' } } },
    { behavior: 'allow', updatedInput: { plan: { mode: 'kanban-full', roles: {} } } },
    { behavior: 'deny', message: 'trop risqué' },
    { behavior: 'deny', message: FORM_CANCELLED },
  ]);
  const journal = stack.host.ctx.sql.prepare(
    'SELECT id, type, status, decided_by, relayed_by FROM host_decisions ORDER BY created_at ASC, id ASC',
  ).all().map((row) => ({ ...row }));
  assert.deepEqual(journal, [
    { id: QUESTION_ID, type: 'question', status: 'answered', decided_by: FAKE_ACCOUNT_ID, relayed_by: 'static:hermes' },
    { id: PLAN_ID, type: 'series_plan', status: 'answered', decided_by: FAKE_ACCOUNT_ID, relayed_by: 'static:hermes' },
    { id: APPROVAL_ID, type: 'approval', status: 'deny', decided_by: FAKE_ACCOUNT_ID, relayed_by: 'static:hermes' },
    { id: EXTRA_ID, type: 'question', status: 'cancelled', decided_by: FAKE_ACCOUNT_ID, relayed_by: 'static:hermes' },
  ]);
  const missions = stack.host.ctx.sql.prepare('SELECT COUNT(*) AS n FROM host_missions').get();
  assert.equal(missions.n, 0);
  const trace = JSON.stringify({ logs: stack.logs, journal: stack.journal });
  assert.equal(trace.includes(CARD_LEAK), false);
  assert.equal(trace.includes(FAKE_ACCOUNT_EMAIL), false);
  assert.equal(trace.includes('/secret'), false);
  assert.equal(trace.includes('FULL PROMPT'), false);
  assert.equal(trace.includes('SECRET SPEECH'), false);
  assert.equal(trace.includes(stack.token), false);
  assert.equal(trace.includes(stack.bearer), false);
});

test('a hex project name is not spoken', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.projects.set('cafe123', {
    slug: 'cafe123',
    name: 'abcdef1234567',
    workspace: 'desk',
    cwd: '/secret/cafe123',
    status: 'active',
  });
  stack.daemon.tasks.set('cafetask1', {
    id: 'cafetask1',
    title: 'Suivre le fil',
    status: 'BLOCKED',
    agent_name: 'alpha.coder',
    project: 'cafe123',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.match(report.spoken, /Point 1, urgent, projet ce projet\. Une tâche est bloquée : Suivre le fil\./);
  assert.equal(report.spoken.includes('cafe123'), false);
  assert.equal(report.spoken.includes('abcdef1234567'), false);
  assert.equal(spokenLeak(report.spoken), false);
  assert.equal(report.items[0].project, 'cafe123');
});

test('github staying silent still returns the briefing', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({
      pulls: [{ slug: 'alpha', number: 3, title: 'Garder le fil', ready: false }],
      unavailable: true,
    }),
  });
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(report.spoken.includes(GITHUB_SENTENCE), true);
  assert.equal(report.items.some((item) => item.kind === 'pr_review' && item.title_spoken === 'Garder le fil'), true);
  assert.equal(report.items.some((item) => item.kind === 'mission_running'), true);
  assert.equal(spokenLeak(report.spoken), false);
  const required = await call(stack, 'activity_report', { scope: 'workspace' });
  assert.equal(required.body.result.isError, true);
  assert.match(required.body.result.content[0].text, /slug is required/);
  const badSince = await call(stack, 'activity_report', { scope: 'global', since: '0h' });
  assert.equal(badSince.body.result.isError, true);
  assert.match(badSince.body.result.content[0].text, /since is invalid/);
  const badSlug = await call(stack, 'activity_report', { scope: 'project', slug: 'NoSuch' });
  assert.equal(badSlug.body.result.isError, true);
  assert.match(badSlug.body.result.content[0].text, /slug is invalid/);
});

test('an unreadable project list stays an omission and the briefing continues', async (t) => {
  const modes = [
    { name: '500', fail: { status: 500, method: 'GET', path: '/api/projects' } },
    { name: 'drop', fail: { drop: true, method: 'GET', path: '/api/projects' } },
    { name: 'body', fail: { status: 200, method: 'GET', path: '/api/projects', body: { error: 'nope' } } },
  ];
  const scopes = [
    { name: 'global', args: { scope: 'global' } },
    { name: 'project', args: { scope: 'project', slug: 'alpha' } },
  ];
  for (const mode of modes) {
    for (const scope of scopes) {
      const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
      stack.daemon.tasks.set('projread1', pendingTask('projread1', 'Tâche malgré les projets'));
      stack.daemon.failNext(mode.fail);
      const report = await callOk(stack, 'activity_report', scope.args);
      const label = `${mode.name} ${scope.name}`;
      assert.equal(report.spoken.includes(PROJECT_UNREAD), true, label);
      assert.equal(report.omissions.some((row) => row.source === 'projects' && row.spoken === PROJECT_UNREAD), true, label);
      assert.equal(report.items.some((item) => item.title_spoken === 'Tâche malgré les projets'), true, label);
      assert.equal(spokenLeak(report.spoken), false, label);
      assert.equal(JSON.stringify(stack.logs).includes('report project list is unreadable'), true, label);
    }
  }
});

test('a free-text question and a multi-question form stay speakable', async (t) => {
  const free = questionCard(FREE_ID, 'alpha.coder', 'Quelle suite ?', []);
  const multi = questionCard(MULTI_ID, 'alpha.coder', 'Quelles parties ?', ['api', 'ui']);
  multi.input.questions.push({
    question: 'Quel public ?',
    options: [{ label: 'interne' }, { label: 'public' }],
  });
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.permissions.set(free.id, free);
  stack.daemon.permissions.set(multi.id, multi);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const freeItem = report.items.find((item) => item.title_spoken === 'Quelle suite ?');
  const multiItem = report.items.find((item) => item.title_spoken === 'Quelles parties ?');
  assert.deepEqual(freeItem.actions.map((action) => action.label_spoken), ['annuler']);
  assert.equal(freeItem.actions[0].arguments.cancel, true);
  assert.deepEqual(multiItem.actions.map((action) => action.arguments.cancel), [true]);
  const next = await callOk(stack, 'next_decision', { scope: 'project', slug: 'alpha' });
  assert.equal(next.handle, freeItem.handle);
  assert.deepEqual(next.options.map((option) => option.key), ['texte', 'annuler', 'passer']);
  assert.match(next.spoken, /Quelle suite \?/);
  const missing = await call(stack, 'decide', { handle: freeItem.handle, choice: 'texte' });
  assert.equal(missing.body.result.isError, true);
  assert.match(missing.body.result.content[0].text, /a comment is required/);
  assert.equal((await callOk(stack, 'next_decision', { scope: 'project', slug: 'alpha' })).handle, freeItem.handle);
  const said = await callOk(stack, 'decide', {
    handle: freeItem.handle,
    choice: 'texte',
    comment: 'on livre demain',
  });
  assert.equal(said.spoken, 'C\'est répondu.');
  assert.equal(said.next.handle, multiItem.handle);
  assert.match(said.next.spoken, /Ce formulaire a deux questions, il se remplit dans l'application\. Quelles parties \?/);
  assert.deepEqual(said.next.options.map((option) => option.key), ['annuler', 'passer']);
  const beforeSkip = stack.daemon.requests.filter((row) => row.path.endsWith('/resolve')).length;
  const passed = await callOk(stack, 'decide', { handle: multiItem.handle, choice: 'passer' });
  assert.equal(passed.spoken, 'C\'est passé.');
  assert.equal(passed.next.handle, multiItem.handle);
  assert.match(passed.next.spoken, /Ce formulaire a deux questions/);
  assert.equal(stack.daemon.requests.filter((row) => row.path.endsWith('/resolve')).length, beforeSkip);
  const stillThere = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(stillThere.items.some((item) => item.handle === multiItem.handle), true);
  const again = await callOk(stack, 'next_decision', { scope: 'project', slug: 'alpha' });
  assert.equal(again.handle, multiItem.handle);
  const closed = await callOk(stack, 'decide', { handle: multiItem.handle, choice: 'annuler' });
  assert.equal(closed.spoken, 'C\'est annulé.');
  assert.equal(closed.next.spoken, 'Plus aucune décision.');
  const skipped = stack.host.ctx.sql.prepare('SELECT COUNT(*) AS n FROM host_decisions').get();
  assert.equal(Number(skipped.n), 2);
  const answer = stack.daemon.requests.find((row) => row.path === `/api/permissions/${FREE_ID}/resolve`);
  assert.deepEqual(JSON.parse(answer.bodyText), {
    behavior: 'allow',
    updatedInput: { answers: { 'Quelle suite ?': 'on livre demain' } },
  });
});

test('handles expire with the briefing session and the number can be reused', async (t) => {
  let clock = Date.now();
  const stack = await openStack(t, {
    now: () => clock,
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.permissions.set(QUESTION_ID, questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']));
  stack.daemon.permissions.set(APPROVAL_ID, approvalCard(APPROVAL_ID, 'beta.reviewer'));
  const first = await callOk(stack, 'next_decision', {});
  assert.equal(first.handle, 'point-1');
  const second = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(second.items[1].handle, 'point-2');
  assert.equal(second.items[1].kind, 'approval');
  await callOk(stack, 'decide', { handle: 'point-1', choice: 'un' });
  clock += REPORT_TTL_MS + 1000;
  const reused = await callOk(stack, 'next_decision', {});
  assert.equal(reused.handle, 'point-1');
  assert.match(reused.spoken, /projet Beta/);
  assert.equal(reused.spoken.includes('Faut-il livrer'), false);
});

test('passer moves a decision to the end and does not resolve it', async (t) => {
  const first = questionCard(QUESTION_ID, 'alpha.coder', 'On livre ?', ['oui', 'non']);
  const second = questionCard(PLAN_ID, 'alpha.coder', 'On documente ?', ['oui', 'non']);
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.permissions.set(first.id, first);
  stack.daemon.permissions.set(second.id, second);
  const head = await callOk(stack, 'next_decision', { scope: 'project', slug: 'alpha' });
  assert.equal(head.handle, 'point-1');
  assert.match(head.spoken, /On livre \?/);
  const skipped = await callOk(stack, 'decide', { handle: 'point-1', choice: 'passer', scope: 'project', slug: 'alpha' });
  assert.equal(skipped.spoken, 'C\'est passé.');
  assert.equal(skipped.next.handle, 'point-2');
  assert.match(skipped.next.spoken, /On documente \?/);
  assert.equal(stack.daemon.requests.some((row) => row.path.endsWith('/resolve')), false);
  const journal = stack.host.ctx.sql.prepare('SELECT COUNT(*) AS n FROM host_decisions').get();
  assert.equal(Number(journal.n), 0);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(report.items.some((item) => item.handle === 'point-1'), true);
  assert.equal(report.counts.totals.decisions, 2);
  const followed = await callOk(stack, 'decide', { handle: 'point-2', choice: 'passer', scope: 'project', slug: 'alpha' });
  assert.equal(followed.next.handle, 'point-1');
  assert.match(followed.next.spoken, /On livre \?/);
  assert.equal(stack.daemon.requests.some((row) => row.path.endsWith('/resolve')), false);
});

test('an unreadable approval offers only refuse and skip', async (t) => {
  const card = approvalCard(APPROVAL_ID, 'beta.reviewer');
  card.tool_name = '_main';
  card.input.command = '/secret/only';
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.permissions.set(card.id, card);
  const next = await callOk(stack, 'next_decision', {});
  assert.match(next.spoken, new RegExp(UNREADABLE_COMMAND));
  assert.equal(next.spoken.includes('/secret'), false);
  assert.equal(next.spoken.includes('_main'), false);
  assert.deepEqual(next.options.map((option) => option.key), ['deux', 'passer']);
  assert.equal(spokenLeak(next.spoken), false);
  const refused = await call(stack, 'decide', { handle: next.handle, choice: 'un' });
  assert.equal(refused.body.result.isError, true);
  assert.match(refused.body.result.content[0].text, /unknown choice/);
});

test('a shortened approval is not offered as allow', async (t) => {
  const target = join(tmpdir(), 'report-rm-target');
  const wholeId = '44444444-4444-4444-8444-444444444444';
  const pathId = '55555555-5555-4555-8555-555555555555';
  const branchId = '66666666-6666-4666-8666-666666666666';
  const bareId = '77777777-7777-4777-8777-777777777777';
  const whole = approvalCard(wholeId, 'beta.reviewer');
  const pathCard = approvalCard(pathId, 'beta.reviewer');
  pathCard.input.command = `rm -rf ${target}`;
  const branchCard = approvalCard(branchId, 'beta.reviewer');
  branchCard.input.command = 'git push origin feat/x --force';
  const bare = approvalCard(bareId, 'beta.reviewer');
  bare.tool_name = 'Bash';
  bare.input.command = null;
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  for (const card of [whole, pathCard, branchCard, bare]) stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  const allows = (item) => item.actions.some((action) => action.arguments?.behavior === 'allow');
  const wholeItem = report.items.find((item) => item.title_spoken === 'npm test');
  const abbreviated = report.items.filter((item) => item.title_spoken.includes(ABBREVIATED_COMMAND));
  assert.equal(allows(wholeItem), true);
  assert.equal(abbreviated.length, 2);
  assert.equal(abbreviated.every((item) => !allows(item) && item.actions.some((action) => action.arguments?.behavior === 'deny')), true);
  assert.equal(report.spoken.includes(target), false);
  assert.equal(report.spoken.includes('feat/'), false);
  assert.equal(report.spoken.includes('rm -rf'), true);
  assert.match(report.spoken, /Outil Bash, commande non lisible à la voix/);
  assert.equal(spokenLeak(report.spoken), false);

  const first = await callOk(stack, 'next_decision', {});
  assert.match(first.spoken, /npm test/);
  assert.equal(first.options.some((option) => option.key === 'un'), true);
  const afterWhole = await callOk(stack, 'decide', { handle: first.handle, choice: 'passer' });
  assert.match(afterWhole.next.spoken, new RegExp(ABBREVIATED_COMMAND));
  assert.match(afterWhole.next.spoken, /rm -rf/);
  assert.equal(afterWhole.next.spoken.includes(target), false);
  assert.equal(afterWhole.next.options.some((option) => option.key === 'un'), false);
  assert.deepEqual(afterWhole.next.options.map((option) => option.key), ['deux', 'passer']);
  const afterPath = await callOk(stack, 'decide', { handle: afterWhole.next.handle, choice: 'passer' });
  assert.match(afterPath.next.spoken, /git push origin --force/);
  assert.equal(afterPath.next.spoken.includes('feat/'), false);
  assert.equal(afterPath.next.options.some((option) => option.key === 'un'), false);
  const afterBranch = await callOk(stack, 'decide', { handle: afterPath.next.handle, choice: 'passer' });
  assert.match(afterBranch.next.spoken, /Outil Bash, commande non lisible à la voix/);
  assert.equal(afterBranch.next.spoken.includes('un, autoriser'), false);
  assert.deepEqual(afterBranch.next.options.map((option) => option.key), ['deux', 'passer']);
  assert.equal(spokenLeak(afterBranch.next.spoken), false);
});

test('an approval whose command is a relative path does not offer allow', async (t) => {
  const home = approvalCard('88888888-8888-4888-8888-888888888888', 'beta.reviewer');
  home.input.command = 'cat ~/.ssh/id_rsa';
  home.created_at = 1;
  const dot = approvalCard('99999999-9999-4999-8999-999999999999', 'beta.reviewer');
  dot.input.command = 'cat ./secret/file';
  dot.created_at = 2;
  const parent = approvalCard('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', 'beta.reviewer');
  parent.input.command = 'cat ../secret/file';
  parent.created_at = 3;
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  for (const card of [home, dot, parent]) stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  const approvals = report.items.filter((item) => item.kind === 'approval');
  const allows = (item) => item.actions.some((action) => action.arguments?.behavior === 'allow');
  assert.equal(approvals.length, 3);
  assert.equal(approvals.every((item) => !allows(item)), true);
  assert.equal(approvals.every((item) => item.actions.some((action) => action.arguments?.behavior === 'deny')), true);
  assert.equal(report.spoken.includes('~/.ssh'), false);
  assert.equal(report.spoken.includes('./secret'), false);
  assert.equal(report.spoken.includes('../secret'), false);
  assert.equal(report.spoken.includes('cat'), true);
  assert.equal(spokenLeak(report.spoken), false);
  const next = await callOk(stack, 'next_decision', {});
  assert.equal(next.options.some((option) => option.key === 'un'), false);
  assert.deepEqual(next.options.map((option) => option.key), ['deux', 'passer']);
  const refused = await call(stack, 'decide', { handle: next.handle, choice: 'un' });
  assert.equal(refused.body.result.isError, true);
  assert.match(refused.body.result.content[0].text, /unknown choice/);
});

test('next_decision and decide do not call GitHub', async (t) => {
  let calls = 0;
  const stack = await openStack(t, {
    github: async () => {
      calls += 1;
      return { pulls: [{ slug: 'alpha', number: 8, title: 'Garder le fil', ready: true }], unavailable: false };
    },
  });
  stack.daemon.permissions.set(APPROVAL_ID, approvalCard(APPROVAL_ID, 'beta.reviewer'));
  const before = await callOk(stack, 'next_decision', {});
  assert.equal(calls, 0);
  await callOk(stack, 'decide', { handle: before.handle, choice: 'deux' });
  assert.equal(calls, 0);
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(calls, 1);
  assert.equal(report.items.some((item) => item.kind === 'pr_ready'), true);
  await callOk(stack, 'next_decision', {});
  assert.equal(calls, 1);
});

test('decide keeps the period of the briefing that issued the point', async (t) => {
  const clock = Date.parse('2026-12-07T12:00:00.000Z');
  const stack = await openStack(t, {
    now: () => clock,
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.missions.set('oldfail01', {
    id: 'oldfail01',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Ancien échec',
    started_at: clock - 3 * 24 * 60 * 60 * 1000,
    ended_at: clock - 3 * 24 * 60 * 60 * 1000,
    running: false,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'global', since: '7d' });
  const item = report.items.find((row) => row.title_spoken === 'Ancien échec');
  assert.ok(item);
  assert.equal(item.actions[0].tool, 'ask_main');
  const decided = await callOk(stack, 'decide', { handle: item.handle, choice: 'lancer' });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
});

test('a scoped briefing keeps its own points past higher-ranked work elsewhere', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.projects.set('gamma', {
    slug: 'gamma',
    name: 'Gamma',
    workspace: 'aile',
    cwd: '/secret/gamma',
    status: 'active',
  });
  for (let index = 1; index <= ITEM_CAP + 1; index += 1) {
    const id = `c1000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
    const card = index <= 20
      ? questionCard(id, 'gamma.coder', `Sujet ${index}`, ['oui'])
      : planCard(id);
    card.agent = 'gamma.coder';
    stack.daemon.permissions.set(card.id, card);
  }
  stack.daemon.missions.set('ownfail01', {
    id: 'ownfail01',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Travail propre',
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  const wide = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(wide.items.length, ITEM_CAP);
  assert.equal(wide.items.every((item) => item.project === 'gamma'), true);
  assert.equal(wide.items.some((item) => item.title_spoken === 'Travail propre'), false);
  assert.equal(wide.spoken.includes(BRIEFING_CUT), true);
  assert.equal(wide.omissions.some((row) => row.source === 'briefing' && row.kind === 'items' && row.dropped > 0), true);
  const own = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(own.items.some((item) => item.title_spoken === 'Travail propre'), true);
  assert.equal(own.spoken.includes(BRIEFING_CUT), false);
  const desk = await callOk(stack, 'activity_report', { scope: 'workspace', slug: 'desk' });
  assert.equal(desk.items.some((item) => item.title_spoken === 'Travail propre'), true);
  assert.equal(desk.items.some((item) => item.project === 'gamma'), false);
  assert.equal(desk.spoken.includes(BRIEFING_CUT), false);
});

test('a scoped briefing keeps its question past twenty older questions from other scopes', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  for (let index = 1; index <= 20; index += 1) {
    const id = `d1000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
    const card = questionCard(id, 'beta.coder', `Ailleurs ${index}`, ['oui', 'non']);
    card.created_at = index;
    stack.daemon.permissions.set(card.id, card);
  }
  const own = questionCard('d2000000-0000-4000-8000-000000000021', 'alpha.coder', 'Question du projet', ['oui', 'non']);
  own.created_at = 10_000;
  stack.daemon.permissions.set(own.id, own);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(report.items.some((item) => item.kind === 'question' && item.title_spoken === 'Question du projet'), true);
  assert.equal(report.spoken.includes('Question du projet'), true);
  assert.equal(report.items.some((item) => item.project === 'beta'), false);
  assert.equal(report.items.some((item) => String(item.title_spoken).startsWith('Ailleurs')), false);
});

test('decide without scope resolves a project marker when other scopes fill the ceiling', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  for (let index = 1; index <= 20; index += 1) {
    const id = `e1000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
    const card = questionCard(id, 'beta.coder', `Ailleurs ${index}`, ['oui', 'non']);
    card.created_at = index;
    stack.daemon.permissions.set(card.id, card);
  }
  const ownId = 'e2000000-0000-4000-8000-000000000021';
  const own = questionCard(ownId, 'alpha.coder', 'Question du projet', ['oui', 'non']);
  own.created_at = 10_000;
  stack.daemon.permissions.set(own.id, own);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Question du projet');
  assert.ok(item);
  const decided = await callOk(stack, 'decide', { handle: item.handle, choice: 'un' });
  assert.equal(decided.spoken, 'C\'est répondu.');
  assert.equal(decided.next.spoken, 'Plus aucune décision.');
  const row = stack.host.ctx.sql.prepare('SELECT type, status FROM host_decisions WHERE id = ?').get(ownId);
  assert.equal(row.type, 'question');
  assert.equal(row.status, 'answered');
  const marker = stack.host.ctx.sql.prepare('SELECT scope, slug FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(marker.scope, 'project');
  assert.equal(marker.slug, 'alpha');
});

test('a scoped briefing keeps each source past a hundred older rows of another scope', async (t) => {
  const pulls = [];
  for (let index = 1; index <= 101; index += 1) {
    pulls.push({ slug: 'gamma', number: index, title: `Demande ailleurs ${index}`, ready: true });
  }
  pulls.push({ slug: 'alpha', number: 250, title: 'Demande du projet', ready: true });
  const stack = await openStack(t, {
    github: async () => ({ pulls, unavailable: false }),
  });
  stack.daemon.projects.set('gamma', {
    slug: 'gamma',
    name: 'Gamma',
    workspace: 'aile',
    cwd: '/tmp/gamma',
    status: 'active',
  });
  const now = Date.now();
  for (let index = 1; index <= 101; index += 1) {
    const cardId = `f1000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
    const card = questionCard(cardId, 'gamma.coder', `Ailleurs ${index}`, ['oui', 'non']);
    card.created_at = index;
    stack.daemon.permissions.set(card.id, card);
    stack.daemon.missions.set(`gmiss${String(index).padStart(3, '0')}`, {
      id: `gmiss${String(index).padStart(3, '0')}`,
      agent_name: 'gamma.coder',
      status: 'failed',
      title: `Mission ailleurs ${index}`,
      started_at: now,
      ended_at: now,
      running: false,
    });
    stack.daemon.tasks.set(`gblock${String(index).padStart(3, '0')}`, {
      id: `gblock${String(index).padStart(3, '0')}`,
      title: `Tâche ailleurs ${index}`,
      status: 'BLOCKED',
      agent_name: 'gamma.coder',
      project: 'gamma',
      type: 'code',
      priority: 1,
      deps: '[]',
      created_at: index,
      updated_at: index,
    });
  }
  const ownCard = questionCard('f2000000-0000-4000-8000-000000000066', 'alpha.coder', 'Question du projet', ['oui', 'non']);
  ownCard.created_at = 1_000_000;
  stack.daemon.permissions.set(ownCard.id, ownCard);
  stack.daemon.missions.set('ownmiss01', {
    id: 'ownmiss01',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Mission du projet',
    started_at: now,
    ended_at: now,
    running: false,
  });
  stack.daemon.tasks.set('ownblock1', {
    id: 'ownblock1',
    title: 'Tâche du projet',
    status: 'BLOCKED',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1_000_000,
    updated_at: 1_000_000,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const wanted = ['Question du projet', 'Mission du projet', 'Tâche du projet', 'Demande du projet'];
  for (const title of wanted) {
    assert.equal(report.items.some((item) => item.title_spoken === title), true, title);
    assert.equal(report.spoken.includes(title), true, title);
  }
  assert.equal(report.items.some((item) => item.project === 'gamma'), false);
  assert.equal(report.spoken.includes('ailleurs'), false);
  assert.equal(report.spoken.includes(BRIEFING_CUT), false);
  assert.equal(spokenLeak(report.spoken), false);
  const desk = await callOk(stack, 'activity_report', { scope: 'workspace', slug: 'desk' });
  for (const title of wanted) {
    assert.equal(desk.items.some((item) => item.title_spoken === title), true, title);
  }
  assert.equal(desk.items.some((item) => item.project === 'gamma'), false);
  const byTitle = (title) => report.items.find((item) => item.title_spoken === title);
  const passed = await callOk(stack, 'decide', {
    handle: byTitle('Question du projet').handle,
    choice: 'passer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(passed.spoken, 'C\'est passé.');
  const launched = await callOk(stack, 'decide', {
    handle: byTitle('Mission du projet').handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(launched.spoken, 'Le pilote est lancé.');
  const merged = await callOk(stack, 'decide', {
    handle: byTitle('Demande du projet').handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(merged.spoken, 'Le pilote est lancé.');
  const relanced = await callOk(stack, 'decide', {
    handle: byTitle('Tâche du projet').handle,
    choice: 'relancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(relanced.spoken, 'La tâche est relancée.');
});

test('a full mission page is said aloud and the kept point still resolves', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  const now = Date.now();
  stack.daemon.missions.set('aafinal', {
    id: 'aafinal',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Page gardée',
    started_at: now,
    ended_at: now,
    running: false,
  });
  for (let index = 1; index <= 99; index += 1) {
    const id = `afail${String(index).padStart(3, '0')}`;
    stack.daemon.missions.set(id, {
      id,
      agent_name: 'alpha.coder',
      status: 'failed',
      title: 'Page voisine',
      started_at: now,
      ended_at: now,
      running: false,
    });
  }
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(report.spoken.includes(MISSION_UNREAD.failed), true);
  assert.equal(report.spoken.includes(BRIEFING_CUT), true);
  assert.equal(report.omissions.some((row) => row.source === 'missions' && row.status === 'failed' && row.project === 'alpha'), true);
  assert.equal(report.omissions.some((row) => row.source === 'briefing' && row.kind === 'mission_failed' && row.dropped === 92), true);
  const kept = report.items.find((item) => item.title_spoken === 'Page gardée');
  assert.ok(kept);
  const decided = await callOk(stack, 'decide', {
    handle: kept.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
});

test('a full pull-request page is said aloud for the project in scope', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({
      pulls: [{ slug: 'alpha', number: 3, title: 'Petite demande', ready: true }],
      unavailable: false,
      truncated: [{ slug: 'alpha' }, { slug: 'beta' }],
    }),
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(report.spoken.includes(PULL_UNREAD), true);
  assert.equal(report.items.some((item) => item.title_spoken === 'Petite demande'), true);
  assert.equal(report.omissions.some((row) => row.source === 'pulls' && row.slug === 'alpha'), true);
  assert.equal(report.omissions.some((row) => row.slug === 'beta'), false);
  assert.equal(spokenLeak(report.spoken), false);
});

test('a failed card read stays an omission and the briefing continues', async (t) => {
  const modes = [
    { name: '500', prepare: (daemon) => daemon.failNext({ status: 500, method: 'GET', path: '/api/permissions' }) },
    { name: 'drop', prepare: (daemon) => daemon.failNext({ drop: true, method: 'GET', path: '/api/permissions' }) },
    { name: 'body', prepare: (daemon) => daemon.setPermissionsRaw('not-json') },
  ];
  for (const mode of modes) {
    const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
    const card = questionCard(QUESTION_ID, 'alpha.coder', 'Question absente', ['oui', 'non']);
    stack.daemon.permissions.set(card.id, card);
    stack.daemon.tasks.set('cardbeside1', pendingTask('cardbeside1', 'Tâche à côté des cartes'));
    mode.prepare(stack.daemon);
    const report = await callOk(stack, 'activity_report', { scope: 'global' });
    assert.equal(report.spoken.includes(CARD_UNREAD), true, mode.name);
    assert.equal(report.omissions.some((row) => row.source === 'cards' && row.spoken === CARD_UNREAD), true, mode.name);
    assert.equal(report.items.some((item) => item.kind === 'question'), false, mode.name);
    assert.equal(report.items.some((item) => item.kind === 'approval'), false, mode.name);
    assert.equal(report.items.some((item) => item.title_spoken === 'Tâche à côté des cartes'), true, mode.name);
    assert.equal(spokenLeak(report.spoken), false, mode.name);
    assert.equal(JSON.stringify(stack.logs).includes('report card list is unreadable'), true, mode.name);
  }
});

test('an unreadable card list is said aloud and the rest of the briefing remains', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.tasks.set('stillopen2', {
    id: 'stillopen2',
    title: 'Toujours lisible',
    status: 'PENDING',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  });
  stack.daemon.setPermissionsRaw('x'.repeat(RESPONSE_MAX_BYTES + 1));
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(report.spoken.includes(CARD_UNREAD), true);
  assert.equal(report.omissions.some((row) => row.source === 'cards' && row.spoken === CARD_UNREAD), true);
  assert.equal(report.items.some((item) => item.kind === 'question'), false);
  assert.equal(report.items.some((item) => item.title_spoken === 'Toujours lisible'), true);
  assert.equal(spokenLeak(report.spoken), false);
  assert.equal(JSON.stringify(stack.logs).includes('report card list is too large'), true);
});

test('a recognized secret is masked before it is spoken or listed', async (t) => {
  const cases = secretCases();
  for (const entry of cases) {
    const read = speakCommand(`npm test ${entry.secret}`);
    assert.equal(read.partial, true, entry.name);
    assert.equal(read.text, 'npm test', entry.name);
    assert.equal(read.text.includes(entry.needle), false, entry.name);
    const title = speakable(`Livrer ${entry.secret} maintenant`);
    assert.equal(title, 'Livrer maintenant', entry.name);
    assert.equal(title.includes(entry.needle), false, entry.name);
  }
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  const made = [];
  for (let offset = 0; offset < cases.length; offset += 8) {
    const chunk = cases.slice(offset, offset + 8);
    for (const id of made) {
      stack.daemon.permissions.delete(id);
      stack.daemon.missions.delete(id);
      stack.daemon.tasks.delete(id);
    }
    made.length = 0;
    chunk.forEach((entry, index) => {
      const n = offset + index + 1;
      const cardId = `e1000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
      const card = approvalCard(cardId, 'beta.reviewer');
      card.input.command = `npm test ${entry.secret}`;
      card.created_at = n;
      stack.daemon.permissions.set(cardId, card);
      made.push(cardId);
      const id = `leakmiss${n}`;
      stack.daemon.missions.set(id, {
        id,
        agent_name: 'beta.coder',
        status: 'failed',
        title: `Livrer ${entry.secret} maintenant`,
        started_at: Date.now(),
        ended_at: Date.now(),
        running: false,
      });
      made.push(id);
    });
    const report = await callOk(stack, 'activity_report', { scope: 'global' });
    const rendered = `${report.spoken}\n${JSON.stringify(report.items)}`;
    for (const entry of chunk) {
      assert.equal(rendered.includes(entry.needle), false, entry.name);
      assert.equal(rendered.includes(entry.secret), false, entry.name);
    }
    assert.equal(spokenLeak(report.spoken), false);
    const approvals = report.items.filter((item) => item.kind === 'approval');
    assert.equal(approvals.length, chunk.length);
    for (const item of approvals) {
      assert.equal(item.actions.some((action) => action.arguments?.behavior === 'allow'), false);
      assert.equal(item.actions.some((action) => action.arguments?.behavior === 'deny'), true);
    }
    const titled = report.items.filter((item) => item.title_spoken === 'Livrer maintenant');
    assert.equal(titled.length, chunk.length);
    let step = await callOk(stack, 'next_decision', {});
    for (let index = 0; index < chunk.length; index += 1) {
      const shown = `${step.spoken}\n${JSON.stringify(step.options)}`;
      for (const entry of chunk) {
        assert.equal(shown.includes(entry.needle), false, entry.name);
        assert.equal(shown.includes(entry.secret), false, entry.name);
      }
      assert.deepEqual(step.options.map((option) => option.key), ['deux', 'passer']);
      const decided = await callOk(stack, 'decide', { handle: step.handle, choice: 'deux' });
      const decidedText = JSON.stringify(decided);
      for (const entry of chunk) {
        assert.equal(decidedText.includes(entry.needle), false, entry.name);
        assert.equal(decidedText.includes(entry.secret), false, entry.name);
      }
      step = decided.next;
    }
    assert.equal(step.options.length, 0);
  }
});

test('an assignment or a flag value stays out of spoken text and titles', async (t) => {
  const marker = (name) => `Q${name}Zz_71-kL.9`;
  const opaque = 'QbrZz_71-kL2m.Xy8';
  const phrase = ['AlphaZz', 'BetaWord'];
  const quoted = ['GammaZz', 'DeltaWord'];
  /** @type {{ name: string, command: string, needles: string[], keep: string }[]} */
  const cases = [
    {
      name: 'authorization bearer',
      command: `curl -H "Authorization: Bearer ${opaque}" example.org`,
      needles: [opaque],
      keep: 'example.org',
    },
    {
      name: 'authorization bearer beside words',
      command: `note Authorization: Bearer ${opaque} fin`,
      needles: [opaque],
      keep: 'fin',
    },
    {
      name: 'authorization basic',
      command: `printf Authorization: Basic ${marker('basic')}`,
      needles: [marker('basic')],
      keep: 'printf',
    },
    {
      name: 'header single quote',
      command: `curl --header 'Authorization: Basic ${marker('hdr')}' example.org`,
      needles: [marker('hdr')],
      keep: 'example.org',
    },
    {
      name: 'db password',
      command: `DB_PASSWORD=${marker('db')} npm run migrate`,
      needles: [marker('db')],
      keep: 'migrate',
    },
    {
      name: 'github token',
      command: `export GITHUB_TOKEN=${marker('gh')} && npm publish`,
      needles: [marker('gh')],
      keep: 'publish',
    },
    {
      name: 'pg password',
      command: `PGPASSWORD=${marker('pg')} psql -c select`,
      needles: [marker('pg')],
      keep: 'select',
    },
    {
      name: 'client secret',
      command: `client_secret=${marker('cs')} curl`,
      needles: [marker('cs')],
      keep: 'curl',
    },
    {
      name: 'access token',
      command: `access_token: ${marker('at')}`,
      needles: [marker('at')],
      keep: '',
    },
    {
      name: 'quoted password',
      command: `password = "${phrase[0]} ${phrase[1]}"`,
      needles: phrase,
      keep: '',
    },
    {
      name: 'single quoted password',
      command: `password='${quoted[0]} ${quoted[1]}'`,
      needles: quoted,
      keep: '',
    },
    {
      name: 'password flag',
      command: `mysql --password ${marker('pw')}`,
      needles: [marker('pw')],
      keep: 'mysql',
    },
    {
      name: 'token flag',
      command: `tool --token ${marker('tok')} status`,
      needles: [marker('tok')],
      keep: 'status',
    },
    {
      name: 'mysql short password',
      command: `mysql -p${marker('mp')}`,
      needles: [marker('mp')],
      keep: 'mysql',
    },
    {
      name: 'curl user',
      command: `curl -u admin:${marker('up')}`,
      needles: [marker('up')],
      keep: 'curl',
    },
    {
      name: 'npm auth token',
      command: `npm config set _authToken ${marker('npm')}`,
      needles: [marker('npm')],
      keep: 'config',
    },
  ];
  for (const entry of cases) {
    const read = speakCommand(entry.command);
    assert.equal(read.partial, true, entry.name);
    assert.equal(spokenLeak(read.text), false, entry.name);
    for (const needle of entry.needles) {
      assert.equal(read.text.includes(needle), false, entry.name);
      assert.equal(speakable(entry.command).includes(needle), false, entry.name);
      assert.equal(speakable(`Livrer ${entry.command} maintenant`).includes(needle), false, entry.name);
    }
    if (entry.keep) assert.equal(read.text.includes(entry.keep), true, entry.name);
  }
  assert.deepEqual(speakCommand('mkdir -p out'), { text: 'mkdir -p out', partial: false });
  assert.deepEqual(speakCommand('git push -u origin'), { text: 'git push -u origin', partial: false });
  assert.deepEqual(speakCommand('git commit --author Ada'), { text: 'git commit --author Ada', partial: false });

  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  const made = [];
  for (let offset = 0; offset < cases.length; offset += 8) {
    const chunk = cases.slice(offset, offset + 8);
    for (const id of made) {
      stack.daemon.permissions.delete(id);
      stack.daemon.missions.delete(id);
      stack.daemon.tasks.delete(id);
    }
    made.length = 0;
    chunk.forEach((entry, index) => {
      const n = offset + index + 1;
      const cardId = `f2000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
      const card = approvalCard(cardId, 'beta.reviewer');
      card.input.command = entry.command;
      card.created_at = n;
      stack.daemon.permissions.set(cardId, card);
      made.push(cardId);
      const id = `leakopt${n}`;
      stack.daemon.missions.set(id, {
        id,
        agent_name: 'beta.coder',
        status: 'failed',
        title: entry.command,
        started_at: Date.now(),
        ended_at: Date.now(),
        running: false,
      });
      made.push(id);
    });
    const report = await callOk(stack, 'activity_report', { scope: 'global' });
    const rendered = `${report.spoken}\n${JSON.stringify(report.items)}`;
    for (const entry of chunk) {
      for (const needle of entry.needles) {
        assert.equal(rendered.includes(needle), false, entry.name);
      }
      if (entry.keep) assert.equal(rendered.includes(entry.keep), true, entry.name);
    }
    assert.equal(spokenLeak(report.spoken), false);
    const approvals = report.items.filter((item) => item.kind === 'approval');
    assert.equal(approvals.length, chunk.length);
    for (const item of approvals) {
      assert.equal(item.actions.some((action) => action.arguments?.behavior === 'allow'), false);
      assert.equal(item.actions.some((action) => action.arguments?.behavior === 'deny'), true);
      for (const entry of chunk) {
        for (const needle of entry.needles) {
          assert.equal(String(item.title_spoken).includes(needle), false, entry.name);
        }
      }
    }
    const missions = report.items.filter((item) => item.kind === 'mission_failed');
    assert.equal(missions.length, chunk.length);
    for (const item of missions) {
      for (const entry of chunk) {
        for (const needle of entry.needles) {
          assert.equal(String(item.title_spoken).includes(needle), false, entry.name);
        }
      }
    }
  }
});

test('a failed task read stays an omission and the briefing continues', async (t) => {
  const modes = [
    { name: '500', fail: { status: 500, method: 'GET', path: '/api/tasks' } },
    { name: 'drop', fail: { drop: true, method: 'GET', path: '/api/tasks' } },
    { name: 'body', fail: { status: 200, method: 'GET', path: '/api/tasks', body: { error: 'nope' } } },
  ];
  for (const mode of modes) {
    const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
    stack.daemon.tasks.set('taskread1', pendingTask('taskread1', 'Tâche encore lisible'));
    stack.daemon.failNext(mode.fail);
    const report = await callOk(stack, 'activity_report', { scope: 'global' });
    assert.equal(report.spoken.includes(TASK_UNREAD.BLOCKED), true, mode.name);
    assert.equal(report.spoken.includes(TASK_UNREAD.PENDING), false, mode.name);
    assert.equal(report.omissions.some((row) => row.status === 'BLOCKED' && row.spoken === TASK_UNREAD.BLOCKED), true, mode.name);
    assert.equal(report.items.some((item) => item.title_spoken === 'Tâche encore lisible'), true, mode.name);
    assert.equal(spokenLeak(report.spoken), false, mode.name);
    assert.equal(JSON.stringify(stack.logs).includes('report task list is unreadable'), true, mode.name);
  }
});

test('an unread task list is said aloud and returned in the data', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.tasks.set('stillopen1', {
    id: 'stillopen1',
    title: 'Toujours lisible',
    status: 'PENDING',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  });
  const huge = {
    tasks: [{
      id: 'huge-blocked',
      title: 'Trop gros',
      status: 'BLOCKED',
      description: 'x'.repeat(TASK_LIST_MAX_BYTES),
    }],
  };
  stack.daemon.setTaskList((status) => (status === 'BLOCKED' ? huge : null));
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(report.spoken.includes(TASK_UNREAD.BLOCKED), true);
  assert.equal(report.spoken.includes(TASK_UNREAD.PENDING), false);
  assert.equal(report.spoken.includes(TASK_UNREAD.IN_PROGRESS), false);
  assert.deepEqual(report.omissions, [{ status: 'BLOCKED', spoken: TASK_UNREAD.BLOCKED }]);
  assert.equal(report.items.some((item) => item.kind === 'task_blocked'), false);
  assert.equal(report.items.some((item) => item.title_spoken === 'Toujours lisible'), true);
  assert.equal(spokenLeak(report.spoken), false);
  assert.equal(JSON.stringify(stack.logs).includes('report task list is too large'), true);
});

test('a failed mission read stays an omission and the briefing continues', async (t) => {
  const search = '?status=failed&limit=100';
  const modes = [
    { name: '500', fail: { status: 500, method: 'GET', path: '/api/missions', search } },
    { name: 'drop', fail: { drop: true, method: 'GET', path: '/api/missions', search } },
    { name: 'body', fail: { status: 200, method: 'GET', path: '/api/missions', search, body: { error: 'nope' } } },
  ];
  for (const mode of modes) {
    const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
    stack.daemon.missions.set('runread1', {
      id: 'runread1',
      agent_name: 'alpha.coder',
      status: 'running',
      title: 'Mission encore lisible',
      started_at: Date.now(),
      ended_at: null,
      running: true,
    });
    stack.daemon.tasks.set('taskbeside1', pendingTask('taskbeside1', 'Tâche à côté des missions'));
    stack.daemon.failNext(mode.fail);
    const report = await callOk(stack, 'activity_report', { scope: 'global' });
    assert.equal(report.spoken.includes(MISSION_UNREAD.failed), true, mode.name);
    assert.equal(report.spoken.includes(MISSION_UNREAD.running), false, mode.name);
    assert.equal(report.items.some((item) => item.title_spoken === 'Mission encore lisible'), true, mode.name);
    assert.equal(report.items.some((item) => item.title_spoken === 'Tâche à côté des missions'), true, mode.name);
    assert.equal(report.omissions.some((row) => row.source === 'missions' && row.status === 'failed'), true, mode.name);
    assert.equal(spokenLeak(report.spoken), false, mode.name);
  }
});

test('one unreadable mission status stays an omission and the briefing continues', async (t) => {
  const stack = await openStack(t, {
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.missions.set('huge-failed', {
    id: 'huge-failed',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Page illisible',
    prompt: 'x'.repeat(RESPONSE_MAX_BYTES),
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  stack.daemon.missions.set('still-running', {
    id: 'still-running',
    agent_name: 'alpha.coder',
    status: 'running',
    title: 'Travail lisible',
    started_at: Date.now(),
    ended_at: null,
    running: true,
  });
  stack.daemon.tasks.set('stillopen2', {
    id: 'stillopen2',
    title: 'Tâche lisible',
    status: 'PENDING',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(report.spoken.includes(MISSION_UNREAD.failed), true);
  assert.equal(report.spoken.includes(MISSION_UNREAD.running), false);
  assert.equal(report.items.some((item) => item.title_spoken === 'Page illisible'), false);
  assert.equal(report.items.some((item) => item.title_spoken === 'Travail lisible'), true);
  assert.equal(report.items.some((item) => item.title_spoken === 'Tâche lisible'), true);
  assert.equal(report.omissions.some((row) => row.source === 'missions' && row.status === 'failed' && row.spoken === MISSION_UNREAD.failed), true);
  assert.equal(spokenLeak(report.spoken), false);
  assert.equal(JSON.stringify(stack.logs).includes('report mission list is unreadable'), true);
  assert.equal(JSON.stringify(report).includes('x'.repeat(80)), false);
});

test('a scoped report leaves another scope\'s pulls for a live handle', async (t) => {
  const calls = [];
  const stack = await openStack(t, {
    github: async (projects) => {
      calls.push(projects.map((project) => project.slug).sort());
      return {
        pulls: projects.map((project) => ({
          slug: project.slug,
          number: project.slug === 'alpha' ? 8 : 9,
          title: project.slug === 'alpha' ? 'Fil Alpha' : 'Fil Beta',
          ready: true,
        })),
        unavailable: false,
      };
    },
  });
  const global = await callOk(stack, 'activity_report', { scope: 'global' });
  const beta = global.items.find((item) => item.title_spoken === 'Fil Beta');
  assert.ok(beta);
  await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  stack.daemon.projects.get('alpha').workspace = 'aile';
  await callOk(stack, 'activity_report', { scope: 'workspace', slug: 'aile' });
  const reads = calls.length;
  const decided = await callOk(stack, 'decide', { handle: beta.handle, choice: 'lancer' });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
  assert.equal(calls.length, reads);
  assert.deepEqual(calls[1], ['alpha']);
  assert.deepEqual(calls[2], ['alpha']);
});

test('a restarted host decides a live pull without calling GitHub', async (t) => {
  const calls = [];
  const github = async () => {
    calls.push('read');
    return {
      pulls: [{ slug: 'beta', number: 9, title: 'Fil Beta', ready: true }],
      unavailable: false,
    };
  };
  const stack = await openStack(t, { github });
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  const beta = report.items.find((item) => item.title_spoken === 'Fil Beta');
  assert.ok(beta);
  assert.equal(calls.length, 1);
  await stack.host.close();
  const restarted = await startStandalone({
    port: 0,
    daemonUrl: stack.daemonUrl,
    tokenFile: stack.tokenFile,
    dbFile: stack.dbFile,
    env: { [BEARER_SECRET]: stack.bearer },
    journal: stack.journal,
    logs: stack.logs,
    pendingPoll: false,
    github,
  });
  t.after(() => restarted.close());
  const decided = await callOk({ ...stack, host: restarted }, 'decide', { handle: beta.handle, choice: 'lancer' });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
  assert.equal(calls.length, 1);
});

test('an unavailable reread keeps the last complete pull and decide still resolves it', async (t) => {
  await assertPullSurvivesIncompleteRead(t, {
    pulls: [],
    unavailable: true,
    truncated: [],
  }, GITHUB_SENTENCE);
});

test('a partial reread keeps the last complete pull and decide still resolves it', async (t) => {
  await assertPullSurvivesIncompleteRead(t, {
    pulls: [{ slug: 'alpha', number: 99, title: 'Autre page', ready: false }],
    unavailable: false,
    truncated: [{ slug: 'alpha' }],
  }, PULL_UNREAD);
});

test('decide uses the stored pull when the in-memory entry does not list it', async (t) => {
  let mode = 'complete';
  const github = async () => {
    if (mode === 'complete') {
      return {
        pulls: [{ slug: 'alpha', number: 12, title: 'Fil complet', ready: true }],
        unavailable: false,
        truncated: [],
      };
    }
    return { pulls: [], unavailable: true, truncated: [] };
  };
  const stack = await openStack(t, { github });
  const first = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = first.items.find((row) => row.title_spoken === 'Fil complet');
  assert.ok(item);
  await stack.host.close();
  mode = 'later';
  const restarted = await startStandalone({
    port: 0,
    daemonUrl: stack.daemonUrl,
    tokenFile: stack.tokenFile,
    dbFile: stack.dbFile,
    env: { [BEARER_SECRET]: stack.bearer },
    journal: stack.journal,
    logs: stack.logs,
    pendingPoll: false,
    github,
  });
  t.after(() => restarted.close());
  const host = { ...stack, host: restarted };
  const second = await callOk(host, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(second.items.some((row) => row.title_spoken === 'Fil complet'), false);
  const stored = restarted.ctx.sql.prepare(
    'SELECT pull_json FROM host_report_handles WHERE object_key = ?',
  ).get('pr:alpha#12');
  assert.deepEqual(JSON.parse(stored.pull_json), {
    slug: 'alpha',
    number: 12,
    title: 'Fil complet',
    ready: true,
  });
  const decided = await callOk(host, 'decide', { handle: item.handle, choice: 'lancer' });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
});

test('a treated point comes back after the session and not before', async (t) => {
  let clock = 1_700_000_000_000;
  const stack = await openStack(t, {
    now: () => clock,
    github: async () => ({ pulls: [], unavailable: false }),
  });
  stack.daemon.tasks.set('blocktask01', {
    id: 'blocktask01',
    title: 'Corriger le passage',
    status: 'BLOCKED',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  });
  const first = await callOk(stack, 'activity_report', { scope: 'global' });
  const blocked = first.items.find((item) => item.title_spoken === 'Corriger le passage');
  assert.equal(blocked.kind, 'task_blocked');
  const relanced = await callOk(stack, 'decide', { handle: blocked.handle, choice: 'relancer' });
  assert.equal(relanced.spoken, 'La tâche est relancée.');
  clock += 10 * 60 * 1000;
  const hidden = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(hidden.items.some((item) => item.title_spoken === 'Corriger le passage'), false);
  clock += REPORT_TTL_MS;
  const back = await callOk(stack, 'activity_report', { scope: 'global' });
  const returned = back.items.find((item) => item.title_spoken === 'Corriger le passage');
  assert.equal(returned.kind, 'task_pending');
});

test('a consumed marker frees its seat before the kind cap', async (t) => {
  const now = Date.now();
  const stack = await openStack(t, {
    env: { TIMON_MCP_SPAWN_MAX: '20' },
    github: async () => ({ pulls: [], unavailable: false }),
  });
  for (let index = 1; index <= 9; index += 1) {
    const id = `fail${String(index).padStart(2, '0')}`;
    stack.daemon.missions.set(id, {
      id,
      agent_name: 'alpha.coder',
      status: 'failed',
      title: `Échec ${index}`,
      started_at: now,
      ended_at: now,
      running: false,
    });
  }
  const first = await callOk(stack, 'activity_report', { scope: 'global' });
  const shown = first.items.filter((item) => item.kind === 'mission_failed');
  assert.equal(shown.length, 8);
  assert.equal(shown.some((item) => item.title_spoken === 'Échec 9'), false);
  for (const item of shown) {
    const decided = await callOk(stack, 'decide', { handle: item.handle, choice: 'lancer' });
    assert.equal(decided.spoken, 'Le pilote est lancé.', item.title_spoken);
  }
  const again = await callOk(stack, 'activity_report', { scope: 'global' });
  const ninth = again.items.find((item) => item.title_spoken === 'Échec 9');
  assert.ok(ninth);
  assert.equal(ninth.kind, 'mission_failed');
  assert.match(ninth.handle, /^point-\d+$/);
  assert.equal(again.items.some((item) => item.title_spoken === 'Échec 1'), false);
  assert.equal(again.spoken.includes('Échec 9'), true);
  const resolved = await callOk(stack, 'decide', { handle: ninth.handle, choice: 'lancer' });
  assert.equal(resolved.spoken, 'Le pilote est lancé.');
});

test('github reads stop at the global budget and keep what arrived', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-'));
  const slugs = ['fast', 'slow-a', 'slow-b', 'slow-c', 'slow-d', 'slow-e'];
  for (const slug of slugs) mkdirSync(join(root, slug));
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    const pulls = createGithubPulls(() => Date.now(), {
      budgetMs: 250,
      parallel: 4,
      run(cmd, args, _timeoutMs, signal) {
        const cwdFlag = args.indexOf('-C');
        const repoFlag = args.indexOf('--repo');
        const mark = cwdFlag >= 0 ? args[cwdFlag + 1] : (repoFlag >= 0 ? args[repoFlag + 1] : '');
        const slow = mark.includes('slow');
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          let settled = false;
          const done = (result) => {
            if (settled) return;
            settled = true;
            inFlight -= 1;
            resolve(result);
          };
          const timer = setTimeout(() => {
            if (cmd === 'git') {
              const leaf = String(mark).split('/').pop();
              done({ code: 0, out: `git@github.com:acme/${leaf}.git`, timedOut: false });
              return;
            }
            if (!slow) {
              done({
                code: 0,
                out: JSON.stringify([{
                  number: 36,
                  title: 'Revue libre',
                  isDraft: false,
                  reviewDecision: '',
                  mergeStateStatus: 'CLEAN',
                  statusCheckRollup: [{ conclusion: 'SUCCESS' }],
                }]),
                timedOut: false,
              });
              return;
            }
            done({ code: -1, out: '', timedOut: true });
          }, slow ? 5_000 : 15);
          const onAbort = () => {
            clearTimeout(timer);
            done({ code: -1, out: '', timedOut: true });
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const started = Date.now();
    const result = await pulls(slugs.map((slug) => ({ slug, cwd: join(root, slug) })));
    const elapsed = Date.now() - started;
    assert.equal(result.unavailable, true);
    assert.equal(elapsed < 1_500, true, String(elapsed));
    assert.equal(maxInFlight <= 4, true, String(maxInFlight));
    assert.deepEqual(result.pulls, [{ slug: 'fast', number: 36, title: 'Revue libre', ready: true }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('githubRepo accepts ssh URLs and an unknown origin is reported', async () => {
  assert.equal(githubRepo('https://github.com/acme/repo.git'), 'acme/repo');
  assert.equal(githubRepo('https://github.com/acme/repo'), 'acme/repo');
  assert.equal(githubRepo('git@github.com:acme/repo.git'), 'acme/repo');
  assert.equal(githubRepo('ssh://git@github.com/acme/repo.git'), 'acme/repo');
  assert.equal(githubRepo('ssh://git@github.com/acme/repo'), 'acme/repo');
  assert.equal(githubRepo('ssh://git@github.com:22/acme/repo.git'), 'acme/repo');
  assert.equal(githubRepo('ssh://git@github.com:22/acme/repo'), 'acme/repo');
  assert.equal(githubRepo('ssh://git@gitlab.com/acme/repo.git'), null);
  assert.equal(githubRepo('git@gitlab.com:acme/repo.git'), null);
  assert.equal(githubRepo('https://gitlab.com/acme/repo.git'), null);
  assert.equal(githubRepo('ssh://git@github.com:/acme/repo.git'), null);

  const root = mkdtempSync(join(tmpdir(), 'report-ssh-'));
  const leaves = ['alpha', 'beta', 'gamma', 'plain'];
  for (const leaf of leaves) mkdirSync(join(root, leaf));
  const urls = {
    alpha: 'ssh://git@github.com/acme/alpha.git',
    beta: 'ssh://git@github.com:22/acme/beta',
    gamma: 'git@gitlab.com:acme/gamma.git',
  };
  try {
    const gitCalls = [];
    const ghRepos = [];
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd, args) {
        if (cmd === 'git') {
          const cwd = args[args.indexOf('-C') + 1];
          gitCalls.push(cwd);
          const leaf = String(cwd).split('/').pop();
          if (leaf === 'plain') return Promise.resolve({ code: 2, out: '', timedOut: false });
          return Promise.resolve({ code: 0, out: `${urls[leaf]}\n`, timedOut: false });
        }
        const repo = args[args.indexOf('--repo') + 1];
        ghRepos.push(repo);
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: repo.endsWith('/alpha') ? 3 : 4,
            title: 'Ouverte',
            isDraft: false,
            reviewDecision: '',
            mergeStateStatus: 'CLEAN',
            statusCheckRollup: [],
          }]),
          timedOut: false,
        });
      },
    });
    const projects = leaves.map((leaf) => ({ slug: leaf, cwd: join(root, leaf) }));
    const result = await pulls(projects);
    assert.deepEqual(result.unrecognized, [{ slug: 'gamma' }]);
    assert.equal(result.unavailable, false);
    assert.deepEqual(result.pulls.map((pull) => pull.slug).sort(), ['alpha', 'beta']);
    assert.deepEqual([...ghRepos].sort(), ['acme/alpha', 'acme/beta']);
    assert.equal(JSON.stringify(result).includes('gitlab'), false);
    assert.equal(JSON.stringify(result).includes('ssh://'), false);
    const again = await pulls(projects);
    assert.deepEqual(again.unrecognized, [{ slug: 'gamma' }]);
    assert.equal(gitCalls.length, leaves.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a git process that does not run is unavailable, unlike a missing origin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-git-down-'));
  const leaves = ['down', 'bare', 'live'];
  for (const leaf of leaves) mkdirSync(join(root, leaf));
  const gitSeen = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd, args) {
        if (cmd === 'git') {
          const cwd = args[args.indexOf('-C') + 1];
          const leaf = String(cwd).split('/').pop();
          gitSeen.push(leaf);
          if (leaf === 'down') return Promise.resolve({ code: -1, out: '', timedOut: false });
          if (leaf === 'bare') return Promise.resolve({ code: 2, out: '', timedOut: false });
          return Promise.resolve({ code: 0, out: 'https://github.com/acme/live.git\n', timedOut: false });
        }
        return Promise.resolve({
          code: 0,
          out: JSON.stringify([{
            number: 7,
            title: 'Ouverte',
            isDraft: false,
            reviewDecision: 'APPROVED',
            mergeStateStatus: 'CLEAN',
            statusCheckRollup: [{ conclusion: 'SUCCESS' }],
          }]),
          timedOut: false,
        });
      },
    });
    const project = (leaf) => ({ slug: leaf, cwd: join(root, leaf) });
    const quiet = await pulls([project('bare')]);
    assert.equal(quiet.unavailable, false);
    assert.deepEqual(quiet.pulls, []);
    assert.deepEqual(quiet.unrecognized, []);

    const down = await pulls([project('down')]);
    assert.equal(down.unavailable, true);
    assert.deepEqual(down.pulls, []);
    assert.deepEqual(down.unrecognized, []);

    gitSeen.length = 0;
    const mixed = await pulls(leaves.map(project));
    assert.equal(mixed.unavailable, true);
    assert.deepEqual(mixed.unrecognized, []);
    assert.deepEqual(mixed.pulls, [{ slug: 'live', number: 7, title: 'Ouverte', ready: true }]);
    assert.equal(JSON.stringify(mixed).includes('https://'), false);
    assert.equal(gitSeen.includes('bare'), false);
    assert.equal(gitSeen.includes('down'), true);

    gitSeen.length = 0;
    const again = await pulls([project('down')]);
    assert.equal(again.unavailable, true);
    assert.deepEqual(gitSeen, ['down']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable directory is unavailable and a missing origin stays quiet', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-git-cwd-'));
  const blocked = join(root, 'blocked');
  const bare = join(root, 'bare');
  const plain = join(root, 'plain');
  mkdirSync(blocked);
  mkdirSync(bare);
  mkdirSync(plain);
  execFileSync('git', ['init', '-q', bare]);
  chmodSync(blocked, 0);
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000);
    const denied = await pulls([{ slug: 'blocked', cwd: blocked }]);
    assert.equal(denied.unavailable, true);
    assert.deepEqual(denied.pulls, []);
    assert.deepEqual(denied.unrecognized, []);
    assert.equal(JSON.stringify(denied).includes(root), false);

    const noOrigin = await pulls([{ slug: 'bare', cwd: bare }]);
    assert.equal(noOrigin.unavailable, false);
    assert.deepEqual(noOrigin.pulls, []);
    assert.deepEqual(noOrigin.unrecognized, []);

    const notRepo = await pulls([{ slug: 'plain', cwd: plain }]);
    assert.equal(notRepo.unavailable, true);
    assert.deepEqual(notRepo.pulls, []);
    assert.deepEqual(notRepo.unrecognized, []);
  } finally {
    chmodSync(blocked, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

function openPull(number, title) {
  return {
    code: 0,
    out: JSON.stringify([{
      number,
      title,
      isDraft: false,
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    }]),
    timedOut: false,
  };
}

test('a removed configured cwd is unavailable, and no cwd stays quiet', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-gone-'));
  const gone = join(root, 'gone');
  const live = join(root, 'live');
  mkdirSync(gone);
  mkdirSync(live);
  rmSync(gone, { recursive: true, force: true });
  const calls = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd) {
        calls.push(cmd);
        if (cmd === 'git') {
          return Promise.resolve({ code: 0, out: 'https://github.com/acme/live.git\n', timedOut: false });
        }
        return Promise.resolve(openPull(4, 'Ouverte'));
      },
    });
    const quiet = await pulls([{ slug: 'none', cwd: null }, { slug: 'blank' }]);
    assert.equal(quiet.unavailable, false);
    assert.deepEqual(quiet.pulls, []);
    assert.deepEqual(quiet.unrecognized, []);
    assert.equal(calls.length, 0);

    calls.length = 0;
    const removed = await pulls([
      { slug: 'gone', cwd: gone },
      { slug: 'live', cwd: live },
    ]);
    assert.equal(removed.unavailable, true);
    assert.deepEqual(removed.pulls, [{ slug: 'live', number: 4, title: 'Ouverte', ready: true }]);
    assert.deepEqual(removed.unrecognized, []);
    assert.deepEqual(calls.filter((cmd) => cmd === 'git'), ['git']);
    assert.equal(JSON.stringify(removed).includes(root), false);

    calls.length = 0;
    const again = await pulls([{ slug: 'gone', cwd: gone }]);
    assert.equal(again.unavailable, true);
    assert.deepEqual(again.pulls, []);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a configured cwd whose stat fails is unavailable before git runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-sealed-'));
  const parent = join(root, 'sealed');
  const cwd = join(parent, 'proj');
  mkdirSync(cwd, { recursive: true });
  chmodSync(parent, 0);
  const calls = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd) {
        calls.push(cmd);
        return Promise.resolve({ code: 0, out: 'https://github.com/acme/proj.git\n', timedOut: false });
      },
    });
    const denied = await pulls([{ slug: 'sealed', cwd }]);
    assert.equal(denied.unavailable, true);
    assert.deepEqual(denied.pulls, []);
    assert.deepEqual(denied.unrecognized, []);
    assert.deepEqual(calls, []);
    assert.equal(JSON.stringify(denied).includes(root), false);

    const again = await pulls([{ slug: 'sealed', cwd }]);
    assert.equal(again.unavailable, true);
    assert.deepEqual(calls, []);
  } finally {
    chmodSync(parent, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test('a configured cwd that is not a directory is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-file-'));
  const file = join(root, 'notes');
  writeFileSync(file, 'x');
  const calls = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd) {
        calls.push(cmd);
        return Promise.resolve({ code: 2, out: '', timedOut: false });
      },
    });
    const result = await pulls([{ slug: 'notes', cwd: file }]);
    assert.equal(result.unavailable, true);
    assert.deepEqual(result.pulls, []);
    assert.deepEqual(result.unrecognized, []);
    assert.deepEqual(calls, []);
    assert.equal(JSON.stringify(result).includes(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a configured cwd refused before stat is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-path-'));
  mkdirSync(join(root, 'leaf'));
  const calls = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd) {
        calls.push(cmd);
        return Promise.resolve({ code: 0, out: 'https://github.com/acme/leaf.git\n', timedOut: false });
      },
    });
    const cases = [
      ['relative', 'leaf'],
      ['dotdot', `${root}/leaf/../leaf`],
      ['nul', `${root}/leaf\0`],
    ];
    for (const [slug, cwd] of cases) {
      calls.length = 0;
      const result = await pulls([{ slug, cwd }]);
      assert.equal(result.unavailable, true, slug);
      assert.deepEqual(result.pulls, [], slug);
      assert.deepEqual(result.unrecognized, [], slug);
      assert.deepEqual(calls, [], slug);
      assert.equal(JSON.stringify(result).includes(root), false, slug);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a git status other than a missing origin is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-git-'));
  for (const leaf of ['alien', 'usage', 'bare']) mkdirSync(join(root, leaf));
  const gitSeen = [];
  try {
    const pulls = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd, args) {
        if (cmd !== 'git') return Promise.resolve({ code: 0, out: '[]', timedOut: false });
        const cwd = args[args.indexOf('-C') + 1];
        const leaf = String(cwd).split('/').pop();
        gitSeen.push(leaf);
        if (leaf === 'alien') return Promise.resolve({ code: 128, out: '', timedOut: false });
        if (leaf === 'usage') return Promise.resolve({ code: 129, out: '', timedOut: false });
        return Promise.resolve({ code: 2, out: '', timedOut: false });
      },
    });
    const project = (leaf) => ({ slug: leaf, cwd: join(root, leaf) });
    const alien = await pulls([project('alien')]);
    assert.equal(alien.unavailable, true);
    assert.deepEqual(alien.pulls, []);
    assert.deepEqual(alien.unrecognized, []);
    const usage = await pulls([project('usage')]);
    assert.equal(usage.unavailable, true);
    assert.deepEqual(usage.pulls, []);
    const bare = await pulls([project('bare')]);
    assert.equal(bare.unavailable, false);
    assert.deepEqual(bare.pulls, []);

    gitSeen.length = 0;
    const again = await pulls([project('alien'), project('bare')]);
    assert.equal(again.unavailable, true);
    assert.deepEqual(gitSeen, ['alien']);
    assert.equal(JSON.stringify(again).includes(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a git or GitHub reader that does not finish is unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'report-gh-throw-'));
  mkdirSync(join(root, 'boom'));
  mkdirSync(join(root, 'live'));
  mkdirSync(join(root, 'empty'));
  const gitSeen = [];
  try {
    const gitDown = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd, args) {
        const cwd = args[args.indexOf('-C') + 1];
        gitSeen.push(String(cwd).split('/').pop());
        return Promise.reject(new Error('git failed'));
      },
    });
    const thrown = await gitDown([{ slug: 'boom', cwd: join(root, 'boom') }]);
    assert.equal(thrown.unavailable, true);
    assert.deepEqual(thrown.pulls, []);
    assert.deepEqual(thrown.unrecognized, []);

    gitSeen.length = 0;
    const again = await gitDown([{ slug: 'boom', cwd: join(root, 'boom') }]);
    assert.equal(again.unavailable, true);
    assert.deepEqual(gitSeen, ['boom']);

    const nothing = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd) {
        if (cmd === 'git') {
          return Promise.resolve({ code: 0, out: 'https://github.com/acme/empty.git\n', timedOut: false });
        }
        return Promise.resolve(null);
      },
    });
    const missing = await nothing([{ slug: 'empty', cwd: join(root, 'empty') }]);
    assert.equal(missing.unavailable, true);
    assert.deepEqual(missing.pulls, []);

    const ghDown = createGithubPulls(() => 1_700_000_000_000, {
      run(cmd, args) {
        if (cmd === 'git') {
          const cwd = args[args.indexOf('-C') + 1];
          const leaf = String(cwd).split('/').pop();
          return Promise.resolve({ code: 0, out: `https://github.com/acme/${leaf}.git\n`, timedOut: false });
        }
        const repo = args[args.indexOf('--repo') + 1];
        if (repo === 'acme/boom') return Promise.reject(new Error('gh failed'));
        return Promise.resolve(openPull(9, 'Ouverte'));
      },
    });
    const mixed = await ghDown([
      { slug: 'boom', cwd: join(root, 'boom') },
      { slug: 'live', cwd: join(root, 'live') },
    ]);
    assert.equal(mixed.unavailable, true);
    assert.deepEqual(mixed.pulls, [{ slug: 'live', number: 9, title: 'Ouverte', ready: true }]);
    assert.deepEqual(mixed.unrecognized, []);
    assert.equal(JSON.stringify(mixed).includes(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a scoped briefing asks GitHub only for repositories in that scope', async (t) => {
  const seen = [];
  const stack = await openStack(t, {
    github: async (projects) => {
      seen.push(projects.map((project) => project.slug).sort());
      return { pulls: [], unavailable: false, unrecognized: [] };
    },
  });
  await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  await callOk(stack, 'activity_report', { scope: 'workspace', slug: 'desk' });
  await callOk(stack, 'activity_report', { scope: 'global' });
  assert.deepEqual(seen, [
    ['alpha'],
    ['alpha', 'beta'],
    ['alpha', 'beta'],
  ]);
});

test('an unrecognized origin is said once, with the project slug', async (t) => {
  let unrecognized = [{ slug: 'alpha' }, { slug: 'missing' }, { slug: 'alpha' }];
  let pulls = [{ slug: 'beta', number: 4, title: 'Relire', ready: false }];
  const stack = await openStack(t, {
    github: async () => ({ pulls, unavailable: false, unrecognized }),
  });
  const report = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(
    report.spoken.includes('Le dépôt du projet Alpha n\'est pas reconnu : ses demandes de fusion sont absentes du bilan.'),
    true,
  );
  assert.deepEqual(report.unrecognized, [{ slug: 'alpha' }]);
  assert.equal(report.items.some((item) => item.kind === 'pr_review'), true);
  assert.equal(spokenLeak(report.spoken), false);
  const elsewhere = await callOk(stack, 'activity_report', { scope: 'project', slug: 'beta' });
  assert.equal(elsewhere.spoken.includes('n\'est pas reconnu'), false);
  assert.equal(elsewhere.spoken.includes(UNRECOGNIZED_MANY), false);
  assert.deepEqual(elsewhere.unrecognized, []);
  const home = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(home.spoken.includes('Le dépôt du projet Alpha n\'est pas reconnu'), true);
  assert.deepEqual(home.unrecognized, [{ slug: 'alpha' }]);
  assert.equal(home.items.some((item) => item.kind === 'pr_review'), false);
  unrecognized = [{ slug: 'beta' }, { slug: 'alpha' }];
  pulls = [];
  const plural = await callOk(stack, 'activity_report', { scope: 'global' });
  assert.equal(plural.spoken.includes(UNRECOGNIZED_MANY), true);
  assert.equal(plural.spoken.includes('Le dépôt du projet'), false);
  assert.deepEqual(plural.unrecognized, [{ slug: 'alpha' }, { slug: 'beta' }]);
  assert.equal(spokenLeak(plural.spoken), false);
});

test('two concurrent decide calls run the target tool once', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  const card = questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']);
  stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Faut-il livrer ?');
  assert.ok(item);
  let releaseHold;
  const gate = new Promise((resolve) => { releaseHold = resolve; });
  stack.daemon.holdResolves(gate);
  const resolvePath = `/api/permissions/${QUESTION_ID}/resolve`;
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === resolvePath);
  const first = call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  const started = Date.now();
  while (posts().length === 0) {
    if (Date.now() - started > 4000) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(posts().length, 1);
  const secondPromise = call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  let second;
  try {
    second = await Promise.race([
      secondPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    assert.ok(second, 'the second decide waited on the tool');
    assert.equal(second.body.result.isError, true);
    assert.match(second.body.result.content[0].text, /unknown handle/);
    assert.equal(posts().length, 1);
  } finally {
    releaseHold();
  }
  const done = await first;
  assert.equal(done.body.result.isError, false, done.text);
  assert.equal(done.body.result.structuredContent.spoken, 'C\'est répondu.');
  assert.equal(posts().length, 1);
});

test('a spawned mission whose status cannot be read is not launched again', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.missions.set('failmiss02', {
    id: 'failmiss02',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Reprendre le fil',
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Reprendre le fil');
  assert.ok(item);
  assert.equal(item.actions[0].tool, 'ask_main');
  stack.daemon.failNext({
    status: 500,
    method: 'GET',
    pathPattern: '^/api/missions/(?!search$)[^/]+$',
    body: { error: 'failed' },
  });
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === '/api/missions');
  const first = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(first.spoken, 'Le pilote est lancé, mais son statut n\'a pas pu être lu.');
  assert.equal(typeof first.mission_id, 'string');
  assert.equal(first.mission_id.length > 0, true);
  assert.equal(first.spoken.includes(first.mission_id), false);
  assert.equal(spokenLeak(first.spoken), false);
  assert.equal(posts().length, 1);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const second = await call(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a dropped mutator keeps the marker and does not retry', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.missions.set('failmiss03', {
    id: 'failmiss03',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Coupure au lancement',
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Coupure au lancement');
  assert.ok(item);
  stack.daemon.failNext({ drop: true, method: 'POST', path: '/api/missions' });
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === '/api/missions');
  const first = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(first.spoken, 'L\'action est peut-être partie.');
  assert.equal(posts().length, 1);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const second = await call(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a successful spawn with a malformed body keeps the marker and does not retry', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.missions.set('failmiss04', {
    id: 'failmiss04',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Corps illisible',
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Corps illisible');
  assert.ok(item);
  stack.daemon.failNext({
    status: 201,
    method: 'POST',
    path: '/api/missions',
    body: 'not-a-mission',
  });
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === '/api/missions');
  const first = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(first.spoken, 'L\'action est peut-être partie.');
  assert.equal(posts().length, 1);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const second = await call(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a successful spawn whose local insert fails keeps the marker and does not retry', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  stack.daemon.missions.set('failmiss05', {
    id: 'failmiss05',
    agent_name: 'alpha.coder',
    status: 'failed',
    title: 'Journal local refuse',
    started_at: Date.now(),
    ended_at: Date.now(),
    running: false,
  });
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Journal local refuse');
  assert.ok(item);
  stack.host.ctx.sql.prepare(
    "CREATE TRIGGER host_missions_refuse_insert BEFORE INSERT ON host_missions BEGIN SELECT RAISE(ABORT, 'insert refused'); END",
  ).run();
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === '/api/missions');
  const first = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(first.spoken, 'L\'action est peut-être partie.');
  assert.equal(posts().length, 1);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const stored = stack.host.ctx.sql.prepare('SELECT COUNT(*) AS n FROM host_missions').get();
  assert.equal(Number(stored.n), 0);
  const second = await call(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a resolve that returns 200 with an unreadable body is not sent again', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  const card = questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']);
  stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Faut-il livrer ?');
  assert.ok(item);
  const resolvePath = `/api/permissions/${QUESTION_ID}/resolve`;
  stack.daemon.failNext({
    status: 200,
    method: 'POST',
    path: resolvePath,
    body: 'not-json',
  });
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === resolvePath);
  const first = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'un',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(first.spoken, 'L\'action est peut-être partie.');
  assert.equal(posts().length, 1);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const second = await call(stack, 'decide', {
    handle: item.handle,
    choice: 'un',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a follow-up read failure keeps the completed action', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  const card = questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']);
  stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Faut-il livrer ?');
  assert.ok(item);
  let releaseHold;
  const gate = new Promise((resolve) => { releaseHold = resolve; });
  stack.daemon.holdResolves(gate);
  const resolvePath = `/api/permissions/${QUESTION_ID}/resolve`;
  const posts = () => stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === resolvePath);
  const pending = call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  const started = Date.now();
  while (posts().length === 0) {
    if (Date.now() - started > 4000) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(posts().length, 1);
  // A 500, a drop, or an unreadable body is an omission and the next decision
  // still loads. A policy refusal is not that omission: the follow-up throws,
  // the claim stays, and the sentence says the next point could not be read.
  stack.daemon.failNext({ status: 403, method: 'GET', path: '/api/tasks', body: { error: 'denied' } });
  releaseHold();
  const done = await pending;
  assert.equal(done.body.result.isError, false, done.text);
  const body = done.body.result.structuredContent;
  assert.equal(body.spoken, 'C\'est répondu. La décision suivante n\'a pas pu être lue.');
  assert.deepEqual(body.next, { spoken: 'Plus aucune décision.', handle: null, options: [], remaining: 0 });
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 1);
  const second = await call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  assert.equal(second.body.result.isError, true);
  assert.match(second.body.result.content[0].text, /unknown handle/);
  assert.equal(posts().length, 1);
});

test('a refused connection releases the marker and decide can run again', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  const card = questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']);
  stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Faut-il livrer ?');
  assert.ok(item);
  const resolvePath = `/api/permissions/${QUESTION_ID}/resolve`;
  stack.daemon.closeAfterAuth();
  let failed;
  try {
    failed = await call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  } finally {
    await stack.daemon.listen();
  }
  assert.equal(failed.body.result.isError, true);
  assert.match(failed.body.result.content[0].text, /daemon is unreachable/);
  assert.equal(failed.body.result.content[0].text.includes('peut-être'), false);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 0);
  const retried = await callOk(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  assert.equal(retried.spoken, 'C\'est répondu.');
  const posts = stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === resolvePath);
  assert.equal(posts.length, 1);
});

test('a failed decide releases the marker', async (t) => {
  const stack = await openStack(t, { github: async () => ({ pulls: [], unavailable: false }) });
  const card = questionCard(QUESTION_ID, 'alpha.coder', 'Faut-il livrer ?', ['oui', 'non']);
  stack.daemon.permissions.set(card.id, card);
  const report = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = report.items.find((row) => row.title_spoken === 'Faut-il livrer ?');
  assert.ok(item);
  stack.daemon.setNextResolve({ status: 500, body: { error: 'failed' } });
  const failed = await call(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  assert.equal(failed.body.result.isError, true);
  assert.match(failed.body.result.content[0].text, /daemon refused the decision/);
  const row = stack.host.ctx.sql.prepare('SELECT consumed FROM host_report_handles WHERE handle = ?').get(item.handle);
  assert.equal(Number(row.consumed), 0);
  const retried = await callOk(stack, 'decide', { handle: item.handle, choice: 'un', scope: 'project', slug: 'alpha' });
  assert.equal(retried.spoken, 'C\'est répondu.');
  const posts = stack.daemon.requests.filter((req) => req.method === 'POST' && req.path === `/api/permissions/${QUESTION_ID}/resolve`);
  assert.equal(posts.length, 2);
});

test('the daemon plugin does not mount the vocal tools', async (t) => {
  for (const name of ['activity_report', 'next_decision', 'decide']) {
    assert.equal(TOOLS.some((tool) => tool.name === name), false);
  }
  for (const tool of REPORT_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.type, 'object');
  }
  assert.equal(REPORT_TOOLS.find((tool) => tool.name === 'decide').needsCaller, true);
  assert.equal(REPORT_TOOLS.find((tool) => tool.name === 'activity_report').description.includes('Absent inside the daemon'), true);

  const bearer = 'plugin-bearer-token-0123456789abcd';
  const opened = await createFakeCtx({
    id: 'timon-mcp',
    secrets: { [BEARER_SECRET]: bearer },
    settings: {
      public_url: 'https://mcp.example',
      issuer: 'https://mcp.example',
      resource: 'https://mcp.example/mcp',
    },
  });
  t.after(() => opened.close());
  apply(opened.ctx);
  const response = await fetch(`${opened.baseUrl}/api/plugins/timon-mcp/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'activity_report', arguments: { scope: 'global' } },
    }),
  });
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, 'unknown tool');
  assert.equal(opened.state.calls.length, 0);
});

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

/**
 * @param {Awaited<ReturnType<typeof openStack>>} stack
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
async function callOk(stack, name, args) {
  const sent = await call(stack, name, args);
  assert.equal(sent.body.result?.isError, false, sent.text);
  return sent.body.result.structuredContent;
}

/**
 * A complete briefing, then a same-scope read that does not replace it.
 * The stored pull row and the marker stay resolvable.
 * @param {import('node:test').TestContext} t
 * @param {{ pulls: object[], unavailable: boolean, truncated: { slug: string }[] }} later
 * @param {string} sentence
 */
async function assertPullSurvivesIncompleteRead(t, later, sentence) {
  let mode = 'complete';
  let calls = 0;
  const stack = await openStack(t, {
    github: async () => {
      calls += 1;
      if (mode === 'complete') {
        return {
          pulls: [{ slug: 'alpha', number: 12, title: 'Fil complet', ready: true }],
          unavailable: false,
          truncated: [],
        };
      }
      return later;
    },
  });
  const first = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  const item = first.items.find((row) => row.title_spoken === 'Fil complet');
  assert.ok(item);
  assert.equal(calls, 1);
  mode = 'later';
  const second = await callOk(stack, 'activity_report', { scope: 'project', slug: 'alpha' });
  assert.equal(second.spoken.includes(sentence), true);
  assert.equal(second.items.some((row) => row.handle === item.handle && row.title_spoken === 'Fil complet'), true);
  const stored = stack.host.ctx.sql.prepare(
    'SELECT pull_json FROM host_report_handles WHERE object_key = ?',
  ).get('pr:alpha#12');
  assert.deepEqual(JSON.parse(stored.pull_json), {
    slug: 'alpha',
    number: 12,
    title: 'Fil complet',
    ready: true,
  });
  const reads = calls;
  const decided = await callOk(stack, 'decide', {
    handle: item.handle,
    choice: 'lancer',
    scope: 'project',
    slug: 'alpha',
  });
  assert.equal(decided.spoken, 'Le pilote est lancé.');
  assert.equal(calls, reads);
}

/**
 * @param {string} text
 */
function assertNoSecret(text) {
  assert.equal(text.includes(CARD_LEAK), false);
  assert.equal(text.includes(FAKE_ACCOUNT_EMAIL), false);
  assert.equal(text.includes('/secret'), false);
  assert.equal(text.includes('https://'), false);
  assert.equal(text.includes('FULL PROMPT'), false);
  assert.equal(text.includes('SECRET SPEECH'), false);
  assert.equal(text.includes('timon/'), false);
  assert.equal(spokenLeak(text), false, text);
}

/**
 * @param {{ tool: string, arguments: Record<string, unknown>, label_spoken: string }} action
 * @param {Record<string, Record<string, unknown>>} cards
 */
function assertAction(action, cards) {
  const tool = RUNNERS.get(action.tool);
  assert.ok(tool, action.tool);
  const validated = validateInput(tool.inputSchema, action.arguments);
  assert.equal(validated.ok, true, validated.ok ? '' : validated.message);
  assert.equal(action.label_spoken.length > 0, true);
  const args = action.arguments;
  if (action.tool === 'answer_question') {
    assert.equal(localAnswerDefect(args), null);
    const card = cards[args.id];
    if (args.answers) assert.equal(questionAnswerDefect(card, { answers: args.answers }), null);
    if (args.plan) assert.equal(planAnswerDefect(card, args.plan), null);
    assert.equal(CARD_ID.test(args.id), true);
  }
  if (action.tool === 'resolve_approval') {
    assert.equal(args.behavior === 'allow' || args.behavior === 'deny', true);
    assert.equal(args.message, undefined);
    assert.equal(CARD_ID.test(args.id), true);
  }
  if (action.tool === 'ask_main') {
    assert.equal(typeof args.project, 'string');
    assert.equal(args.mission_id, undefined);
  }
  if (action.tool === 'move_task') {
    assert.equal(args.status, 'PENDING');
    assert.equal(args.reason, undefined);
  }
}

/**
 * One runtime value per recognized credential shape. Nothing here is a real secret.
 * @returns {{ name: string, needle: string, secret: string }[]}
 */
function secretCases() {
  const needleFor = (name) => {
    const stem = `q${cases.length}q${name}`.replace(/[^a-z0-9]/gi, 'q');
    return stem.padEnd(28, 'q');
  };
  /** @type {{ name: string, needle: string, secret: string }[]} */
  const cases = [];
  const add = (name, secret, needle = needleFor(name)) => {
    cases.push({ name, needle, secret });
  };
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    const needle = needleFor(prefix);
    add(prefix, `${prefix}${needle}_${needle}`, needle);
  }
  for (const prefix of ['sk-', 'sk-ant-', 'sk-proj-', 'xai-', 'glpat-']) {
    const needle = needleFor(prefix);
    add(prefix, `${prefix}${needle}`, needle);
  }
  for (const prefix of ['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-']) {
    const needle = needleFor(prefix);
    add(prefix, `${prefix}${needle}-${needle}`, needle);
  }
  const akia = 'Z9'.repeat(8);
  add('AKIA', `AKIA${akia}`, akia);
  const asia = 'Y8'.repeat(8);
  add('ASIA', `ASIA${asia}`, asia);
  const jwtNeedle = needleFor('jwt');
  add('jwt', `eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.${jwtNeedle}`, jwtNeedle);
  const bearerNeedle = needleFor('bearer');
  add('bearer', `Bearer ${bearerNeedle}`, bearerNeedle);
  const basicNeedle = needleFor('basic');
  add('basic', `Basic ${basicNeedle}`, basicNeedle);
  add('password', `Password=${needleFor('password')}`);
  add('passwd', `PASSWD=${needleFor('passwd')}`);
  add('pwd', `Pwd:${needleFor('pwd')}`);
  add('token', `TOKEN=${needleFor('token')}`);
  add('secret', `Secret:${needleFor('secret')}`);
  add('api_key', `API_KEY=${needleFor('api_key')}`);
  add('api-key', `Api-Key=${needleFor('api-key')}`);
  add('apikey', `ApiKey=${needleFor('apikey')}`);
  add('authorization', `Authorization: ${needleFor('authorization')}`);
  const urlNeedle = needleFor('userinfo');
  add('userinfo', `postgres://app:${urlNeedle}@db.internal/app`, urlNeedle);
  const hex = 'cd'.repeat(24);
  add('hex', hex, hex);
  const b64 = `Qn${'m9'.repeat(18)}+/zw`;
  add('base64', b64, b64);
  return cases;
}

/**
 * @param {string} id
 * @param {string} agent
 * @param {string} text
 * @param {string[]} labels
 */
/**
 * @param {string} id
 * @param {string} title
 */
function pendingTask(id, title) {
  return {
    id,
    title,
    status: 'PENDING',
    agent_name: 'alpha.coder',
    project: 'alpha',
    type: 'code',
    priority: 1,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
  };
}

function questionCard(id, agent, text, labels) {
  return {
    id,
    mission_id: 'foreignmission01',
    agent,
    tool_name: 'ask_user',
    tool_use_id: CARD_LEAK,
    created_at: 1000,
    timeout_ms: 1000,
    input: {
      leak: CARD_LEAK,
      questions: [
        {
          question: text,
          header: 'Choix',
          ...(labels.length > 0 ? { options: labels.map((label) => ({ label, description: CARD_LEAK })) } : {}),
        },
      ],
    },
  };
}

/**
 * @param {string} id
 */
function planCard(id) {
  return {
    id,
    mission_id: 'foreignmission01',
    agent: 'alpha.coder',
    tool_name: 'ask_user',
    tool_use_id: CARD_LEAK,
    created_at: 2000,
    timeout_ms: 1000,
    input: {
      leak: CARD_LEAK,
      form: {
        kind: 'series_plan',
        chantier: 'Build the journal',
        volets: [{ title: 'Write', description: 'code', group: 'core' }],
      },
    },
  };
}

/**
 * @param {string} id
 * @param {string} agent
 */
function approvalCard(id, agent) {
  return {
    id,
    mission_id: 'foreignmission01',
    agent,
    tool_name: 'bash',
    tool_use_id: CARD_LEAK,
    input: { command: 'npm test', leak: FAKE_ACCOUNT_EMAIL },
    shell_command: CARD_LEAK,
    created_at: 3000,
    timeout_ms: 1000,
  };
}
