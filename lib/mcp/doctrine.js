import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * How Timon is organised: workspaces, projects, one Kanban per workspace.
 * Every client receives this summary in `initialize`, on every entry point,
 * so that it never has to look for the rules. `fonctionnement` returns the
 * full text when the operator's doctrine file is readable.
 */
export const DOCTRINE_SUMMARY = [
  'Fonctionnement de Timon (doctrine workspaces, projets, Kanban).',
  'Vocabulaire praxéologique : un acteur poursuit des fins avec des moyens rares, selon une échelle de préférences.',
  'Chaîne : workspace → projet → lot → session.',
  'Un workspace regroupe des dépôts (ses biens de capital) autour d\'une fin durable ; il a un seul acteur, son orchestrateur `.main`, et un seul Kanban, qui est son échelle de préférences (ordre ordinal, coût d\'opportunité, ressources rares : quota, CI, temps des agents, attention de l\'opérateur).',
  'Un projet est une fin intermédiaire, couloir du Kanban de son workspace (pas de Kanban par projet) : permanent, jugé sur un niveau à tenir (dont Entretien, dans chaque workspace), ou éphémère, avec un « fini quand » et clos avec son ex post.',
  'Un lot est une issue et sa PR ; une session est un agent au travail sur un lot.',
  'Le `.main` d\'un workspace est l\'agent `<project>.main` dont `<project>` est le projet Timon qui porte ce workspace (par exemple `harness.main`), le même dans tous les outils ; il n\'y a qu\'un `.main` par workspace, même quand le workspace a plusieurs projets.',
  'Qui mandate qui : un agent extérieur (Claude, Grok, Hermes, Codex) passe par `_main` ou par le `.main` du workspace, jamais par un `.coder`, `.reviewer`, `.merger` ou `.ops`. Tout ce qui touche un workspace part chez son `.main`, quelle que soit la taille ; `_main` ne pilote que les `.main`.',
  'Rendre compte en trois vues, en cascade workspace → projet → lot → session : Réalisé (ex post : fins atteintes ou abandonnées, écart, PR, SHA), Action en cours (qui agit, sur quoi, où en est la session ; ce qui attend l\'opérateur marqué ⛔ en tête), Plan (fins non atteintes selon l\'échelle de préférences, coût d\'opportunité, ressources rares).',
  'Texte complet : appeler l\'outil `fonctionnement`.',
  'Sur l\'hôte, `realise`, `en_cours` et `plan` rendent ces trois vues. Ils sont absents dans le daemon.',
].join(' ');

/** One sentence that every delegation tool repeats. */
export const DOCTRINE_RULE = 'Timon rule: work on a workspace goes to `_main` or to that workspace\'s single orchestrator `.main`, the agent `<project>.main` whose `<project>` carries the workspace (for example `harness.main`), never to a coder, reviewer, merger, or ops role; each workspace has one Kanban, and each project, permanent or ephemeral, is a lane of it. Read `fonctionnement` for the full doctrine.';

/** Environment variable that points at the doctrine file. */
export const DOCTRINE_FILE_ENV = 'TIMON_MCP_DOCTRINE_FILE';

/** The doctrine is plain text; past this size the file is not read. */
const DOCTRINE_MAX_BYTES = 200_000;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function doctrinePath(env = process.env) {
  const configured = typeof env[DOCTRINE_FILE_ENV] === 'string' ? env[DOCTRINE_FILE_ENV].trim() : '';
  if (configured) return configured;
  return join(homedir(), '.agents', 'doctrine', 'timon-workspaces-projets.md');
}

/**
 * Reads the full doctrine. A missing or unreadable file is not a failure:
 * the caller still receives the summary, and is told the text is missing.
 * The path is never returned, so no machine path leaves the server.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function readDoctrine(env = process.env) {
  let text = null;
  let fd = null;
  try {
    // Bounded read: a huge file must not be loaded before the cap is checked.
    fd = openSync(doctrinePath(env), 'r');
    if (fstatSync(fd).isFile()) {
      const buffer = Buffer.alloc(DOCTRINE_MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, length);
        if (read === 0) break;
        length += read;
      }
      if (length > 0 && length <= DOCTRINE_MAX_BYTES) text = buffer.subarray(0, length).toString('utf8');
    }
  } catch {
    text = null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
  if (text === null) {
    return { complete: false, summary: DOCTRINE_SUMMARY, doctrine: null, note: 'The full doctrine file is not readable on this server. The summary is authoritative until it is.' };
  }
  return { complete: true, summary: DOCTRINE_SUMMARY, doctrine: text };
}
