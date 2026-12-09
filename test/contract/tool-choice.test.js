import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROSTER_TOOLS } from '../../host/agent-tools.js';
import { AUTOMATION_TOOLS } from '../../host/automation-tools.js';
import { DECISION_TOOLS } from '../../host/decision-tools.js';
import { KANBAN_TOOLS } from '../../host/kanban-tools.js';
import { MISSION_TOOLS } from '../../host/mission-tools.js';
import { PENDING_TOOLS } from '../../host/pending-tools.js';
import { PILOT_TOOLS } from '../../host/pilot-tools.js';
import { REPORT_TOOLS } from '../../host/report-tools.js';
import { VIEW_TOOLS } from '../../host/view-tools.js';
import { publishedHostTools } from '../../host/mission-tools.js';
import { publishedTool } from '../../lib/mcp/annotations.js';
import { DOCTRINE_RULE, DOCTRINE_SUMMARY } from '../../lib/mcp/doctrine.js';
import { publishedPluginTools } from '../../lib/mcp/index.js';
import { TOOLS } from '../../lib/mcp/tools.js';

const ALL = [
  ...TOOLS,
  ...MISSION_TOOLS,
  ...KANBAN_TOOLS,
  ...ROSTER_TOOLS,
  ...AUTOMATION_TOOLS,
  ...PENDING_TOOLS,
  ...DECISION_TOOLS,
  ...REPORT_TOOLS,
  ...PILOT_TOOLS,
  ...VIEW_TOOLS,
];

const READ_ONLY = new Set([
  'get_reply', 'wait', 'list_missions', 'list_tasks', 'fonctionnement',
  'list_watches', 'list_alerts',
  'list_all_missions', 'get_mission_state', 'get_mission_message',
  'list_all_tasks', 'get_task',
  'list_projects', 'list_agents', 'get_agent',
  'list_pipelines', 'get_pipeline', 'get_pipeline_run',
  'list_workflows', 'get_workflow', 'list_workflow_runs',
  'list_routines', 'get_routine',
  'list_pending', 'list_decisions',
  'activity_report', 'next_decision',
  'search_missions', 'get_mission_trace',
  'list_project_todos', 'search_memory', 'list_memory_rules',
  'list_triggers', 'list_workspaces',
  'realise', 'en_cours', 'plan',
]);

const DESTRUCTIVE = new Set([
  'stop_mission', 'stop_scope', 'kill_mission', 'delete_task', 'remove_memory_rule',
  'decide',
  'unwatch',
]);

test('every tool tells a model when to use it and whether it writes', () => {
  const names = ALL.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  assert.equal(names.length, 73);
  for (const tool of ALL) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.description.length > 40, true, tool.name);
    const listed = publishedTool(tool);
    assert.equal(typeof listed.annotations, 'object', tool.name);
    assert.equal(listed.annotations.readOnlyHint, READ_ONLY.has(tool.name), tool.name);
    assert.equal(listed.annotations.openWorldHint, true, tool.name);
    assert.equal(listed.annotations.destructiveHint, DESTRUCTIVE.has(tool.name), tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
  const text = Object.fromEntries(publishedHostTools().map((tool) => [tool.name, tool.description]));
  assert.match(text.ask_main, /launch_mission/);
  assert.match(text.ask_main, /send_agent/);
  assert.match(text.launch_mission, /ask_main/);
  assert.match(text.send_agent, /ask_main/);
  assert.match(text.send_mission, /ask_main/);
  assert.match(text.get_reply, /wait/);
  assert.match(text.get_reply, /get_mission_state/);
  assert.match(text.get_mission_message, /get_reply/);
  assert.match(text.list_missions, /list_all_missions/);
  assert.match(text.list_all_missions, /list_missions/);
  assert.match(text.list_tasks, /list_all_tasks/);
  assert.match(text.list_tasks, /get_task/);
  assert.match(text.create_task, /add_task/);
  assert.match(text.add_task, /create_task/);
  assert.match(text.list_pending, /answer_question/);
  assert.match(text.list_pending, /resolve_approval/);
  assert.match(text.answer_question, /resolve_approval/);
  assert.match(text.resolve_approval, /answer_question/);
  assert.match(text.list_decisions, /list_pending/);
  assert.match(text.run_pipeline, /run_workflow/);
  assert.match(text.run_workflow, /run_pipeline/);
  assert.equal(text.stop_mission.includes('stop_scope'), true);
  assert.equal(text.move_task.includes('update_task'), true);
  const plugin = Object.fromEntries(publishedPluginTools().map((tool) => [tool.name, tool.description]));
  for (const name of ['ask_main', 'create_task']) {
    assert.equal(plugin[name].includes(DOCTRINE_RULE), true, `plugin ${name}`);
  }
  for (const name of ['ask_main', 'create_task', 'launch_mission', 'add_task', 'send_agent', 'fork_mission']) {
    assert.equal(text[name].includes(DOCTRINE_RULE), true, `host ${name}`);
  }
  assert.match(DOCTRINE_RULE, /`_main`/);
  assert.match(DOCTRINE_RULE, /`<project>\.main`/);
  assert.match(DOCTRINE_RULE, /one Kanban/);
  assert.match(DOCTRINE_RULE, /permanent or ephemeral/);
  assert.match(DOCTRINE_RULE, /`fonctionnement`/);
  // The summary and the rule name the workspace orchestrator the same way.
  for (const text of [DOCTRINE_SUMMARY, DOCTRINE_RULE]) {
    assert.equal(text.includes('`<project>.main`'), true);
    assert.equal(text.includes('`harness.main`'), true);
    assert.equal(text.includes('<workspace>.main'), false);
  }
});

test('a description names only a tool that same mode publishes', () => {
  const modes = [
    ['plugin', publishedPluginTools()],
    ['host', publishedHostTools()],
  ];
  const known = new Set(modes.flatMap(([, tools]) => tools.map((tool) => tool.name)));
  assert.equal(modes[0][1].length, 15);
  assert.equal(modes[1][1].length, 73);
  for (const [mode, tools] of modes) {
    const published = new Set(tools.map((tool) => tool.name));
    for (const tool of tools) {
      for (const name of known) {
        const mentioned = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(tool.description);
        assert.equal(mentioned && !published.has(name), false, `${mode} ${tool.name} mentions ${name}`);
      }
    }
  }
  const plugin = Object.fromEntries(modes[0][1].map((tool) => [tool.name, tool.description]));
  assert.equal(plugin.ask_main.includes('launch_mission'), false);
  assert.equal(plugin.ask_main.includes('send_agent'), false);
  assert.equal(plugin.get_reply.includes('get_mission_state'), false);
  assert.equal(plugin.list_missions.includes('list_all_missions'), false);
  assert.equal(plugin.list_tasks.includes('get_task'), false);
  assert.equal(plugin.create_task.includes('add_task'), false);
});
