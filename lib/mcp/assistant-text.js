import { MESSAGE_MAX_CHARS } from '../constants.js';

/**
 * Assistant text of one turn, the same selection `timon wait` prints.
 * A `user` event whose content is only tool results does not open a turn:
 * the backend stores those results as `user` events. Text is taken after the
 * last real user input. An earlier turn is not reused when that slice has no
 * assistant text yet. A page with no turn start still yields its assistant
 * text: the opening user event has scrolled off the tail. Thinking blocks
 * are left out. The result is at most `MESSAGE_MAX_CHARS` characters.
 * @param {unknown} events
 * @returns {string | null}
 */
export function assistantTextFromEvents(events) {
  const list = Array.isArray(events) ? events : [];
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    if (isTurnStart(list[index])) start = index + 1;
  }
  return boundMessage(collectAssistantText(list.slice(start)));
}

/**
 * @param {unknown} text
 * @returns {string | null}
 */
export function boundMessage(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MESSAGE_MAX_CHARS) return trimmed;
  let end = MESSAGE_MAX_CHARS;
  const code = trimmed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return trimmed.slice(0, end);
}

/**
 * A `user` event that opens a turn. Tool results are not one.
 * @param {unknown} event
 */
export function isTurnStart(event) {
  if (!event || typeof event !== 'object') return false;
  if (/** @type {{ type?: unknown }} */ (event).type !== 'user') return false;
  const payload = /** @type {{ payload?: { message?: { content?: unknown } } }} */ (event).payload;
  const content = payload && payload.message ? payload.message.content : undefined;
  if (!Array.isArray(content)) return true;
  return !content.some((block) => block && typeof block === 'object' && block.type === 'tool_result');
}

/**
 * @param {unknown[]} events
 */
function collectAssistantText(events) {
  /** @type {string[]} */
  const parts = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (/** @type {{ type?: unknown }} */ (event).type !== 'assistant') continue;
    const payload = /** @type {{ payload?: { message?: { content?: unknown } } }} */ (event).payload;
    const blocks = payload && payload.message ? payload.message.content : undefined;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}
