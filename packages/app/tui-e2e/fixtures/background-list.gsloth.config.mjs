/**
 * [[EXT-220]] PTY e2e config: a REAL lean `code` session in the Ink TUI whose scripted model starts
 * one background command per user message, so `/background` can list, show and stop real processes.
 *
 * The model, by the newest message it is handed:
 *
 * - **a user message** → it calls `run_shell_command` with `background: true`. The command prints
 *   `bg:printed:alpha` for a message containing "alpha" and `bg:printed:beta` otherwise, so the
 *   test can tell whose output a view shows. The text is joined at run time, so it is on screen
 *   only when the command's OUTPUT is, never because its command line is;
 * - **the tool result** (the detach answer) → it answers `bg-started-marker`;
 * - **the harness notice** → `bg-user-stop-seen` when the notice says the USER stopped the command
 *   (the wording a stop from `/background` gives the agent), else `bg-ended-marker`. It calls
 *   nothing, which is what stops a loop: the notice rides the human role.
 *
 * Each command runs until a sentinel file exists (`GTH_E2E_BG_SENTINEL`, written with forward
 * slashes inside a single-quoted JavaScript string in `node -e "..."`, the quoting the
 * `background-count` fixture uses for POSIX shells and cmd.exe alike), or two minutes pass. The
 * cases stop them with `/background` before that; the session's end kills the rest.
 *
 * `bypass` because approvals are not the subject.
 */
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';

/** The model's answer once a command is in the background. */
export const STARTED_MARKER = 'bg-started-marker';
/** The model's answer to a harness notice about an end it did not cause and the user did not. */
export const ENDED_MARKER = 'bg-ended-marker';
/** The model's answer to a harness notice saying the user stopped the command. */
export const USER_STOP_SEEN_MARKER = 'bg-user-stop-seen';
/** What the agent is told when the user stops a command from `/background`. */
const USER_STOP_WORDING = 'was stopped by the user from the /background command';

/** The out-of-band mark a harness notice carries (`HARNESS_NOTICE_KWARG` in core). */
const HARNESS_NOTICE_KWARG = 'gth_harness_notice';

function backgroundCommand(name) {
  const sentinel = (process.env.GTH_E2E_BG_SENTINEL ?? '').replace(/\\/g, '/');
  if (!sentinel) throw new Error('GTH_E2E_BG_SENTINEL is not set');
  const js =
    // Joined at run time, so the printed text never appears literally in the command line that
    // the list rows, the Executing notice and the output view's `$` line all show.
    `console.log(['bg','printed','${name}'].join(':'));` +
    "const fs=require('fs');" +
    `setInterval(()=>{if(fs.existsSync('${sentinel}'))process.exit(0)},100);` +
    'setTimeout(()=>process.exit(0),120000)';
  return `node -e "${js}"`;
}

const textOf = (message) =>
  typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');

class BackgroundListModel extends BaseChatModel {
  callCount = 0;
  _llmType() {
    return 'scripted-bg-list-e2e';
  }
  bindTools() {
    return this;
  }

  async _generate(messages) {
    this.callCount += 1;
    const last = messages[messages.length - 1];
    let message;
    if (last?.additional_kwargs?.[HARNESS_NOTICE_KWARG] === true) {
      message = new AIMessage(
        textOf(last).includes(USER_STOP_WORDING) ? USER_STOP_SEEN_MARKER : ENDED_MARKER
      );
    } else if (ToolMessage.isInstance(last)) {
      message = new AIMessage(STARTED_MARKER);
    } else {
      const name = textOf(last).includes('alpha') ? 'alpha' : 'beta';
      message = new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'run_shell_command',
            args: { command: backgroundCommand(name), background: true },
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
    llm: new BackgroundListModel({}),
    modelDisplayName: 'scripted-bg-list-e2e',
    writeOutputToFile: false,
    approvals: 'bypass',
  };
}
