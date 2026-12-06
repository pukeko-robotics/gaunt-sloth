import React from 'react';
import { Box, Text } from 'ink';
import { Rule } from '#src/tui/components/Rule.js';

/**
 * Tone of a command notice; drives the title colour (info = cyan, warn = yellow) — and, for
 * `muted`, the whole block's look.
 *
 * [[EXT-219]] — `muted` is for text that is gaunt-sloth's technical detail rather than something
 * the user asked for or must act on: the harness notice that a background command ended. Title and
 * lines are an explicit grey and the title is not bold, so the block reads as quieter than the
 * model's own answer around it.
 *
 * **An explicit colour, never `dimColor`.** Faint on the terminal's default foreground is not drawn
 * at all by some terminals (Andrew's, measured from a screenshot: the `dimColor` body lines of a
 * notice and of a tool result showed at full brightness there), so a look that relied on it would
 * not be muted where it was asked for. `gray` is an ordinary foreground colour that every colour
 * terminal draws. With colour off (`applyTuiColour(false)`) it is plain text, so the block stays
 * readable, simply unstyled, like every other notice there.
 *
 * TUI only. The slash-command notice type (`SlashCommandNotice` in the agent package) keeps its own
 * `'info' | 'warn'`: no slash command reports technical detail of this kind.
 */
export type CommandNoticeTone = 'info' | 'warn' | 'muted';

/** [[EXT-219]] — the muted tone's colour, for its title and every line. */
export const MUTED_NOTICE_COLOR = 'gray';

/**
 * A consistent, noticeable ~3-line feedback block for slash-command output (TUI-C14). Every
 * command renders one so none reads as "does nothing": a coloured + bold title line that states
 * WHAT happened, followed by dim body lines explaining HOW it affects the user. A dim rule
 * brackets the block so it stands apart from the conversation.
 *
 * Single-sourced so committed notices (rendered from a `notice` transcript item) and the
 * live-frame `/clear` banner share the exact same look.
 */
export function CommandNotice({
  title,
  lines,
  tone = 'info',
}: {
  title: string;
  lines: string[];
  tone?: CommandNoticeTone;
}): React.ReactElement {
  if (tone === 'muted') {
    return (
      <Box flexDirection="column">
        <Rule />
        <Text color={MUTED_NOTICE_COLOR}>{title}</Text>
        {lines.map((line, i) => (
          <Text key={i} color={MUTED_NOTICE_COLOR}>
            {line}
          </Text>
        ))}
      </Box>
    );
  }
  const titleColor = tone === 'warn' ? 'yellow' : 'cyan';
  return (
    <Box flexDirection="column">
      <Rule />
      <Text bold color={titleColor}>
        {title}
      </Text>
      {lines.map((line, i) => (
        <Text key={i} dimColor>
          {line}
        </Text>
      ))}
    </Box>
  );
}
