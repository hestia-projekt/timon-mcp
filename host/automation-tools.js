/**
 * Pipeline, workflow, and routine tools for the standalone host. Mounted with
 * the mission tools on `POST /mcp`. `lib/` does not list them, and the manifest
 * does not gain `pipelines:read`, `pipelines:run`, `workflows:read`,
 * `workflows:run`, or `routines:read`: this host does not call `ctx.pipelines`.
 *
 * This file does not create, update, delete, publish, or enable a pipeline,
 * a workflow, or a routine. Routine create and update are separate tools.
 * A run sends the caller's input object and nothing else, and it counts
 * against the host spawn window.
 */
import { READ_ONLY_ANNOTATIONS, writeAnnotations } from '../lib/mcp/tools.js';
import { AUTOMATION_ID, PROJECT_NAME } from './names.js';

const id = { type: 'string', pattern: AUTOMATION_ID.source };
const projectName = { type: 'string', pattern: PROJECT_NAME.source };
const limit = { type: 'integer', minimum: 1, maximum: 100 };
const input = {
  type: 'object',
  description: 'Run inputs only. Backend, model, permission, draft, and overrides are refused.',
};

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

export const AUTOMATION_TOOLS = [
  {
    name: 'list_pipelines',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists pipelines. Use `get_pipeline` for one pipeline and `run_pipeline` to start one. Returns id, name, description, the {{input.name}} keys, and the steps (id, agent, type, deps_on, priority). Prompts, overrides, and the owner are not returned. Release 0.1.8 has no pagination: the host reads at most 8 MiB and returns at most 100 rows (50 when limit is omitted). No query is sent.',
      { limit },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const pipelines = await ctx.automation.listPipelines(args);
      return { pipelines };
    },
  },
  {
    name: 'get_pipeline',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads one pipeline. Use `list_pipelines` for the index and `run_pipeline` to start it. Same projection as the list: no prompt, no override, no owner. The input keys are returned so a run knows what to pass.',
      { pipeline_id: id },
      ['pipeline_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.readPipeline(args.pipeline_id);
    },
  },
  {
    name: 'run_pipeline',
    annotations: writeAnnotations(),
    ...schema(
      'Runs a pipeline. Use `run_workflow` for a workflow and `get_pipeline` to read the input keys first. input is a JSON object of at most 64 KiB and is the only field sent. Backend, model, permission, draft, and overrides are refused, including as keys of input. The call counts against the host spawn window. The result is the run id and the step task ids. Prompts are not returned.',
      { pipeline_id: id, input },
      ['pipeline_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.runPipeline(args.pipeline_id, args.input);
    },
  },
  {
    name: 'get_pipeline_run',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads one pipeline run after `run_pipeline`: the pipeline, when it started, and each step\'s task, agent, type, and status. The run input and the step prompts are not returned.',
      { run_id: id },
      ['run_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.readPipelineRun(args.run_id);
    },
  },
  {
    name: 'list_workflows',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists workflows. Use `get_workflow` for one workflow and `run_workflow` to start the published version. Returns id, slug, name, description, project, enabled, published version, agent, and the last run\'s id and status. The draft (prompts, scripts, node config) and the owner are not returned. Optional project is applied after the read. No query is sent. At most 8 MiB, then at most 100 rows (50 when limit is omitted).',
      { project: projectName, limit },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const workflows = await ctx.automation.listWorkflows(args);
      return { workflows };
    },
  },
  {
    name: 'get_workflow',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads one workflow by id or slug. Use `list_workflows` for the index and `list_workflow_runs` for its runs. Adds the node id and type. Node config, prompts, scripts, and the owner are not returned. runs, node-types, import, and hooks are route words, not ids.',
      { workflow_id: id },
      ['workflow_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.readWorkflow(args.workflow_id);
    },
  },
  {
    name: 'list_workflow_runs',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists the runs of one workflow. Use `get_pipeline_run` for a pipeline run, not a workflow run. Returns id, version, status, start, end, and error. Context, input, trigger, and owner are not returned. No query is sent. At most 8 MiB, then at most 100 rows (50 when limit is omitted).',
      { workflow_id: id, limit },
      ['workflow_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const opts = args.limit === undefined ? {} : { limit: args.limit };
      const runs = await ctx.automation.listWorkflowRuns(args.workflow_id, opts);
      return { runs };
    },
  },
  {
    name: 'run_workflow',
    annotations: writeAnnotations(),
    ...schema(
      'Runs the published version of a workflow. Use `run_pipeline` for a pipeline. input is a JSON object of at most 64 KiB and is the only field sent. draft is refused: the unpublished graph is not run. Backend, model, permission, and overrides are refused. The call counts against the host spawn window. Context and input are not returned.',
      { workflow_id: id, input },
      ['workflow_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.runWorkflow(args.workflow_id, args.input);
    },
  },
  {
    name: 'list_routines',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Lists routines. Use `get_routine` for one routine. There is no tool to run, enable, or disable a routine. Returns id, name, agent, task type, cron, enabled, project, and the run times. The prompt and the owner are not returned. Optional project is applied after the read. No query is sent. At most 8 MiB, then at most 100 rows (50 when limit is omitted).',
      { project: projectName, limit },
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    async run(ctx, args) {
      const routines = await ctx.automation.listRoutines(args);
      return { routines };
    },
  },
  {
    name: 'get_routine',
    annotations: READ_ONLY_ANNOTATIONS,
    ...schema(
      'Reads one routine. Use `list_routines` for the index. Same projection as the list: no prompt, no owner. Does not enable or disable it.',
      { routine_id: id },
      ['routine_id'],
    ),
    /**
     * @param {object} ctx
     * @param {Record<string, unknown>} args
     */
    run(ctx, args) {
      return ctx.automation.readRoutine(args.routine_id);
    },
  },
];
