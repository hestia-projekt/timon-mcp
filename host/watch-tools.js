/**
 * Optional `alert` on the host tools that launch work.
 * The property is added here so the launch modules stay free of the follow-up.
 */
import { ALERT_PROPERTY } from '../lib/mcp/watch.js';

const LAUNCH = new Set([
  'add_task', 'launch_mission', 'run_pipeline', 'run_workflow', 'decide',
  'fork_mission', 'promote_project_todo',
]);

const SENTENCE = ' Optional alert pushes done, blocked, failed, or question. Absent means passive follow-up only.';

/**
 * @param {object[]} tools
 */
export function installLaunchAlerts(tools) {
  for (const tool of tools) {
    if (!tool || !LAUNCH.has(tool.name)) continue;
    const properties = tool.inputSchema && tool.inputSchema.properties;
    if (!properties || Object.prototype.hasOwnProperty.call(properties, 'alert')) continue;
    properties.alert = ALERT_PROPERTY;
    if (typeof tool.description === 'string' && !tool.description.includes('Optional alert')) {
      tool.description += SENTENCE;
    }
  }
}
