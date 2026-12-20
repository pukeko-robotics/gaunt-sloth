/**
 * @packageDocumentation
 * Built-in tools config. {@link AVAILABLE_BUILT_IN_TOOLS} has a list of available tools.
 */
import GthFileSystemToolkit from '#src/tools/GthFileSystemToolkit.js';
import { StructuredToolInterface } from '@langchain/core/tools';
import {
  GthDevToolsConfig,
  GthConfig,
  CustomToolsConfig,
  getEffectiveDevToolsConfig,
  normalizeBuiltInTools,
  isBuiltInToolEntryEnabled,
  isFilesystemToolRegistered,
  EXTERNALLY_EMITTED_BUILT_IN_TOOL_NAMES,
  type FilesystemToolsConfig,
} from '@gaunt-sloth/core/config.js';
import { displayWarning } from '@gaunt-sloth/core/utils/consoleUtils.js';
import { getCurrentWorkDir } from '@gaunt-sloth/core/utils/systemUtils.js';
import { GthCommand } from '@gaunt-sloth/core/core/types.js';
import GthDevToolkit from '#src/tools/GthDevToolkit.js';
import GthCustomToolkit, { type CustomToolValidationFailure } from '#src/tools/GthCustomToolkit.js';
import { resolveCommandEnvPolicy, type CommandEnvPolicy } from '#src/tools/shell/env.js';

/**
 * Available built-in tools may be configured in JSON config, see `builtInTools` of {@link @gaunt-sloth/core!config/types.GthConfig | GthConfig}.
 *
 * Does not include `filesystem`, because filesystem has its own config in {@link @gaunt-sloth/core!config/types.GthConfig | GthConfig}.
 */
export const AVAILABLE_BUILT_IN_TOOLS = {
  /**
   * Reference tool. Simply prints provided argument to the screen.
   */
  gth_status_update: '#src/tools/gthStatusUpdateTool.js',
  /**
   * Web fetch tool.
   */
  gth_web_fetch: '#src/tools/gthWebFetchTool.js',
  /**
   * AG-UI A2UI surface tool: lets the agent render an A2UI surface in the web client.
   */
  show_a2ui_surface: '#src/tools/showA2UISurfaceTool.js',
  /**
   * Checklist / todo planning tool for the lean agent (the `write_todos` equivalent). Enabled
   * by default (see {@link @gaunt-sloth/core!config/defaults.DEFAULT_CONFIG | DEFAULT_CONFIG}); disable by setting your own `builtInTools`.
   */
  gth_checklist: '#src/tools/gthChecklistTool.js',
  /**
   * Content-search (grep) tool: ripgrep-backed regex search over file CONTENTS, with an
   * in-process JS fallback when `rg` is absent. Permission-light (no shell approval) and
   * available in every mode. Named `gth_grep` rather than `grep` so it cannot collide with a
   * built-in a graph builder registers under that name. Enabled by default (see `DEFAULT_CONFIG.builtInTools`, GS2-51); disable
   * with `{ "builtInTools": { "gth_grep": { "enabled": false } } }`. Its searched corpus is
   * selectable via the `fileSet` tool-config key (`gitignore` default / `all`).
   */
  gth_grep: '#src/tools/gthGrepTool.js',
} as const;

/**
 * Get default tools based on filesystem and built-in tools configuration
 */
export async function getDefaultTools(
  config: GthConfig,
  command?: GthCommand
): Promise<StructuredToolInterface[]> {
  const filesystemTools = filterFilesystemTools(
    config.filesystem,
    config.aiignore,
    config.binaryFormats
  );
  const builtInTools = await getBuiltInTools(config);
  // Dev tools (run commands etc.) are available to the interactive `code` command and to the
  // scripted `exec` command — both are "do-the-job" runs. `ask --write` (config.askWriteMode) opts
  // `ask` into the same do-the-job tools. CFG-18: the dev/shell config is resolved from the unified
  // `builtInTools` registry by the shared core resolver (was per-command `devTools`).
  const askWrite = command === 'ask' && config.askWriteMode === true;
  const devToolConfig = getEffectiveDevToolsConfig(config, command);
  // EXT-126: one `commandEnv` setting, resolved once and handed to BOTH spawn sites, so the shell
  // tool and custom tools cannot disagree about what a spawned command inherits. Every mode
  // (interactive, exec/code, AG-UI, ACP) builds its tools here via `createResolvers`.
  const commandEnv = resolveCommandEnvPolicy(config.commandEnv);
  const devTools = await filterDevTools(askWrite ? 'code' : command, devToolConfig, commandEnv);
  const customTools = getCustomTools(config, command, commandEnv);
  return [...filesystemTools, ...devTools, ...customTools, ...builtInTools];
}

async function filterDevTools(
  command: GthCommand | undefined,
  devToolConfig: GthDevToolsConfig | undefined,
  commandEnv: CommandEnvPolicy
): Promise<StructuredToolInterface[]> {
  // Dev tools only apply to the do-the-job commands (`code` / `exec`; `ask --write` is mapped
  // to `code` by the caller). EXT-12: for `code` the toolkit is constructed even when no
  // devTools config is present, so the shell tool's absent-config default (ON in `code`) can
  // emit `run_shell_command` (still gated). For `exec` we keep the prior behaviour — no config
  // means no dev tools — by short-circuiting when the config is absent.
  if (command !== 'code' && command !== 'exec') {
    return [];
  }
  if (command === 'exec' && !devToolConfig) {
    return [];
  }
  // Pass the command so GthDevToolkit resolves the shell default for the active mode.
  const toolkit = new GthDevToolkit(devToolConfig ?? {}, command, commandEnv);
  return [...toolkit.getTools()];
}

/**
 * Get custom tools based on configuration.
 * Supports global customTools and per-command overrides.
 */
function getCustomTools(
  config: GthConfig,
  command: GthCommand | undefined,
  commandEnv: CommandEnvPolicy
): StructuredToolInterface[] {
  // Determine which custom tools to use
  let toolsConfig: CustomToolsConfig | false | undefined;

  if (command && config.commands?.[command]) {
    const cmdConfig = config.commands[command];
    // Check if command has customTools override
    if ('customTools' in cmdConfig) {
      toolsConfig = cmdConfig.customTools;
    } else {
      // No override, use root-level
      toolsConfig = config.customTools;
    }
  } else {
    // No command specified or no command config, use root-level
    toolsConfig = config.customTools;
  }

  // If explicitly disabled or empty, return no tools
  if (toolsConfig === false || !toolsConfig || Object.keys(toolsConfig).length === 0) {
    return [];
  }

  // Create toolkit with the determined config
  const toolkit = new GthCustomToolkit(toolsConfig, commandEnv, {
    onValidationFailure: customToolValidationFailureFor(command),
  });
  return toolkit.getTools();
}

/**
 * Whether a custom tool whose arguments fail validation asks the console or is refused, decided
 * from the command the tools are built for.
 *
 * `api` is refused: it is the command of every runner that serves a remote caller (`gth api a2a`,
 * `gth api ag-ui`, and the agent `/a2a expose` serves from inside an interactive session), and
 * none of those has a person at its keyboard who asked for the call. Every other command keeps the
 * prompt.
 *
 * Decided from the command, not from `stdin.isTTY`: a server started from a terminal has a TTY on
 * stdin, and `/a2a expose` runs inside a session whose stdin is a TTY that belongs to someone else.
 * A TTY says a console exists, not that its owner is the one this call is for. The command says
 * who the run serves, which is the question here.
 */
export function customToolValidationFailureFor(
  command: GthCommand | undefined
): CustomToolValidationFailure {
  return command === 'api' ? 'refuse' : 'prompt';
}

/**
 * Filter filesystem tools based on configuration.
 *
 * The decision itself lives in core ({@link isFilesystemToolRegistered}) rather than here, because
 * the system-prompt notes need the same answer: a note that names a tool this filter did not
 * register tells the model to call something that does not exist. Each tool is judged by the
 * read/write class the toolkit stamped on it (`gthFileSystemType`), so the class is read from the
 * tool rather than from a second table of names.
 */
function filterFilesystemTools(
  filesystemConfig: FilesystemToolsConfig,
  aiignoreConfig?: {
    enabled?: boolean;
    patterns?: string[];
  },
  binaryFormats?: GthConfig['binaryFormats']
): StructuredToolInterface[] {
  const toolkit = new GthFileSystemToolkit({
    allowedDirectories: [getCurrentWorkDir()],
    aiignoreConfig,
    binaryFormats,
  });
  return toolkit.getTools().filter((tool) =>
    isFilesystemToolRegistered(
      filesystemConfig,
      tool.name,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (tool as any).gthFileSystemType
    )
  );
}

/**
 * Get built-in tools based on configuration
 */
async function getBuiltInTools(config: GthConfig): Promise<StructuredToolInterface[]> {
  const tools: StructuredToolInterface[] = [];

  // CFG-18: `builtInTools` may be a string[] or the widened registry — normalize to a name→value
  // lookup. Tools constructed OUTSIDE this loader are skipped here: the dev/shell tools (run_*,
  // run_shell_command) come from GthDevToolkit, and gth_gh_read_file is built by the review module
  // with the PR context bound in. A registry entry for one of them is legitimate config, not an
  // unknown built-in, and warning about it would fire on every command — including the ones that
  // never load the tool.
  const registry = normalizeBuiltInTools(config.builtInTools);

  for (const [toolName, value] of Object.entries(registry)) {
    if (EXTERNALLY_EMITTED_BUILT_IN_TOOL_NAMES.includes(toolName)) {
      continue;
    }
    if (!isBuiltInToolEntryEnabled(value)) {
      continue;
    }
    if (toolName in AVAILABLE_BUILT_IN_TOOLS) {
      try {
        const tool = await import(
          AVAILABLE_BUILT_IN_TOOLS[toolName as keyof typeof AVAILABLE_BUILT_IN_TOOLS]
        );
        tools.push(tool.get(config));
      } catch (error) {
        displayWarning(`Failed to load built-in tool '${toolName}': ${error}`);
      }
    } else {
      displayWarning(`Unknown built-in tool: ${toolName}`);
    }
  }

  return tools;
}
