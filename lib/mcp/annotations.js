/**
 * MCP tool annotations. The spec treats an omitted `destructiveHint` as true,
 * so every published tool sets the three hints explicitly.
 * A tool may carry its own `annotations`. Otherwise the name is looked up here.
 * A name with neither fails closed when the list is built.
 */

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
const WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
const IDEMPOTENT_WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
const DESTROY = Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });

/** @type {Readonly<Record<string, { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean }>>} */
export const ANNOTATIONS = Object.freeze({
  ask_main: WRITE,
  get_reply: READ,
  wait: READ,
  list_missions: READ,
  list_tasks: READ,
  create_task: WRITE,
  fonctionnement: READ,
  get_updates: IDEMPOTENT_WRITE,
  list_watches: READ,
  unwatch: DESTROY,
  watch: IDEMPOTENT_WRITE,
  set_alert: IDEMPOTENT_WRITE,
  clear_alert: IDEMPOTENT_WRITE,
  list_alerts: READ,
  watch_until: IDEMPOTENT_WRITE,
  list_all_missions: READ,
  get_mission_state: READ,
  get_mission_message: READ,
  send_mission: WRITE,
  steer_mission: WRITE,
  interrupt_mission: IDEMPOTENT_WRITE,
  stop_mission: DESTROY,
  stop_scope: DESTROY,
  launch_mission: WRITE,
  list_all_tasks: READ,
  get_task: READ,
  add_task: WRITE,
  update_task: IDEMPOTENT_WRITE,
  move_task: IDEMPOTENT_WRITE,
  list_projects: READ,
  list_agents: READ,
  get_agent: READ,
  send_agent: WRITE,
  list_pipelines: READ,
  get_pipeline: READ,
  run_pipeline: WRITE,
  get_pipeline_run: READ,
  list_workflows: READ,
  get_workflow: READ,
  list_workflow_runs: READ,
  run_workflow: WRITE,
  list_routines: READ,
  get_routine: READ,
  list_pending: READ,
  answer_question: IDEMPOTENT_WRITE,
  resolve_approval: IDEMPOTENT_WRITE,
  list_decisions: READ,
  realise: READ,
  en_cours: READ,
  plan: READ,
});

const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint'];

/**
 * @param {unknown} raw
 * @returns {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean } | null}
 */
function hintsOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const key of HINTS) {
    const value = /** @type {Record<string, unknown>} */ (raw)[key];
    if (typeof value !== 'boolean') return null;
    out[key] = value;
  }
  return /** @type {{ readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean }} */ (out);
}

/**
 * The object `tools/list` returns. The three hint booleans come from the tool
 * when it sets all three, otherwise from the closed map. A name with neither
 * fails closed. `openWorldHint` is always true: every tool talks to Timon.
 * @param {{ name: string, description: string, inputSchema: object, annotations?: object }} tool
 */
export function publishedTool(tool) {
  const hints = hintsOf(tool.annotations) ?? ANNOTATIONS[tool.name];
  if (!hints) throw new Error(`missing annotations: ${tool.name}`);
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { ...hints, openWorldHint: true },
  };
}
