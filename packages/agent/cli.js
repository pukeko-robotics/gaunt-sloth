#!/usr/bin/env node

/**
 * CLI for gaunt-sloth-api.
 * Usage: gaunt-sloth-api [api-type] [--port <port>] [--host <host>] [--cors-origin <origin>] [--config <path>]
 *
 * Starts an API server: 'ag-ui' (the default) or 'a2a' (GS2-125, experimental).
 *
 * 'a2a' reads the same port and host precedence, and resolves the rest of its settings
 * (`commands.api.a2a`: the token, the hooks, the refusals) inside `startA2AServer`, as 'ag-ui' does
 * inside `startAgUiServer`, so `gth api a2a` and this door cannot drift. `--cors-origin` is refused
 * with 'a2a' rather than ignored, for the reason `strict: true` is set below.
 *
 * `--host` takes the same shape of precedence as `--port` — flag, then `commands.api.host`, then
 * IPv4 loopback — but it is resolved inside `startAgUiServer` rather than here, so the safe default
 * covers a programmatic caller as well as this door, and the two doors cannot drift. The flag is
 * passed through unvalidated: an unresolvable host raises on the socket's `error` event and ends the
 * run, where a list of accepted literals would refuse `::`, an interface address or a hostname.
 *
 * `--cors-origin` is resolved the same way and for the same reason. It exists because the port and
 * the browser origin are one decision: a launcher that moves the web client knows its new origin and
 * cannot rewrite the config file that pins the old one, so without the flag the client relocates and
 * every request it makes is refused by a preflight naming an origin it no longer has (OPS-16).
 *
 * Port precedence is the flag, then `commands.api.port` from the config file, then 3000. `--config`
 * names the configuration outright: it reaches `initConfig` as `customConfigPath`, which skips
 * discovery from the working directory and raises when the named file is not there. A named config
 * that is not readable is a refusal and never a fallback — falling back hands the caller a working
 * server running a configuration they did not ask for, and says nothing about it (CFG-62).
 *
 * Parsing is `node:util`'s `parseArgs` rather than commander: commander is a devDependency of the
 * workspace root and not of this package, so importing it here would ship an undeclared dependency
 * to anyone who installs `@gaunt-sloth/agent`.
 *
 * `strict: true`, so an unrecognised flag stops the boot. A flag nothing reads is indistinguishable
 * from a flag that works, which is the failure this door exists to prevent, so it has to be refused
 * out loud rather than accepted and dropped. `--help` is the other half of that: a bin that rejects
 * an unknown flag has to be able to say which ones it knows.
 */

import { parseArgs } from 'node:util';
import { initConfig } from '@gaunt-sloth/core/config.js';
import { startAgUiServer } from '#src/modules/apiAgUiModule.js';
import { displayError, displayInfo } from '@gaunt-sloth/core/utils/consoleUtils.js';

/** The port used when neither `--port` nor `commands.api.port` says otherwise. */
const DEFAULT_PORT = 3000;

const USAGE = `Usage: gaunt-sloth-api [api-type] [--port <port>] [--host <host>] [--cors-origin <origin>] [--config <path>]

Starts an API server. The api-type is 'ag-ui' (the default) or 'a2a' (experimental).

Options:
  --port <port>          Port to listen on (1-65535).
  --host <host>          Interface to bind. Default 127.0.0.1, which only this machine can reach;
                         0.0.0.0 (or :: for IPv6 as well) accepts connections from the network.
                         ag-ui has no authentication, so that is a deliberate exposure. a2a refuses
                         any address that is not loopback unless commands.api.a2a.token (or a
                         verify hook) is set, and a wildcard also needs commands.api.a2a.publicUrl.
  --cors-origin <origin> ag-ui only. Browser origin allowed to call this server, sent back as
                         Access-Control-Allow-Origin. One origin, not a list. Use it when the
                         page is served from somewhere other than the origin in the config.
  -c, --config <path>    Path to a configuration file. The file must exist; naming one skips
                         discovery from the working directory rather than falling back to it.
  -h, --help             Show this message.

a2a settings live in commands.api.a2a: token (a literal, { "fromEnv": "NAME" } or
{ "fromCommand": [...] }), publicUrl, and approvalMode. A call that needs approval ends its task
as failed unless the caller opts in to answering it (the card names the extension);
approvalMode "bypass" approves it instead, and needs a token or a verify hook.

Port precedence: --port, then commands.api.port from the config file, then ${DEFAULT_PORT}.
Host precedence: --host, then commands.api.host from the config file, then 127.0.0.1.
CORS origin precedence: --cors-origin, then commands.api.cors.allowOrigin from the config file.

Examples:
  $ gaunt-sloth-api
  $ gaunt-sloth-api ag-ui --port 4000
  $ gaunt-sloth-api ag-ui --host 0.0.0.0 --port 4000
  $ gaunt-sloth-api ag-ui --port 4000 --cors-origin http://localhost:5556
  $ gaunt-sloth-api ag-ui --port 4000 --config ./.gsloth.config.json
  $ gaunt-sloth-api a2a --port 4100`;

/**
 * Read `--port` as a port number, or exit 1 naming what was passed.
 *
 * A validating parse rather than `parseInt`: `parseInt('abc', 10)` is `NaN` and `listen(NaN)`
 * binds an arbitrary free port, which would replace the dropped flag this node fixes with a
 * different silent wrong answer.
 */
function parsePort(raw) {
  const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    displayError(`Invalid --port "${raw}". Expected an integer between 1 and 65535.`);
    process.exit(1);
  }
  return port;
}

/** Parse argv, or exit 1 with the parser's own message and the usage text. */
function parseCliArgs() {
  try {
    return parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      strict: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        'cors-origin': { type: 'string' },
        config: { type: 'string', short: 'c' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    displayError(err instanceof Error ? err.message : String(err));
    displayInfo(USAGE);
    process.exit(1);
  }
}

async function main() {
  const { values, positionals } = parseCliArgs();

  if (values.help) {
    displayInfo(USAGE);
    return;
  }

  const apiType = positionals[0] || 'ag-ui';
  const portFromFlag = values.port === undefined ? undefined : parsePort(values.port);

  try {
    // `customConfigPath` is what makes `--config` mean anything: the loader resolves that file
    // outright instead of walking up from the working directory, and raises a
    // ConfigDiscoveryError naming the path when it does not exist. That error lands in the catch
    // below, so an unreadable `--config` exits non-zero with the path in the message instead of
    // silently running the discovered config. The check is the loader's, not a second one here.
    const config = await initConfig({ customConfigPath: values.config });

    // Precedence: the flag, then the config file, then the default. A flag the caller typed on
    // this run is the most specific statement of intent there is, so it wins over both.
    const port = portFromFlag ?? config.commands?.api?.port ?? DEFAULT_PORT;

    if (apiType === 'ag-ui') {
      displayInfo('Starting AG-UI API server...');
      await startAgUiServer(config, port, values.host, values['cors-origin']);
    } else if (apiType === 'a2a') {
      if (values['cors-origin'] !== undefined) {
        displayError('--cors-origin applies to ag-ui only; an A2A caller is not a browser page.');
        process.exit(1);
      }
      displayInfo('Starting A2A API server...');
      // Loaded here so the ag-ui path does not load the A2A server's modules.
      const { startA2AServer } = await import('#src/modules/apiA2AModule.js');
      await startA2AServer(config, port, values.host);
    } else {
      displayError(`Unknown API type: ${apiType}. Supported types: ag-ui, a2a`);
      process.exit(1);
    }
  } catch (err) {
    displayError(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main();
