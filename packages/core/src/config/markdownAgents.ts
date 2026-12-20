/**
 * GS2-124 — markdown-defined subagents: `.gsloth/agents/*.md` in the project and in
 * `~/.gsloth/agents/`, each one more source of `gth_subagent` specs beside the `subagents` config
 * entries.
 *
 * A file is YAML frontmatter between two `---` lines, then a body that is the agent's prompt:
 *
 * ```markdown
 * ---
 * description: Finds where a symbol is defined and used.
 * tools: read_file, list_directory
 * ---
 * You search the codebase and answer with file paths and line numbers.
 * ```
 *
 * This module only reads and validates. Which agents a session offers, and the warnings for the
 * rest, are decided in `core/subagentOffer.ts`; the dispatch runs on `gth_subagent`.
 *
 * Every fault is reported per file and never thrown: one bad file must not stop a session or hide
 * the other agents.
 *
 * @module
 */
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import { z } from 'zod';
import { GSLOTH_DIR } from '#src/constants.js';
import { getGlobalGslothDir } from '#src/utils/globalConfigUtils.js';
import { getProjectDir } from '#src/utils/systemUtils.js';

/** The directory under `.gsloth/` that holds agent files, in the project and in the home dir. */
export const MARKDOWN_AGENTS_DIR = 'agents';

/** What a markdown agent's `name` (or its file stem, when `name` is absent) must look like. */
export const MARKDOWN_AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** `model: inherit` means "no override": the base config's own model. */
export const MARKDOWN_AGENT_INHERIT_MODEL = 'inherit';

/**
 * Frontmatter keys that look like a permission and are refused with their own message.
 *
 * **Why they are refused and not ignored.** A subagent's tool calls are judged by the PARENT's live
 * approval rung and the parent's allow and deny lists, every call individually (Andrew's GS2-25
 * rulings 1 and 2). A child's own, stricter rules on top are deferred work. So a file that says
 * `permissions:` or `allowedTools:` would be promising something the runtime does not do, and
 * accepting it silently is the defect GS2-81's principle names: a key the runtime will never
 * honour is refused, not ignored. Honouring them is the deferred work, not this module's. In this
 * format "permissions" means exactly one thing: `tools`, a list that can only narrow.
 */
export const REFUSED_PERMISSION_KEYS: ReadonlySet<string> = new Set([
  'permissions',
  'permissionMode',
  'approvals',
  'approval',
  'rung',
  'allowedTools',
  'disallowedTools',
  'deniedTools',
  'denyTools',
  'middleware',
]);

/** The frontmatter keys this format accepts. Anything else is refused by name. */
const markdownAgentFrontmatterSchema = z.strictObject({
  name: z
    .string()
    .regex(
      MARKDOWN_AGENT_NAME_PATTERN,
      'must be 1 to 64 letters, digits, "-" or "_", starting with a letter or digit'
    )
    .optional(),
  description: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? 'is required (a non-empty string shown to the model)'
          : 'must be a string',
    })
    .trim()
    .min(1, 'is required (a non-empty string shown to the model)'),
  profile: z.string().trim().min(1, 'must be a non-empty profile name').optional(),
  model: z.string().trim().min(1, 'must be a non-empty model id').optional(),
  tools: z
    .union([z.array(z.string().trim().min(1)), z.string()], {
      error: 'must be a list of tool names, or one comma-separated string',
    })
    .optional(),
  availableAsSubagent: z.boolean({ error: 'must be true or false' }).optional(),
});

/** Which directory a file came from. A project file wins over a global file of the same name. */
export type MarkdownAgentScope = 'project' | 'global';

/** One valid agent file. */
export interface MarkdownAgentSpec {
  /** The name the model selects it by: frontmatter `name`, else the file stem. */
  readonly name: string;
  readonly description: string;
  /** A named profile resolved as the base config; absent means the session's own config. */
  readonly profile?: string;
  /** A model id applied to the base config's provider; absent for none or `inherit`. */
  readonly model?: string;
  /**
   * The standing narrowing of the child's tools. Absent means every tool the child would otherwise
   * get; empty means none. It can only filter, never add (see `selectSubagentTools`).
   */
  readonly tools?: readonly string[];
  readonly availableAsSubagent?: boolean;
  /** The body: the agent's prompt, appended to the child's system prompt. */
  readonly prompt: string;
  /** The file's absolute path. */
  readonly source: string;
  /** The path shown to the user: absolute for a global file, project-relative for a project one. */
  readonly displayPath: string;
  readonly scope: MarkdownAgentScope;
}

/** One file that was refused while loading, with the field at fault. */
export interface MarkdownAgentFault {
  /** The name the file would have had (its frontmatter `name` when readable, else its stem). */
  readonly name: string;
  readonly source: string;
  readonly displayPath: string;
  readonly scope: MarkdownAgentScope;
  /** The field at fault: a frontmatter key, or `frontmatter` / `body` / `file` for the structure. */
  readonly field: string;
  readonly reason: string;
}

/** {@link discoverMarkdownAgents}'s result. */
export interface MarkdownAgentDiscovery {
  /** Valid agents, project first, each directory sorted by file name; shadowed ones removed. */
  readonly agents: readonly MarkdownAgentSpec[];
  readonly faults: readonly MarkdownAgentFault[];
  /** Global files hidden by a project file of the same name. Reported at debug level only. */
  readonly shadowed: readonly MarkdownAgentSpec[];
}

export interface DiscoverMarkdownAgentsOptions {
  /** The project dir. Defaults to `getProjectDir()`. */
  projectDir?: string;
  /** The global `.gsloth` dir. Defaults to `getGlobalGslothDir()`. */
  globalGslothDir?: string;
  /** A `--global` run reads only the home dir, as it bypasses project config. */
  global?: boolean;
}

/** The empty discovery, for callers and specs that must not read any directory. */
export const NO_MARKDOWN_AGENTS: MarkdownAgentDiscovery = Object.freeze({
  agents: [],
  faults: [],
  shadowed: [],
});

/** A file's identity, before it is parsed. */
export interface MarkdownAgentFileRef {
  readonly source: string;
  readonly displayPath: string;
  readonly scope: MarkdownAgentScope;
  readonly stem: string;
}

/** {@link parseMarkdownAgent}'s result: the agent, or the one fault that refused the file. */
export type MarkdownAgentParseResult =
  { ok: true; spec: MarkdownAgentSpec } | { ok: false; fault: MarkdownAgentFault };

const FRONTMATTER_DELIMITER = /^---[ \t]*$/;

/**
 * Split a file into its frontmatter text and body. CRLF is accepted (Windows) and a leading BOM is
 * dropped. `undefined` when the file does not open with a `---` line closed by another.
 */
function splitFrontmatter(text: string): { frontmatter: string; body: string } | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!FRONTMATTER_DELIMITER.test(lines[0] ?? '')) return undefined;
  const close = lines.findIndex((line, index) => index > 0 && FRONTMATTER_DELIMITER.test(line));
  if (close < 0) return undefined;
  return {
    frontmatter: lines.slice(1, close).join('\n'),
    body: lines.slice(close + 1).join('\n'),
  };
}

/** The tool names a `tools` value names: a list as given, or a comma-separated string split. */
function toolList(value: readonly string[] | string): string[] {
  const items = typeof value === 'string' ? value.split(',') : value;
  return [...new Set(items.map((item) => item.trim()).filter((item) => item.length > 0))];
}

/** Parse one agent file's text. Exported for specs; discovery reads the file and calls this. */
export function parseMarkdownAgent(
  text: string,
  file: MarkdownAgentFileRef
): MarkdownAgentParseResult {
  const fault = (field: string, reason: string, name = file.stem): MarkdownAgentParseResult => ({
    ok: false,
    fault: {
      name,
      source: file.source,
      displayPath: file.displayPath,
      scope: file.scope,
      field,
      reason,
    },
  });

  const parts = splitFrontmatter(text);
  if (!parts) {
    return fault(
      'frontmatter',
      'is missing: the file must open with a "---" line and close the frontmatter with another'
    );
  }

  let data: unknown;
  try {
    data = parseYaml(parts.frontmatter);
  } catch (error) {
    if (error instanceof YAMLParseError) {
      // The frontmatter starts on the file's second line.
      const line = error.linePos?.[0]?.line;
      const summary = error.message.split('\n')[0].replace(/ at line \d+, column \d+:?$/, '');
      return fault(
        'frontmatter',
        `is not valid YAML${line !== undefined ? ` (line ${line + 1})` : ''}: ${summary}`
      );
    }
    return fault('frontmatter', `could not be read: ${String(error)}`);
  }
  if (data === null || data === undefined) data = {};
  if (typeof data !== 'object' || Array.isArray(data)) {
    return fault('frontmatter', 'must be a set of "key: value" lines');
  }

  const record = data as Record<string, unknown>;
  const declaredName =
    typeof record.name === 'string' && record.name.length > 0 ? record.name : file.stem;

  for (const key of Object.keys(record)) {
    if (REFUSED_PERMISSION_KEYS.has(key)) {
      return fault(
        key,
        "is not supported: a subagent's tool calls are judged by the parent session's approval " +
          'rules. Use "tools" to narrow what the subagent can call',
        declaredName
      );
    }
  }

  const parsed = markdownAgentFrontmatterSchema.safeParse(record);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === 'unrecognized_keys') {
      return fault(
        issue.keys[0],
        'is not a supported key (supported: name, description, profile, model, tools, ' +
          'availableAsSubagent)',
        declaredName
      );
    }
    return fault(String(issue.path[0] ?? 'frontmatter'), issue.message, declaredName);
  }
  const fm = parsed.data;

  const name = fm.name ?? file.stem;
  if (fm.name === undefined && !MARKDOWN_AGENT_NAME_PATTERN.test(name)) {
    return fault(
      'name',
      'is absent and the file name is not a valid agent name: set "name" to 1 to 64 letters, ' +
        'digits, "-" or "_", starting with a letter or digit'
    );
  }

  const prompt = parts.body.trim();
  if (prompt.length === 0) {
    return fault('body', 'is empty: the text after the frontmatter is the agent prompt', name);
  }

  const model =
    fm.model !== undefined && fm.model !== MARKDOWN_AGENT_INHERIT_MODEL ? fm.model : undefined;
  return {
    ok: true,
    spec: {
      name,
      description: fm.description,
      ...(fm.profile !== undefined ? { profile: fm.profile } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(fm.tools !== undefined ? { tools: toolList(fm.tools) } : {}),
      ...(fm.availableAsSubagent !== undefined
        ? { availableAsSubagent: fm.availableAsSubagent }
        : {}),
      prompt,
      source: file.source,
      displayPath: file.displayPath,
      scope: file.scope,
    },
  };
}

/** The `.md` files directly in `dir`, sorted by name. A missing directory has none. */
function listAgentFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Read and parse every agent file in one directory. Duplicate names inside it are faults. */
function loadDirectory(
  dir: string,
  scope: MarkdownAgentScope,
  display: (source: string) => string
): { agents: MarkdownAgentSpec[]; faults: MarkdownAgentFault[] } {
  const agents: MarkdownAgentSpec[] = [];
  const faults: MarkdownAgentFault[] = [];
  const seen = new Map<string, MarkdownAgentSpec>();
  for (const fileName of listAgentFiles(dir)) {
    const source = resolve(dir, fileName);
    const file: MarkdownAgentFileRef = {
      source,
      displayPath: display(source),
      scope,
      stem: fileName.slice(0, -'.md'.length),
    };
    let text: string;
    try {
      text = readFileSync(source, 'utf8');
    } catch (error) {
      faults.push({
        name: file.stem,
        source,
        displayPath: file.displayPath,
        scope,
        field: 'file',
        reason: `could not be read: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    const result = parseMarkdownAgent(text, file);
    if (!result.ok) {
      faults.push(result.fault);
      continue;
    }
    const earlier = seen.get(result.spec.name);
    if (earlier) {
      faults.push({
        name: result.spec.name,
        source,
        displayPath: file.displayPath,
        scope,
        field: 'name',
        reason: `"${result.spec.name}" is already used by ${earlier.displayPath}`,
      });
      continue;
    }
    seen.set(result.spec.name, result.spec);
    agents.push(result.spec);
  }
  return { agents, faults };
}

/**
 * Find and load every agent file: `<projectDir>/.gsloth/agents/*.md`, then
 * `~/.gsloth/agents/*.md`. Direct children only. A project agent hides a global agent of the same
 * name, mirroring config layering, where project overrides global. When the project dir IS the
 * home dir the two directories are one, and it is read once, as the global one.
 */
export function discoverMarkdownAgents(
  options: DiscoverMarkdownAgentsOptions = {}
): MarkdownAgentDiscovery {
  const globalGslothDir = options.globalGslothDir ?? getGlobalGslothDir();
  const globalDir = resolve(globalGslothDir, MARKDOWN_AGENTS_DIR);
  const projectRoot = options.projectDir ?? getProjectDir();
  const projectDir = resolve(projectRoot, GSLOTH_DIR, MARKDOWN_AGENTS_DIR);

  const project =
    options.global || projectDir === globalDir
      ? { agents: [], faults: [] }
      : loadDirectory(projectDir, 'project', (source) => relative(projectRoot, source));
  const global = loadDirectory(globalDir, 'global', (source) => source);

  const projectNames = new Set(project.agents.map((agent) => agent.name));
  const shadowed = global.agents.filter((agent) => projectNames.has(agent.name));
  return {
    agents: [...project.agents, ...global.agents.filter((agent) => !projectNames.has(agent.name))],
    faults: [...project.faults, ...global.faults],
    shadowed,
  };
}
