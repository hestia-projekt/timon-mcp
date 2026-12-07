const SAFE_NAME = /^[A-Za-z][A-Za-z0-9]{0,40}$/;

/**
 * One fixed journal line for an exception the JSON-RPC handler would
 * otherwise swallow. The name is kept only when it is a short identifier.
 * The message, the stack and the arguments are not written: they can carry
 * a prompt or a path.
 * @param {object | null | undefined} ctx
 * @param {unknown} err
 * @param {string} phrase
 */
export function noteFailure(ctx, err, phrase) {
  try {
    const raw = err && typeof err === 'object' ? /** @type {{ name?: unknown }} */ (err).name : undefined;
    const name = typeof raw === 'string' && SAFE_NAME.test(raw) ? raw : 'Error';
    const logger = ctx && /** @type {{ log?: { info?: unknown } }} */ (ctx).log;
    if (logger && typeof logger.info === 'function') logger.info(`${phrase} (${name})`);
  } catch {
    // A journal failure must not replace the response.
  }
}

/**
 * @param {object | null | undefined} ctx
 * @param {unknown} err
 */
export function noteInternalFailure(ctx, err) {
  noteFailure(ctx, err, 'mcp: tool failed');
}

/**
 * @param {object | null | undefined} ctx
 * @param {unknown} err
 */
export function noteTranscriptFailure(ctx, err) {
  noteFailure(ctx, err, 'mcp: transcript read failed');
}
