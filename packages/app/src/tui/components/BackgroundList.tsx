import React, { useEffect, useState } from 'react';
import { Box, Text, type Key } from 'ink';
import { Rule } from '#src/tui/components/Rule.js';
import { SelectList, type SelectItem } from '#src/tui/components/SelectList.js';
import { backgroundRowLabel } from '@gaunt-sloth/agent/modules/backgroundSlash.js';
import type {
  BackgroundCommandEntry,
  BackgroundCommandRegistry,
} from '@gaunt-sloth/core/core/shell/backgroundCommands.js';

/** [[EXT-220]] — the list's heading. Exported so a spec asserts the copy it renders. */
export const BACKGROUND_LIST_TITLE = 'Background commands:';

/**
 * [[EXT-220]] — the controls line under the rows. True as written only because the list has no
 * filter: with one, the first Esc would clear it rather than close the list.
 */
export const BACKGROUND_LIST_FOOTER =
  '↑↓ to move · Enter, v or o to show output · Delete or x to stop · Esc to close';

/** How often the running time in each row is redrawn, so "running 3s" never reads as frozen. */
const TICK_MS = 1_000;

/** What a key in the list does. Pure, so a spec can pin the whole key map without rendering. */
export type BackgroundListKeyAction = 'view' | 'stop' | null;

/**
 * [[EXT-220]] — the action keys, read before `SelectList`'s own handling (Andrew, 2026-12-07):
 * Enter, `v` or `o` shows the highlighted command's output; Delete or `x` stops it. Everything else
 * is `null` and falls through to the list, which moves on the arrows, closes on Esc and — because
 * filtering is off — ignores every other letter and Backspace.
 *
 * Enter is returned here as well as being the list's own select key, so that one function is the
 * whole key map; the list never sees Enter because this consumes it first.
 *
 * **Delete is `key.delete`, which Ink 8 sets for the forward-delete sequence `ESC [3~` only.** The
 * byte `0x7f` that Backspace sends — and that the Mac key labelled "delete" sends — is
 * `key.backspace`, and does nothing here. That is the reason `x` exists: a Mac user has no forward
 * Delete without Fn, and pressing the key labelled "delete" must not stop a command by surprise.
 */
export function backgroundListKeyAction(input: string, key: Key): BackgroundListKeyAction {
  if (key.ctrl || key.meta) return null;
  if (key.return) return 'view';
  if (key.delete) return 'stop';
  if (input === 'v' || input === 'o') return 'view';
  if (input === 'x') return 'stop';
  return null;
}

/**
 * [[EXT-220]] — merge what the registry lists now into the rows already shown, keeping every row
 * where it was.
 *
 * **Rows never move or vanish while the list is open.** The registry lists commands in start
 * order and keeps the last few ended ones; a command ending updates its row in place, a new one
 * is appended. The merge also keeps a row the registry has since dropped (more commands ended than
 * it keeps), with the state it last had — so a stopped command stays in the list with its end
 * reason rather than vanishing under the cursor, and the cursor, which `SelectList` holds as a
 * position, stays on the command the user was on.
 */
export function mergeBackgroundRows(
  shown: readonly BackgroundCommandEntry[],
  current: readonly BackgroundCommandEntry[]
): BackgroundCommandEntry[] {
  const byHandle = new Map(current.map((entry) => [entry.command.handle, entry]));
  const merged = shown.map((entry) => byHandle.get(entry.command.handle) ?? entry);
  const known = new Set(shown.map((entry) => entry.command.handle));
  for (const entry of current) if (!known.has(entry.command.handle)) merged.push(entry);
  return merged;
}

/**
 * [[EXT-220]] — the interactive list bare `/background` opens in the TUI: one row per background
 * command (handle, how long it has run or how it ended, the command line), live while it is open.
 *
 * ## Why `SelectList`, with a new action-key prop, and not a component of its own
 *
 * The arrows, the scrolling window, Ctrl+C and the single-press Esc are all `SelectList`'s, and the
 * node asks for them to behave here as they do in every other list in the TUI. What this list needs
 * that no other has is keys that act on the highlighted row without selecting it, so `SelectList`
 * grew one optional prop, `onActionKey`, read before its own handling. A separate component built
 * on `listWindow.ts` would have copied the cursor and window logic to save one prop.
 *
 * ## No type-to-filter (decided with Andrew, 2026-12-07)
 *
 * - The list holds a handful of commands, where the arrows are enough.
 * - Keeping the filter would leave only Enter and Delete as action keys: every letter would be
 *   filter text.
 * - Delete is a poor stop key beside a filter. Ink 8 tells forward Delete apart from Backspace, but
 *   the Mac key labelled "delete" sends Backspace, so a Mac user pressing it to stop a command
 *   would only trim the filter — and a kill would sit one key away from a filter edit.
 * - If the list ever needs a filter, `/` starts one, as in less or vim; it does not come back as
 *   type-to-filter.
 *
 * ## Where the output goes
 *
 * Into the transcript, as a notice, and the list stays open: the person can look at one command's
 * output, then stop it, without reopening anything. The view is the same capped, non-consuming
 * one `/background output <handle>` prints.
 *
 * ## Stopping
 *
 * Immediate, with no confirmation (the node's ruling): the command was approved when it started,
 * and a stopped row stays in the list showing it ended, so the result is in view at once. While
 * the list is open the App holds back the harness turn ANY end would start — a stop made here or an
 * exit nobody asked for (see `App.tsx`) — so a person stopping three commands gets one agent turn
 * about all three, after the list closes. That delays an unrelated end's turn until Esc, which is
 * the trade: no agent answer streams in under a list the user is working in.
 *
 * It is never opened empty: the App commits the "no background commands" notice instead, for the
 * reason `ResumePicker` gives.
 */
export function BackgroundList({
  registry,
  onView,
  onStop,
  onClose,
}: {
  registry: BackgroundCommandRegistry;
  /** Show the output of the command with this handle. */
  onView: (handle: string) => void;
  /** Stop the command with this handle. The parent reports what landed. */
  onStop: (handle: string) => void;
  /** Esc (or Ctrl+C, which `SelectList` routes here too). */
  onClose: () => void;
}): React.ReactElement {
  const [rows, setRows] = useState<BackgroundCommandEntry[]>(() => registry.entries());
  const [now, setNow] = useState(() => Date.now());

  // EXT-219's change signal: a start or an end anywhere in the session updates the rows.
  useEffect(
    () =>
      registry.onChange(() => {
        setRows((shown) => mergeBackgroundRows(shown, registry.entries()));
        setNow(Date.now());
      }),
    [registry]
  );

  // The running time ticks while anything is running; a list of ended rows has nothing to tick.
  const anyRunning = rows.some((entry) => !entry.end);
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [anyRunning]);

  const items: SelectItem[] = rows.map((entry) => ({ label: backgroundRowLabel(entry, now) }));

  return (
    <Box flexDirection="column">
      <Rule />
      <SelectList
        title={BACKGROUND_LIST_TITLE}
        items={items}
        filterable={false}
        onSelect={(index) => {
          const entry = rows[index];
          if (entry) onView(entry.command.handle);
        }}
        onActionKey={(input, key, index) => {
          const action = backgroundListKeyAction(input, key);
          if (action === null) return false;
          const entry = rows[index];
          if (!entry) return true;
          if (action === 'view') onView(entry.command.handle);
          else onStop(entry.command.handle);
          return true;
        }}
        onCancel={onClose}
      />
      <Text dimColor>{`  ${BACKGROUND_LIST_FOOTER}`}</Text>
    </Box>
  );
}
