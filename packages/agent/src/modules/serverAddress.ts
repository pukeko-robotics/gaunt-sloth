/**
 * @packageDocumentation
 * Reading a bound socket's address: shared by the AG-UI server (`apiAgUiModule`) and the A2A
 * server (`apiA2AModule`), so the two describe and check reachability the same way. What a socket
 * can reach is decided on what `server.address()` returned. The A2A server also applies
 * `isLoopbackAddress` and `wildcardFamilyOf` to the requested host before binding, but only to
 * refuse early; it checks the bound address again afterwards.
 */

/**
 * The interface both API servers bind when neither the caller nor `commands.api.host` names one:
 * IPv4 loopback, so a server is reachable only from this machine until someone decides otherwise.
 * `DEFAULT_AGUI_HOST` in `apiAgUiModule` documents the choice; it is this value.
 */
export const DEFAULT_API_HOST = '127.0.0.1';
/**
 * Is `address` a loopback address — one only this machine can reach?
 *
 * The whole `127.0.0.0/8` block, not just `127.0.0.1`: `--host 127.0.0.2` is as local as
 * `127.0.0.1`, and a check that missed it would print the reachable-from-the-network warning for a
 * server nothing off the machine can reach. IPv6 loopback is the single address `::1`.
 *
 * The `::ffff:` mapped form is stripped because it is a bindable host in its own right, not
 * because of anything a dual-stack listener does to an accepted connection: `--host
 * ::ffff:127.0.0.1` binds, and `server.address()` hands that string back verbatim. Measured, such
 * a socket refuses both the LAN address and `[::1]`, so it is loopback — and without the strip the
 * server would tell the user a loopback-only socket is not a loopback address.
 *
 * Takes what `server.address()` returned, never what was requested.
 */
export function isLoopbackAddress(address: string): boolean {
  const mapped = address.toLowerCase().replace(/^::ffff:/, '');
  return mapped === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped);
}

/**
 * Which family of interfaces `address` binds when it is a wildcard, or `null` when it names one
 * particular interface.
 *
 * The two wildcards are not the same claim, and one sentence covering both is false for one of
 * them. Measured on a real socket, a client dialling `[::1]` is REFUSED against a `0.0.0.0` bind
 * and answered against a `::` bind: `0.0.0.0` is every IPv4 interface and no IPv6 one, while `::`
 * on a dual-stack host takes both families. `::ffff:0.0.0.0` binds and reports verbatim exactly as
 * `0.0.0.0` does, refusing `[::1]` the same way, so it carries the IPv4 claim rather than the
 * dual-stack one.
 *
 * Takes what `server.address()` returned, never what was requested.
 */
export function wildcardFamilyOf(address: string): 'ipv4' | 'dual' | null {
  if (address === '0.0.0.0' || address === '::ffff:0.0.0.0') return 'ipv4';
  if (address === '::') return 'dual';
  return null;
}

/**
 * `address` as the host part of a URL: an IPv6 literal is bracketed, everything else is itself.
 * A colon is what distinguishes the two — an IPv4 address and a hostname never contain one.
 */
export function formatUrlHost(address: string): string {
  return address.includes(':') ? `[${address}]` : address;
}
