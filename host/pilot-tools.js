/**
 * Host-only pilot tools. One import in `host/mission-tools.js` mounts them.
 * They are absent when the plugin runs inside the daemon.
 */
import { BOARD_TOOLS } from './board-tools.js';
import { MEMORY_TOOLS } from './memory-tools.js';
import { MISSION_EXTRA_TOOLS } from './mission-extra-tools.js';
import { NOTIFY_TOOLS } from './notify-tools.js';
import { ROUTINE_WRITE_TOOLS } from './routine-write-tools.js';
import { TRIGGER_TOOLS } from './trigger-tools.js';
import { WORKSPACE_TOOLS } from './workspace-tools.js';

export const PILOT_TOOLS = [
  ...MISSION_EXTRA_TOOLS,
  ...BOARD_TOOLS,
  ...MEMORY_TOOLS,
  ...NOTIFY_TOOLS,
  ...TRIGGER_TOOLS,
  ...ROUTINE_WRITE_TOOLS,
  ...WORKSPACE_TOOLS,
];
