/**
 * @packageDocumentation
 * Small readers and builders for A2A message parts, shared by the two executors that run a gth
 * agent behind the A2A SDK: the subagent executor (GS2-25) and the served executor (GS2-125).
 * @experimental A2A support is experimental and may change.
 */
import type { Message, Part } from '@a2a-js/sdk';
import type { BaseMessage } from '@langchain/core/messages';

/** The text of a message's content, whether a string or a list of content blocks. */
export function messageText(message: BaseMessage): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  return content
    .map((block) =>
      typeof block === 'string'
        ? block
        : block.type === 'text' && typeof block.text === 'string'
          ? block.text
          : ''
    )
    .join('');
}

export const textPart = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  filename: '',
  mediaType: 'text/plain',
});

export const dataPart = (value: unknown): Part => ({
  content: { $case: 'data', value },
  metadata: undefined,
  filename: '',
  mediaType: 'application/json',
});

/** The value of the first data part holding `key`, or `undefined`. */
export function readData(message: Message | undefined, key: string): unknown {
  for (const part of message?.parts ?? []) {
    const content = part.content;
    if (content?.$case !== 'data') continue;
    const value = content.value as Record<string, unknown> | undefined;
    if (value && typeof value === 'object' && key in value) return value[key];
  }
  return undefined;
}

export function readText(message: Message | undefined): string {
  return (message?.parts ?? [])
    .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
    .join('');
}
