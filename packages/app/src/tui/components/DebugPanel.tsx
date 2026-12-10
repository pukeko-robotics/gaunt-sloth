import React from 'react';
import { Box, Text } from 'ink';
import type { SubagentTreeViewModel } from '#src/tui/viewModel.js';
import { highlightSegments } from '#src/tui/debugSearch.js';

/**
 * The selectable sections of the docked panel, in tab order. TUI-C16 split the old combined
 * "Sent to model (system + tools)" section into two tabs — `system` and `tools` — so the tool
 * catalogue no longer sits below the whole system prompt.
 */
export const DEBUG_TABS = [
  'subagents',
  'system',
  'tools',
  'mcp',
  'history',
  'response',
  'auto',
] as const;
export type DebugTab = (typeof DEBUG_TABS)[number];

const TAB_LABELS: Record<DebugTab, string> = {
  subagents: 'Subagents',
  system: 'System prompt',
  tools: 'Tools',
  mcp: 'MCP',
  history: 'Chat history',
  response: 'Raw response',
  auto: 'Auto-mode',
};

export interface DebugPanelProps {
  /** Subagent tree folded from `gth_subagent` tool calls and their `subagent_event`s. */
  subagents: SubagentTreeViewModel;
  /** Rendered lines for the "Chat history" tab (already split on newlines). */
  historyLines: string[];
  /** Rendered lines for the "System prompt" tab — model params/tool-choice/system prompt (TUI-C16). */
  systemLines: string[];
  /** Rendered lines for the "Tools" tab — tool name list then per-tool descriptors (TUI-C16). */
  toolsLines: string[];
  /** Rendered lines for the "MCP" tab — per-server instructions + prefixed tool names (TUI-C20). */
  mcpLines: string[];
  /** Rendered lines for the "Raw response" tab (already split on newlines). */
  responseLines: string[];
  /** Rendered lines for the "Auto-mode" tab — the approvals gate's decisions (TUI-C27). */
  autoLines: string[];
  /** Which tab is shown. */
  activeTab: DebugTab;
  /** Top line of the windowed slice (PageUp/PageDown moves this while focused). */
  scrollOffset: number;
  /** Whether the panel currently owns keyboard focus (changes the border colour + hint). */
  focused: boolean;
  /** Height (in rows) of the bounded, clipping viewport. */
  viewportHeight: number;
  /** Whether the pane is maximised (grown to most of the terminal height). */
  maximized: boolean;
  /** Active `less`-style search query (empty when no search) — matches are highlighted (TUI-C21). */
  searchQuery: string;
  /** Whether the search input is actively being typed (draws the caret + a "type to search" hint). */
  searchActive: boolean;
  /** Number of matching lines for the current query (drives the `3/12` / `no matches` indicator). */
  matchCount: number;
  /** 0-based cursor into the match list (the `n`/`N` current match); only meaningful when count > 0. */
  currentMatchIndex: number;
  /** Absolute line index of the current match, or -1 — highlighted distinctly from the rest. */
  currentMatchLine: number;
}

/** The data a debug section needs to resolve into renderable lines. */
export interface DebugPanelLinesInput {
  subagents: SubagentTreeViewModel;
  historyLines: string[];
  systemLines: string[];
  toolsLines: string[];
  mcpLines: string[];
  responseLines: string[];
  autoLines: string[];
  activeTab: DebugTab;
}

/**
 * The exact lines the active section renders, including the empty-state placeholders. Exported
 * (and pure) so `<App>` can compute the active section's length to clamp the scroll offset to
 * its real maximum — keeping keyboard scrolling and the rendered viewport in agreement (TUI-C11).
 */
export function debugPanelLines({
  subagents,
  historyLines,
  systemLines,
  toolsLines,
  mcpLines,
  responseLines,
  autoLines,
  activeTab,
}: DebugPanelLinesInput): string[] {
  switch (activeTab) {
    case 'subagents':
      return subagentLines(subagents);
    case 'system':
      return systemLines.length ? systemLines : ['(no request details captured yet)'];
    case 'tools':
      return toolsLines.length ? toolsLines : ['(no tools captured yet)'];
    case 'mcp':
      return mcpLines.length ? mcpLines : ['(no MCP details captured yet)'];
    case 'history':
      return historyLines.length ? historyLines : ['(no model call captured yet)'];
    case 'response':
      return responseLines.length ? responseLines : ['(no model response captured yet)'];
    case 'auto':
      return autoLines.length ? autoLines : ['(no approvals activity available in this session)'];
  }
}

/** Flatten the subagent tree into renderable lines for the bounded viewport. */
function subagentLines(tree: SubagentTreeViewModel): string[] {
  // Subagents are dispatched by `gth_subagent`, which is offered only when the config declares
  // `subagents`, so the empty state names that key.
  if (tree.nodes.length === 0) {
    return ['(no subagent has run in this session; subagents are declared with the subagents key)'];
  }
  // Every string below is already treated by the fold (REL-22), so it is painted as-is.
  const lines: string[] = [];
  for (const node of tree.nodes) {
    const marker = node.status === 'done' ? '✓' : '⋯';
    lines.push(`${marker} ${node.type}`);
    if (node.description) lines.push(`    ↳ ${node.description}`);
    if (node.tools?.length) lines.push(`    tools: ${node.tools.join(', ')}`);
    for (const call of node.activity) {
      const callMarker = call.status === 'running' ? '⋯' : call.isError ? '✗' : '✓';
      lines.push(`    ${callMarker} ${call.name || '(tool)'}`);
    }
    if (node.notice) lines.push(`    · ${node.notice}`);
    if (node.tail && !node.result) {
      for (const t of node.tail.split('\n')) lines.push(`    │ ${t}`);
    }
    if (node.result) {
      // Indent each line of a (possibly multi-line) result under the node.
      for (const r of node.result.split('\n')) lines.push(`      ${r}`);
    }
  }
  return lines;
}

/**
 * TUI-C92 — the rows the panel draws around its viewport: the top border, the tab row, the hint
 * row, the footer and the bottom border. Beside the render so a row added there is counted here.
 */
export const DEBUG_PANEL_CHROME_ROWS = 5;

/**
 * TUI-C92 — the rows the docked panel occupies at `viewportHeight`, with the search row while one
 * is shown. `<App>` takes them off the slash menu's budget so an open panel and an open menu still
 * fit the terminal together.
 */
export function debugPanelRows(viewportHeight: number, searchRow: boolean): number {
  return viewportHeight + DEBUG_PANEL_CHROME_ROWS + (searchRow ? 1 : 0);
}

/**
 * Full-width panel in the pinned dock, below the conversation region and above the status bar.
 * Tabs select a section; the
 * body is a bounded viewport — `<Box height={n} overflow="hidden">` over a windowed slice of
 * the section's lines, with the window moved by `scrollOffset` (PageUp/PageDown while focused).
 * Pure presentational: all state (tab, offset, focus) is owned by `<App>`.
 */
export function DebugPanel({
  subagents,
  historyLines,
  systemLines,
  toolsLines,
  mcpLines,
  responseLines,
  autoLines,
  activeTab,
  scrollOffset,
  focused,
  viewportHeight,
  maximized,
  searchQuery,
  searchActive,
  matchCount,
  currentMatchIndex,
  currentMatchLine,
}: DebugPanelProps): React.ReactElement {
  const lines = debugPanelLines({
    subagents,
    historyLines,
    systemLines,
    toolsLines,
    mcpLines,
    responseLines,
    autoLines,
    activeTab,
  });

  // Clamp the window into range so an offset left over from a longer section never blanks
  // the viewport when switching to a shorter one.
  const maxOffset = Math.max(0, lines.length - viewportHeight);
  const top = Math.min(Math.max(0, scrollOffset), maxOffset);
  const visible = lines.slice(top, top + viewportHeight);

  const overflow = lines.length > viewportHeight;
  const bottom = Math.min(top + viewportHeight, lines.length);
  const hasAbove = top > 0;
  const hasBelow = bottom < lines.length;
  // Bottom-of-pane status so it is always clear whether more content lies beyond the window —
  // a short last page (trailing blank space) otherwise reads as "this is the end". Shows the
  // line range, an "N more below" / "— end —" marker, and an "▲ above" marker when scrolled.
  const footer = overflow
    ? `${top + 1}-${bottom}/${lines.length}` +
      (hasBelow ? `  ▼ ${lines.length - bottom} more below (↓)` : '  — end —') +
      (hasAbove ? '  ▲ above (↑)' : '')
    : `${lines.length} line${lines.length === 1 ? '' : 's'}`;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? 'cyan' : 'gray'}>
      <Box>
        <Text>
          {DEBUG_TABS.map((tab) => {
            const label = TAB_LABELS[tab];
            return tab === activeTab ? (
              <Text key={tab} color="cyan" bold>
                {` ${label} `}
              </Text>
            ) : (
              <Text key={tab} dimColor>
                {` ${label} `}
              </Text>
            );
          })}
        </Text>
      </Box>
      {/* Hint on its own row so it never competes with the (now seven) tab labels for width
          and wraps mid-phrase. */}
      <Box>
        <Text dimColor>
          {focused
            ? searchActive
              ? // While the query is being typed the search input owns the keyboard, so the keys
                // below are not merely unavailable — they mean something else. `App.tsx`'s
                // search-input branch returns on Tab and the arrows, and every printable character
                // extends the query, so `m` pressed for "maximise" is typed into the search instead
                // and quietly corrupts it. A legend that keeps offering them misdirects rather than
                // helps, so this state names only the three keys that answer: Enter confirms
                // (keeping the query and its highlights), Backspace trims, Esc cancels the search
                // outright. 57 cells — comfortably inside the budget the navigation row fills.
                '[Enter: confirm · Backspace: delete · Esc: cancel search]'
              : // Both search keys are named, in the order they are pressed: typing the query puts
                // the pane in an input mode that every printable character extends, so an `n`
                // pressed before Enter grows the query instead of stepping a match. Naming Enter is
                // what keeps the row from promising a sequence that does not work. The added clause
                // is this short because the row must still fit one terminal row at 100 columns in
                // its widest state (`Esc: clear search`), which it fills exactly at 98 cells.
                `[Tab: section · ↑/↓: scroll · /, Enter: search · n/N: next/prev · m: ${
                  maximized ? 'restore' : 'maximise'
                } · Esc: ${searchQuery ? 'clear search' : 'unfocus'}]`
            : '[/debug to hide]'}
        </Text>
      </Box>
      <Box height={viewportHeight} overflow="hidden" flexDirection="column">
        {visible.map((line, i) => {
          const abs = top + i;
          // No active query → render the raw line (the common, zero-cost path). With a query, split
          // the line into match / non-match runs and paint the matches; the CURRENT match line gets
          // a distinct colour so the eye lands on where the viewport jumped (TUI-C21).
          if (!searchQuery) return <Text key={abs}>{line}</Text>;
          const segs = highlightSegments(line, searchQuery);
          return (
            <Text key={abs}>
              {segs.map((seg, j) =>
                seg.match ? (
                  <Text
                    key={j}
                    backgroundColor={abs === currentMatchLine ? 'cyan' : 'yellow'}
                    color="black"
                  >
                    {seg.text}
                  </Text>
                ) : (
                  <Text key={j}>{seg.text}</Text>
                )
              )}
            </Text>
          );
        })}
      </Box>
      {/* `less`-style search line (TUI-C21): the typed query with a caret while active, plus the
          match indicator (`3/12` / `no matches`). Only present while searching so it costs no
          estate otherwise. */}
      {searchActive || searchQuery ? (
        <Box>
          <Text>
            <Text color="cyan">/</Text>
            <Text>{searchQuery}</Text>
            {searchActive ? <Text color="cyan">▏</Text> : null}
            <Text dimColor>
              {searchQuery.length === 0
                ? '  (type to search)'
                : matchCount === 0
                  ? '  no matches'
                  : `  ${currentMatchIndex + 1}/${matchCount}`}
            </Text>
          </Text>
        </Box>
      ) : null}
      {/* Always-present bottom status: makes "is there more below?" unambiguous. */}
      <Box>
        <Text dimColor>{footer}</Text>
      </Box>
    </Box>
  );
}
