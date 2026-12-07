/**
 * Task delete and the project idea list. Mounted with the other host tools.
 * `lib/` does not list them. Deleting a task asks the caller to repeat the id.
 * Parking an idea does not create a task. Promoting one does.
 */
import { MESSAGE_MAX_CHARS } from '../lib/constants.js';
import { PluginTaskError } from './errors.js';
import { AGENT_NAME_MAX, EVENT_ID, MISSION_ID, NAMED_AGENT, PROJECT_NAME, TASK_TYPE_NAMES } from './names.js';
import { TODO_PROGRESS, TODO_STATUS, TODO_URGENCY } from './pilot-guard.js';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const DESTROY = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

const taskId = { type: 'string', minLength: 1, maxLength: 200, pattern: MISSION_ID.source };
const todoId = { type: 'string', pattern: EVENT_ID.source };
const namedAgent = { type: 'string', maxLength: AGENT_NAME_MAX, pattern: NAMED_AGENT.source };
const projectName = { type: 'string', pattern: PROJECT_NAME.source };
const note = { type: 'string', minLength: 1, maxLength: MESSAGE_MAX_CHARS };

/**
 * @param {string} description
 * @param {Record<string, object>} properties
 * @param {string[]} [required]
 */
function schema(description, properties, required) {
  return {
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required ? { required } : {}),
    },
  };
}

export const BOARD_TOOLS = [
  {
    name: 'delete_task',
    annotations: DESTROY,
    ...schema(
      'Deletes one task. confirm must be the same id as task_id, or the call is refused before the network. Does not delete a chain. Does not count against the host spawn window.',
      { task_id: taskId, confirm: taskId },
      ['task_id', 'confirm'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      if (args.confirm !== args.task_id) {
        throw new PluginTaskError('invalid', 'confirm must repeat the task id');
      }
      return ctx.pilot.deleteTask(args);
    },
  },
  {
    name: 'list_project_todos',
    annotations: READ,
    ...schema(
      'Lists project ideas. Optional status (open, done, promoted, all), project, urgency (critical, bug, minor, idea), and progress (todo, analyzed, partial, to_test, done). Notes are cut. At most 200 ideas are returned. total counts the ideas accepted before that cap. truncated is true when some were left out. open is the daemon open count, not total. Does not count against the window.',
      {
        status: { type: 'string', pattern: TODO_STATUS.source },
        project: projectName,
        urgency: { type: 'string', pattern: TODO_URGENCY.source },
        progress: { type: 'string', pattern: TODO_PROGRESS.source },
      },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.listTodos(args);
    },
  },
  {
    name: 'add_project_todo',
    annotations: WRITE,
    ...schema(
      'Parks an idea. It does not create a task and does not count against the window. text is required. Optional project, notes, urgency, and progress. author is not a parameter.',
      {
        text: note,
        project: projectName,
        notes: note,
        urgency: { type: 'string', pattern: TODO_URGENCY.source },
        progress: { type: 'string', pattern: TODO_PROGRESS.source },
      },
      ['text'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.addTodo(args);
    },
  },
  {
    name: 'promote_project_todo',
    annotations: IDEMPOTENT_WRITE,
    ...schema(
      'Turns an idea into a task for an existing agent (`_main` or `<project>.<role>`). Optional type, base, priority, and project. Pipeline, trace, backend, and model are not parameters. Counts against the window. A second promote is a conflict.',
      {
        todo_id: todoId,
        agent: namedAgent,
        type: { type: 'string', enum: [...TASK_TYPE_NAMES] },
        base: { type: 'string', minLength: 1, maxLength: 255 },
        priority: { type: 'integer', minimum: -1000, maximum: 1000 },
        project: projectName,
      },
      ['todo_id', 'agent'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.pilot.promoteTodo(args);
    },
  },
];
