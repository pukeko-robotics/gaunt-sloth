import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { displayInfo } from '@gaunt-sloth/core/utils/consoleUtils.js';
import { GthConfig } from '@gaunt-sloth/core/config.js';
import { currentSubagentScope } from '@gaunt-sloth/core/core/subagentEventChannel.js';
import { emitToolOutput } from '@gaunt-sloth/core/core/toolOutputChannel.js';
import { currentServedOutputScope } from '@gaunt-sloth/core/core/servedOutputScope.js';

const TOOL_NAME = 'gth_status_update';

const toolDefinition = {
  name: TOOL_NAME,
  description: `Gaunt Sloth Status Update Tool. Use this tool to update status in the console. Example: gth_status_update "Working on something important", be brief, feel free to use emojis. Update after using tools.`,
  schema: z.string(),
};

/**
 * Print the status line, or, when a `gth_subagent` child is the caller, send it to the subagent
 * tree instead. A child runs the parent's own instance of this tool (ruling 6), so the check has to
 * live here: printed, a child's status line lands on the parent's screen as if the parent had said
 * it. The notice goes through the tool-output channel, which routes it under the subagent scope.
 *
 * GS2-123 — the same holds for an agent served from inside an interactive session (`/a2a expose`):
 * it runs this tool in the person's process, and printed, its status line would land on their
 * screen. Under a served-output scope the channel sends it to the served agent's status sink.
 */
const toolImpl = (s: string, config?: { toolCall?: { id?: string } }): void => {
  if (currentSubagentScope() || currentServedOutputScope()) {
    emitToolOutput({
      toolCallId: config?.toolCall?.id,
      toolName: TOOL_NAME,
      kind: 'notice',
      text: s,
    });
    return;
  }
  displayInfo(s);
};

export function get(_: GthConfig) {
  return tool(toolImpl, toolDefinition);
}
