/**
 * @packageDocumentation
 * GS2-47 — a shared, reusable secret-redaction pass for diagnostic output.
 *
 * Built for `/debug-dump` (`debugDump.ts`) but deliberately generic and
 * dependency-free — it takes `env` as a PARAMETER rather than reading `process.env`, so the pass is
 * pure, deterministic in tests, and reusable by GS2-48's crash-report handler (which hard-depends on
 * this module). Nothing here reads ambient process state.
 *
 * DESIGN DECISION (settled by the coordinator, GS2-47): **PATTERN-ONLY** redaction — we do NOT scan
 * for high-entropy strings. Rationale: pattern-only is safe to reason about and near-zero
 * false-positive; entropy scanning catches marginally more but produces false-positive redactions
 * the user has to squint through, degrading the dump's debug value. A high-entropy scanner is a
 * DELIBERATELY-DEFERRED option (a config surface for it could be added later if ever warranted) and
 * is intentionally NOT implemented here.
 *
 * Three techniques, in priority order:
 *  1. [load-bearing] Known-secret VALUE substitution — collect the literal values of secret-named
 *     env vars + inline config secrets, then substitute every occurrence across ALL artifacts. This
 *     catches a leaked key wherever it surfaces (config, env, transcript, log) with no guessing.
 *  2. Provider key/token PATTERNS — a tight, documented, prefix-anchored set of well-known key
 *     shapes plus explicit auth-header contexts. We never blanket-redact long alphanumeric strings.
 *  3. Sensitive config-FIELD masking — mask the VALUES of secret-named config keys while preserving
 *     structure (the key stays; only the value becomes the marker).
 *
 * Fail-safe throughout: on any internal error the functions redact MORE (return the marker), never
 * less — a redaction hiccup must never cause raw content to be emitted.
 */
import { cachedSecretValues, isSecretReference } from '#src/config/secretRef.js';

/** The visible, greppable placeholder substituted for every redacted secret value. */
export const REDACTED = '<redacted>';

/**
 * Minimum length for a collected VALUE to be treated as a substitutable secret literal (technique
 * 1). Guards against redacting trivial values ("1", "on", a short model name) that happen to be the
 * value of a secret-named env var — substituting those everywhere would gut the dump's debug value
 * with false positives (exactly the trap the pattern-only decision avoids). Short sensitive *config*
 * fields are still masked structurally by key name (technique 3), so nothing sensitive slips through
 * this floor.
 */
const MIN_SECRET_LITERAL_LENGTH = 6;

/** Max recursion depth for the config walks — a guard against pathological/deep object graphs. */
const MAX_REDACT_DEPTH = 12;

/**
 * env-var NAME shapes whose VALUE is a secret to substitute everywhere (technique 1): `*_API_KEY`,
 * `*_TOKEN`, `*_SECRET`, `*_KEY`, and anything containing `PASSWORD`. Case-insensitive.
 */
const SECRET_ENV_NAME_RE = /(?:_API_KEY|_TOKEN|_SECRET|_KEY)$|PASSWORD/i;

/**
 * Config-FIELD NAME shapes whose VALUE is masked in place (technique 3), matched case-insensitively
 * at any depth. Mirrors `configCommand.ts`'s `redactConfigForPrint` set for cross-surface
 * consistency. NOTE: `apiKeyEnvironmentVariable` also matches `api?key`, but it holds a var NAME
 * (not a secret) and is what technique 1 reads to find the real key's value — so it is EXCLUDED via
 * {@link NON_SECRET_KEY_NAMES}.
 */
const SECRET_KEY_RE = /(api[-_]?key|secret|token|password|passwd|authorization|bearer|credential)/i;

/** Field names that match {@link SECRET_KEY_RE} but must NOT be masked (they hold a var name). */
const NON_SECRET_KEY_NAMES = new Set(['apikeyenvironmentvariable']);

/**
 * GS2-125 — true when `path` (the keys from the walk's root) ends at an `a2aAgents.<name>.headers`
 * map. Header NAMES are arbitrary (`X-Gth-Auth` matches no secret-key pattern), and the map exists
 * to carry a credential, so every LITERAL value in it is treated as a secret by POSITION rather
 * than by name. Suffix-matched so a config nested inside a larger snapshot (the crash report) is
 * covered too. A reference value (`{ fromEnv }` / `{ fromCommand }`) is not secret and prints as
 * itself; see {@link isSecretReference}.
 */
export function isA2aAgentHeadersPath(path: readonly string[]): boolean {
  const n = path.length;
  return n >= 3 && path[n - 1] === 'headers' && path[n - 3] === 'a2aAgents';
}

/**
 * GS2-66 (residual 1) — building blocks for the `Authorization`-header VALUE grammar. GS2-54 bounded
 * the value to `<scheme?> <one token>` where a token is {@link AUTH_TOKEN}; a credential with a char
 * OUTSIDE that charset (`clientid:secret`, `token="…"`, `k=v,k=v`, Digest `response="…"`) left a raw
 * tail beside the marker. These fragments extend the value across the STRUCTURED credential
 * components (colon-joined `id:secret`, quoted `k="v"`, comma/semicolon-separated param lists) WITHOUT
 * re-introducing the greedy prose-swallow GS2-47 removed: horizontal whitespace only (`[ \t]`, never
 * a newline), a tight colon (no surrounding ws), and a param-continuation (`,` or `;`) whose atom must
 * be *param-shaped* (contain `=` or be quoted) so `Authorization: … ; then we retried` keeps its prose.
 */
// A credential "word": the same token charset the SigV4 / standalone-`Bearer` rules already use.
const AUTH_TOKEN = String.raw`[A-Za-z0-9._~+/=-]+`;
// A quoted credential value (`"…"` / `'…'`) that never spans a newline — `k="v"` params + bare quotes.
const AUTH_QUOTED = String.raw`"[^"\n]*"|'[^'\n]*'`;
// One credential atom: a token optionally glued to a quoted value (`token="…"`), or a bare quote.
const AUTH_ATOM = `(?:${AUTH_TOKEN}(?:${AUTH_QUOTED})?|${AUTH_QUOTED})`;
// A colon-joined chain (`clientid:secret`); the colon is TIGHT (no surrounding whitespace) so a
// following `Header: value` pair or a prose colon on the same line is not chained in.
const AUTH_COLON_CHAIN = `${AUTH_ATOM}(?::${AUTH_ATOM})*`;
// A `,`- or `;`-separated PARAM continuation (`, key2=v2`; `;key2=v2`; Digest `, realm="…"`): the atom
// after the separator must be param-shaped — `key=…` or quoted — so a `,`/`;` followed by prose is NOT
// swallowed. (M1, GS2-71: `;` joined the accepted separators alongside `,`; the atom shape is unchanged,
// so `Authorization: … ; then we retried` still keeps its prose — same as the `,` case always has.)
const AUTH_PARAM = `(?:[A-Za-z0-9._~+/-]+=(?:${AUTH_QUOTED}|${AUTH_TOKEN})?|${AUTH_QUOTED})`;
// The full value: an optional scheme word (`Bearer` / `ApiKey` / `Digest` / …) + horizontal ws, then
// a colon-chain, then zero+ `,`- or `;`-separated params. The `(?!AWS4-HMAC-SHA256[ \t]+Credential=)`
// lookahead excludes ONLY a genuine SigV4 header (scheme immediately followed by `Credential=`) — its
// `SignedHeaders=…` is deliberately preserved, so it is owned solely by the Credential/Signature
// rule. The guard is narrow ON PURPOSE: a malformed/bare `AWS4-HMAC-SHA256 <token>` (no
// `Credential=`) still falls through here and IS redacted, so the "redact any scheme" contract holds.
const AUTH_VALUE =
  `(?!AWS4-HMAC-SHA256[ \\t]+Credential=)(?:${AUTH_TOKEN}[ \\t]+)?${AUTH_COLON_CHAIN}` +
  `(?:[ \\t]*[,;][ \\t]*${AUTH_PARAM})*`;
// The header prefix (name + separator + optional opening quote), captured so `$1` is preserved. Its
// `\s*` gaps CAN include a newline (over-redacts a value on the next line — SAFE direction, never a
// leak); the VALUE above uses only horizontal ws and so never crosses a newline.
const AUTH_HEADER_PREFIX = String.raw`(\bAuthorization["']?\s*[:=]\s*["']?)`;

/**
 * Provider key / auth-header PATTERNS (technique 2) — a tight, prefix-anchored set. Each entry is
 * `[regex, replacement]`. Kept deliberately narrow (well-known key prefixes + explicit auth
 * contexts); we do NOT blanket-redact long alphanumeric strings — that IS the entropy trap the
 * pattern-only decision avoids. A long opaque token is only redacted when it sits in an auth context
 * (`Bearer …` / `Authorization: …`), never on its own.
 */
const PROVIDER_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // OpenAI (`sk-…`) and Anthropic (`sk-ant-…`, also `sk-`-prefixed) secret keys.
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  // Google API keys (`AIza…`).
  [/\bAIza[0-9A-Za-z_-]{16,}/g, REDACTED],
  // xAI (`xai-…`).
  [/\bxai-[A-Za-z0-9_-]{16,}/g, REDACTED],
  // Groq (`gsk_…`).
  [/\bgsk_[A-Za-z0-9_-]{16,}/g, REDACTED],
  // GS2-54 (gap 2) — GitHub tokens. Classic/scoped PATs share the `gh[oprsu]_` prefix (personal
  // `ghp_`, OAuth `gho_`, user-to-server `ghu_`, server-to-server `ghs_`, refresh `ghr_`); the value
  // is base62 (no `_`). Prefix-anchored + a length floor, same tight style as the provider keys —
  // NOT a blanket long-alphanumeric redaction (that IS the entropy trap avoided).
  [/\bgh[oprsu]_[A-Za-z0-9]{16,}/g, REDACTED],
  // GS2-54 (gap 2) — GitHub fine-grained PATs (`github_pat_…`); the value carries an inner `_`, so
  // its charset includes `_`. Distinct prefix from the classic rule above (`github_` ≠ `gh[oprsu]_`).
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, REDACTED],
  // GS2-54 (gap 2) + GS2-66 (residual 2) — credentials embedded in a URL. Redact the whole userinfo
  // (`user:password@` AND the colon-less bare-token form `opaquetoken@`, e.g. a PAT in a clone URL),
  // KEEP the scheme + host so the artifact stays debuggable. GS2-54 required a `:` in the userinfo
  // (`[^\s/@:]+:[^\s/@]+@`), so `https://opaquetoken@host` slipped through; the charset now allows the
  // userinfo to include an internal `:` (or none) and simply stops at `@`. Bounded: userinfo can't
  // contain `/` or whitespace, so it never swallows the rest of the URL/line. A URL WITHOUT userinfo
  // (`https://host:port/path`) has no `@` after the authority and is left untouched.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // GS2-54 (gap 1) + GS2-66 (residual 1 & 4) — an `Authorization` header value
  // (`Authorization: <scheme?> <credential>` / `"Authorization":"…"`): keep the header name +
  // separator ($1), redact the value REGARDLESS OF SCHEME. Generalized beyond the old fixed
  // `Bearer|Basic|Token|Digest|Negotiate` list so a non-standard scheme (`ApiKey <secret>`, an
  // unknown scheme) no longer leaks its token beside the marker.
  //
  // GS2-66 extends the value across STRUCTURED credential components (see {@link AUTH_VALUE}):
  // `clientid:secret`, `token="…"`, `k=v,k=v` / `k=v;k=v` lists and a Digest `response="…"` no longer
  // leave a raw tail past the token charset. It still cannot swallow following PROSE: the credential
  // body is horizontal-whitespace-only and a `,`/`;` param-continuation must be param-shaped (GS2-47
  // invariant, preserved by GS2-71's M1 widening of the separator to `[,;]`).
  //
  // NEWLINE precision (residual 4): the *credential body* uses only `[ \t]` and so never crosses a
  // newline — but the header-PREFIX `\s*` gaps CAN span `\n` (`Authorization:\n<token>`), which
  // over-redacts a next-line value in the SAFE direction (never a leak), not something this rule
  // guards against. An optional value-quote is consumed so JSON `"Authorization":"…"` works too.
  //
  // A genuine SigV4 header is EXCLUDED here via `(?!AWS4-HMAC-SHA256[ \t]+Credential=)` (were it
  // consumed, its intentionally-kept `SignedHeaders=…` would be eaten): SigV4 is owned entirely by
  // the next rule, which redacts its `Credential=…`/`Signature=…` and leaves the scheme +
  // `SignedHeaders` visible. The guard is scoped to a real SigV4 shape so a malformed bare-token
  // `AWS4-HMAC-SHA256 <token>` is NOT let through unredacted. Runs before the standalone-`Bearer`
  // rule so a normal header collapses to a single marker.
  [new RegExp(AUTH_HEADER_PREFIX + AUTH_VALUE, 'gi'), `$1${REDACTED}`],
  // GS2-54 (gap 1) — AWS SigV4 authorization components. The header is comma-separated `key=value`
  // pairs; redact the SENSITIVE `Credential=…` (access-key id) and `Signature=…` values wherever they
  // appear (header value OR a presigned-URL `X-Amz-Credential=…&X-Amz-Signature=…` query), keeping the
  // key name for debuggability. `SignedHeaders=…` is just header names and is intentionally NOT
  // touched. The value charset excludes whitespace/comma/quote/`&`, so it stops at the component
  // boundary and never swallows the next pair or trailing prose.
  [/\b(Credential|Signature)=[A-Za-z0-9._~+/=-]+/gi, `$1=${REDACTED}`],
  // A standalone `Bearer <token>` — keep the scheme word, redact only the credential. A long opaque
  // token is redacted ONLY in this auth context, never on its own (that is the entropy trap avoided).
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
];

/**
 * Collect the literal secret VALUES to substitute everywhere (technique 1), from two sources:
 *  - process-env vars whose NAME matches `SECRET_ENV_NAME_RE`, PLUS the specific var(s) named
 *    by any `apiKeyEnvironmentVariable` in the config;
 *  - non-empty inline secret field values in the config (technique 3's field names), so a key pasted
 *    inline is scrubbed wherever it *also* surfaces (transcript, log, env), not only in config.json.
 *
 * `env` is a PARAMETER — never read ambiently — so the pass is pure, reusable (GS2-48) and
 * deterministic in tests. Values shorter than `MIN_SECRET_LITERAL_LENGTH` are skipped. The
 * result is returned longest-first so an overlapping-substring secret can't leave a shorter one
 * partially intact. Never throws (a hostile config getter is swallowed — patterns + structural
 * masking still apply).
 */
export function collectSecretValues(
  config: unknown,
  env: Record<string, string | undefined>
): string[] {
  const values = new Set<string>();

  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.length >= MIN_SECRET_LITERAL_LENGTH) values.add(v);
  };

  // (a) env vars whose NAME looks secret → their VALUE is a literal to scrub.
  try {
    for (const [name, value] of Object.entries(env ?? {})) {
      if (SECRET_ENV_NAME_RE.test(name)) add(value);
    }
  } catch {
    // ignore — a broken env object is not fatal to redaction.
  }

  // GS2-125 — every `fromCommand` secret resolved in this process (a2a headers, the A2A server
  // token), read from the resolver's cache; running a command here is never an option.
  for (const value of cachedSecretValues()) add(value);

  // (b) walk the config for `apiKeyEnvironmentVariable` (→ read that env var's value) and inline
  //     secret-named field values.
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number, path: string[]): void => {
    if (node === null || typeof node !== 'object' || depth > MAX_REDACT_DEPTH) return;
    if (seen.has(node as object)) return;
    seen.add(node as object);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1, path);
      return;
    }
    // GS2-125 — a `{ fromEnv: "NAME" }` secret reference: the NAMED variable's value is a secret,
    // exactly as for `apiKeyEnvironmentVariable`. A `fromCommand` value is never written back into
    // the config; the ones this process resolved are added from the resolver's cache below.
    if (isSecretReference(node) && 'fromEnv' in node) add(env?.[node.fromEnv]);
    const headersMap = isA2aAgentHeadersPath(path);
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key.toLowerCase() === 'apikeyenvironmentvariable' && typeof value === 'string') {
        add(env?.[value]); // resolve the NAMED env var's VALUE (the var name itself is not a secret)
      } else if (
        headersMap ||
        (SECRET_KEY_RE.test(key) && !NON_SECRET_KEY_NAMES.has(key.toLowerCase()))
      ) {
        add(value);
      }
      walk(value, depth + 1, [...path, key]);
    }
  };
  try {
    walk(config, 0, []);
  } catch {
    // fail safe: a hostile getter threw — we simply have fewer literals; patterns + structural
    // masking still cover the artifacts. Never rethrow (redaction must not break the dump).
  }

  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * Redact a STRING: substitute every known literal secret value (technique 1, longest-first), then
 * apply the provider key/auth patterns (technique 2). Never throws — on any error it returns the
 * fully-withheld marker (fail safe: redact MORE, never emit the raw text). Applying it twice is
 * safe (re-redacting already-redacted text is a no-op).
 */
export function redactText(text: string, secrets: readonly string[]): string {
  try {
    let out = text;
    for (const secret of secrets) {
      if (secret) out = out.split(secret).join(REDACTED); // literal — no regex escaping needed
    }
    for (const [re, replacement] of PROVIDER_PATTERNS) {
      out = out.replace(re, replacement);
    }
    return out;
  } catch {
    return REDACTED; // fail safe
  }
}

/**
 * Deep-redact an arbitrary value for serialization: mask the VALUES of secret-named fields
 * (technique 3 — structure preserved: the key stays, only its value becomes the marker) and run
 * {@link redactText} over every string leaf (techniques 1 + 2). Circular refs are broken; functions
 * and bigints are rendered the way `safeStringify` would, so the result is JSON-safe. Pure — never
 * mutates the input. `apiKeyEnvironmentVariable` is intentionally NOT masked (it is a var name).
 *
 * Intended for the CONFIG artifact (where field-name masking is wanted). Non-config artifacts use
 * {@link redactText} over their stringified form instead (literal + pattern only), so a legitimate
 * `token`/`secret`-named field in tool output is not blanket-masked.
 */
export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number, path: string[]): unknown => {
    if (typeof node === 'string') return redactText(node, secrets);
    if (typeof node === 'function')
      return `[Function: ${(node as { name?: string }).name || 'anonymous'}]`;
    if (typeof node === 'bigint') return node.toString();
    if (node === null || typeof node !== 'object') return node;
    if (seen.has(node as object)) return '[Circular]';
    if (depth > MAX_REDACT_DEPTH) return '[Truncated]';
    seen.add(node as object);
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1, path));
    const headersMap = isA2aAgentHeadersPath(path);
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (isSecretReference(val)) {
        // GS2-125 — a reference names where the secret lives, not the secret, so it prints as
        // itself even under a secret-looking key (`Authorization: { fromEnv: "PEER_TOKEN" }`).
        out[key] = walk(val, depth + 1, [...path, key]);
      } else if (
        headersMap ||
        (SECRET_KEY_RE.test(key) && !NON_SECRET_KEY_NAMES.has(key.toLowerCase()))
      ) {
        out[key] = REDACTED; // mask the value, keep the key — shape is part of the debug signal
      } else {
        out[key] = walk(val, depth + 1, [...path, key]);
      }
    }
    return out;
  };
  return walk(value, 0, []);
}
