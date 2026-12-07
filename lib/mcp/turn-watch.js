import { boundMessage, isTurnStart } from './assistant-text.js';

/**
 * Assistant text of the last turn, for missions this process launched or
 * relaunched.
 *
 * The daemon's `ctx.missions.get` is the mission row: no chat, no
 * `turn_complete`, no `liveness`. `apply()` listens, outside any request, to
 * `event` and `turn_complete`. A mission owned by `plugin:<id>` is delivered.
 * A null owner is not: the daemon drops it before the handler runs.
 *
 * The buffer keeps the bounded text only. The prompt is not stored, nothing
 * is written to disk, and nothing here is logged. `mission_complete` drops
 * that mission. A successful send puts it back with an empty turn. One store
 * per plugin context, so two loads do not share one.
 */

const MAX_MISSIONS = 200;

/** @type {WeakMap<object, ReturnType<typeof createStore>>} */
const stores = new WeakMap();

/**
 * @param {object} ctx
 */
export function bindTurnWatch(ctx) {
  const store = createStore();
  stores.set(ctx, store);
  /** @type {Array<() => void>} */
  const offs = [];
  listen(ctx, 'event', (ev) => store.onEvent(ev), offs);
  listen(ctx, 'turn_complete', (ev) => store.onTurn(ev), offs);
  listen(ctx, 'mission_complete', (ev) => store.forget(missionIdOf(ev)), offs);
  if (offs.length && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const off of offs) {
        try { off(); } catch { /* the listener is already gone */ }
      }
    });
  }
}

/**
 * @param {object} ctx
 * @param {unknown} missionId
 */
export function rememberLaunched(ctx, missionId) {
  stores.get(ctx)?.remember(missionId);
}

/**
 * After a successful `send`. Creates the entry when `mission_complete` (or a
 * reload) dropped it, and clears it when the previous turn is still there.
 * Unlike `remember`, an existing entry is reset: empty text, turn not done.
 * A refused send must not call this.
 * @param {object} ctx
 * @param {unknown} missionId
 */
export function rememberSent(ctx, missionId) {
  stores.get(ctx)?.rememberSent(missionId);
}

/**
 * @param {object} ctx
 * @param {unknown} missionId
 * @returns {string | null}
 */
export function watchedText(ctx, missionId) {
  return stores.get(ctx)?.text(missionId) ?? null;
}

/**
 * @param {object} ctx
 * @param {unknown} missionId
 */
export function watchedTurnDone(ctx, missionId) {
  return stores.get(ctx)?.turnDone(missionId) === true;
}

/**
 * `open` is a watched mission whose current turn is not done.
 * `done` is a watched mission whose turn is done.
 * `absent` was never registered, or `mission_complete` dropped it.
 * @param {object} ctx
 * @param {unknown} missionId
 * @returns {'absent' | 'open' | 'done'}
 */
export function watchedTurnState(ctx, missionId) {
  const state = stores.get(ctx)?.turnState(missionId);
  return state === 'open' || state === 'done' ? state : 'absent';
}

/**
 * Drops one mission. Called when its status is already terminal, after the
 * reply has copied the text out. `mission_complete` drops it on its own.
 * @param {object} ctx
 * @param {unknown} missionId
 */
export function forgetWatched(ctx, missionId) {
  stores.get(ctx)?.forget(missionId);
}

/**
 * @param {object} ctx
 * @param {string} kind
 * @param {(ev: unknown) => void} handler
 * @param {Array<() => void>} offs
 */
function listen(ctx, kind, handler, offs) {
  if (typeof ctx?.events?.on !== 'function') return;
  try {
    const off = ctx.events.on(kind, (ev) => {
      try { handler(ev); } catch { /* a bad row is dropped, never logged */ }
    });
    if (typeof off === 'function') offs.push(off);
  } catch {
    // `events:subscribe` or `missions:transcript` is missing. The host stub
    // also declines to forward. The row and `assistantText` still work.
  }
}

function createStore() {
  /** @type {Map<string, { parts: string[], turnDone: boolean }>} */
  const missions = new Map();

  /**
   * @param {string} id
   */
  function touch(id) {
    const current = missions.get(id);
    if (!current) return null;
    missions.delete(id);
    missions.set(id, current);
    return current;
  }

  return {
    /**
     * @param {unknown} missionId
     */
    remember(missionId) {
      if (typeof missionId !== 'string' || !missionId) return;
      if (touch(missionId)) return;
      while (missions.size >= MAX_MISSIONS) {
        const oldest = missions.keys().next().value;
        missions.delete(oldest);
      }
      missions.set(missionId, { parts: [], turnDone: false });
    },
    /**
     * A new turn. An entry that is already watched is emptied. A missing
     * entry is created. `remember` does not touch an existing entry.
     * @param {unknown} missionId
     */
    rememberSent(missionId) {
      if (typeof missionId !== 'string' || !missionId) return;
      const current = touch(missionId);
      if (current) {
        current.parts = [];
        current.turnDone = false;
        return;
      }
      while (missions.size >= MAX_MISSIONS) {
        const oldest = missions.keys().next().value;
        missions.delete(oldest);
      }
      missions.set(missionId, { parts: [], turnDone: false });
    },
    /**
     * @param {unknown} ev
     */
    onEvent(ev) {
      const id = missionIdOf(ev);
      const current = id ? touch(id) : null;
      if (!current || !ev || typeof ev !== 'object') return;
      const row = {
        type: /** @type {{ type?: unknown }} */ (ev).type,
        payload: /** @type {{ payload?: unknown }} */ (ev).payload,
      };
      if (isTurnStart(row)) {
        current.parts = [];
        current.turnDone = false;
        return;
      }
      if (row.type !== 'assistant') return;
      const payload = row.payload && typeof row.payload === 'object'
        ? /** @type {{ message?: { content?: unknown } }} */ (row.payload)
        : null;
      const blocks = payload && payload.message ? payload.message.content : undefined;
      if (!Array.isArray(blocks)) return;
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          current.parts.push(block.text);
        }
      }
      const bounded = boundMessage(current.parts.join('\n'));
      current.parts = bounded ? [bounded] : [];
    },
    /**
     * @param {unknown} ev
     */
    onTurn(ev) {
      const id = missionIdOf(ev);
      const current = id ? touch(id) : null;
      if (!current) return;
      current.turnDone = true;
    },
    /**
     * @param {unknown} missionId
     * @returns {string | null}
     */
    text(missionId) {
      if (typeof missionId !== 'string') return null;
      const current = missions.get(missionId);
      if (!current) return null;
      return boundMessage(current.parts.join('\n'));
    },
    /**
     * @param {unknown} missionId
     */
    turnDone(missionId) {
      if (typeof missionId !== 'string') return false;
      return missions.get(missionId)?.turnDone === true;
    },
    /**
     * @param {unknown} missionId
     * @returns {'absent' | 'open' | 'done'}
     */
    turnState(missionId) {
      if (typeof missionId !== 'string') return 'absent';
      const current = missions.get(missionId);
      if (!current) return 'absent';
      return current.turnDone ? 'done' : 'open';
    },
    /**
     * @param {unknown} missionId
     */
    forget(missionId) {
      if (typeof missionId !== 'string' || !missionId) return;
      missions.delete(missionId);
    },
  };
}

/**
 * @param {unknown} ev
 * @returns {string | null}
 */
function missionIdOf(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const id = /** @type {{ missionId?: unknown, mission_id?: unknown }} */ (ev).missionId
    ?? /** @type {{ mission_id?: unknown }} */ (ev).mission_id;
  return typeof id === 'string' && id ? id : null;
}
