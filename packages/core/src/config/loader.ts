/**
 * @packageDocumentation
 * Configuration discovery + the layered load/merge pipeline (global + project layers,
 * format fall-through JSON → JSONC → JS → MJS, schema validation, deep-merge with defaults).
 * Extracted from the former `config.ts` god-file; behaviour is unchanged.
 */
import {
  GSLOTH_DIR,
  GSLOTH_SETTINGS_DIR,
  USER_PROJECT_CONFIG_JS,
  USER_PROJECT_CONFIG_JSON,
  USER_PROJECT_CONFIG_JSONC,
  USER_PROJECT_CONFIG_MJS,
  USER_PROJECT_CONFIG_TS,
} from '#src/constants.js';
import { StatusLevel } from '#src/core/types.js';
import {
  displayDebug,
  displayError,
  displayInfo,
  displayWarning,
  setConsoleLevel,
} from '#src/utils/consoleUtils.js';
import {
  findApprovalsGrammarIssues,
  findApprovalsRaterProfiles,
  findDeprecatedConfigIssues,
  findUndeliverableBinaryFormatIssues,
  findUnknownTopLevelKeys,
  formatConfigValidationError,
  evalReportersSchema,
  evalToolCallArgsSchema,
  evalToolCoverageSchema,
  formatDeprecatedConfigIssues,
  isRecordConfig,
  rawGthConfigSchema,
  unresolvedRaterProfileMessage,
  validateRawGthConfig,
  type RawConfigValidationResult,
} from '#src/config/schema.js';
import { parseJsonc } from '#src/config/jsonc.js';
import { isMissingProviderKeyError, MissingProviderKeyError } from '#src/config/providerKeys.js';
import { ConfigDiscoveryError, isConfigDiscoveryError } from '#src/config/configDiscovery.js';
import { getGslothConfigReadPath, importExternalFile } from '#src/utils/fileUtils.js';
import { getGlobalGslothConfigReadPath, getGlobalGslothDir } from '#src/utils/globalConfigUtils.js';
import { globalPromptDir } from '#src/config/globalPromptDir.js';
import {
  env,
  getCurrentWorkDir,
  isStdoutTTY,
  isTTY,
  setProjectDir,
  setUseColour,
} from '#src/utils/systemUtils.js';
import { resolveUseColour } from '#src/config/colour.js';
import { resolveUseMouse } from '#src/config/mouse.js';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { DEFAULT_CONFIG } from '#src/config/defaults.js';
import { isSecretReference } from '#src/config/secretRef.js';
import type {
  CommandLineConfigOverrides,
  ConsoleLevelInput,
  EvalToolCoverageConfig,
  GthConfig,
  LLMConfig,
  RawGthConfig,
} from '#src/config/types.js';

/**
 * CFG-56 — where a profile NAMED FROM INSIDE a config layer (`extends`, `approvals.rater.profile`)
 * is allowed to resolve. `globalOnly` restricts the lookup to
 * `~/.gsloth/.gsloth-settings/<name>/`, which is what a `--global` run must do: resolving such a
 * name up-tree would readmit the project config that `--global` exists to bypass. Absent/false
 * keeps the ordinary up-tree project walk.
 *
 * Spelled inline (not by this name) in the module's EXPORTED signatures, so the package's public
 * type surface gains no name for what is an internal scoping detail.
 */
interface ProfileScopeOptions {
  globalOnly?: boolean;
}

/**
 * CFG-56 — the identity profile the GLOBAL layer is read under, which is NOT simply
 * `identityProfile`: only a `--global` run relocates the global layer into
 * `~/.gsloth/.gsloth-settings/<name>/`. Without `--global`, `-i <name>` selects a PROJECT-layer
 * directory and the global layer stays the plain `~/.gsloth/.gsloth.config.*` — which is exactly
 * what a run does (`applyGlobalConfigBase` reads it with no profile). Every reader of the
 * global layer goes through this so the diagnostics (`gth config validate`, the `tui` reader,
 * first-run detection) cannot scope it differently from the run.
 */
function globalLayerProfile(
  commandLineConfigOverrides: CommandLineConfigOverrides
): string | undefined {
  return commandLineConfigOverrides.global ? commandLineConfigOverrides.identityProfile : undefined;
}

/**
 * The `~/.gsloth/.gsloth-settings/<profile>/` directory as shown to a user in an error message or
 * a layer label. Composed with the path helpers, so a Windows home dir does not surface as a
 * mixed-separator `C:\Users\x\.gsloth/.gsloth-settings/sec/`.
 */
function globalProfileDirLabel(profile: string): string {
  return `${resolve(getGlobalGslothDir(), GSLOTH_SETTINGS_DIR, profile)}${sep}`;
}

/**
 * Validate (and normalize) a freshly loaded raw config layer (global or project)
 * against {@link rawGthConfigSchema}, the single source of truth for the on-disk
 * config shape.
 *
 * Steps, in order:
 * 1. Deprecated-shape reject (GS2-28): a removed pre-2.0 shape — a top-level command key
 *    or a deprecated `*Provider*` name (root + per-command), detected by
 *    {@link findDeprecatedConfigIssues} — is a HARD error naming the canonical replacement +
 *    migration path. 2.0 dropped back-compat coercion, so these fail rather than
 *    remap. Runs FIRST so a deprecated name never merely surfaces as an unknown-key warning.
 * 1b. Approvals rule-grammar reject (EXT-71): a bare string in `allow`/`deny`/`escalate`, or a
 *    configured `mcpServers` key named `*`, detected by {@link findApprovalsGrammarIssues} — a
 *    HARD error, before the parse so its message (which shows the object form of the string the
 *    user wrote) is the only one they see.
 * 2. Unknown top-level keys: warn (do NOT fail) so likely typos are surfaced while
 *    forward-compatible / extension keys still pass through untouched.
 * 3. Schema parse: on a genuine type mismatch on a known field, a friendly, path-scoped
 *    error. Validation is shape-only — the loose schema preserves unknown keys,
 *    so the original `raw` is returned unchanged on success.
 *
 * CFG-36 / CFG-47 — every hard failure above RAISES a {@link ConfigDiscoveryError} rather than
 * printing and calling `exit(1)`, and so does every other "config present and unusable" site in this
 * file. Config loading is a library operation: the caller chooses the exit code (the CLI's top-level
 * guard prints the message and exits 1; `gth eval` classifies it as a harness error and exits 2).
 * **This file no longer calls `exit` at all** — that is the invariant, and it is easier to keep than
 * a list of which sites do. Because these throw, every `catch` between here and a top level must
 * re-raise them rather than fall through to another format or treat the layer as absent — see the
 * {@link isConfigDiscoveryError} re-raises in {@link loadGlobalRawConfig}, {@link initConfig},
 * {@link tryModuleConfig} and {@link tryJsonConfig}. Swallowing one would silently downgrade a hard
 * config error to a different (or absent) config, which is the false-green this change exists to
 * prevent.
 *
 * @param raw The freshly loaded config layer (read-only here).
 * @param sourceLabel Human-readable source name for messages (e.g. the filename).
 * @param options Profile-resolution scope for this layer — see {@link ProfileScopeOptions}.
 * @throws ConfigDiscoveryError when the layer carries a hard configuration error.
 */
function validateRawConfigLayer<T extends Record<string, unknown>>(
  raw: T,
  sourceLabel: string,
  options?: ProfileScopeOptions
): T {
  // Only an object config can carry deprecated/unknown keys; a null/array/primitive config skips
  // the scans (they'd throw a raw TypeError) and falls to safeParse, which emits a clean
  // "expected object" error + exit — never a coercion to {} (which would wrongly pass).
  if (isRecordConfig(raw)) {
    const deprecatedIssues = findDeprecatedConfigIssues(raw);
    if (deprecatedIssues.length > 0) {
      throw new ConfigDiscoveryError(
        `Invalid configuration in ${sourceLabel}:\n${formatDeprecatedConfigIssues(deprecatedIssues)}`,
        { sourceLabel }
      );
    }

    // CFG-68 / CFG-74 — a `binaryFormats` entry naming a format type no provider can receive, or
    // one with no string type at all. Also before the parse, so an entry with no `type` is
    // described by its shape rather than by the enum's sentence about a value it does not have
    // (see `findUndeliverableBinaryFormatIssues`).
    // Checked here and in `gth config validate` alike, so the validator cannot green-light a
    // config a real run refuses.
    const binaryFormatIssues = findUndeliverableBinaryFormatIssues(raw);
    if (binaryFormatIssues.length > 0) {
      throw new ConfigDiscoveryError(
        `Invalid configuration in ${sourceLabel}:\n${formatDeprecatedConfigIssues(binaryFormatIssues)}`,
        { sourceLabel }
      );
    }

    // EXT-71 — the rule-grammar errors that must be seen BEFORE the schema parse: a bare string in
    // a rule list (whose message shows the object form of that same string) and a reserved `*`
    // MCP server name. Checked in the same place as the deprecated scan, and in `gth config
    // validate` too, so the validator can never green-light a config a real run refuses.
    const grammarIssues = findApprovalsGrammarIssues(raw);
    if (grammarIssues.length > 0) {
      throw new ConfigDiscoveryError(
        `Invalid configuration in ${sourceLabel}:\n${formatDeprecatedConfigIssues(grammarIssues)}`,
        { sourceLabel }
      );
    }

    const unknownKeys = findUnknownTopLevelKeys(raw);
    if (unknownKeys.length > 0) {
      displayWarning(
        `Unknown top-level config ${unknownKeys.length === 1 ? 'key' : 'keys'} in ${sourceLabel}: ` +
          `${unknownKeys.join(', ')}. ${unknownKeys.length === 1 ? 'It is' : 'They are'} kept as-is ` +
          'but ignored by Gaunt Sloth; check for typos.'
      );
    }
  }

  const result = rawGthConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigDiscoveryError(
      `Invalid configuration in ${sourceLabel}:\n${formatConfigValidationError(result.error)}`,
      { sourceLabel }
    );
  }

  // CFG-26 — `approvals.rater` STRICT resolution (GS2-62): a named profile that does not
  // resolve to a real profile config is a hard error, never a silent fallback to the main model.
  // Checked HERE rather than in the zod schema on purpose — resolution needs the filesystem and
  // `schema.ts` must stay pure (it also feeds `z.toJSONSchema`).
  //
  // CFG-56 — the resolution SCOPE travels with the layer. Under `--global` a rater profile must
  // resolve under `~/.gsloth/.gsloth-settings/`, exactly as `validateConfig`'s `resolveProfile`
  // hook resolves it: an unscoped check here would accept a project profile in a run whose whole
  // purpose is to bypass project config, and reject a global one that `gth -g config validate`
  // just called valid.
  if (isRecordConfig(raw)) {
    for (const ref of findApprovalsRaterProfiles(raw)) {
      if (!resolveIdentityProfileConfigPath(ref.profile, options)) {
        throw new ConfigDiscoveryError(
          `Invalid configuration in ${sourceLabel}:\n` +
            `  - ${ref.path}: ${unresolvedRaterProfileMessage(
              ref,
              options?.globalOnly ? globalProfileDirLabel(ref.profile) : undefined
            )}`,
          { sourceLabel, identityProfile: ref.profile }
        );
      }
    }
  }

  return raw;
}

/**
 * Project config file lookup order, highest precedence first. JSON wins, then its `.jsonc`
 * spelling (GS2-69 — same {@link parseJsonc} parse either way), then the `configure()`-style
 * module formats (JS → MJS → TS). Used to pick THE config within a dir.
 */
const PROJECT_CONFIG_FORMATS: readonly string[] = [
  USER_PROJECT_CONFIG_JSON,
  USER_PROJECT_CONFIG_JSONC,
  USER_PROJECT_CONFIG_JS,
  USER_PROJECT_CONFIG_MJS,
  USER_PROJECT_CONFIG_TS,
];

/**
 * GS2-69 — the lookup order for the two JSON-family filenames wherever they are probed as a
 * pair (the global `~/.gsloth` lookup and its read-side mirror). `.json` first, so it wins
 * when both exist — matching {@link PROJECT_CONFIG_FORMATS}.
 */
const JSON_CONFIG_FILENAMES: readonly string[] = [
  USER_PROJECT_CONFIG_JSON,
  USER_PROJECT_CONFIG_JSONC,
];

/**
 * True when `path` belongs to the JSONC-parsing branch (a `.json` OR `.jsonc` file, GS2-69) as
 * opposed to the `configure()`-module importer. Single-sources the run-path gate so an explicit
 * `-c foo.jsonc` can never fall through to the module importer again.
 */
function isJsonConfigPath(path: string): boolean {
  return path.endsWith('.json') || path.endsWith('.jsonc');
}

/**
 * Dir-aware version of {@link getGslothConfigReadPath} for ancestor dirs during the up-tree
 * walk. Mirrors its `.gsloth/.gsloth-settings[/<profile>]/<filename>` resolution but against an
 * explicit `dir` instead of the cwd, falling back to `<dir>/<filename>`. Implemented with
 * `node:path`/`node:fs` directly (no `fileUtils` round-trip) so the cwd level can keep
 * delegating to the original cwd-bound resolver.
 */
function resolveProjectConfigPathInDir(
  dir: string,
  filename: string,
  identityProfileRaw: string | undefined
): string {
  const identityProfile = identityProfileRaw?.trim();
  const gslothDirPath = resolve(dir, GSLOTH_DIR);
  if (existsSync(gslothDirPath)) {
    const gslothSettingsPath = resolve(gslothDirPath, GSLOTH_SETTINGS_DIR);
    const configPath = identityProfile
      ? resolve(gslothSettingsPath, identityProfile, filename)
      : resolve(gslothSettingsPath, filename);
    if (existsSync(configPath)) {
      return configPath;
    }
  }
  return resolve(dir, filename);
}

/**
 * Resolve where a config `filename` would live for the given base dir, composing with
 * `identityProfile`. The cwd level delegates to the existing cwd-bound
 * {@link getGslothConfigReadPath} (preserving its behaviour and test seams); ancestor dirs use
 * {@link resolveProjectConfigPathInDir}.
 */
function resolveConfigPath(
  baseDir: string,
  filename: string,
  identityProfile: string | undefined,
  context: ConfigLoadContext = SESSION_CONFIG_LOAD
): string {
  // GS2-25 — the cwd-bound resolver reads `getProjectDir()`, which is only cwd-equivalent here
  // because `initConfig` has just cleared or set it. A pure load leaves the process project dir
  // alone (a live session's may point elsewhere), so it resolves every dir explicitly instead.
  return baseDir === getCurrentWorkDir() && !context.pure
    ? getGslothConfigReadPath(filename, identityProfile)
    : resolveProjectConfigPathInDir(baseDir, filename, identityProfile);
}

/**
 * GS2-25 — how one config load treats process state, threaded through the load so the session
 * load and a subagent's side-effect-free load run the same code.
 *
 * - `pure: false` is the session load ({@link initConfig}): it sets the process project dir, the
 *   colour setting and the console level, and announces an activated profile.
 * - `pure: true` is {@link resolveSubagentProfileConfig}: it writes none of the three and announces
 *   nothing, because the process those globals describe is the parent's, still running.
 *
 * `ownLayer` is a capture slot: each load branch writes the profile's composed layer into it
 * before the un-profiled global config is merged underneath.
 *
 * `modelApplied` (GS2-124) is set when a `model` override retargeted a raw LLM spec. A module
 * config whose `configure()` returns a built model has no spec to retarget, so the override is not
 * applied there and the slot stays `false`.
 */
interface ConfigLoadContext {
  readonly pure: boolean;
  readonly ownLayer?: { value: Record<string, unknown> | undefined };
  readonly modelApplied?: { value: boolean };
  /** Where the profile announcement goes instead of the console; see {@link InitConfigOptions}. */
  readonly announceProfile?: (line: string) => void;
}

/** The session load's context: every process-global effect applied, no own-layer capture. */
const SESSION_CONFIG_LOAD: ConfigLoadContext = { pure: false };

/**
 * Yield each directory to search during config discovery, from cwd up to (and INCLUDING) the stop
 * boundary — a dir containing `.git` (the git root), the user's home dir, or the filesystem root,
 * whichever comes first (the dir at the boundary is itself searched, then ascent stops). Single-
 * sources the up-tree boundary so {@link findProjectConfigPath} and
 * {@link resolveIdentityProfileConfigPath} can never drift on where the walk starts or stops.
 */
function* walkConfigSearchDirs(): Generator<string> {
  const home = homedir();
  let dir = getCurrentWorkDir();
  for (;;) {
    yield dir;
    const parent = dirname(dir);
    if (existsSync(resolve(dir, '.git')) || dir === home || parent === dir) {
      break;
    }
    dir = parent;
  }
}

/**
 * Find THE project config by walking up from cwd toward a stop boundary, returning the FIRST
 * match (first-match-win: nearest dir, then format precedence within that dir — NOT a merged
 * stack). Detection ({@link hasProjectConfig}/{@link hasAnyConfig}) and loading ({@link initConfig})
 * both go through this, so they can never disagree.
 *
 * Stop boundary — the dir is SEARCHED, then ascent stops at: a dir containing `.git` (the git
 * root), the user's home dir, or the filesystem root — whichever comes first. So a config IN the
 * git root (or home) is found; a config ABOVE it is not.
 *
 * A `customConfigPath` override wins outright (no walking).
 *
 * NOTE (identity profile): with an `identityProfile` set, each dir's per-format resolver
 * (`resolveConfigPath`) tries the profile path `.gsloth/.gsloth-settings/<profile>/<file>`
 * but FALLS BACK to the plain `<dir>/<file>` when the profile file is absent. So a match here does
 * NOT prove the named profile itself has a config — it may be a plain (non-profile) config. Use
 * {@link resolveIdentityProfileConfigPath} when you need to know a profile specifically resolved.
 *
 * @returns the matched `{ dir, path }`, or `undefined` when no project config exists within the
 * boundary.
 */
export function findProjectConfigPath(
  commandLineConfigOverrides: CommandLineConfigOverrides
): { dir: string; path: string } | undefined {
  return discoverProjectConfigPath(commandLineConfigOverrides, SESSION_CONFIG_LOAD);
}

/** {@link findProjectConfigPath} with the load's {@link ConfigLoadContext}; see that function. */
function discoverProjectConfigPath(
  commandLineConfigOverrides: CommandLineConfigOverrides,
  context: ConfigLoadContext
): { dir: string; path: string } | undefined {
  if (commandLineConfigOverrides.global) {
    return undefined;
  }
  if (commandLineConfigOverrides.customConfigPath) {
    return existsSync(commandLineConfigOverrides.customConfigPath)
      ? {
          dir: dirname(commandLineConfigOverrides.customConfigPath),
          path: commandLineConfigOverrides.customConfigPath,
        }
      : undefined;
  }

  // Walk up: search each dir, then stop at the boundary (git root / home / fs root).
  for (const dir of walkConfigSearchDirs()) {
    for (const filename of PROJECT_CONFIG_FORMATS) {
      const candidate = resolveConfigPath(
        dir,
        filename,
        commandLineConfigOverrides.identityProfile,
        context
      );
      if (existsSync(candidate)) {
        return { dir, path: candidate };
      }
    }
  }
  return undefined;
}

/**
 * STRICT existence check for an EXPLICITLY-named identity profile: does
 * `.gsloth/.gsloth-settings/<identityProfile>/<config>` resolve to a real config file anywhere in
 * the same up-tree search {@link findProjectConfigPath} walks? Returns the resolved profile config
 * path (nearest dir, then format precedence) when the profile has its OWN config, `undefined`
 * otherwise.
 *
 * Unlike {@link findProjectConfigPath}, it matches ONLY the profile-specific path — it NEVER falls
 * through to a plain `<dir>/<config>` and NEVER falls back to the global config. That strictness is
 * the whole point: it lets a caller distinguish "this named profile really exists" from "a bare
 * config happens to be present / a global config exists," a distinction the loader's fall-through
 * deliberately blurs.
 *
 * PURE PREDICATE — never throws, never calls `exit`, so it can be asked the question without
 * committing to an outcome. {@link initConfig} uses it to enforce that an explicitly-named profile
 * really exists (raising a catchable {@link ConfigDiscoveryError} when it does not), and callers
 * that want to CLASSIFY rather than fail — BATCH-12's identity matrix checks every declared identity
 * up front so one message can name them all — ask it directly. A blank/whitespace-only name counts
 * as "no profile" → `undefined`.
 *
 * @param identityProfile The explicitly-requested identity profile name.
 * @param options CFG-56 — `globalOnly` searches `~/.gsloth/.gsloth-settings/<name>/` INSTEAD of
 * the up-tree project walk, for a `--global` run.
 * @returns The resolved profile config path, or `undefined` when the profile has no config.
 */
export function resolveIdentityProfileConfigPath(
  identityProfile: string,
  options?: { globalOnly?: boolean }
): string | undefined {
  const profile = identityProfile?.trim();
  if (!profile) {
    return undefined;
  }
  if (options?.globalOnly) {
    const globalDir = getGlobalGslothDir();
    const profileDir = resolve(globalDir, GSLOTH_SETTINGS_DIR, profile);
    for (const filename of PROJECT_CONFIG_FORMATS) {
      const candidate = resolve(profileDir, filename);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }
  for (const dir of walkConfigSearchDirs()) {
    const profileDir = resolve(dir, GSLOTH_DIR, GSLOTH_SETTINGS_DIR, profile);
    for (const filename of PROJECT_CONFIG_FORMATS) {
      const candidate = resolve(profileDir, filename);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * CFG-36 — the ONE statement of "an explicitly-named identity profile that does not exist", shared
 * by the run path ({@link initConfig}, which raises) and the read path ({@link validateConfig},
 * which records a not-ok layer). Single-sourced deliberately: GS2-29's invariant is that
 * `gth config validate` can never green-light a config a real run refuses, and two copies of this
 * rule is exactly how that invariant rots.
 *
 * Returns the offending profile name, or `undefined` when there is nothing to complain about —
 * no profile named (a blank/whitespace name counts as none, keeping the CFG-8 no-profile path
 * untouched), an explicit `--config` path (which names the file to load and bypasses discovery),
 * or a profile that resolves to its own config.
 */
function findUnresolvedExplicitProfile(
  commandLineConfigOverrides: CommandLineConfigOverrides
): string | undefined {
  const profile = commandLineConfigOverrides.identityProfile?.trim();
  if (!profile || commandLineConfigOverrides.customConfigPath) {
    return undefined;
  }
  return resolveIdentityProfileConfigPath(profile, {
    globalOnly: commandLineConfigOverrides.global,
  })
    ? undefined
    : profile;
}

/** The message both paths report for {@link findUnresolvedExplicitProfile}'s failure. */
function identityProfileNotFoundMessage(profile: string, isGlobal = false): string {
  const base = isGlobal
    ? globalProfileDirLabel(profile)
    : `${GSLOTH_DIR}/${GSLOTH_SETTINGS_DIR}/${profile}/`;
  return (
    `identity profile "${profile}" not found: no config file in ` +
    `${base} ` +
    `(checked ${PROJECT_CONFIG_FORMATS.join(', ')})`
  );
}

/**
 * Loads the global gsloth config (if present) from the global `~/.gsloth` folder.
 *
 * Precedence support: the returned raw config is intended to act as the BASE that the
 * project config (and CLI overrides) merge on top of, so any value here is the lowest
 * user-controlled layer (still above {@link DEFAULT_CONFIG}).
 *
 * Lookup order within the global folder, first match wins:
 *   `.gsloth.config.json` -> `.gsloth.config.jsonc` -> `.gsloth.config.js` -> `.gsloth.config.mjs`
 *
 * Absence of every variant is a no-op: returns `undefined` so behaviour is unchanged.
 *
 * NOTE: secrets (API keys) may live in this file; this function must never log its
 * contents. Only non-sensitive diagnostics (the resolved path / parse failure) are emitted.
 *
 * @param options CFG-56 — `identityProfile` relocates the lookup to
 * `~/.gsloth/.gsloth-settings/<name>/` and `globalOnly` scopes the profile names this layer refers
 * to. Both are set ONLY for a `--global` run; see `globalLayerProfile`.
 * @returns The raw global config object, or `undefined` when no global config exists.
 */
export async function loadGlobalRawConfig(options?: {
  identityProfile?: string;
  globalOnly?: boolean;
}): Promise<Partial<RawGthConfig> | undefined> {
  const identityProfile = options?.identityProfile;
  const scope: ProfileScopeOptions = { globalOnly: options?.globalOnly };
  // JSON/JSONC first (the must-have formats; `.json` wins when both exist — GS2-69).
  for (const filename of JSON_CONFIG_FILENAMES) {
    const jsonPath = getGlobalGslothConfigReadPath(filename, identityProfile);
    if (existsSync(jsonPath)) {
      const label = identityProfile
        ? `${GSLOTH_SETTINGS_DIR}/${identityProfile}/${filename} (global)`
        : `${filename} (global)`;
      try {
        const parsed = parseJsonc(readFileSync(jsonPath, 'utf8'), label) as Record<string, unknown>;
        return validateRawConfigLayer(parsed, label, scope) as Partial<RawGthConfig>;
      } catch (e) {
        // CFG-36 — this catch exists to treat an UNREADABLE global as absent. A global that read
        // fine and is MALFORMED is a hard configuration error (it used to `exit(1)` from inside
        // the validator); swallowing it here would silently downgrade that to "ignoring it" and
        // run under a different config — the exact false-green the throw was introduced to avoid.
        if (isConfigDiscoveryError(e)) {
          throw e;
        }
        displayDebug(e instanceof Error ? e : String(e));
        displayWarning(`Failed to read global config from ${jsonPath}, ignoring it.`);
        return undefined;
      }
    }
  }

  // Then JS / MJS variants (dynamic import of a `configure()` module).
  for (const filename of [USER_PROJECT_CONFIG_JS, USER_PROJECT_CONFIG_MJS]) {
    const modulePath = getGlobalGslothConfigReadPath(filename, identityProfile);
    if (existsSync(modulePath)) {
      const label = identityProfile
        ? `${GSLOTH_SETTINGS_DIR}/${identityProfile}/${filename} (global)`
        : `${filename} (global)`;
      try {
        const imported = await importExternalFile(modulePath);
        const configured = await imported.configure();
        return validateRawConfigLayer(
          configured as Record<string, unknown>,
          label,
          scope
        ) as Partial<RawGthConfig>;
      } catch (e) {
        // CFG-36 — see the JSON branch above: a malformed global is a hard error, not an absent one.
        if (isConfigDiscoveryError(e)) {
          throw e;
        }
        displayDebug(e instanceof Error ? e : String(e));
        displayWarning(`Failed to read global config from ${modulePath}, ignoring it.`);
        return undefined;
      }
    }
  }

  return undefined;
}

/**
 * Deep-merges a loaded global raw config UNDER the given project raw config, so the
 * project config wins on conflicting keys. When no global config exists this is a no-op
 * and the original project config is returned unchanged.
 */
async function applyGlobalConfigBase<T extends Record<string, unknown>>(
  projectRawConfig: T
): Promise<T> {
  const globalRawConfig = await loadGlobalRawConfig();
  if (!globalRawConfig) {
    return projectRawConfig;
  }
  return deepMerge(globalRawConfig as Partial<T>, projectRawConfig) as T;
}

/**
 * GS2-41 — hard cap on the `extends` chain length: a belt-and-suspenders backstop BEHIND the
 * name-cycle guard. Even if a base name somehow failed to register in the visited chain, a chain
 * this long is a misconfiguration and must fail fast rather than recurse without bound.
 */
const MAX_EXTENDS_CHAIN_DEPTH = 50;

/**
 * GS2-73 — the typed failure the `extends` traversal (`resolveExtendsChain`) raises on a
 * cycle, a missing base, an over-deep chain, or an unreadable base. It carries the SAME clear,
 * user-facing message the run path prints, so the two consumers can translate one shared failure
 * into their own convention WITHOUT the traversal being forked or the checks duplicated:
 *   - the run path ({@link resolveConfigExtends}) → re-raised as a {@link ConfigDiscoveryError}, so
 *     the caller classifies it and chooses the exit code (CFG-36),
 *   - the read path ({@link validateConfig}) → a `not-ok` layer with this message (collect, never
 *     `exit`), so `gth config validate` mirrors what a real run would hit (GS2-29 invariant).
 */
class ConfigExtendsError extends Error {}

/**
 * GS2-41 — resolve a named profile's `extends` inheritance into a single composed raw config,
 * riding the SAME GS2-1 deep-merge the config LAYERS use (NO second merge engine). When the given
 * profile config declares `extends: "<base>"`, the base profile's config resolves FIRST
 * (recursively — a base may itself extend another, so base-of-base resolves first), then this
 * profile's own fields merge on top with last-wins semantics: the child overrides the base, nested
 * objects merge, arrays REPLACE except the additive-array fields (`allowDirs`, `aiignore.patterns`
 * and the three `approvals` rule lists, see `isAdditiveArrayField`) which accumulate
 * base+child. The `extends` key itself is consumed and never leaks into the composed output.
 *
 * A config WITHOUT `extends` is returned UNCHANGED — every non-inheriting config (the vast
 * majority) is untouched and behaves exactly as before.
 *
 * Composition is CONFINED to the profile-dir layer: it produces the single raw config that then
 * acts as the project-file layer the global config underlays and CLI flags overlay, preserving
 * GS2-33's outer precedence `CLI flags > profile (base+child composed) > global > defaults`. It is
 * therefore invoked in {@link initConfig} on the loaded project/profile config BEFORE
 * `applyGlobalConfigBase`.
 *
 * The base profile is discovered with {@link resolveIdentityProfileConfigPath} (the SAME strict
 * up-tree profile walk `--profile` uses), so `extends` names a profile exactly as a user selects
 * one; a name with no config dir is a hard, clearly-named error.
 *
 * CYCLE GUARD: the chain of profile NAMES is tracked (seeded with the selected profile's own name);
 * because `extends` is single-valued the chain is linear, so a repeated name — `A extends B extends
 * A`, or a self-extend — is an unambiguous cycle and fails fast with a clear error NAMING the cycle,
 * never infinite-looping / stack-overflowing. A hard `MAX_EXTENDS_CHAIN_DEPTH` cap backstops
 * it regardless of how the base path was derived.
 *
 * @param rawConfig   the just-loaded, schema-validated raw config that MAY declare `extends`.
 * @param profileLabel the selected profile's own name (for cycle detection + messages); undefined
 *                     for a plain (non-profile) project config.
 */
export async function resolveConfigExtends(
  rawConfig: Record<string, unknown>,
  profileLabel: string | undefined,
  options?: { globalOnly?: boolean }
): Promise<Record<string, unknown>> {
  try {
    return await composeExtends(rawConfig, profileLabel, options);
  } catch (e) {
    // GS2-73 — the traversal RAISES a {@link ConfigExtendsError} rather than exiting inline, so the
    // read side ({@link validateConfig}) can report the same failure without terminating.
    //
    // CFG-36 — the RUN path re-raises it as a {@link ConfigDiscoveryError} instead of printing and
    // calling `exit(1)`. A profile whose `extends` base is missing (or forms a cycle) is a bad
    // profile exactly as a profile with no config at all is, and both must be classifiable by the
    // caller: exiting here from inside a library collapses `gth eval`'s harness-error (exit 2) and
    // product-failure (exit 1) contract onto the same code, which is the collapse this node exists
    // to remove. The CLI's top-level guard prints the same message and exits 1, so what a person at
    // a terminal sees is unchanged.
    //
    // The message already names the profile, the base and the cycle; the optional detail fields are
    // deliberately left unset rather than guessed at. `identityProfile` means "the profile that did
    // not resolve", which for a missing base referenced from another profile is the BASE, not the
    // `profileLabel` in hand here — a wrong value would be worse than an absent one.
    //
    // CFG-47 — the original travels as `cause`. Re-raising by message alone made the
    // {@link ConfigExtendsError} (and any stack under it) unrecoverable from the wrapper, so a
    // consumer that wanted the underlying failure had only the rendered string. The in-repo sibling
    // ({@link MissingProviderKeyError} in {@link tryJsonConfig}) already carries it.
    if (e instanceof ConfigExtendsError) {
      throw new ConfigDiscoveryError(e.message, {}, { cause: e });
    }
    throw e;
  }
}

/**
 * GS2-73 — seed the `extends` chain from the selected profile's own name and run the throwing
 * traversal (`resolveExtendsChain`). Shared by BOTH consumers so the walk and its
 * cycle/missing-base checks live in ONE place: the run-path {@link resolveConfigExtends} (which
 * re-raises a {@link ConfigExtendsError} as a {@link ConfigDiscoveryError}) and the read-path
 * {@link validateConfig} (which records it as a not-ok layer). Propagates the typed error to its
 * caller; the caller owns the reporting convention.
 */
async function composeExtends(
  rawConfig: Record<string, unknown>,
  profileLabel: string | undefined,
  options?: ProfileScopeOptions
): Promise<Record<string, unknown>> {
  const seed = profileLabel?.trim();
  return resolveExtendsChain(rawConfig, seed ? [seed] : [], options);
}

/**
 * The recursive worker for {@link resolveConfigExtends}. `chain` is the ordered list of profile
 * names already being resolved (the selected profile first, then each `extends` base as it is
 * descended into) — used both for the name-based cycle guard and to render the cycle in the error.
 *
 * GS2-73 — on any hard failure (cycle, over-deep chain, missing base, unreadable base) it RAISES a
 * {@link ConfigExtendsError} rather than printing + `exit`ing inline, so the same traversal serves
 * both the run path and the read-side `validateConfig` (each translates the error its own way).
 */
async function resolveExtendsChain(
  rawConfig: Record<string, unknown>,
  chain: string[],
  options?: ProfileScopeOptions
): Promise<Record<string, unknown>> {
  const baseName = typeof rawConfig.extends === 'string' ? rawConfig.extends.trim() : undefined;
  if (!baseName) {
    return rawConfig;
  }

  // Cycle guard (name-based): a base already present in the chain we are resolving loops back on
  // itself. Fail fast, naming the cycle — never recurse without bound. GS2-73 — raise the shared
  // {@link ConfigExtendsError}; the caller (run path vs. `validateConfig`) owns how it is surfaced.
  if (chain.includes(baseName)) {
    throw new ConfigExtendsError(
      `Profile inheritance cycle detected: ${[...chain, baseName].join(' -> ')}. ` +
        `A profile's "extends" chain must not refer back to itself.`
    );
  }

  // Depth backstop behind the name guard — a chain this long can only be a misconfiguration.
  if (chain.length >= MAX_EXTENDS_CHAIN_DEPTH) {
    throw new ConfigExtendsError(
      `Profile inheritance chain exceeds the maximum depth of ${MAX_EXTENDS_CHAIN_DEPTH}: ` +
        `${[...chain, baseName].join(' -> ')}. This is almost certainly a misconfiguration.`
    );
  }

  const basePath = resolveIdentityProfileConfigPath(baseName, options);
  if (!basePath) {
    const from = chain.length > 0 ? ` (referenced from "${chain[chain.length - 1]}")` : '';
    const baseDir = options?.globalOnly
      ? globalProfileDirLabel(baseName)
      : `${GSLOTH_DIR}/${GSLOTH_SETTINGS_DIR}/${baseName}/`;
    throw new ConfigExtendsError(
      `Profile "${baseName}" referenced by "extends"${from} was not found: no config file in ` +
        `${baseDir} (checked ${PROJECT_CONFIG_FORMATS.join(', ')}).`
    );
  }

  let baseRaw: Record<string, unknown>;
  try {
    baseRaw = await readRawConfigAtPath(basePath);
  } catch (e) {
    displayDebug(e instanceof Error ? e : String(e));
    throw new ConfigExtendsError(`Failed to read base profile "${baseName}" from ${basePath}.`);
  }

  // Validate the base layer exactly as the project layer is validated (deprecated-shape reject,
  // unknown-key warn, type-mismatch fail) so a broken base surfaces loudly rather than silently.
  const validatedBase = validateRawConfigLayer(baseRaw, `${baseName} (extends base)`, options);

  // Resolve the base's OWN extends first (base-of-base first), THEN merge this profile's delta on
  // top via the existing GS2-1 deep-merge (child = source, so it wins; additive-array fields at the
  // config root accumulate).
  const resolvedBase = await resolveExtendsChain(validatedBase, [...chain, baseName], options);

  // Consume `extends` so it never leaks into the composed output, then merge child over base.
  const childDelta: Record<string, unknown> = { ...rawConfig };
  delete childDelta.extends;
  return deepMerge(resolvedBase, childDelta);
}

/**
 * ORDERING INVARIANT (GS2-11): detection ({@link hasProjectConfig}/{@link hasAnyConfig}) MUST run
 * before {@link initConfig} in a given process. Both resolve cwd-level candidates via
 * `getGslothConfigReadPath`, which reads `getProjectDir()`; {@link initConfig} clears `projectDir`
 * at the start of its run, so detection stays cwd-correct as long as it precedes initConfig (it
 * does: startSession calls hasAnyConfig before any initConfig, and the ACP/agent path calls
 * initConfig directly without detection). Calling detection AFTER an initConfig with a changed cwd
 * in a long-lived process would read a stale projectDir (currently unreachable). If that call
 * order is ever introduced, decouple discovery's cwd-branch from `getProjectDir()`.
 */

/**
 * Returns true when a project-level config file (json/jsonc/js/mjs) exists for the given
 * overrides. Honours `customConfigPath` and the active identity profile so the check
 * matches exactly what {@link initConfig} would attempt to load.
 *
 * This is the project half of CFG-10's "is any config present?" detection; the global
 * half is {@link loadGlobalRawConfig} (used by {@link hasAnyConfig}).
 */
export function hasProjectConfig(commandLineConfigOverrides: CommandLineConfigOverrides): boolean {
  return findProjectConfigPath(commandLineConfigOverrides) !== undefined;
}

/**
 * CFG-10 — true when ANY usable configuration is present, either a project config file
 * (json/jsonc/js/mjs) or a standalone global config (`~/.gsloth/.gsloth.config.*`). When this
 * returns false the caller should run the first-run dialog instead of erroring.
 *
 * Reuses CFG-8's project + global detection so the two paths can never disagree.
 */
export async function hasAnyConfig(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<boolean> {
  if (hasProjectConfig(commandLineConfigOverrides)) {
    return true;
  }
  return (
    (await loadGlobalRawConfig({
      identityProfile: globalLayerProfile(commandLineConfigOverrides),
      globalOnly: commandLineConfigOverrides.global,
    })) !== undefined
  );
}

/**
 * CFG-37 — the layered value of the top-level `tui` config key, read BEFORE a session picks its
 * surface. `chat`/`code` choose between the Ink TUI and the readline session in the app's
 * `startSession` dispatcher, and each surface then loads its own config via {@link initConfig} — so
 * at the moment of the choice there is no resolved {@link GthConfig} to consult, and this is the
 * seam that supplies the one key the choice needs.
 *
 * Layering matches a run: the discovered PROJECT layer wins over the GLOBAL one, and a layer that
 * does not set `tui` defers to the next rather than overriding it with `undefined`. A scalar needs
 * no deep merge, so this reads the two layers and picks — it does not fork the merge engine.
 *
 * QUIET and fail-soft for the layers it reads ITSELF: it does not validate them and does not
 * `exit` on a malformed one, because the caller runs moments before {@link initConfig}, which
 * validates every layer and reports the very same problem — warning twice about one file is worse
 * than not warning here. A failed read resolves to `undefined`, i.e. "nobody set it", and the
 * surface auto-detects exactly as it does for a run with no config.
 *
 * ONE EXCEPTION, and it is deliberate: a `tui` may be INHERITED through a GS2-41 profile `extends`
 * chain, so this walks that chain via the SHARED {@link resolveConfigExtends} rather than forking
 * it — and that traversal owns its own reporting. It validates each base layer (so a base's own
 * unknown-key warning can appear here as well as from `initConfig`) and hard-`exit`s on a cycle, a
 * missing base or a malformed base. What the user sees is unchanged — `initConfig` exits on the
 * same chain with the same message a moment later — but it now happens EARLIER, at surface
 * selection rather than at config load. Forking the walk to silence it would mean a second
 * inheritance engine; ignoring `extends` would mean silently dropping an inherited `tui`.
 *
 * The chain is walked for BOTH layers, each on the branch a run walks it on: the project layer
 * always, the global layer only when NO project layer was discovered (see the note at that call).
 * The global half is the branch `--global` always takes, where the global layer is the only layer
 * and an inherited `tui` is therefore the whole answer rather than an underlay.
 *
 * Ordering: this is DETECTION, so per the GS2-11 invariant above it must run before any
 * {@link initConfig} in the process — as it does, alongside {@link hasAnyConfig} in `startSession`.
 */
export async function loadConfiguredTui(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<boolean | undefined> {
  const discovered = findProjectConfigPath(commandLineConfigOverrides);
  if (discovered) {
    const projectTui = await readProjectConfiguredTui(discovered.path, commandLineConfigOverrides);
    if (projectTui !== undefined) {
      return projectTui;
    }
  }
  const globalRaw = await loadGlobalRawConfigUnvalidated(
    globalLayerProfile(commandLineConfigOverrides)
  );
  if (!globalRaw) {
    return undefined;
  }
  let raw = globalRaw.raw;
  // The global layer's `extends` is resolved on EXACTLY the branch a run resolves it: only when no
  // project layer was discovered. That is the branch `initConfig` composes the chain on, and the
  // one `--global` always takes; with a project layer present the run underlays the RAW global
  // config (`applyGlobalConfigBase`) and never walks its `extends`, so a `tui` reached
  // through the chain is not part of that run and must not decide the surface either. The scope
  // travels with the run too — `globalOnly` only under `--global`, because only then are profile
  // names confined to `~/.gsloth/.gsloth-settings/`.
  if (!discovered && typeof raw.extends === 'string') {
    raw = await resolveConfigExtends(raw, globalLayerProfile(commandLineConfigOverrides), {
      globalOnly: commandLineConfigOverrides.global,
    });
  }
  const globalTui = raw.tui;
  return typeof globalTui === 'boolean' ? globalTui : undefined;
}

/**
 * The PROJECT layer's `tui`, or undefined when it does not set it. Takes the already-discovered
 * config path so the caller can ask the same discovery question once and use the answer for both
 * layers — the global branch needs to know whether a project layer exists at all.
 */
async function readProjectConfiguredTui(
  discoveredPath: string,
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<boolean | undefined> {
  let raw: Record<string, unknown>;
  try {
    raw = await readRawConfigAtPath(discoveredPath);
  } catch (e) {
    // Quiet by design — see the note on loadConfiguredTui. initConfig reports this same file.
    displayDebug(e instanceof Error ? e : String(e));
    return undefined;
  }
  // GS2-41 — a named profile may inherit `tui` from the profile it extends, so compose the chain
  // the way a run does, for EVERY config format. `initConfig` resolves `extends` on both of its
  // branches (the JSON one below and {@link tryModuleConfig}), and `validateConfig` walks it with
  // no format gate at all — so a format gate here would answer `undefined` for a `.js`/`.mjs`
  // profile whose `tui` is inherited while the run composes it, which is precisely the
  // reader-vs-run divergence this seam exists to prevent.
  //
  // Deliberately NOT inside the try above: a cycle, a missing base and a MALFORMED base all raise a
  // {@link ConfigDiscoveryError} that must reach the top level to be reported. The try above exists
  // to treat an unreadable config as "no configured tui"; extending it over these would swallow a
  // hard configuration error and let the surface be selected from a config the run itself refuses
  // to load. This reader runs BEFORE the TUI/readline choice, so the error surfaces here rather than
  // through `createTuiSession` — either way it is reported once, by the CLI's top-level guard.
  if (typeof raw.extends === 'string') {
    raw = await resolveConfigExtends(raw, commandLineConfigOverrides.identityProfile);
  }
  return typeof raw.tui === 'boolean' ? raw.tui : undefined;
}

/**
 * The configured `consoleLevel`, resolved from the config layers BEFORE the CLI parses its
 * command line — or `undefined` when nobody set a usable one.
 *
 * ## Why the level has to be answerable this early
 *
 * `readStdin` blocks a piped run until its input ends, and draws a `reading STDIN` progress line
 * while it waits. That happens before `program.parseAsync()`, and the level the run finally uses is
 * applied inside the command's action — after the parse. A writer that consults the level before
 * anything set it reads the INFO default, so the one progress line a piped run draws was the one
 * line no `consoleLevel` could quieten. The ordering it sits in is fixed for its own reason (the
 * notice's line must be closed before the run header starts at column 0, see
 * `maintenance/ux-guidelines.md`), so the level is what moves.
 *
 * ## Why this cannot disagree with the level the run ends up on
 *
 * It is the same key, read from the same files, discovered the same way, and narrowed by the same
 * `resolveConsoleLevel`, so the answer is the one a full load reaches. It overrides nothing: where
 * a run goes on to build its config, `mergeConfig` re-applies the identical value and has the last
 * word (the defaults always carry a `consoleLevel`, so it never leaves the setting alone). A run
 * that never builds one — the config-decoupled read-only surfaces, or an exit before the load —
 * keeps what is read here, which is still the level its user configured. The two readings can
 * therefore differ only by one of them being absent, never by disagreeing.
 *
 * An unusable value resolves to `undefined` here and is left at the default, exactly as the merge
 * leaves it, and the warning naming it is written once, by the merge, rather than twice.
 *
 * ## Quiet, deliberately
 *
 * Every failure resolves to `undefined` and a debug line: a config this cannot read is a config
 * with no level in it as far as this reader is concerned. It must not be the first thing to report
 * a broken config, because it runs before the parse — earlier than the CLI's top-level guard, which
 * is where a malformed config, an unresolvable profile and a broken `extends` chain are reported
 * today. Answering "no level" leaves that report exactly where it is.
 *
 * This is {@link loadConfiguredTui}'s twin and deliberately not merged with it: that one narrows to
 * a boolean and lets a malformed `extends` reach the top level, because it runs inside a command
 * action where that is the right place for it.
 */
export async function loadConfiguredConsoleLevel(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<StatusLevel | undefined> {
  try {
    const discovered = findProjectConfigPath(commandLineConfigOverrides);
    if (discovered) {
      const projectLevel = resolveConsoleLevel(
        await readProjectConfiguredConsoleLevel(discovered.path, commandLineConfigOverrides)
      );
      if (projectLevel !== undefined) {
        return projectLevel;
      }
    }
    const globalRaw = await loadGlobalRawConfigUnvalidated(
      globalLayerProfile(commandLineConfigOverrides)
    );
    if (!globalRaw) {
      return undefined;
    }
    let raw = globalRaw.raw;
    // The global layer's `extends` is walked on exactly the branch a run walks it on — only when no
    // project layer was discovered — for the reason spelled out on {@link loadConfiguredTui}.
    if (!discovered && typeof raw.extends === 'string') {
      raw = await resolveConfigExtends(raw, globalLayerProfile(commandLineConfigOverrides), {
        globalOnly: commandLineConfigOverrides.global,
      });
    }
    return resolveConsoleLevel(raw.consoleLevel);
  } catch (e) {
    displayDebug(e instanceof Error ? e : String(e));
    return undefined;
  }
}

/**
 * GS2-119 — the configured `history.dbPath`, read without building a model, or `undefined` when no
 * layer sets a usable one.
 *
 * The read-only history commands (`gth history list` / `search` / `show` / `prune` / `rebuild` and
 * `gth insights`) must open the store the recorder writes, so they resolve `--db`, then this, then
 * the default. They cannot use {@link initConfig}: it builds the model, and a machine with no API key
 * in its environment, or with no config at all, must still be able to list what it recorded.
 *
 * Layering matches a run for this one key: the project layer (through its `extends` chain) wins
 * over the global one, and a layer that does not set it defers. Quiet and fail-soft like
 * {@link loadConfiguredConsoleLevel}: a config it cannot read is a config with no `dbPath`, and the
 * command falls back to the default store — the same one a run with that config would fail to load
 * before reaching its recorder.
 */
export async function loadConfiguredHistoryDbPath(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<string | undefined> {
  const pick = (raw: Record<string, unknown>): string | undefined => {
    const history = raw.history as Record<string, unknown> | undefined;
    const dbPath = history?.dbPath;
    return typeof dbPath === 'string' && dbPath.trim().length > 0 ? dbPath : undefined;
  };
  try {
    const discovered = findProjectConfigPath(commandLineConfigOverrides);
    if (discovered) {
      let raw = await readRawConfigAtPath(discovered.path);
      if (typeof raw.extends === 'string') {
        raw = await resolveConfigExtends(raw, commandLineConfigOverrides.identityProfile);
      }
      const projectDbPath = pick(raw);
      if (projectDbPath !== undefined) return projectDbPath;
      // With a project layer present, a run's underlay is the plain global config, read with no
      // profile and without walking its `extends` (`applyGlobalConfigBase`), so that is the one
      // this defers to.
      const underlay = await loadGlobalRawConfigUnvalidated();
      return underlay ? pick(underlay.raw) : undefined;
    }
    const globalRaw = await loadGlobalRawConfigUnvalidated(
      globalLayerProfile(commandLineConfigOverrides)
    );
    if (!globalRaw) return undefined;
    let raw = globalRaw.raw;
    // Walked on exactly the branch a run walks it on — see {@link loadConfiguredTui}.
    if (!discovered && typeof raw.extends === 'string') {
      raw = await resolveConfigExtends(raw, globalLayerProfile(commandLineConfigOverrides), {
        globalOnly: commandLineConfigOverrides.global,
      });
    }
    return pick(raw);
  } catch (e) {
    displayDebug(e instanceof Error ? e : String(e));
    return undefined;
  }
}

/**
 * The PROJECT layer's raw `consoleLevel`, composed through its `extends` chain the way a run
 * composes it. Returns whatever the config carries; the caller narrows it.
 */
async function readProjectConfiguredConsoleLevel(
  discoveredPath: string,
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<unknown> {
  let raw = await readRawConfigAtPath(discoveredPath);
  if (typeof raw.extends === 'string') {
    raw = await resolveConfigExtends(raw, commandLineConfigOverrides.identityProfile);
  }
  return raw.consoleLevel;
}

/**
 * BATCH-48 — what {@link loadConfiguredEvalToolCoverage} found.
 *
 * `found` is whether the run has a base config at all, which is a different answer from "the base
 * config does not set the key": a run with no base config has no floor and must say so, while a
 * base config without the key is the ordinary, silent case.
 */
export interface ConfiguredEvalToolCoverage {
  /** Whether a base config exists for these overrides — a project/profile file, or a global one. */
  found: boolean;
  /** Which layer the run's base is: a discovered project/profile file, or the global config. */
  layer?: 'project' | 'global';
  /** The validated `evalToolCoverage` value, or `undefined` when the base config does not set it. */
  value?: EvalToolCoverageConfig;
}

/**
 * BATCH-51 — the run-level `gth eval` settings {@link loadRunLevelEvalConfig} found in the run's
 * BASE config. `found` and `layer` mean what they mean on {@link ConfiguredEvalToolCoverage}.
 */
export interface RunLevelEvalConfig {
  /** Whether a base config exists for these overrides — a project/profile file, or a global one. */
  found: boolean;
  /** Which layer the run's base is: a discovered project/profile file, or the global config. */
  layer?: 'project' | 'global';
  /** The validated `evalToolCoverage` value, or `undefined` when the base config does not set it. */
  evalToolCoverage?: EvalToolCoverageConfig;
  /** The validated `reporters` map, or `undefined` when the base config does not set it. */
  reporters?: Record<string, string>;
  /** BATCH-52 — the validated `evalToolCallArgs` value, or `undefined` when the base config does not set it. */
  evalToolCallArgs?: boolean;
}

/**
 * BATCH-48 — the `evalToolCoverage` value of the run's BASE config, read once, before `gth eval`
 * runs any suite. A view of {@link loadRunLevelEvalConfig}, which reads every run-level eval setting
 * through the one path described there.
 */
export async function loadConfiguredEvalToolCoverage(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<ConfiguredEvalToolCoverage> {
  const { found, layer, evalToolCoverage } = await loadRunLevelEvalConfig(
    commandLineConfigOverrides
  );
  return {
    found,
    ...(layer ? { layer } : {}),
    ...(evalToolCoverage ? { value: evalToolCoverage } : {}),
  };
}

/**
 * BATCH-48 / BATCH-51 / BATCH-52 — the run-level `gth eval` settings (`evalToolCoverage`,
 * `reporters`, `evalToolCallArgs`) of the run's BASE config, read once, before `gth eval` runs any suite.
 *
 * ## Why a reader, and not a config the eval command already builds
 *
 * `gth eval` builds its configs per suite, and a suite that declares `identities:` builds one per
 * identity and never builds a base config at all — it must not, because a matrix-only project may
 * have none. So there is no run-level config object to read the run floor from, and reading it off
 * whichever config a suite happened to build would let the floor move: a sweep cell's merged
 * `config`, or an identity's profile, would supply the threshold. This reads the base the run was
 * STARTED with (`-i`, `-c`, `-g`, or plain discovery) and nothing else, so the floor is one value
 * per run by construction, and never an identity's.
 *
 * ## Why this cannot disagree with the value a run reaches
 *
 * It takes the path {@link initConfig} takes for the same overrides: the same refusals first (the
 * `-g` + `-c` pair, a missing `-c` file, an explicitly named profile with no config of its own —
 * {@link findProjectConfigPath} would otherwise fall back to the plain config and the output would
 * name a profile the value did not come from), then the same discovery, the same `extends`
 * composition, and the same global underlay with the same `deepMerge`. Neither key has a
 * default or a CLI override, so the merge with `DEFAULT_CONFIG` cannot change them.
 *
 * ## Quiet about everything except its own keys
 *
 * It does not validate the whole config: every suite's own `initConfig` does that and reports it,
 * and warning twice about one file is worse than not warning here. The keys it reads it validates
 * with `evalToolCoverageSchema`, `evalReportersSchema` and `evalToolCallArgsSchema` — the same rules the full parse applies —
 * and a malformed value THROWS: a floor that failed to parse must not quietly become no floor,
 * because a floor quietly skipped reports green forever over a run it never measured.
 *
 * ## Why reporters are read here too
 *
 * A matrix suite builds no base config, so reading `reporters` off a config a suite built meant
 * reading the first identity's profile: a reporter registered in the `-i` profile was unknown to
 * such a suite, and one registered in an identity's profile was used or not depending on the
 * identity order. Reporters, like the floor, describe the run, not an identity.
 */
export async function loadRunLevelEvalConfig(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<RunLevelEvalConfig> {
  if (commandLineConfigOverrides.global && commandLineConfigOverrides.customConfigPath) {
    throw new ConfigDiscoveryError(CONFLICTING_CONFIG_SOURCES_MESSAGE);
  }
  if (
    commandLineConfigOverrides.customConfigPath &&
    !existsSync(commandLineConfigOverrides.customConfigPath)
  ) {
    throw new ConfigDiscoveryError(
      `Provided manual config "${commandLineConfigOverrides.customConfigPath}" does not exist`,
      { sourceLabel: commandLineConfigOverrides.customConfigPath }
    );
  }
  const explicitProfile = findUnresolvedExplicitProfile(commandLineConfigOverrides);
  if (explicitProfile) {
    throw new ConfigDiscoveryError(
      identityProfileNotFoundMessage(explicitProfile, commandLineConfigOverrides.global),
      { identityProfile: explicitProfile }
    );
  }

  const discovered = findProjectConfigPath(commandLineConfigOverrides);
  let raw: Record<string, unknown>;
  let layer: 'project' | 'global';
  let sourceLabel: string;
  if (discovered) {
    let projectRaw = await readRawConfigAtPath(discovered.path);
    if (typeof projectRaw.extends === 'string') {
      projectRaw = await resolveConfigExtends(
        projectRaw,
        commandLineConfigOverrides.identityProfile
      );
    }
    // The underlay a run applies with a project layer present (`applyGlobalConfigBase`): the plain
    // global config, read with no profile and without walking its `extends`.
    const globalRaw = await loadGlobalRawConfigUnvalidated();
    raw = globalRaw ? deepMerge(globalRaw.raw, projectRaw) : projectRaw;
    layer = 'project';
    sourceLabel = discovered.path;
  } else {
    const globalRaw = await loadGlobalRawConfigUnvalidated(
      globalLayerProfile(commandLineConfigOverrides)
    );
    if (!globalRaw) {
      return { found: false };
    }
    raw = globalRaw.raw;
    if (typeof raw.extends === 'string') {
      raw = await resolveConfigExtends(raw, globalLayerProfile(commandLineConfigOverrides), {
        globalOnly: commandLineConfigOverrides.global,
      });
    }
    layer = 'global';
    sourceLabel = globalRaw.label;
  }

  const result: RunLevelEvalConfig = { found: true, layer };
  if (raw.evalToolCoverage !== undefined) {
    const parsed = evalToolCoverageSchema.safeParse(raw.evalToolCoverage);
    if (!parsed.success) {
      throw new ConfigDiscoveryError(
        `Invalid evalToolCoverage in ${sourceLabel}:\n${formatConfigValidationError(parsed.error)}`,
        { sourceLabel }
      );
    }
    result.evalToolCoverage = parsed.data;
  }
  if (raw.reporters !== undefined) {
    const parsed = evalReportersSchema.safeParse(raw.reporters);
    if (!parsed.success) {
      throw new ConfigDiscoveryError(
        `Invalid reporters in ${sourceLabel}:\n${formatConfigValidationError(parsed.error)}`,
        { sourceLabel }
      );
    }
    result.reporters = parsed.data;
  }
  if (raw.evalToolCallArgs !== undefined) {
    const parsed = evalToolCallArgsSchema.safeParse(raw.evalToolCallArgs);
    if (!parsed.success) {
      throw new ConfigDiscoveryError(
        `Invalid evalToolCallArgs in ${sourceLabel}:\n${formatConfigValidationError(parsed.error)}`,
        { sourceLabel }
      );
    }
    result.evalToolCallArgs = parsed.data;
  }
  return result;
}

/**
 * CFG-56 / CFG-57 — the one statement of why `global` and `customConfigPath` cannot travel
 * together: both choose WHERE configuration comes from, so honouring either makes the other a
 * silent no-op. Exported because the CLI refuses the pair at flag-parse time (before anything is
 * read) and the loader refuses it wherever config is BUILT; two spellings of one rule is how the
 * two guards drift apart.
 */
export const CONFLICTING_CONFIG_SOURCES_MESSAGE =
  '--global and --config select conflicting configuration sources ' +
  '(the global config in ~/.gsloth versus the named file). Pass only one.';

/** Options for {@link initConfig}. */
export interface InitConfigOptions {
  /**
   * GS2-123 — where "Activating profile: …" goes instead of the console, for an identity profile
   * loaded by a runner that shares its process with an interactive session it does not belong to
   * (the agent `/a2a expose` serves). Printed, the line would land on that session's screen.
   */
  announceProfile?: (line: string) => void;
}

/**
 * Initialize configuration by loading from available config files
 * @returns The loaded GthConfig
 */
export async function initConfig(
  commandLineConfigOverrides: CommandLineConfigOverrides,
  options?: InitConfigOptions
): Promise<GthConfig> {
  sessionSubagentOverrides = pickSubagentOverrides(commandLineConfigOverrides);
  return loadConfig(
    commandLineConfigOverrides,
    options?.announceProfile
      ? { ...SESSION_CONFIG_LOAD, announceProfile: options.announceProfile }
      : SESSION_CONFIG_LOAD
  );
}

/** The overrides a subagent inherits from the session; see {@link getSessionSubagentOverrides}. */
let sessionSubagentOverrides: CommandLineConfigOverrides = {};

function pickSubagentOverrides(overrides: CommandLineConfigOverrides): CommandLineConfigOverrides {
  const picked: CommandLineConfigOverrides = {};
  if (overrides.global !== undefined) picked.global = overrides.global;
  if (overrides.verbose !== undefined) picked.verbose = overrides.verbose;
  if (overrides.customConfigPath !== undefined) {
    picked.customConfigPath = overrides.customConfigPath;
  }
  return picked;
}

/**
 * GS2-25 — the command-line overrides a subagent inherits from this session: `global` and
 * `verbose`, as the last {@link initConfig} received them, and `customConfigPath` (GS2-124).
 *
 * `customConfigPath` is recorded for a markdown agent that names no profile, which runs on the
 * session's own config ({@link resolveMarkdownAgentConfig}). {@link resolveSubagentProfileConfig}
 * never reads it, so a profile entry resolves exactly as it does without it.
 *
 * Recorded by the session load only. {@link resolveSubagentProfileConfig} never writes it, so
 * resolving a child profile cannot change what the next child inherits. It exists because the
 * merged config does not carry the flags it was loaded under, and the code that builds the
 * subagent tool sees only the merged config.
 */
export function getSessionSubagentOverrides(): CommandLineConfigOverrides {
  return { ...sessionSubagentOverrides };
}

/**
 * GS2-25 — what {@link resolveSubagentProfileConfig} returns beside the merged config: the parts of
 * a profile's config that the profile itself declares.
 *
 * "Its own" means the composed project-profile layer, which is the profile's file with its
 * `extends` chain merged in, or, on a `--global` run, the profile's own file under
 * `~/.gsloth/.gsloth-settings/<profile>/` with its chain. **Only the un-profiled global config is
 * excluded** (Andrew's ruling on GS2-25): it describes the top-level agent, so a card or flag set
 * there must not be read as every subagent's own.
 *
 * The `layer` tag is what makes the type nominal. TypeScript compares shapes, so a type holding
 * only `agentCard` would accept a whole {@link GthConfig}, and the merged config, which cannot
 * tell an inherited card from an own one, could be passed where the own layer is required.
 */
export interface ProfileOwnLayer {
  readonly layer: 'profile-own';
  /** The profile's own A2A card, when its own layer declares one. */
  readonly agentCard?: GthConfig['agentCard'];
  /** The profile's own `availableAsSubagent`, when its own layer declares one. */
  readonly availableAsSubagent?: boolean;
}

/** {@link resolveSubagentProfileConfig}'s result: the merged config and the profile's own layer. */
export interface SubagentProfileConfig {
  /** The profile's merged config, equal to what {@link initConfig} builds for the same profile. */
  config: GthConfig;
  /** The parts of it the profile declares itself; see {@link ProfileOwnLayer}. */
  ownLayer: ProfileOwnLayer;
}

/**
 * GS2-25 — resolve a subagent's profile config inside a running session, with no effect on the
 * session, and return the profile's own layer beside it.
 *
 * **Why not {@link initConfig}.** `initConfig` is the session's load, and it writes three process
 * globals: it clears and then sets the project dir, and its merge sets the colour setting and the
 * console level. Called again mid-session for a child profile, a child with a different
 * `useColour` or `consoleLevel` would change the parent's own output, and the project-dir window
 * would repoint every `getProjectDir()` reader the parent is still using. This runs the same load
 * with those writes switched off, and resolves paths against explicit directories, because the
 * cwd-level lookup `initConfig` uses reads the process project dir it has just set.
 *
 * **Why the own layer.** The merged config cannot tell a profile's own `agentCard` from one the
 * global config supplied, because the global layer is deep-merged underneath before anything
 * reads it. The loader is the only place that sees the layers apart, so it hands the own layer
 * back here; see {@link ProfileOwnLayer}.
 *
 * **What the child inherits from the parent's overrides.** Only `global`, because it decides
 * where a profile name resolves, and `verbose`. A `customConfigPath` would make the child load
 * the parent's own file whatever profile it names, and a `model` would retarget the child's
 * model, so neither passes.
 *
 * @param identityProfile The subagent's profile name.
 * @param parentOverrides The parent session's command-line overrides.
 * @throws ConfigDiscoveryError when the profile does not resolve, exactly as `initConfig` would.
 */
export async function resolveSubagentProfileConfig(
  identityProfile: string,
  parentOverrides: CommandLineConfigOverrides
): Promise<SubagentProfileConfig> {
  const childOverrides: CommandLineConfigOverrides = { identityProfile };
  if (parentOverrides.global !== undefined) childOverrides.global = parentOverrides.global;
  if (parentOverrides.verbose !== undefined) childOverrides.verbose = parentOverrides.verbose;
  const ownLayer: { value: Record<string, unknown> | undefined } = { value: undefined };
  const config = await loadConfig(childOverrides, { pure: true, ownLayer });
  const own = ownLayer.value ?? {};
  return {
    config,
    ownLayer: {
      layer: 'profile-own',
      ...(own.agentCard !== undefined
        ? { agentCard: own.agentCard as GthConfig['agentCard'] }
        : {}),
      ...(typeof own.availableAsSubagent === 'boolean'
        ? { availableAsSubagent: own.availableAsSubagent }
        : {}),
    },
  };
}

/** What a markdown agent asks of its base config; see {@link resolveMarkdownAgentConfig}. */
export interface MarkdownAgentConfigRequest {
  /** A named profile; absent means the parent session's own config. */
  readonly profile?: string;
  /** A model id for the base config's provider; absent means its own model. */
  readonly model?: string;
}

/** {@link resolveMarkdownAgentConfig}'s result. */
export interface MarkdownAgentConfig extends SubagentProfileConfig {
  /**
   * Whether the requested `model` was applied. `false` when none was requested, and when the base
   * is a module config that returns a built model, which has no spec to retarget. The caller must
   * refuse an agent whose model was requested and not applied, or it would run the wrong model.
   */
  modelApplied: boolean;
}

/**
 * GS2-124 — resolve a markdown agent's base config inside a running session, with no effect on the
 * session: the same pure load as {@link resolveSubagentProfileConfig}.
 *
 * - **Profile:** the agent's `profile`, else the parent's own `identityProfile`. With no profile
 *   the parent's `customConfigPath` is passed too, so "no profile" means the parent's own config.
 * - **Model:** the agent's `model`, applied through the BATCH-1 load-time override, which retargets
 *   the raw LLM spec before the provider builds it. Whether it applied is reported, never assumed.
 * - **Own layer:** carries nothing. A markdown agent's card is synthesised from its file, never
 *   taken from the profile behind it, because one profile may back several agents.
 *
 * @throws ConfigDiscoveryError when the base config does not resolve, as `initConfig` would.
 */
export async function resolveMarkdownAgentConfig(
  request: MarkdownAgentConfigRequest,
  parentOverrides: CommandLineConfigOverrides,
  parentIdentityProfile: string | undefined
): Promise<MarkdownAgentConfig> {
  const childOverrides: CommandLineConfigOverrides = {};
  const identityProfile = request.profile ?? parentIdentityProfile;
  if (identityProfile !== undefined) childOverrides.identityProfile = identityProfile;
  if (parentOverrides.global !== undefined) childOverrides.global = parentOverrides.global;
  if (parentOverrides.verbose !== undefined) childOverrides.verbose = parentOverrides.verbose;
  if (request.profile === undefined && parentOverrides.customConfigPath !== undefined) {
    childOverrides.customConfigPath = parentOverrides.customConfigPath;
  }
  if (request.model !== undefined) childOverrides.model = request.model;
  const modelApplied = { value: false };
  const config = await loadConfig(childOverrides, { pure: true, modelApplied });
  return { config, ownLayer: { layer: 'profile-own' }, modelApplied: modelApplied.value };
}

/** The load behind {@link initConfig} and {@link resolveSubagentProfileConfig}. */
async function loadConfig(
  commandLineConfigOverrides: CommandLineConfigOverrides,
  context: ConfigLoadContext
): Promise<GthConfig> {
  // CFG-57 — the CLI's refusal of the `-g` + `-c` pair covers the flags; this covers every other
  // way a config gets built, which is the only refusal an embedder calling initConfig directly can
  // ever receive. Without it the pair silently loads the global config and ignores the named file.
  //
  // FIRST, ahead of the `-c` existence check below: with both set, that check reports "does not
  // exist" about a file the run was never going to read, sending the user to look for a path that
  // is not their problem. A {@link ConfigDiscoveryError} reaches a person exactly as the CLI's own
  // refusal does — the top-level guard prints the message and exits 1.
  if (commandLineConfigOverrides.global && commandLineConfigOverrides.customConfigPath) {
    throw new ConfigDiscoveryError(CONFLICTING_CONFIG_SOURCES_MESSAGE);
  }

  if (
    commandLineConfigOverrides.customConfigPath &&
    !existsSync(commandLineConfigOverrides.customConfigPath)
  ) {
    // CFG-47 — a {@link ConfigDiscoveryError}, not a plain `Error`. An explicitly named `-c` path
    // that is not there is the same "this configuration cannot be used" failure as a named profile
    // with no config, and it reaches the same two consumers: the CLI's top-level guard (prints the
    // message, exits 1) and `gth eval` (harness error, exit 2). As a plain Error it was invisible to
    // BOTH — it fell through the guard to the crash handler, so `gth -c <missing path> code` printed
    // a false "TUI unavailable … falling back to the readline session" and then a crash snapshot.
    throw new ConfigDiscoveryError(
      `Provided manual config "${commandLineConfigOverrides.customConfigPath}" does not exist`,
      { sourceLabel: commandLineConfigOverrides.customConfigPath }
    );
  }

  // Clear the project root BEFORE discovery. Discovery and detection must resolve against cwd,
  // and the up-tree walk itself goes through getGslothConfigReadPath -> getProjectDir(); clearing
  // first guarantees getProjectDir() falls back to cwd during the walk, even on a SECOND initConfig
  // call in a long-lived process (ACP server) or across tests where a stale projectDir would
  // otherwise poison the walk and miss the real config.
  //
  // GS2-25 — a pure load never touches it; its resolver takes explicit dirs (`resolveConfigPath`).
  if (!context.pure) setProjectDir(undefined);

  // Discover the project config location: a customConfigPath wins outright, otherwise walk up
  // from cwd to the stop boundary (see findProjectConfigPath). Detection and loading share this
  // resolver, and the discovered dir becomes the base for the per-format cascade below.
  const discovered = discoverProjectConfigPath(commandLineConfigOverrides, context);

  // GS2-62 / CFG-36 — an EXPLICITLY named identity profile (`-i <name>` / eval `--judge <name>`)
  // must resolve to its OWN config; it must never silently run under some OTHER config. That is a
  // false-green trap: `gth -i typo …` would run under the wrong model while appearing to use the
  // named profile — in an authorization/eval context, hiding a real misconfiguration.
  //
  // Checked with the STRICT resolver, NOT with `discovered`. `findProjectConfigPath` deliberately
  // falls back to a plain `<dir>/<config>` when the named profile has no config of its own (see its
  // note, and the "Case C" spec in config.uptree.spec.ts), so gating on `!discovered` only catches
  // the case where NO config exists anywhere — a project that has a plain config would sail past it
  // and load that instead. `resolveIdentityProfileConfigPath` never falls through, which is what
  // makes this check see the case the discovery gate cannot.
  //
  // The rule itself lives in findUnresolvedExplicitProfile, shared with `validateConfig` so the
  // validator can never green-light a profile a run refuses (GS2-29).
  const explicitProfile = findUnresolvedExplicitProfile(commandLineConfigOverrides);
  if (explicitProfile) {
    throw new ConfigDiscoveryError(
      identityProfileNotFoundMessage(explicitProfile, commandLineConfigOverrides.global),
      {
        identityProfile: explicitProfile,
      }
    );
  }

  const baseDir = discovered?.dir ?? getCurrentWorkDir();

  // Set the project root for post-config, project-relative artifact resolution (guidelines,
  // prompts, .gsloth-settings, outputs). up-tree and --config both set it here; a global-only /
  // no-config run leaves it undefined so those artifacts stay cwd-bound (see getProjectDir).
  // Safe for the in-function load below: when discovered.dir === cwd getProjectDir() is unchanged,
  // and when it is an ancestor resolveConfigPath takes its explicit-dir branch (never getProjectDir).
  if (!context.pure) setProjectDir(discovered?.dir);

  // GS2-69 — prefer the DISCOVERED path when it is a JSON-family file, so a discovered
  // `.gsloth.config.jsonc` reaches the parseJsonc branch below (re-resolving only the `.json`
  // name here would miss it). When discovery found a module config (or nothing), fall back to
  // resolving the `.json` name — it won't exist, so the module fall-through below is unchanged.
  const discoveredJsonConfigPath =
    discovered && isJsonConfigPath(discovered.path) ? discovered.path : undefined;
  const jsonConfigPath =
    commandLineConfigOverrides.customConfigPath ??
    discoveredJsonConfigPath ??
    resolveConfigPath(
      baseDir,
      USER_PROJECT_CONFIG_JSON,
      commandLineConfigOverrides.identityProfile,
      context
    );

  // CFG-8 — when no project config file of any format exists (anywhere up-tree), fall back to a
  // standalone global config (loaded alone) before erroring. Project config still takes
  // precedence: this branch only runs when there is no project file to apply the global under.
  if (!discovered) {
    // The explicitly-named-profile guard that used to sit here now runs BEFORE discovery is
    // consulted at all (see above), because gating it on `!discovered` missed the case where a
    // plain project config exists. A run with no profile reaches the global fallback below exactly
    // as before.
    const globalRawConfig = await loadGlobalRawConfig({
      identityProfile: globalLayerProfile(commandLineConfigOverrides),
      globalOnly: commandLineConfigOverrides.global,
    });
    if (globalRawConfig) {
      let resolvedRawConfig = globalRawConfig;
      if (typeof resolvedRawConfig.extends === 'string') {
        resolvedRawConfig = (await resolveConfigExtends(
          resolvedRawConfig as Record<string, unknown>,
          globalLayerProfile(commandLineConfigOverrides),
          { globalOnly: commandLineConfigOverrides.global }
        )) as Partial<RawGthConfig>;
      }
      // GS2-25 — a profile's own global file (`--global` with a profile) IS its own layer, with
      // its `extends` chain. The un-profiled global config is never anyone's own layer.
      if (context.ownLayer && globalLayerProfile(commandLineConfigOverrides)) {
        context.ownLayer.value = resolvedRawConfig as Record<string, unknown>;
      }
      const globalLlm: unknown = resolvedRawConfig.llm;
      // CFG-75 — the global layer is the ONE layer that can arrive in either form. It is loaded
      // from `.gsloth.config.json`/`.jsonc` (which can only carry a raw spec) or from
      // `.gsloth.config.js`/`.mjs`, whose `configure()` may return an already-built model exactly
      // as a project module config may. So usability is asked of the value's behaviour, the way
      // `tryModuleConfig` asks it, and a built model is used as it stands: the provider layer has
      // nothing left to build, and rebuilding would replace the user's model with another one.
      //
      // Asked BEFORE the `type` test below because a built model may also carry a `type` field,
      // and then both match — see {@link isUsableModel}.
      if (isUsableModel(globalLlm)) {
        return await mergeConfig(
          resolvedRawConfig as unknown as Partial<GthConfig>,
          commandLineConfigOverrides,
          context
        );
      }
      if (globalLlm && typeof globalLlm === 'object' && 'type' in globalLlm) {
        // Route the global config through the same path the project JSON uses. `type` is the
        // provider layer's own precondition (`tryJsonConfig` refuses a spec without one), not a
        // test of whether the config is usable — that question was answered above.
        return await buildFromJsonConfig(
          resolvedRawConfig as RawGthConfig,
          commandLineConfigOverrides,
          context
        );
      }
      // CFG-47 — a global config that read fine and defines neither a usable model nor a routable
      // `llm.type` is "config present and unusable", the same class CFG-36 converted: raise it, let
      // the caller choose the exit code. The message is the one this branch has always printed, so
      // the CLI's top-level guard reproduces the previous output exactly.
      //
      // CFG-75 — a typeless raw spec is refused HERE rather than forwarded to `tryJsonConfig` the
      // way `tryModuleConfig` forwards one. That forwarding earns its place because a project
      // module layer has a global layer underneath it that may still supply the `type`; this branch
      // IS the bottom layer and `extends` has already been resolved, so nothing can. Forwarding
      // would only trade a message that names the global config and the missing key for
      // "LLM type not specified in config.", which names neither.
      const globalProfile = globalLayerProfile(commandLineConfigOverrides);
      const sourceLabel = globalProfile
        ? `${GSLOTH_SETTINGS_DIR}/${globalProfile}/${USER_PROJECT_CONFIG_JSON} (global)`
        : `${USER_PROJECT_CONFIG_JSON} (global)`;
      throw new ConfigDiscoveryError(
        'Global configuration found but it is not in valid format. Should at least define llm.type',
        { sourceLabel }
      );
    }
    if (commandLineConfigOverrides.global) {
      throw new ConfigDiscoveryError(
        'No configuration file found. Please create one in ~/.gsloth.'
      );
    }
  }

  // Try loading the JSON/JSONC config file first (GS2-69 — an explicit `-c foo.jsonc` takes
  // this branch too instead of falling into the `configure()`-module importer).
  if (isJsonConfigPath(jsonConfigPath) && existsSync(jsonConfigPath)) {
    const jsonConfigName = jsonConfigPath.endsWith('.jsonc')
      ? USER_PROJECT_CONFIG_JSONC
      : USER_PROJECT_CONFIG_JSON;
    try {
      // Validate the project config layer against the Zod schema (single source of
      // truth): pre-map deprecated names, warn on unknown top-level keys, and fail
      // with a friendly, path-scoped message on a genuine type mismatch.
      const projectJsonConfig = validateRawConfigLayer(
        parseJsonc(readFileSync(jsonConfigPath, 'utf8'), jsonConfigName) as Record<string, unknown>,
        jsonConfigName
      ) as unknown as RawGthConfig;
      // GS2-41 — compose profile inheritance (`extends`) WITHIN the profile-dir layer BEFORE the
      // global base underlays it, so precedence stays CLI > profile(base+child) > global > defaults.
      // No-op (returns the config unchanged) when there is no `extends`.
      const composedProjectConfig = (await resolveConfigExtends(
        projectJsonConfig as unknown as Record<string, unknown>,
        commandLineConfigOverrides.identityProfile
      )) as unknown as RawGthConfig;
      // GS2-25 — the profile's own layer is this one: its file and its `extends` chain, before
      // the un-profiled global config is merged underneath.
      if (context.ownLayer) {
        context.ownLayer.value = composedProjectConfig as unknown as Record<string, unknown>;
      }
      // Apply global config as the base layer (project config wins on conflicts).
      const jsonConfig = (await applyGlobalConfigBase(
        composedProjectConfig as unknown as Record<string, unknown>
      )) as unknown as RawGthConfig;
      // If the config has an LLM with a type, create the appropriate LLM instance
      if (jsonConfig.llm && typeof jsonConfig.llm === 'object' && 'type' in jsonConfig.llm) {
        return await buildFromJsonConfig(jsonConfig, commandLineConfigOverrides, context);
      } else {
        // CFG-47 — same class, same treatment. Deliberately a ConfigDiscoveryError and not a plain
        // one: the catch below re-raises this class and swallows everything else into the next
        // FORMAT, so a plain throw here would silently fall through to the module loader and end in
        // the terminal "No configuration file found" — hiding the real, clearly-worded problem.
        // noinspection ExceptionCaughtLocallyJS
        throw new ConfigDiscoveryError(
          `${jsonConfigPath} is not in valid format. Should at least define llm.type`,
          { sourceLabel: jsonConfigName }
        );
      }
    } catch (e) {
      // CFG-35 — the format fall-through must not swallow a resolvable-config-but-no-API-key
      // failure. This catch exists to move on to the next config FORMAT when the JSON layer could
      // not be read; a config that read fine and named a provider we have no key for is not a
      // read failure, and falling through would end in the terminal "No configuration file found"
      // failure — which blames a missing config for what is actually a missing key, burying the
      // clearly-worded message this branch already has.
      if (isMissingProviderKeyError(e)) {
        throw e;
      }
      // CFG-36 — same reasoning for a MALFORMED config: the config read fine and is invalid, which
      // is a hard error the user must see. Falling through to the next FORMAT would end in the
      // terminal "No configuration file found" failure, hiding the real (clearly-worded) problem.
      if (isConfigDiscoveryError(e)) {
        throw e;
      }
      displayDebug(e instanceof Error ? e : String(e));
      displayError(`Failed to read config from ${jsonConfigName}, will try other formats.`);
      // Continue to try other formats
      return await tryModuleConfig('js', commandLineConfigOverrides, baseDir, context);
    }
  } else {
    // JSON config not found, try JS
    return tryModuleConfig('js', commandLineConfigOverrides, baseDir, context);
  }
}

/**
 * A module-config format (`configure()`-exporting JS/MJS/TS). A module config may return EITHER an
 * already-built model or the same raw LLM *spec* a JSON config carries; {@link needsProviderRouting}
 * tells them apart and a raw spec is routed through {@link tryJsonConfig} exactly as the JSON path
 * routes it, so the two documented formats agree about what a raw spec means.
 */
type ModuleConfigFormat = 'js' | 'mjs' | 'ts';

/**
 * CFG-71 — does this `llm` config value still need a provider to build it?
 *
 * True for the raw `{ type, model }` spec a JSON config carries: plain data with no way to answer a
 * call. False for anything usable as a model — an instance built by the user's own `configure()`
 * (rejected by {@link isMergeableObject}) and equally a hand-rolled object literal with its own
 * callable `invoke`, which is a working model whoever made it and must not be rebuilt.
 *
 * False when there is no `llm` at all, so a module config that configures everything else keeps
 * behaving exactly as it does today rather than newly raising.
 *
 * A spec with no `type` routes too, deliberately: {@link tryJsonConfig} refuses it by name at load
 * time ("LLM type not specified in config."), which is the outcome this node exists to reach. What
 * must not stand is the third option — accepted, unrouted, and fatal only at the first call.
 */
function needsProviderRouting(llm: unknown): boolean {
  return isMergeableObject(llm) && !isUsableModel(llm);
}

/**
 * CFG-75 — is this `llm` config value ALREADY usable as a model, with nothing left for the provider
 * layer to build?
 *
 * Decided by what the value can DO — answer a call — and never by what it looks like. A model a
 * user's own `configure()` built keeps its methods on its prototype and has no own `type` property,
 * so a `type`-key test calls exactly the documented shape unusable; that is the assumption this
 * predicate exists to replace. It is the positive half of `needsProviderRouting`, kept as one
 * definition rather than two so the two questions cannot drift apart.
 *
 * The two references to `needsProviderRouting` here are code spans and not `@link`s on purpose:
 * this predicate is exported and that one is not, so a link would render as a broken reference on
 * every page that documents this function. Exporting a second symbol to satisfy a cross-reference
 * would widen the public surface to fix a docs warning, which is the wrong way round.
 *
 * It is NOT the negation of `needsProviderRouting`: that is false for an ABSENT `llm` too, so
 * a branch that accepted `!needsProviderRouting(llm)` would accept a config with no model at all.
 * Ask this one when the question is "may this be used?", and ask it FIRST wherever a `type` test
 * could also match — an object that answers calls and happens to carry a `type` field is a working
 * model the user built, and sending it to the provider layer would quietly swap it for another.
 *
 * CFG-61 — exported, because the loader is not the only place that has to know whether a model
 * actually resolved. The AG-UI server's `/health` and `/info` answer that same question about the
 * config they were handed, and a second copy of the test is how the two would come to disagree:
 * the loader would route a value the server called a model, or the server would report `ok` about
 * a value the loader would have sent away to be built. One definition, asked from both sides.
 */
export function isUsableModel(llm: unknown): boolean {
  return (
    typeof llm === 'object' &&
    llm !== null &&
    typeof (llm as { invoke?: unknown }).invoke === 'function'
  );
}

/**
 * Module-format fall-through order (lowest precedence among project formats; JSON is tried
 * first by {@link initConfig}). `.ts` (B2b) is last, loaded via jiti by `importExternalFile`.
 */
const MODULE_CONFIG_FORMATS: readonly ModuleConfigFormat[] = ['js', 'mjs', 'ts'];

const MODULE_CONFIG_FILENAME: Record<ModuleConfigFormat, string> = {
  js: USER_PROJECT_CONFIG_JS,
  mjs: USER_PROJECT_CONFIG_MJS,
  ts: USER_PROJECT_CONFIG_TS,
};

const MODULE_CONFIG_EXT: Record<ModuleConfigFormat, string> = {
  js: '.js',
  mjs: '.mjs',
  ts: '.ts',
};

/**
 * Try loading a `configure()`-style module config (JS → MJS → TS), preserving the format
 * fall-through: a missing/failed format falls through to the next in {@link MODULE_CONFIG_FORMATS};
 * exhausting the chain is the terminal "no usable config" error. Collapses the formerly-duplicated
 * `tryJsConfig`/`tryMjsConfig` helpers into one format-parameterized loader.
 *
 * NOTE: the terminal "No configuration file found" message intentionally advertises only
 * json/js/mjs (the historical, asserted wording) — `.ts` is a quiet lowest-precedence fallback,
 * and `.jsonc` (GS2-69) is a quiet spelling variant of the advertised `.json`.
 */
async function tryModuleConfig(
  format: ModuleConfigFormat,
  commandLineConfigOverrides: CommandLineConfigOverrides,
  baseDir: string,
  context: ConfigLoadContext
): Promise<GthConfig> {
  const filename = MODULE_CONFIG_FILENAME[format];
  const ext = MODULE_CONFIG_EXT[format];
  const nextFormat = MODULE_CONFIG_FORMATS[MODULE_CONFIG_FORMATS.indexOf(format) + 1];
  const configPath =
    commandLineConfigOverrides.customConfigPath ??
    resolveConfigPath(baseDir, filename, commandLineConfigOverrides.identityProfile, context);
  if (configPath.endsWith(ext) && existsSync(configPath)) {
    try {
      const i = await importExternalFile(configPath);
      const customConfig = validateRawConfigLayer(
        (await i.configure()) as Record<string, unknown>,
        filename
      );
      // GS2-41 — compose profile inheritance (`extends`) before the global base underlays it
      // (parity with the JSON branch); no-op when there is no `extends`.
      const composedConfig = await resolveConfigExtends(
        customConfig,
        commandLineConfigOverrides.identityProfile
      );
      // GS2-25 — a module config is one layer: whatever its `configure()` returns, composed with
      // its `extends` chain, is the profile's own.
      if (context.ownLayer) context.ownLayer.value = composedConfig;
      const mergedWithGlobal = await applyGlobalConfigBase(composedConfig);
      // CFG-71 — route a returned raw LLM spec through the provider layer, exactly as the JSON
      // branch of `initConfig` does. Routing happens AFTER the global base is applied, for the same
      // reason it does there: the effective spec is the merged one, so a `type` in the global layer
      // and a `model` in the module layer build the model the user actually configured.
      if (needsProviderRouting((mergedWithGlobal as { llm?: unknown }).llm)) {
        return await buildFromJsonConfig(
          mergedWithGlobal as unknown as RawGthConfig,
          commandLineConfigOverrides,
          context
        );
      }
      return await mergeConfig(mergedWithGlobal, commandLineConfigOverrides, context);
    } catch (e) {
      // CFG-35 / CFG-71 — a provider that could not be built because no API key is resolvable is
      // not a read failure, and this catch exists only to move on to the next config FORMAT. A
      // module config reaches the provider layer whenever it returns a raw spec, so it needs the
      // same re-raise the JSON branch of `initConfig` makes ahead of everything else: without it a
      // missing key falls through `.mjs` and `.ts` and surfaces as the terminal "No configuration
      // file found" — blaming an absent config for a missing key.
      if (isMissingProviderKeyError(e)) {
        throw e;
      }
      // CFG-36 — a config that read fine and is MALFORMED (or names an unresolvable profile) is a
      // hard error, not a reason to try the next format. Re-raise before the fall-through, exactly
      // as the JSON branch in initConfig does.
      if (isConfigDiscoveryError(e)) {
        throw e;
      }
      displayDebug(e instanceof Error ? e : String(e));
      if (nextFormat) {
        displayError(`Failed to read config from ${filename}, will try other formats.`);
        // Continue to try other formats
        return await tryModuleConfig(nextFormat, commandLineConfigOverrides, baseDir, context);
      }
      // CFG-47 — the last format in the chain failed to read. The config IS present and cannot be
      // used, so this raises like the rest of the class. Both lines are kept in the one message:
      // the first names the file that failed, the second is the advice, and the guard prints them
      // together exactly as the two `displayError` calls did.
      throw new ConfigDiscoveryError(
        `Failed to read config from ${filename}.\n` +
          `No valid configuration found. Please create a valid configuration file.`,
        { sourceLabel: filename }
      );
    }
  } else if (nextFormat) {
    // This format not found, try the next one
    return await tryModuleConfig(nextFormat, commandLineConfigOverrides, baseDir, context);
  } else {
    // No config files found.
    //
    // CFG-47 — the terminal "nothing to load" exit, raised rather than exited. It is the same class
    // for the same reason as the rest: the caller must classify it. `gth eval` in particular needs
    // "the harness has no config" to be a harness error (exit 2), not the exit 1 that means the SUT
    // ran and failed. The CLI's top-level guard prints this message and exits 1, so a person at a
    // terminal sees exactly what they saw before — and `startSession` still runs the first-run
    // dialog ahead of this on an interactive TTY with no config anywhere (CFG-10), so the ordinary
    // unconfigured path never reaches here.
    throw new ConfigDiscoveryError(
      'No configuration file found. Please create one of: ' +
        `${USER_PROJECT_CONFIG_JSON}, ${USER_PROJECT_CONFIG_JS}, or ${USER_PROJECT_CONFIG_MJS} ` +
        'in your project directory.'
    );
  }
}

/**
 * Process JSON LLM config by creating the appropriate LLM instance
 * @param jsonConfig - The parsed JSON config
 * @param commandLineConfigOverrides - command line config overrides
 * @returns Promise<GthConfig>
 */
export async function tryJsonConfig(
  jsonConfig: RawGthConfig,
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<GthConfig> {
  return buildFromJsonConfig(jsonConfig, commandLineConfigOverrides, SESSION_CONFIG_LOAD);
}

/** {@link tryJsonConfig} with the load's {@link ConfigLoadContext}; see that function. */
async function buildFromJsonConfig(
  jsonConfig: RawGthConfig,
  commandLineConfigOverrides: CommandLineConfigOverrides,
  context: ConfigLoadContext
): Promise<GthConfig> {
  try {
    if (jsonConfig.llm && typeof jsonConfig.llm === 'object') {
      // Get the type of LLM (e.g. 'vertexai', 'anthropic') - this should exist
      const llmType = (jsonConfig.llm as LLMConfig).type;
      if (!llmType) {
        // CFG-47 — same class, raised rather than exited. Note this throw is caught by THIS
        // function's own catch below, which re-raises the class before its "Error processing LLM
        // config" wrapper; without that re-raise the clear message here would be re-worded and then
        // exited on anyway.
        // noinspection ExceptionCaughtLocallyJS
        throw new ConfigDiscoveryError('LLM type not specified in config.');
      }

      // Get the configuration for the specific LLM type
      const llmConfig = jsonConfig.llm;
      if (commandLineConfigOverrides.verbose) {
        // Necessary to avoid https://github.com/langchain-ai/langchainjs/issues/8705
        llmConfig.verbose = commandLineConfigOverrides.verbose;
      }
      if (commandLineConfigOverrides.model) {
        // BATCH-1 fix — see CommandLineConfigOverrides.model: retarget the raw LLM *spec* before
        // the provider builds an instance from it, rather than cloning/mutating an already-built
        // instance. `gth batch --models` is the only current caller.
        llmConfig.model = commandLineConfigOverrides.model;
        if (context.modelApplied) context.modelApplied.value = true;
      }
      // Import the appropriate config module
      const configModule = await import(`#src/providers/${llmType}.js`);
      if (configModule.processJsonConfig) {
        const llm = (await configModule.processJsonConfig(llmConfig)) as BaseChatModel;
        const mergedConfig = mergeRawConfig(jsonConfig, llm, commandLineConfigOverrides, context);
        if (configModule.postProcessJsonConfig) {
          return await configModule.postProcessJsonConfig(mergedConfig);
        } else {
          return await mergedConfig;
        }
      } else {
        // CFG-47 — the node called this site the one that is "genuinely a different case". Measured,
        // it is not: `#src/providers/<type>.js` resolves against the SAME directory that holds five
        // real modules with no `processJsonConfig` export (modelCatalog, modelDiscovery,
        // geminiThinking, geminiSchemaSanitizer, configurationPassthrough), so `llm.type:
        // "modelCatalog"` reaches here from an ordinary config file — verified by resolving that
        // specifier at runtime. It is therefore user-reachable "config present and unusable" like
        // the rest, and is converted with them. Kept on the warning wording it has always had.
        // noinspection ExceptionCaughtLocallyJS
        throw new ConfigDiscoveryError(
          `Config module for ${llmType} does not have processJsonConfig function.`
        );
      }
    } else {
      // noinspection ExceptionCaughtLocallyJS
      throw new ConfigDiscoveryError('No LLM configuration found in config.');
    }
  } catch (e) {
    // CFG-47 — the four sites above raise INTO this catch, so it must re-raise the class before its
    // own wrapper reaches them. Without this, a clear "LLM type not specified in config." would be
    // re-worded as "Error processing LLM config: …" and exited on anyway — the local catch would
    // undo the conversion three lines after it happened. Same shape as the re-raises in
    // `initConfig` and `tryModuleConfig`.
    if (isConfigDiscoveryError(e)) {
      throw e;
    }
    if (e instanceof Error && e.message.includes('Cannot find module')) {
      // CFG-47 — a configured `llm.type` we have no provider module for is a config error, not a
      // process exit. `{ cause: e }` keeps the resolver's own failure reachable.
      throw new ConfigDiscoveryError(
        `LLM type '${(jsonConfig.llm as LLMConfig).type}' not supported.`,
        {},
        { cause: e }
      );
    } else {
      const message = `Error processing LLM config: ${e instanceof Error ? e.message : String(e)}`;
      // CFG-35 — a provider that could not be built because NO API key is resolvable for it is a
      // CATCHABLE error, not a process exit. Several provider SDKs validate the key in their
      // constructor (groq, anthropic, xai, deepseek, openrouter) and two of our factories check it
      // themselves (openrouter, huggingface); every one of those throws landed here and killed the
      // process, so a multi-identity `gth eval` run — the case that is DESIGNED for partial
      // secrets — lost every other identity's result and wrote no artifacts at all.
      //
      // Whether this is a missing key is decided from the environment, never from the SDK's
      // wording (see findMissingProviderKey). Imported dynamically because it is an error-path
      // question and a static import of the provider layer would put a cycle through the config
      // barrel. The message is exactly the string this branch has always printed, so a caller that
      // reports `error.message` produces the same output; the provider and variable names ride as
      // FIELDS, which is what a report consumer needs to tell a missing key from an outage.
      const { findMissingProviderKey } = await import('#src/providers/modelDiscovery.js');
      const missingKey = findMissingProviderKey(
        (jsonConfig.llm as LLMConfig | undefined)?.type,
        jsonConfig.llm as { apiKey?: unknown; apiKeyEnvironmentVariable?: unknown } | undefined
      );
      if (missingKey) {
        throw new MissingProviderKeyError(message, missingKey, { cause: e });
      }
      // CFG-47 — and when it is NOT a missing key, raise too. This site's immediate neighbour three
      // lines up already threw, so the file disagreed with itself about whether a provider that
      // could not be built terminates the process; it does not. The message is unchanged and
      // `{ cause: e }` keeps the provider's own error reachable, as the missing-key branch does.
      throw new ConfigDiscoveryError(message, {}, { cause: e });
    }
  }
}

/**
 * Config array fields whose values ADD UP across merge layers (global → project): the
 * merged result is both layers concatenated (target/lower-precedence first) and de-duplicated
 * by value, instead of the higher-precedence layer replacing the lower. Keyed by dotted path
 * from the config root.
 *
 * CONSERVATIVE BY DESIGN — only genuinely-cumulative lists are additive. Everything else keeps
 * REPLACE semantics, because those express "this is THE set" and silently unioning them across
 * global + project would surprise users.
 *
 * | array field                     | policy   | rationale                                     |
 * | ------------------------------- | -------- | --------------------------------------------- |
 * | `allowDirs`                     | ADDITIVE | extra sandbox roots accumulate across layers  |
 * | `aiignore.patterns`             | ADDITIVE | ignore patterns accumulate across layers      |
 * | `approvals.deny`/`escalate`     | ADDITIVE | see `isAdditiveArrayField`              |
 * | `approvals.allow`               | replace  | a PERMISSIVE list; see the same doc           |
 * | `allowedTools`                  | replace  | the explicit allow-list IS the set            |
 * | `builtInTools`                  | replace  | the explicit tool selection IS the set        |
 * | `tools`                         | replace  | live tool instances; union would be surprising|
 * | `middleware`                    | replace  | ordered pipeline; union would reorder/duplicate|
 * | `binaryFormats`                 | replace  | the declared format policy IS the set         |
 * | (every other array)             | replace  | default; preserves historical behaviour       |
 *
 * NOTE: these keys only live at the config ROOT, so they are triggered only by the `deepMerge`
 * calls that START at the config root (path === ''). There are TWO such sites: the
 * `applyGlobalConfigBase(global, project)` merge, and — as of GS2-41 — the root-level `deepMerge`
 * inside {@link resolveConfigExtends} that composes an `extends` base with its child profile. The
 * per-command `deepMerge` calls start at command scope and never reach these paths.
 *
 * NAMESPACE CAVEAT: these keys are config-ROOT-relative, but the per-command
 * `deepMerge(DEFAULT_CONFIG.commands.X, …)` calls also start at `path === ''`. No command
 * default carries `allowDirs`/`aiignore`, so there is no collision today — but do NOT add a
 * key to THIS SET that could also appear as a per-command field, or it would silently become
 * additive inside command merges too. The approvals RESTRICTIVE lists are the deliberate exception
 * and are therefore matched by path SHAPE (`isAdditiveArrayField`) rather than listed here:
 * for them, additive at every scope is the rule and not an accident.
 */
const ADDITIVE_ARRAY_FIELDS: ReadonlySet<string> = new Set(['allowDirs', 'aiignore.patterns']);

/**
 * §9.1/§11.1f — the approvals **restrictive** lists, wherever they appear. `deny` and `escalate`
 * are PROHIBITIONS, and a prohibition another config layer can quietly delete is not a hardline:
 * §3's "an appended entry can never perturb an existing outcome" has to hold across layers or it
 * holds nowhere. So they add up rather than replace, and no layer can narrow another's.
 *
 * Matched by path SHAPE rather than by an exact root-relative path, because `approvals` is settable
 * at the root AND per command — `commands.code.approvals.deny` has to add up across the global and
 * project layers for exactly the same reason `approvals.deny` does, and listing only the root path
 * would leave the identical silent loss one keystroke away.
 *
 * **`allow` is deliberately NOT here, and adding it would be a security regression.** It is the
 * PERMISSIVE list, so it keeps the default REPLACE policy: a layer that states its own `allow`
 * replaces the layer below, and one that says nothing inherits. §3.1's cost asymmetry is why the
 * three lists do not share a policy — a missed allow entry escalates and a missed deny entry
 * reaches the rater, but a too-broad allow entry runs, unrated and unprompted. Unioning the
 * restrictive lists fails toward a prompt; unioning the permissive one fails toward an execution.
 */
const APPROVAL_RESTRICTIVE_LIST_PATH = /(^|\.)approvals\.(deny|escalate)$/;

/**
 * GS2-76 — plain-object config values that a higher-precedence layer REPLACES whole instead of
 * merging field-wise. Keyed by dotted path from the config root, under the same NAMESPACE CAVEAT as
 * {@link ADDITIVE_ARRAY_FIELDS}.
 *
 * | object field | rationale                                                                     |
 * | ------------ | ----------------------------------------------------------------------------- |
 * | `agentCard`  | one A2A card is one identity: a field merge would splice a lower layer's      |
 * |              | provider, security schemes or signatures into another layer's card, and a     |
 * |              | spliced card no longer matches its own JWS signature                          |
 */
const REPLACE_WHOLE_OBJECT_FIELDS: ReadonlySet<string> = new Set(['agentCard']);

/** Whether the array at this dotted path accumulates across layers instead of being replaced. */
function isAdditiveArrayField(fieldPath: string): boolean {
  return ADDITIVE_ARRAY_FIELDS.has(fieldPath) || APPROVAL_RESTRICTIVE_LIST_PATH.test(fieldPath);
}

/** The `approvals` block itself, at the root or on any command. */
const APPROVALS_BLOCK_PATH = /(^|\.)approvals$/;

/**
 * §9.1 — the `approvals` value is a union, and **the scalar rung is exactly sugar for
 * `{ mode: <rung> }`**. Expanded at merge time so a layer that spells its rung the friendly way
 * still merges field-wise: left as a string, a project config's `"approvals": "bypass"` simply
 * overwrites the global's object and discards that layer's rule lists — the same silent loss
 * {@link APPROVAL_RESTRICTIVE_LIST_PATH} exists to prevent, reached by a different route. It
 * matters for the permissive list too, in the other direction: without the expansion a bare rung
 * would silently drop the lower layer's `allow` rather than inheriting it.
 */
function expandApprovalsScalar(value: unknown): unknown {
  return typeof value === 'string' ? { mode: value } : value;
}

/**
 * Whether two layers' `approvals` values have to be merged FIELD-WISE rather than one replacing the
 * other. True only when both layers set the key AND at least one of them is the object form — i.e.
 * only when there is a field that replacement would lose.
 *
 * Deliberately narrow, because expanding the scalar changes the value's SHAPE: a config that is the
 * only one to declare `approvals`, and two layers that both spell it as a bare rung, keep the exact
 * value the user wrote, so `gth config print` and the `/config` panel do not churn for the
 * overwhelmingly common cases.
 */
function approvalsNeedFieldWiseMerge(sourceValue: unknown, targetValue: unknown): boolean {
  if (sourceValue === undefined || targetValue === undefined) return false;
  return typeof sourceValue === 'object' || typeof targetValue === 'object';
}

/**
 * CFG-71 — true when `value` is a MERGEABLE config object: plain data the merge may recurse into
 * and rebuild, as opposed to an array or an object carrying behaviour.
 *
 * The distinction is load-bearing, not cosmetic. {@link deepMerge}'s recursion rebuilds a value as
 * `{ ...target }` — an own-enumerable-key spread that keeps the data and DROPS THE PROTOTYPE, so a
 * config value carrying methods comes out of a layer merge stripped of them. The value this bites
 * is `llm`: a `configure()` module may legitimately return an already-built chat model, and a
 * global config carrying an `llm` block is enough to make the two objects recurse together and
 * flatten the model into a plain object whose `invoke` is gone. Nothing fails at load time — the
 * run dies at the first call, far from the cause.
 *
 * The prototype test is realm-tolerant on purpose: a module config is loaded through jiti, and an
 * object literal that crossed that boundary is still plain data and must still merge field-wise. A
 * cross-realm `Object.prototype` is an object whose own prototype is `null`, which the last clause
 * accepts; a class instance, whose chain reaches `Object.prototype` only by way of its own class
 * prototype, is rejected by all three.
 */
function isMergeableObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
}

/**
 * Deep merge two objects, with source overriding target properties.
 * Plain objects are merged recursively; an object carrying behaviour (a class instance — see
 * {@link isMergeableObject}) is REPLACED whole by the higher-precedence layer rather than recursed
 * into, so it keeps its methods. Arrays REPLACE by default; arrays at an
 * `isAdditiveArrayField` path are concatenated (target-first) then de-duplicated by
 * value. Every other non-plain-object value is replaced by the source value.
 *
 * The de-duplication is by VALUE identity (a `Set`), so it removes repeated primitives and leaves
 * structurally-equal objects — an approvals rule entry written in two layers — both in place. That
 * is correct rather than merely tolerable: a duplicate entry cannot change a most-restrictive-wins
 * outcome, and a deep-equality pass could.
 * @param target - The target object with default values (lower-precedence layer)
 * @param source - The source object with user overrides (higher-precedence layer)
 * @param path - Dotted path from the config root, used to look up the array merge policy.
 */
function deepMerge<T extends Record<string, unknown>>(
  target: T | undefined,
  source: Partial<T> | undefined,
  path = ''
): T {
  if (!source) return target as T;
  if (!target) return source as T;

  const result = { ...target };

  for (const key in source) {
    const fieldPath = path ? `${path}.${key}` : key;
    // §9.1 — normalize the `approvals` scalar/object union to its object form when (and only when)
    // a field would otherwise be lost, so the merge below is field-wise rather than a bare string
    // clobbering a block that carries the user's rule lists.
    const mergeApprovalsFieldWise =
      APPROVALS_BLOCK_PATH.test(fieldPath) && approvalsNeedFieldWiseMerge(source[key], target[key]);
    const sourceValue = mergeApprovalsFieldWise ? expandApprovalsScalar(source[key]) : source[key];
    const targetValue = mergeApprovalsFieldWise ? expandApprovalsScalar(target[key]) : target[key];

    if (
      isMergeableObject(sourceValue) &&
      isMergeableObject(targetValue) &&
      !REPLACE_WHOLE_OBJECT_FIELDS.has(fieldPath) &&
      // GS2-125 — a secret reference (`{ fromEnv }` / `{ fromCommand }`) is one value, not a
      // record of fields: a layer naming a reference REPLACES the one below it. Merged field-wise,
      // a `fromCommand` overridden by a `fromEnv` would become an object naming both, which every
      // layer's schema passes and the resolver refuses. Keyed on the value's shape rather than a
      // path, so every secret-bearing key is covered (MCP headers under CFG-4 included).
      !isSecretReference(sourceValue) &&
      !isSecretReference(targetValue)
    ) {
      // Recursively merge nested PLAIN objects (an instance on either side falls through to the
      // override branch below, which hands the source value over untouched — CFG-71).
      result[key] = deepMerge(
        targetValue as Record<string, unknown>,
        sourceValue as Record<string, unknown>,
        fieldPath
      ) as T[Extract<keyof T, string>];
    } else if (
      Array.isArray(sourceValue) &&
      Array.isArray(targetValue) &&
      isAdditiveArrayField(fieldPath)
    ) {
      // Additive list: concat both layers (target/lower-precedence first), de-dupe by value.
      result[key] = [...new Set([...targetValue, ...sourceValue])] as T[Extract<keyof T, string>];
    } else if (sourceValue !== undefined) {
      // Override with source value if it exists (arrays REPLACE by default)
      result[key] = sourceValue as T[Extract<keyof T, string>];
    }
  }

  return result;
}

/**
 * Command-scoped fields whose effective value is picked by PRECEDENCE — one layer wins wholesale
 * (a per-command value REPLACES rather than extends the top-level one; none is in
 * {@link ADDITIVE_ARRAY_FIELDS}). {@link resolvePrecedencePickedField} bakes the correct value into
 * every command inside {@link resolveConfig}, so `getEffectiveConfig`'s later per-command-vs-root
 * ternary reads an already-resolved value.
 *
 * GS2-60 — historically these were resolved ONLY at agent-build time (`getEffectiveConfig`), across
 * two layers (per-command value vs top-level value) AFTER `DEFAULT_CONFIG` had been merged in. That
 * made an explicit top-level value lose to a per-command DEFAULT: once merged, a command's
 * `filesystem` is always defined (from its `'read'`/`'all'` default), so the ternary always took it
 * and never fell through to the user's explicit top-level `filesystem`. Resolving here against the
 * RAW (pre-default) config — where "user set it" is still distinguishable from "it's a default" —
 * is the single correct site. Only `filesystem` is actually affected today (the sole field with
 * per-command defaults); the other three are baked in identically for principled future-proofing.
 */
const PRECEDENCE_PICKED_COMMAND_FIELDS = [
  'filesystem',
  'builtInTools',
  'allowedTools',
  'binaryFormats',
] as const;

/**
 * Resolve one {@link PRECEDENCE_PICKED_COMMAND_FIELDS} field for one command against the RAW
 * (pre-{@link DEFAULT_CONFIG}) config, highest precedence first:
 *
 *   1. per-command explicit : `rawConfig.commands[command][field]`
 *   2. top-level explicit    : `rawConfig[field]`
 *   3. per-command default   : `DEFAULT_CONFIG.commands[command][field]`
 *   4. top-level default     : `DEFAULT_CONFIG[field]`
 *
 * `!== undefined` at every layer so a falsy-but-EXPLICIT value (`'none'`, `[]`, `false`, `0`) is
 * honoured and never mistaken for a "missing" layer. Returns `undefined` only when no layer sets
 * the field (e.g. `allowedTools`/`binaryFormats` with neither a user value nor any default), in
 * which case the caller leaves the command key absent — matching prior behaviour.
 */
function resolvePrecedencePickedField(
  rawConfig: Partial<GthConfig>,
  command: keyof typeof DEFAULT_CONFIG.commands,
  field: (typeof PRECEDENCE_PICKED_COMMAND_FIELDS)[number]
): unknown {
  const rawCommands = rawConfig.commands as Record<string, Record<string, unknown>> | undefined;
  const perCommandExplicit = rawCommands?.[command]?.[field];
  if (perCommandExplicit !== undefined) return perCommandExplicit;

  const topLevelExplicit = (rawConfig as Record<string, unknown>)[field];
  if (topLevelExplicit !== undefined) return topLevelExplicit;

  const perCommandDefault = (DEFAULT_CONFIG.commands as Record<string, Record<string, unknown>>)[
    command
  ]?.[field];
  if (perCommandDefault !== undefined) return perCommandDefault;

  return (DEFAULT_CONFIG as Record<string, unknown>)[field];
}

/**
 * EXT-126 — the warning for a `commandEnv.passthrough` list configured while scrubbing is off, or
 * `undefined` when there is nothing to say. With scrubbing off nothing is removed, so the list has
 * no effect; accepting it in silence would let an operator believe they had narrowed what a
 * spawned command can see when they had not.
 */
function describeInertCommandEnvPassthrough(
  commandEnv: GthConfig['commandEnv']
): string | undefined {
  const passthrough = commandEnv?.passthrough;
  if (!passthrough || passthrough.length === 0) return undefined;
  if (commandEnv?.scrubCredentials === true) return undefined;
  return (
    `commandEnv.passthrough is set (${passthrough.join(', ')}) but commandEnv.scrubCredentials ` +
    'is off, so it has no effect: spawned commands already inherit every variable. Set ' +
    'commandEnv.scrubCredentials to true to scrub credentials and keep only the listed ones.'
  );
}

/**
 * Resolve a fully-merged {@link GthConfig} from a partial config + CLI overrides WITHOUT
 * any global side effects. It deep-merges defaults, applies CLI overrides, resolves the numeric
 * `consoleLevel` (warning + defaulting to INFO on an invalid value), and computes
 * `canInterruptInferenceWithEsc` and `useColour`. The process-global setters (`setUseColour` /
 * `setConsoleLevel`) are applied separately by `mergeConfig`, so this function can be
 * reasoned about and reused without touching global state.
 *
 * It WRITES nothing globally, but it does READ the environment: `canInterruptInferenceWithEsc`
 * consults stdin's TTY status, and (CFG-30) `useColour` consults `FORCE_COLOR`, `NO_COLOR` and
 * stdout's TTY status. So it is deterministic for a given environment rather than a pure function
 * of its arguments — a test that pins a resolved config should declare the terminal and the colour
 * environment it expects in its setup. The ladder itself is a pure helper
 * ({@link @gaunt-sloth/core!config/colour.resolveUseColour | resolveUseColour}) so it can be tested rung by rung without process globals.
 */
export function resolveConfig(
  partialConfig: Omit<Partial<GthConfig>, 'consoleLevel'> & { consoleLevel?: ConsoleLevelInput },
  commandLineConfigOverrides: CommandLineConfigOverrides,
  options?: {
    /**
     * GS2-25 — print "Activating profile: …" for an identity profile. Defaults to true; a subagent
     * profile resolved inside a running session passes false, because the line would land on the
     * parent's surface.
     */
    announceProfile?: boolean;
  }
): GthConfig {
  const config = partialConfig as GthConfig;

  // CFG-30 — capture whether the user set `useColour` AT ALL, while the config is still raw.
  // `DEFAULT_CONFIG.useColour` is merged in below, after which an explicit `true` and the default
  // `true` are the same value and rung 3 can no longer be told from rung 4. Read it here or lose it.
  const explicitUseColour = config?.useColour;

  // TUI-C37 — the same pre-merge capture for `useMouse`, and for the same reason: once
  // `DEFAULT_CONFIG.useMouse` is merged in, "the user asked for it" and "nobody said" are the same
  // value and the ladder's config rung can no longer be distinguished from its default rung.
  const explicitUseMouse = config?.useMouse;

  // Deep merge command configs while preserving defaults
  // Type complexity from DEFAULT_CONFIG.commands 'as const' requires any cast for deep merge result
  const mergedCommands: GthConfig['commands'] = {
    pr: deepMerge(
      DEFAULT_CONFIG.commands.pr as Record<string, unknown>,
      config?.commands?.pr as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    review: deepMerge(
      DEFAULT_CONFIG.commands.review as Record<string, unknown>,
      config?.commands?.review as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    code: deepMerge(
      DEFAULT_CONFIG.commands.code as Record<string, unknown>,
      config?.commands?.code as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    exec: deepMerge(
      DEFAULT_CONFIG.commands.exec as Record<string, unknown>,
      config?.commands?.exec as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    ask: deepMerge(
      DEFAULT_CONFIG.commands.ask as Record<string, unknown>,
      config?.commands?.ask as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    chat: deepMerge(
      DEFAULT_CONFIG.commands.chat as Record<string, unknown>,
      config?.commands?.chat as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    api: deepMerge(
      DEFAULT_CONFIG.commands.api as Record<string, unknown>,
      config?.commands?.api as Record<string, unknown> | undefined
    ) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  // GS2-60 — bake the correct 4-layer precedence for the precedence-picked fields
  // (filesystem/builtInTools/allowedTools/binaryFormats) into each command, resolved against the
  // RAW `config` (still pre-DEFAULT_CONFIG here). The per-command `deepMerge` above only ranks
  // per-command explicit vs per-command DEFAULT and cannot see the user's explicit top-level value
  // — so without this an explicit top-level `filesystem` was silently lost to a command's default.
  // A fresh `{ ...base, ...overrides }` per command is REQUIRED: `deepMerge` returns the live
  // `DEFAULT_CONFIG.commands[cmd]` reference verbatim when the user configured nothing for that
  // command, so in-place mutation would corrupt the shared default across every subsequent call.
  const commandsRecord = mergedCommands as unknown as Record<string, Record<string, unknown>>;
  for (const command of Object.keys(commandsRecord)) {
    const base = commandsRecord[command];
    const overrides: Record<string, unknown> = {};
    for (const field of PRECEDENCE_PICKED_COMMAND_FIELDS) {
      const resolved = resolvePrecedencePickedField(
        config,
        command as keyof typeof DEFAULT_CONFIG.commands,
        field
      );
      // Leave the key absent when no layer set it (preserves prior behaviour for e.g. a command
      // with no allowedTools anywhere), rather than writing an explicit `undefined`.
      if (resolved !== undefined) {
        overrides[field] = resolved;
      }
    }
    commandsRecord[command] = { ...base, ...overrides };
  }

  const mergedConfig = {
    ...DEFAULT_CONFIG,
    ...config,
    commands: mergedCommands,
  };

  if (commandLineConfigOverrides.identityProfile !== undefined) {
    if (options?.announceProfile !== false) {
      displayInfo(`Activating profile: ${commandLineConfigOverrides.identityProfile}`);
    }
    mergedConfig.identityProfile = commandLineConfigOverrides.identityProfile.trim();
  }

  // CFG-89 — a --global run reads its prompt files from the directory its config came from, before
  // the project. Decided on every run, so a config file cannot set it: the top-level schema lets
  // unknown keys through, and a value from a file would redirect prompt lookup on a project run.
  const globalConfigDir = globalPromptDir(
    commandLineConfigOverrides.global,
    globalLayerProfile(commandLineConfigOverrides)
  );
  if (globalConfigDir) {
    mergedConfig.globalConfigDir = globalConfigDir;
  } else {
    delete mergedConfig.globalConfigDir;
  }

  if (commandLineConfigOverrides.verbose !== undefined) {
    // EXT-186 — a config layer with no `llm` reaches here (a `configure()` module that defines
    // everything but the model, or a programmatic partial), and an unguarded assignment threw
    // `TypeError: Cannot set properties of undefined (setting 'verbose')` — the same defect as the
    // `bindTools` dereference, on the same config, reachable with nothing more than `gth --verbose`.
    //
    // The guard is "stop crashing", NOT a second refusal, and that is the point: the refusal for a
    // model-less config lives at the agent's `getEffectiveConfig` funnel, which every door reaches
    // and which can therefore hold the one message. Refusing here as well would put a second
    // message on a second path that can drift from it, and would break `gth config print`, whose
    // whole job is to print what was actually read — including a config that turns out to have no
    // model. There is no model to make verbose, so there is nothing to do.
    if (mergedConfig.llm) {
      mergedConfig.llm.verbose = commandLineConfigOverrides.verbose;
    }
  }

  if (commandLineConfigOverrides.writeOutputToFile !== undefined) {
    mergedConfig.writeOutputToFile = commandLineConfigOverrides.writeOutputToFile;
  }

  // Resolve console logging level (value only; the global setter is applied in mergeConfig).
  if (mergedConfig.consoleLevel !== undefined) {
    const resolvedConsoleLevel = resolveConsoleLevel(mergedConfig.consoleLevel);
    if (resolvedConsoleLevel !== undefined) {
      mergedConfig.consoleLevel = resolvedConsoleLevel;
    } else {
      displayWarning(
        `Invalid consoleLevel "${String(mergedConfig.consoleLevel)}", using default ${StatusLevel.INFO}.`
      );
      mergedConfig.consoleLevel = StatusLevel.INFO;
    }
  }

  // EXT-126 — a passthrough list only means something while scrubbing is on. Checked HERE, on the
  // merged config, rather than per layer: a global config that turns scrubbing on and a project
  // config that adds passthrough names are a valid pair, and a per-layer check would warn about
  // the project file alone.
  const inertPassthrough = describeInertCommandEnvPassthrough(mergedConfig.commandEnv);
  if (inertPassthrough) {
    displayWarning(inertPassthrough);
  }

  mergedConfig.canInterruptInferenceWithEsc = mergedConfig.canInterruptInferenceWithEsc && isTTY();

  // CFG-30 — resolve colour through the four-rung ladder (FORCE_COLOR > NO_COLOR > explicit config
  // > stdout auto-detect). `useColour` is top-level only (it is not one of the
  // PRECEDENCE_PICKED_COMMAND_FIELDS), so there is no per-command variant to reconcile.
  mergedConfig.useColour = resolveUseColour({
    forceColor: env.FORCE_COLOR,
    noColor: env.NO_COLOR,
    explicitUseColour,
    stdoutIsTTY: isStdoutTTY(),
  });

  // TUI-C37 — resolve mouse through its own ladder (GTH_NO_MOUSE > explicit config > TERM >
  // TTY auto-detect). Resolved here rather than in the TUI so the answer is one field on the
  // config, the way `useColour` is, instead of a decision each surface re-takes.
  mergedConfig.useMouse = resolveUseMouse({
    noMouse: env.GTH_NO_MOUSE,
    explicitUseMouse,
    term: env.TERM,
    stdoutIsTTY: isStdoutTTY(),
    stdinIsTTY: isTTY(),
  });

  return mergedConfig;
}

/**
 * Merge config with default config, then apply the resolved colour + console-level settings
 * to the process globals. Thin wrapper over the pure {@link resolveConfig}; kept `async` with
 * the same signature so every existing caller (`mergeRawConfig`, `tryJsConfig`, `tryMjsConfig`)
 * behaves identically — the two `set*` calls are the only global mutations in the merge path.
 *
 * GS2-25 — a pure load ({@link resolveSubagentProfileConfig}) skips both setters and the profile
 * announcement: the colour and console level belong to the parent session that is still running.
 */
async function mergeConfig(
  partialConfig: Omit<Partial<GthConfig>, 'consoleLevel'> & { consoleLevel?: ConsoleLevelInput },
  commandLineConfigOverrides: CommandLineConfigOverrides,
  context: ConfigLoadContext = SESSION_CONFIG_LOAD
): Promise<GthConfig> {
  const mergedConfig = resolveConfig(partialConfig, commandLineConfigOverrides, {
    announceProfile: !context.pure && context.announceProfile === undefined,
  });
  if (
    !context.pure &&
    context.announceProfile !== undefined &&
    commandLineConfigOverrides.identityProfile !== undefined
  ) {
    context.announceProfile(`Activating profile: ${commandLineConfigOverrides.identityProfile}`);
  }
  if (context.pure) {
    return mergedConfig;
  }

  // Set the useColour value in systemUtils.
  setUseColour(mergedConfig.useColour);

  // Set console logging level.
  if (mergedConfig.consoleLevel !== undefined) {
    setConsoleLevel(mergedConfig.consoleLevel);
  }

  return mergedConfig;
}

const CONSOLE_LEVELS_BY_NAME: Record<string, StatusLevel> = {
  debug: StatusLevel.DEBUG,
  info: StatusLevel.INFO,
  display: StatusLevel.DISPLAY,
  success: StatusLevel.SUCCESS,
  warning: StatusLevel.WARNING,
  error: StatusLevel.ERROR,
  stream: StatusLevel.STREAM,
};

/**
 * The one reading of a configured `consoleLevel` — a level name, a {@link StatusLevel} number, or
 * nothing usable. Takes `unknown` so the pre-parse reader ({@link loadConfiguredConsoleLevel}) can
 * hand it a raw, unvalidated config value and get the same answer the merge gets, rather than
 * carrying a second parser that could read the same file differently.
 */
function resolveConsoleLevel(level: unknown): StatusLevel | undefined {
  if (typeof level === 'number') {
    return StatusLevel[level] !== undefined ? level : undefined;
  }

  if (typeof level === 'string') {
    const normalized = level.trim().toLowerCase();
    if (normalized in CONSOLE_LEVELS_BY_NAME) {
      return CONSOLE_LEVELS_BY_NAME[normalized];
    }
    const enumValue = StatusLevel[level as keyof typeof StatusLevel];
    if (typeof enumValue === 'number') {
      return enumValue;
    }
  }

  return undefined;
}

/**
 * Read a raw config object from an on-disk path WITHOUT validating, building an LLM, or
 * merging defaults. JSON/JSONC files are parsed leniently ({@link parseJsonc}); module
 * formats (`.js`/`.mjs`/`.ts`) are imported and their `configure()` invoked. Used by the
 * read-side {@link validateConfig}; may throw on a parse/module error (surfaced by the caller).
 */
async function readRawConfigAtPath(path: string): Promise<Record<string, unknown>> {
  if (path.endsWith('.json') || path.endsWith('.jsonc')) {
    return parseJsonc(readFileSync(path, 'utf8'), path) as Record<string, unknown>;
  }
  const imported = await importExternalFile(path);
  return (await imported.configure()) as Record<string, unknown>;
}

/**
 * Global config read for the read-side {@link validateConfig}: mirrors
 * {@link loadGlobalRawConfig}'s lookup order (JSON → JSONC → JS → MJS) but does NOT validate or
 * `exit` — it just returns the raw object + a source label so the validator owns the verdict.
 *
 * Ignore-on-error, exactly like {@link loadGlobalRawConfig}: a parse/module failure of the
 * global file is treated as an ABSENT global (returns `undefined`), NOT a hard error — a real
 * run does the same, so the diagnostic must too, else a clean project + an unparseable global
 * would fail `gth config validate` while the run keeps going (the inverse of the GS2-29 bug).
 *
 * The failure is BOTH debug-logged AND surfaced as a user-facing `displayWarning` with the same
 * message `loadGlobalRawConfig` emits (`Failed to read global config from <path>, ignoring it.`).
 * A run warns the user while ignoring the broken global's VALUE; matching that message is what
 * keeps `gth config validate` a faithful mirror of the run rather than staying silent about a
 * problem the run flags.
 */
async function loadGlobalRawConfigUnvalidated(
  identityProfile?: string
): Promise<{ raw: Record<string, unknown>; label: string } | undefined> {
  for (const filename of JSON_CONFIG_FILENAMES) {
    const jsonPath = getGlobalGslothConfigReadPath(filename, identityProfile);
    if (existsSync(jsonPath)) {
      const label = identityProfile
        ? `${GSLOTH_SETTINGS_DIR}/${identityProfile}/${filename} (global)`
        : `${filename} (global)`;
      try {
        return {
          raw: parseJsonc(readFileSync(jsonPath, 'utf8'), label) as Record<string, unknown>,
          label,
        };
      } catch (e) {
        displayDebug(e instanceof Error ? e : String(e));
        displayWarning(`Failed to read global config from ${jsonPath}, ignoring it.`);
        return undefined;
      }
    }
  }
  for (const filename of [USER_PROJECT_CONFIG_JS, USER_PROJECT_CONFIG_MJS]) {
    const modulePath = getGlobalGslothConfigReadPath(filename, identityProfile);
    if (existsSync(modulePath)) {
      const label = identityProfile
        ? `${GSLOTH_SETTINGS_DIR}/${identityProfile}/${filename} (global)`
        : `${filename} (global)`;
      try {
        const imported = await importExternalFile(modulePath);
        return {
          raw: (await imported.configure()) as Record<string, unknown>,
          label,
        };
      } catch (e) {
        displayDebug(e instanceof Error ? e : String(e));
        displayWarning(`Failed to read global config from ${modulePath}, ignoring it.`);
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * One config LAYER's validation outcome inside a {@link ConfigValidationReport}: the pure
 * read-side result ({@link @gaunt-sloth/core!config/schema.validateRawGthConfig | validateRawGthConfig}) plus the source label so a consumer can name
 * WHICH file carried a warning/error (the project path, or `"<name> (global)"`).
 */
export interface ConfigLayerValidationReport extends RawConfigValidationResult {
  /** The resolved config path (project layer) or `"<name> (global)"` (global layer). */
  sourceLabel: string;
}

/**
 * The outcome of `gth config validate`: whether any config was found, and the per-layer verdict
 * for EVERY layer a run would validate. Pure/read-side — it neither builds an LLM nor mutates
 * process globals, so it can report a verdict without the run-path's side effects. The command
 * layer turns this into console output + an exit code.
 *
 * GS2-29 — `validateConfig` mirrors the layer set `initConfig` validates: the discovered PROJECT
 * layer (if any) AND the GLOBAL layer (if any). A run validates both and exits(1) if EITHER
 * carries a problem, so a removed shape in the global config (with a clean project config) shows
 * up here exactly as the run would reject it. Both layers are kept in {@link layers} (in run
 * order) so the offending file is always identifiable.
 */
export interface ConfigValidationReport {
  /** False when neither a project nor a global config exists within the discovery boundary. */
  found: boolean;
  /** True only when a config was found AND every present layer validates OK. */
  ok: boolean;
  /**
   * Each config layer a run would load + validate, in run order: the discovered PROJECT layer
   * (if any) first, then the GLOBAL layer (if any). Empty when `found` is false.
   */
  layers: ConfigLayerValidationReport[];
}

/**
 * Locate and validate the effective raw config against the schema WITHOUT building the LLM
 * or merging defaults (the read-side of GS2-1). Honours `--config`, up-tree discovery, and the
 * identity profile via {@link findProjectConfigPath}.
 *
 * GS2-29 — validates the SAME layer set a real run does: the discovered PROJECT layer (if any)
 * AND the GLOBAL layer (if any), mirroring `initConfig`'s `validateRawConfigLayer(project)` +
 * `applyGlobalConfigBase` → `loadGlobalRawConfig(global)`. Each present layer is validated
 * independently ({@link @gaunt-sloth/core!config/schema.validateRawGthConfig | validateRawGthConfig})
 * and its outcome recorded in {@link
 * ConfigValidationReport.layers}, so a removed shape in EITHER file is reported (labelled with
 * its source) rather than under-reported.
 *
 * A PROJECT-layer JSONC/module parse failure is thrown to the caller (surfaced as a clear
 * "invalid config" error + non-zero exit). A GLOBAL-layer parse failure is treated as an absent
 * global (no layer added) but is surfaced with a `displayWarning` — exactly as a run does (it
 * warns the user while ignoring the broken global's value) — see
 * `loadGlobalRawConfigUnvalidated`.
 *
 * GS2-73 — for the PROJECT layer it also walks the GS2-41 profile `extends` chain (via the SAME
 * `composeExtends`/`resolveExtendsChain` the run path uses), so a cycle or a missing
 * base — which fail a real run — is reported here as a not-ok layer instead of passing OK and only
 * failing at run time. The GLOBAL layer is walked on exactly the branch a run walks it: when NO
 * project layer was discovered, so the global config is what `initConfig` loads and resolves
 * `extends` on. With a project layer present the run underlays the raw global config
 * (`applyGlobalConfigBase`) and never resolves its `extends`, so neither does this.
 */
export async function validateConfig(
  commandLineConfigOverrides: CommandLineConfigOverrides
): Promise<ConfigValidationReport> {
  const layers: ConfigLayerValidationReport[] = [];

  // CFG-26 — the fs-backed `approvals.rater` hook, so this validator enforces the SAME existence
  // rule the loader hard-fails on (`schema.ts` stays pure; the filesystem knowledge lives here).
  // CFG-56 — built PER LAYER, because the run resolves a rater profile in the scope of the layer
  // that named it: the project layer walks up-tree, and the global layer walks
  // `~/.gsloth/.gsloth-settings/` only under `--global`. One shared hook would answer for the
  // wrong scope on one of the two layers, which is precisely the validate-vs-run split this
  // function exists to close.
  const rawConfigValidationOptions = (scope: ProfileScopeOptions) => ({
    resolveProfile: (profile: string): boolean =>
      resolveIdentityProfileConfigPath(profile, scope) !== undefined,
    describeProfileDir: (profile: string): string | undefined =>
      scope.globalOnly ? globalProfileDirLabel(profile) : undefined,
  });

  // CFG-36 — mirror the run's STRICT named-profile rule before anything is read. `initConfig`
  // refuses outright when an explicitly-named profile has no config of its own, so a validator that
  // walked on would report OK for a config the run rejects — and it would do so in the ordinary
  // case, because discovery falls back to a plain project config for an unresolved profile. That is
  // the GS2-29 divergence in its purest form: `gth config validate -i typo` green-lighting a run
  // that cannot start. Reported as a not-ok layer rather than thrown, because the read side
  // COLLECTS and never terminates; returned immediately because a run gets no further either.
  const unresolvedProfile = findUnresolvedExplicitProfile(commandLineConfigOverrides);
  if (unresolvedProfile) {
    const sourceLabel = commandLineConfigOverrides.global
      ? globalProfileDirLabel(unresolvedProfile)
      : `${GSLOTH_DIR}/${GSLOTH_SETTINGS_DIR}/${unresolvedProfile}/`;
    return {
      // `found: true` so the caller renders THIS message. `found: false` means "nothing to
      // validate, run `gth init`", which would both discard the real diagnosis and misdirect a user
      // whose actual problem is a mistyped `-i`.
      found: true,
      ok: false,
      layers: [
        {
          sourceLabel,
          ok: false,
          warnings: [],
          errorMessage: identityProfileNotFoundMessage(
            unresolvedProfile,
            commandLineConfigOverrides.global
          ),
        },
      ],
    };
  }

  // Project layer first (run order): initConfig validates the discovered project config before
  // applying the global base. A parse failure here propagates (surfaced by the caller).
  const discovered = findProjectConfigPath(commandLineConfigOverrides);
  if (discovered) {
    const raw = await readRawConfigAtPath(discovered.path);
    const layer: ConfigLayerValidationReport = {
      sourceLabel: discovered.path,
      ...validateRawGthConfig(raw, rawConfigValidationOptions({})),
    };

    // GS2-73 — mirror the run's `extends` resolution. GS2-41's `resolveConfigExtends` walks the
    // profile inheritance chain and hard-fails a real run on a cycle or a missing base; the read
    // side must surface the SAME failures, else a profile whose `extends` names a missing base (or
    // forms a cycle) reports OK here yet dies at run time — the exact GS2-29 "validate mirrors the
    // layer set a run loads" divergence. Reuse the SAME traversal (via `composeExtends`) —
    // no forked walk — and record its typed failure as a not-ok layer instead of exiting. Gated on
    // `layer.ok` and on a string `extends`, mirroring run order (a run validates the raw shape and
    // only THEN resolves `extends`) and skipping the read + walk for the common no-`extends` config.
    if (layer.ok && typeof raw.extends === 'string') {
      try {
        await composeExtends(raw, commandLineConfigOverrides.identityProfile);
      } catch (e) {
        // CFG-36 — a MALFORMED base layer now raises a ConfigDiscoveryError from
        // `validateRawConfigLayer` instead of exiting the process. Record it as a not-ok layer
        // alongside the traversal's own failures: the read side collects, it never terminates, so
        // `gth config validate` reports the broken base rather than dying on it.
        if (e instanceof ConfigExtendsError || isConfigDiscoveryError(e)) {
          layer.ok = false;
          layer.errorMessage = e.message;
        } else {
          throw e;
        }
      }
    }

    layers.push(layer);
  }

  // Global layer next: a run ALWAYS applies it (applyGlobalConfigBase in the project path,
  // loadGlobalRawConfig in the no-project path), so the diagnostic must validate it too — this is
  // the layer the previous single-layer validateConfig skipped whenever a project config existed.
  const globalRaw = await loadGlobalRawConfigUnvalidated(
    globalLayerProfile(commandLineConfigOverrides)
  );
  if (globalRaw) {
    const globalScope: ProfileScopeOptions = { globalOnly: commandLineConfigOverrides.global };
    const layer: ConfigLayerValidationReport = {
      sourceLabel: globalRaw.label,
      ...validateRawGthConfig(globalRaw.raw, rawConfigValidationOptions(globalScope)),
    };

    // The global layer's `extends` is walked ONLY when there is no project layer, because that is
    // the only case in which a run walks it: `initConfig`'s no-project branch resolves `extends` on
    // the global config, while `applyGlobalConfigBase` (the branch taken whenever a project config
    // exists) deep-merges the raw global config WITHOUT resolving it. Walking it unconditionally
    // reported a missing base that the run it mirrors never looks for.
    if (!discovered && layer.ok && typeof globalRaw.raw.extends === 'string') {
      try {
        await composeExtends(
          globalRaw.raw,
          globalLayerProfile(commandLineConfigOverrides),
          globalScope
        );
      } catch (e) {
        if (e instanceof ConfigExtendsError || isConfigDiscoveryError(e)) {
          layer.ok = false;
          layer.errorMessage = e.message;
        } else {
          throw e;
        }
      }
    }

    layers.push(layer);
  }

  // Vacuous-truth guard: `every` is true on an empty array, so gate `ok` on a config existing.
  return { found: layers.length > 0, ok: layers.length > 0 && layers.every((l) => l.ok), layers };
}

/**
 * Merge raw with default config
 */
async function mergeRawConfig(
  config: RawGthConfig,
  llm: BaseChatModel,
  commandLineConfigOverrides: CommandLineConfigOverrides,
  context: ConfigLoadContext
): Promise<GthConfig> {
  const modelDisplayName: string | undefined = config.llm?.model;
  // GS2-53 — stash the raw provider `type` (openrouter/deepseek/xai/…) BEFORE the built `llm`
  // replaces the raw `llm` spec below: it is the true configured provider and the only place the
  // OpenAI-compatible shims' real identity survives (their `_llmType()` reports `openai`).
  // `resolveModelIdentity` prefers it over `_llmType()`. INTERNAL field (not in the config schema).
  const modelProviderType: string | undefined = config.llm?.type;
  return await mergeConfig(
    { ...config, llm, modelDisplayName, modelProviderType },
    commandLineConfigOverrides,
    context
  );
}
