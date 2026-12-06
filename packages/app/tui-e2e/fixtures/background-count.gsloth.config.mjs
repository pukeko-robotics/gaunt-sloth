/**
 * [[EXT-219]] PTY e2e config: a REAL lean `code` session in the Ink TUI whose scripted model starts
 * one background command, so the status bar's `bg: N` segment can be watched appearing and going.
 *
 * The model, by the newest message it is handed:
 *
 * - **a user message** → it calls `run_shell_command` with `background: true`;
 * - **the tool result** (the detach answer) → it answers `bg-started-marker`;
 * - **the harness notice** that the command ended → it answers `bg-ended-marker` and calls nothing.
 *   This branch is what stops a loop: the notice rides the human role, so a model that only asked
 *   "is the last message a tool result?" would start another command on every notice.
 *
 * **The command's end is deterministic, not timed.** It polls for a sentinel file the test creates
 * once it has seen `bg: 1`, and exits then. The path comes from `GTH_E2E_BG_SENTINEL` in the session's
 * environment, written with forward slashes inside a single-quoted JavaScript string in
 * `node -e "..."`, the form the other fixtures use because it quotes the same in POSIX shells and
 * cmd.exe. A two-minute cap makes it exit on its own if the sentinel never comes; the session's
 * end kills it before then in any case.
 *
 * `bypass` because approvals are not the subject: the rung would put the command to a human.
 */
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';

/** The model's answer once the command is in the background. */
export const STARTED_MARKER = 'bg-started-marker';
/** The model's answer to the harness notice that the command ended. */
export const ENDED_MARKER = 'bg-ended-marker';

/** The out-of-band mark a harness notice carries (`HARNESS_NOTICE_KWARG` in core). */
const HARNESS_NOTICE_KWARG = 'gth_harness_notice';

function backgroundCommand() {
  const sentinel = (process.env.GTH_E2E_BG_SENTINEL ?? '').replace(/\\/g, '/');
  if (!sentinel) throw new Error('GTH_E2E_BG_SENTINEL is not set');
  const js =
    "const fs=require('fs');" +
    `setInterval(()=>{if(fs.existsSync('${sentinel}'))process.exit(0)},100);` +
    'setTimeout(()=>process.exit(0),120000)';
  return `node -e "${js}"`;
}

class BackgroundStartingModel extends BaseChatModel {
  callCount = 0;
  _llmType() {
    return 'scripted-bg-e2e';
  }
  bindTools() {
    return this;
  }

  async _generate(messages) {
    this.callCount += 1;
    const last = messages[messages.length - 1];
    let message;
    if (last?.additional_kwargs?.[HARNESS_NOTICE_KWARG] === true) {
      message = new AIMessage(ENDED_MARKER);
    } else if (ToolMessage.isInstance(last)) {
      message = new AIMessage(STARTED_MARKER);
    } else {
      message = new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'run_shell_command',
            args: { command: backgroundCommand(), background: true },
            id: `call-${this.callCount}`,
          },
        ],
      });
    }
    const text = typeof message.content === 'string' ? message.content : '';
    return { generations: [{ message, text }] };
  }
}

export async function configure() {
  return {
    llm: new BackgroundStartingModel({}),
    modelDisplayName: 'scripted-bg-e2e',
    writeOutputToFile: false,
    approvals: 'bypass',
  };
}
