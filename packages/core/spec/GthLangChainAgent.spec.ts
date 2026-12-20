import { beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Command, GraphInterrupt, MemorySaver } from '@langchain/langgraph';
import type { GthConfig } from '#src/config.js';
import type { BaseToolkit, StructuredToolInterface } from '@langchain/core/tools';
import { FakeListChatModel, FakeStreamingChatModel } from '@langchain/core/utils/testing';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  StatusLevel,
  type AgentStreamEvent,
  type GthCommand,
  type StatusUpdateCallback,
} from '#src/core/types.js';
import {
  accumulateMessage,
  createRunStatsAccumulator,
  finalizeRunStats,
} from '#src/core/runStats.js';
import { PROVIDER_ERROR_METADATA_SEPARATOR } from '#src/core/providerErrorNotice.js';
import { bindMcpToolsets, mcpToolRegisteredName } from '#src/core/approvals/mcpSubjects.js';

const systemUtilsMock = {
  getCurrentWorkDir: vi.fn(),
  stopWaitingForEscape: vi.fn(),
  waitForEscape: vi.fn(),
  // TUI-C30: the plain tool indication (created inside streamFromInput) reads these.
  getUseColour: vi.fn(() => false),
  stdout: { isTTY: false, write: vi.fn() },
  env: {},
};
vi.mock('#src/utils/systemUtils.js', () => systemUtilsMock);

const configMock = {
  getDefaultTools: vi.fn(),
};
vi.mock('#src/builtInToolsConfig.js', () => ({
  getDefaultTools: configMock.getDefaultTools,
}));

const ProgressIndicatorMock = vi.fn(function ProgressIndicatorMock() {
  return ProgressIndicatorInstanceMock;
});
const ProgressIndicatorInstanceMock = {
  stop: vi.fn(),
  indicate: vi.fn(),
};
vi.mock('#src/utils/ProgressIndicator.js', () => ({
  ProgressIndicator: ProgressIndicatorMock,
}));

const multiServerMCPClientMock = vi.fn(function MultiServerMCPClientMock() {
  return mcpClientInstanceMock;
});
const mcpClientInstanceMock = {
  getTools: vi.fn(),
  close: vi.fn(),
};
vi.mock('@langchain/mcp-adapters', () => ({
  MultiServerMCPClient: multiServerMCPClientMock,
}));

const createAuthProviderAndAuthenticateMock = vi.fn();
vi.mock('#src/mcp/OAuthClientProviderImpl.js', () => ({
  createAuthProviderAndAuthenticate: createAuthProviderAndAuthenticateMock,
}));

const consoleUtilsMock = {
  displayInfo: vi.fn(),
  // TUI-C30: the plain-surface tool indication emits through this at ToolMessage time.
  displayToolIndication: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const binaryOutputUtilsMock = {
  extractInlineBinaryBlocks: vi.fn(),
  materializeBinaryOutputs: vi.fn(),
  renderAssistantContent: vi.fn(),
};
vi.mock('#src/utils/binaryOutputUtils.js', () => binaryOutputUtilsMock);

// Mock createAgent from langchain
const createAgentMock = vi.fn();
const toolStrategyMock = vi.fn();
const agentMock = {
  invoke: vi.fn(),
  stream: vi.fn(),
};
vi.mock('langchain', async () => {
  const actual = await vi.importActual<typeof import('langchain')>('langchain');
  return {
    ...actual,
    createAgent: createAgentMock,
    toolStrategy: toolStrategyMock,
    summarizationMiddleware: vi.fn(),
    anthropicPromptCachingMiddleware: vi.fn(),
  };
});

// Mock middleware registry
const resolveMiddlewareMock = vi.fn();
vi.mock('#src/middleware/registry.js', () => ({
  resolveMiddleware: resolveMiddlewareMock,
}));

// GS2-21: stub the mode-prompt selector + system-prompt composer so the lean agent's system prompt
// is deterministic and does not hit the on-disk gsloth config path. Only these two are overridden;
// everything else in llmUtils (formatToolCalls, prepareRunConfig, wrapContent, …) stays real via
// importOriginal so the rest of the suite is unaffected.
// GS2-79: the per-command selection moved out of this file's three inline reader stubs into core's
// shared `readModePrompt`, so the stub is now on that one seam. The mode-prompt VALUES below are
// unchanged, so every downstream assertion still reads the same.
const buildSystemMessagesMock = vi.fn();
const readModePromptMock = vi.fn();
vi.mock('#src/utils/llmUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/llmUtils.js')>();
  return {
    ...actual,
    buildSystemMessages: buildSystemMessagesMock,
    readModePrompt: readModePromptMock,
  };
});

/**
 * CFG-38 — a TOGGLED stub of the shared model/provider helper, off by default.
 *
 * The `debug` rung's `Model:` line has to be asserted to go THROUGH `modelProviderLabel`, not
 * merely to produce the string that helper would have produced. A rendered-string assertion cannot
 * tell those apart: a local `${model} (${provider})` here passes `DEBUG_PREAMBLE` below identically,
 * which is the limitation REL-12 recorded and the one the sharing sweep exists to close.
 *
 * The sweep for the slash commands, the status bar and the launch banner stubs the helper for a
 * whole file (`packages/app/spec/tui/cfg38SharedModelLabel.spec.tsx`). That is not available in
 * this file: `DEBUG_PREAMBLE` pins the rendered literals, and a file-wide stub would blind every
 * one of them. So the stub is a toggle — the real helper unless a cell asks for the sentinel — and
 * exactly one cell turns it on.
 *
 * The flag is a plain object rather than a `vi.fn`, so `vi.resetAllMocks()` does not clear it; the
 * `beforeEach` below turns it off explicitly so a cell that throws mid-way cannot leak the sentinel
 * into the next one.
 */
const sharedLabelStub = vi.hoisted(() => ({ sentinel: false }));
const SHARED_LABEL_SENTINEL = 'SHARED-HELPER-SENTINEL';
vi.mock('#src/core/modelLabel.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/core/modelLabel.js')>();
  return {
    ...actual,
    modelProviderLabel: (model?: string, provider?: string) =>
      sharedLabelStub.sentinel
        ? `${SHARED_LABEL_SENTINEL}:${model ?? ''}/${provider ?? ''}`
        : actual.modelProviderLabel(model, provider),
  };
});

describe('GthLangChainAgent', () => {
  let GthLangChainAgent: typeof import('#src/core/GthLangChainAgent.js').GthLangChainAgent;
  let statusUpdateCallback: Mock<StatusUpdateCallback>;
  let mockConfig: GthConfig;

  beforeEach(async () => {
    vi.resetAllMocks();
    // CFG-38 — the shared-helper stub is opt-in per cell; `vi.resetAllMocks` cannot reach it.
    sharedLabelStub.sentinel = false;

    systemUtilsMock.getCurrentWorkDir.mockReturnValue('/test/dir');
    multiServerMCPClientMock.mockImplementation(function () {
      return mcpClientInstanceMock;
    });
    mcpClientInstanceMock.getTools.mockReset();
    mcpClientInstanceMock.close.mockReset();
    ProgressIndicatorMock.mockClear();
    ProgressIndicatorInstanceMock.stop.mockReset();
    ProgressIndicatorInstanceMock.indicate.mockReset();
    binaryOutputUtilsMock.extractInlineBinaryBlocks.mockReset();
    binaryOutputUtilsMock.materializeBinaryOutputs.mockReset();
    binaryOutputUtilsMock.renderAssistantContent.mockReset();
    binaryOutputUtilsMock.extractInlineBinaryBlocks.mockReturnValue([]);
    binaryOutputUtilsMock.materializeBinaryOutputs.mockImplementation((content: unknown) => ({
      renderedContent: typeof content === 'string' ? content : JSON.stringify(content),
      successMessages: [],
    }));
    binaryOutputUtilsMock.renderAssistantContent.mockImplementation((content: unknown) =>
      typeof content === 'string' ? content : JSON.stringify(content)
    );

    // Setup middleware mock
    resolveMiddlewareMock.mockResolvedValue([]);

    // GS2-21: deterministic system-prompt composition (reset by vi.resetAllMocks above).
    // GS2-79: keyed by the command the agent was initialised for; an absent command composes the
    // chat prompt, matching the shared selector's default branch.
    readModePromptMock.mockImplementation((command?: string) => `${command ?? 'chat'}-mode-prompt`);
    buildSystemMessagesMock.mockReturnValue([{ content: 'SYSTEM PROMPT' }]);

    // Setup createAgent mock
    createAgentMock.mockReturnValue(agentMock);
    toolStrategyMock.mockReturnValue({ type: 'tool_strategy', schema: {} });
    agentMock.invoke.mockResolvedValue({
      messages: [{ content: 'test response' }],
    });
    agentMock.stream.mockResolvedValue([]);

    // Setup config mocks
    configMock.getDefaultTools.mockResolvedValue([]);

    statusUpdateCallback = vi.fn();

    mockConfig = {
      llm: {
        _llmType: vi.fn().mockReturnValue('test'),
        verbose: false,
        bindTools: vi.fn(),
      } as any,
      streamOutput: false,
      contentSource: 'file',
      requirementSource: 'file',
      filesystem: 'none',
      useColour: false,
      writeOutputToFile: true,
      writeBinaryOutputsToFile: true,
      streamSessionInferenceLog: true,
      canInterruptInferenceWithEsc: true,
      includeCurrentDateAfterGuidelines: true,
    };

    ({ GthLangChainAgent } = await import('#src/core/GthLangChainAgent.js'));
  });

  describe('constructor', () => {
    it('should initialize with status update callback', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      expect(agent).toBeDefined();
    });
  });

  describe('init', () => {
    it('should initialize with basic configuration', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      mcpClientInstanceMock.getTools.mockResolvedValue([]);

      await agent.init(undefined, mockConfig);
    });

    it('should use command-specific filesystem config', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const configWithCommands = {
        ...mockConfig,
        commands: {
          code: {
            filesystem: ['read_file', 'write_file'],
          },
        },
      };

      await agent.init('code', configWithCommands, new MemorySaver());

      expect(agent['config']?.filesystem).toEqual(['read_file', 'write_file']);
    });

    it('should display loaded tools as comma-separated list', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const mockTools = [
        { name: 'custom_tool_1', invoke: vi.fn(), description: 'Test tool 1' },
        { name: 'custom_tool_2', invoke: vi.fn(), description: 'Test tool 2' },
        { name: 'custom_tool_3', invoke: vi.fn(), description: 'Test tool 3' },
      ] as Partial<StructuredToolInterface>[];

      const configWithTools = {
        ...mockConfig,
        tools: mockTools,
        filesystem: 'none',
        // `Loaded tools:` is preamble, and preamble belongs to the `debug` rung alone (GS2-101 §2).
        // Asked for explicitly here because this test is about the LIST, not about which rung shows
        // it — the rungs themselves are pinned in the output.header block below.
        output: { header: 'debug' },
      } as GthConfig;

      mcpClientInstanceMock.getTools.mockResolvedValue([]);

      await agent.init(undefined, configWithTools, new MemorySaver());

      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.INFO,
        'Loaded tools: custom_tool_1, custom_tool_2, custom_tool_3'
      );
    });

    describe('GS2-93: the output.header rungs (none · compact · debug)', () => {
      /**
       * Every INFO line the run emitted, in emission order. The rungs are defined by WHAT IS ON
       * SCREEN, so the assertions below compare this whole array with `toEqual` rather than probing
       * for individual calls: a `toHaveBeenCalledWith` per line cannot see a line inserted between
       * two it does check, and an inserted line is exactly the drift `debug` promises not to have.
       */
      const infoLines = (): string[] =>
        statusUpdateCallback.mock.calls
          .filter(([level]) => level === StatusLevel.INFO)
          .map(([, message]) => String(message));

      /** A config that exercises every preamble line: model, tools and middleware all resolve. */
      const headerConfig = (output?: GthConfig['output']): GthConfig =>
        ({
          ...mockConfig,
          modelDisplayName: 'test-model',
          modelProviderType: 'google-genai',
          tools: [
            { name: 'custom_tool_1', invoke: vi.fn(), description: 'Test tool 1' },
            { name: 'custom_tool_2', invoke: vi.fn(), description: 'Test tool 2' },
          ],
          ...(output ? { output } : {}),
        }) as unknown as GthConfig;

      /**
       * THE PIN for "`debug` is byte-identical to today's output". These four literals were
       * captured from the rendered preamble, not from the code that renders it — so any drift in
       * the preamble (a line added, dropped, reordered or reworded) reddens this, which is the
       * whole point. If you are here because you changed the preamble on purpose, re-capture the
       * literals; do not relax the comparison.
       */
      const DEBUG_PREAMBLE = [
        'Workdir: /test/dir',
        // CFG-38 — re-captured, not relaxed: the `debug` rung's `Model:` line now carries the
        // provider beside the model, in the shared `model (provider)` spelling the `compact` rung
        // above and the launch banner already use. `headerConfig` sets `google-genai`.
        'Model: test-model (google-genai)',
        'Loaded tools: custom_tool_1, custom_tool_2',
        'Loaded middleware: GthLeanShellExitSoftening, GthMcpToolErrorSoftening, ' +
          'GthLeanToolErrorBudget, GthLeanToolLoopGuard, GthContextGuard, GthCutStreamRetry, ' +
          'HumanInTheLoopMiddleware, ' +
          'GthMiddlewareToolCallStatusUpdate, GthMiddlewareToolCallRepair, ' +
          'GthMiddlewareDebugCapture',
      ];

      it('renders the whole preamble, and only it, on the debug rung', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', headerConfig({ header: 'debug' }), new MemorySaver());

        expect(infoLines()).toEqual(DEBUG_PREAMBLE);
      });

      /**
       * CFG-38 — the OTHER half of the discriminating pair, and the reason it is a pair rather than
       * one cell. `DEBUG_PREAMBLE` above pins the provider being PRESENT; on its own it would stay
       * green if the provider became the only path and an absent one rendered `(undefined)` — the
       * bug this node names explicitly. So the same line is asserted with the provider stripped.
       *
       * The absent case is not an error and not a fallback nobody hits: a module config
       * (`.gsloth.config.js` returning a constructed `BaseChatModel`) hands the loader no provider
       * string at all, so `modelProviderType` is legitimately undefined for every one of them. The
       * line must then be the BARE model — no `unknown`, no `undefined`, and no empty parentheses.
       */
      it('renders the bare model, with no placeholder or stray parentheses, when no provider resolves', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        const { modelProviderType: _dropped, ...noProvider } = headerConfig({ header: 'debug' });
        await agent.init('ask', noProvider as unknown as GthConfig, new MemorySaver());

        expect(infoLines()).toContain('Model: test-model');
        // The failure modes this pair exists to catch, named rather than implied.
        const modelLine = infoLines().find((line) => line.startsWith('Model:'));
        expect(modelLine).toBe('Model: test-model');
        expect(modelLine).not.toContain('(');
        expect(modelLine).not.toContain('undefined');
        expect(modelLine).not.toContain('unknown');
      });

      /**
       * CFG-38 — the `Model:` line is asserted to READ the shared helper, not to agree with it.
       *
       * The two cells above pin the rendered string, and a hand-rolled `${model} (${provider})` on
       * this line passes both of them byte for byte — so on their own they say nothing about the
       * sharing that DL-6 actually asks for. Here the helper is swapped for a sentinel no local
       * template could produce by accident, and the line has to carry it.
       *
       * This is the core-side half of the sweep in
       * `packages/app/spec/tui/cfg38SharedModelLabel.spec.tsx`; it lives in this file because the
       * `debug` rung's line only exists once an agent has initialised, and the harness for that is
       * here. `headerStatus` is the same emitter the pinned preamble reads, so the two halves are
       * looking at one line from two directions: what it says, and where it got it.
       */
      it('reads the shared helper for the debug rung Model: line', async () => {
        sharedLabelStub.sentinel = true;
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', headerConfig({ header: 'debug' }), new MemorySaver());

        const modelLine = infoLines().find((line) => line.startsWith('Model:'));
        expect(modelLine).toBe(`Model: ${SHARED_LABEL_SENTINEL}:test-model/google-genai`);
        // The failure this cell exists for, named rather than implied: a local template still
        // rendering the real spelling while the helper it should have called was swapped out.
        expect(infoLines()).not.toContain('Model: test-model (google-genai)');
      });

      /**
       * GS2-101 §2 — an unset key is `compact`, and this is the whole-array form of that claim: a
       * run nobody configured opens with the attribution line and NOTHING else. The rung itself is
       * pinned directly in `GthAbstractAgentHeaderRung.spec.ts`; this pair pins what reaches the
       * screen at it, which is where a preamble line leaking onto the default would show up.
       */
      it('renders one attribution line, and nothing else, when output.header is unset', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', headerConfig(), new MemorySaver());

        expect(infoLines()).toEqual(['Gaunt Sloth · ask · test-model (google-genai)']);
      });

      it('does the same when output is present but header is unset', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', headerConfig({}), new MemorySaver());

        expect(infoLines()).toEqual(['Gaunt Sloth · ask · test-model (google-genai)']);
      });

      // With no display name supplied the header falls back to the verb the run was INITIALISED
      // with — right for every command whose verb IS its name, and there is still no label table
      // here, so a new verb needs no wiring. A command that runs its work through another verb's
      // mode prompt (`gth eval` inits `ask`, `gth batch` inits `exec`) supplies its own name
      // instead; the cell below pins that, and pins that supplying one does not move the verb.
      it.each([
        ['ask', 'Gaunt Sloth · ask · test-model (google-genai)'],
        ['exec', 'Gaunt Sloth · exec · test-model (google-genai)'],
        ['chat', 'Gaunt Sloth · chat · test-model (google-genai)'],
      ] as Array<[GthCommand, string]>)(
        'replaces the preamble with one attribution line on compact (%s)',
        async (command, expected) => {
          const agent = new GthLangChainAgent(statusUpdateCallback);
          mcpClientInstanceMock.getTools.mockResolvedValue([]);

          await agent.init(command, headerConfig({ header: 'compact' }), new MemorySaver());

          expect(infoLines()).toEqual([expected]);
        }
      );

      /**
       * GS2-95 — the defect this node exists for, and the regression it must stay proof against.
       *
       * A command that runs its work through another verb's mode prompt supplies its own NAME, and
       * the two halves are asserted together on purpose: the header says `eval`, and the prompt the
       * run executes under is still `ask`'s. Splitting these into separate cells would let the
       * "simplification" this node forbids — moving the name into the init verb to shorten the
       * plumbing — pass one of them, and that change is a silent switch of system prompt dressed up
       * as a copy fix.
       */
      it.each([
        ['ask', 'eval'],
        ['exec', 'batch'],
      ] as Array<[GthCommand, string]>)(
        'names the command the user typed (%s run, displayed as %s) without moving the mode prompt',
        async (command, displayCommand) => {
          const agent = new GthLangChainAgent(statusUpdateCallback);
          mcpClientInstanceMock.getTools.mockResolvedValue([]);

          await agent.init(command, headerConfig({ header: 'compact' }), new MemorySaver(), {
            displayCommand,
          });

          expect(infoLines()).toEqual([
            `Gaunt Sloth · ${displayCommand} · test-model (google-genai)`,
          ]);
          // `readModePrompt` is THE seam that selects which mode prompt the run executes under, and
          // it is asked for the INIT VERB. Both directions are asserted: moving the display name
          // into the init verb to shorten the plumbing would satisfy the header assertion above and
          // fail here, which is exactly the substitution this node forbids.
          expect(readModePromptMock).toHaveBeenCalledWith(command, expect.anything());
          expect(readModePromptMock).not.toHaveBeenCalledWith(displayCommand, expect.anything());
        }
      );

      /**
       * `code` resolves the shell tool, so it also opens with the approvals notice below. That
       * notice is a **run notice, not run header** — the pair of cells is what proves the claim
       * rather than asserting it in a comment: it is present on `compact` beside the attribution,
       * and still present on `none` where the header emits nothing at all. If a rung ever swallowed
       * it, the second cell reddens, and that would be a real defect: silently dropping the
       * sentence that tells a user their shell calls are being rated is not "less noise".
       */
      const CODE_APPROVALS_NOTICE =
        'Shell tool (run_shell_command) rated by the auto-rater (approvals: Assisted); ' +
        'anything it does not rate safe is still refused or escalated to you.';

      it('replaces the preamble with one attribution line on compact (code)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('code', headerConfig({ header: 'compact' }), new MemorySaver());

        expect(infoLines()).toEqual([
          'Gaunt Sloth · code · test-model (google-genai)',
          CODE_APPROVALS_NOTICE,
        ]);
      });

      it('leaves the approvals notice alone on none — the rungs grade the header, not notices', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('code', headerConfig({ header: 'none' }), new MemorySaver());

        expect(infoLines()).toEqual([CODE_APPROVALS_NOTICE]);
      });

      // `review`/`pr` render `reviewHeadingBlock` instead (proven in @gaunt-sloth/review's
      // reviewHeadingEmission.spec.ts). A line here as well would be the duplicate model line the
      // node forbids, so the agent must stay silent for those two verbs.
      it.each(['review', 'pr'] as GthCommand[])(
        'emits no attribution line on compact for %s — the review block is the attribution',
        async (command) => {
          const agent = new GthLangChainAgent(statusUpdateCallback);
          mcpClientInstanceMock.getTools.mockResolvedValue([]);

          await agent.init(command, headerConfig({ header: 'compact' }), new MemorySaver());

          expect(infoLines()).toEqual([]);
        }
      );

      // The pr-discovery sub-agent runs with no command (`prDiscovery.ts`) inside a `pr` run, whose
      // attribution is already on screen. There is no verb to name, so there is no line — the
      // alternative would be inventing a label, which this node explicitly forbids.
      it('emits no attribution line on compact when the run has no command verb', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init(undefined, headerConfig({ header: 'compact' }), new MemorySaver());

        expect(infoLines()).toEqual([]);
      });

      // DL-7 (drop rather than mislead), the same rule `modelProviderLabel` applies to the banner:
      // with nothing to attribute the model half goes, and the verb still names the run.
      it('drops the model half of the compact line when no model resolves', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init(
          'ask',
          {
            ...headerConfig({ header: 'compact' }),
            modelDisplayName: undefined,
            modelProviderType: undefined,
          } as unknown as GthConfig,
          new MemorySaver()
        );

        expect(infoLines()).toEqual(['Gaunt Sloth · ask']);
      });

      /**
       * GS2-101 §1's provider-only case, pinning what this path does TODAY: a resolved provider
       * with no model prints on its own.
       *
       * It is pinned rather than corrected because the two writers of the header disagree here, and
       * which one is right is an open UX ruling on CFG-38 — not an implementer's call. The review
       * document's writer drops a provider-only label outright (`reviewHeading.spec.ts`, "a provider
       * name would sit exactly where a model name sits and be read as one"), while this one, via
       * `modelProviderLabel`, prints it. Both spellings are reachable from the same config.
       *
       * So this test's job is to make the divergence visible and deliberate: whichever way CFG-38
       * rules, one of the two pins has to be edited by someone who has read the ruling, instead of
       * the difference persisting because nothing named it.
       */
      it('prints a provider-only label on the compact line, pending the CFG-38 ruling', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init(
          'ask',
          {
            ...headerConfig({ header: 'compact' }),
            modelDisplayName: undefined,
            modelProviderType: 'google-genai',
          } as unknown as GthConfig,
          new MemorySaver()
        );

        expect(infoLines()).toEqual(['Gaunt Sloth · ask · google-genai']);
      });

      /**
       * The preamble has a fifth line that only a config with an empty allow-list reaches (the
       * tool-loading notice in `init`). It routes through `headerStatus`, so it is preamble by
       * construction — and the acceptance clause is "byte-identical on EVERY command", which the
       * cells above cannot cover because none of them disables tools. Captured the same way as
       * `DEBUG_PREAMBLE`, from the rendered output.
       */
      const DISABLED_TOOLS_PREAMBLE = [
        'Workdir: /test/dir',
        // CFG-38 — re-captured, not relaxed: the `debug` rung's `Model:` line now carries the
        // provider beside the model, in the shared `model (provider)` spelling the `compact` rung
        // above and the launch banner already use. `headerConfig` sets `google-genai`.
        'Model: test-model (google-genai)',
        'Tool loading disabled by allowedTools: []; MCP/A2A servers will not be contacted. ' +
          'Omit allowedTools for no filtering.',
        'Loaded middleware: GthLeanShellExitSoftening, GthMcpToolErrorSoftening, ' +
          'GthLeanToolErrorBudget, GthLeanToolLoopGuard, GthContextGuard, GthCutStreamRetry, ' +
          'GthMiddlewareToolCallStatusUpdate, ' +
          'GthMiddlewareToolCallRepair, GthMiddlewareDebugCapture',
      ];

      const noToolsConfig = (output?: GthConfig['output']): GthConfig =>
        ({ ...headerConfig(output), allowedTools: [] }) as unknown as GthConfig;

      it('renders the empty-allow-list preamble line on debug', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', noToolsConfig({ header: 'debug' }));

        expect(infoLines()).toEqual(DISABLED_TOOLS_PREAMBLE);
      });

      // …and it is preamble, so the quieter rungs must not leak it.
      it.each([
        [{ header: 'compact' } as const, ['Gaunt Sloth · ask · test-model (google-genai)']],
        [{ header: 'none' } as const, []],
      ])('drops the empty-allow-list preamble line on %o', async (output, expected) => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', noToolsConfig(output as GthConfig['output']));

        expect(infoLines()).toEqual(expected);
      });

      it('emits nothing at all on the none rung', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);

        await agent.init('ask', headerConfig({ header: 'none' }), new MemorySaver());

        expect(infoLines()).toEqual([]);
      });

      /**
       * The `Press Escape or Q to interrupt` hint box is preamble too, and it is emitted from the
       * stream path rather than from `init` — `waitForEscape`'s third argument is the show-the-hint
       * flag (its own behaviour is pinned in `systemUtils.spec.ts`). Only `debug` shows it; the
       * handler stays armed at every rung, which is what the second half of each row asserts by
       * the call happening at all.
       */
      it.each([
        // GS2-101: an unset key is `compact`, so the hint box is off out of the box. The row is
        // kept beside the explicit ones because it is the only cell that reads the DEFAULT.
        [undefined, false],
        [{ header: 'debug' } as const, true],
        [{ header: 'compact' } as const, false],
        [{ header: 'none' } as const, false],
      ])('passes showHint=%o -> %s to waitForEscape', async (output, showHint) => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        mcpClientInstanceMock.getTools.mockResolvedValue([]);
        agentMock.stream.mockResolvedValue([]);

        await agent.init(
          'ask',
          {
            ...headerConfig(output as GthConfig['output']),
            canInterruptInferenceWithEsc: true,
          } as GthConfig,
          new MemorySaver()
        );
        await agent.stream([new HumanMessage('hi')], {
          recursionLimit: 1000,
          configurable: { thread_id: 'test-thread-id' },
        });

        expect(systemUtilsMock.waitForEscape).toHaveBeenCalledWith(
          expect.any(Function),
          true,
          showHint
        );
      });
    });

    it('should initialize with checkpoint saver', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const checkpointSaver = new MemorySaver();
      mcpClientInstanceMock.getTools.mockResolvedValue([]);

      await agent.init(undefined, mockConfig, checkpointSaver);
    });

    it('should flatten toolkits into individual tools', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      // Toolkit has one single method - getTools
      const mockToolkit = {
        getTools: () => [
          { name: 'custom_tool_1' } as StructuredToolInterface,
          { name: 'custom_tool_2' } as StructuredToolInterface,
        ],
      } as BaseToolkit;
      const mockTool = { name: 'gth_status_update' } as StructuredToolInterface;

      const configWithTools = {
        ...mockConfig,
        tools: [mockToolkit, mockTool],
      } as GthConfig;

      mcpClientInstanceMock.getTools.mockResolvedValue([]);

      await agent.init(undefined, configWithTools, new MemorySaver());
    });

    it('should combine toolkit tools with MCP tools', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const mockToolkit = {
        getTools: () => [{ name: 'custom_tool' } as StructuredToolInterface],
      };

      const configWithTools = {
        ...mockConfig,
        tools: [mockToolkit],
      } as GthConfig;

      const mcpTools = [{ name: 'mcp__filesystem_list_directory' } as StructuredToolInterface];
      mcpClientInstanceMock.getTools.mockResolvedValue(mcpTools);

      await agent.init(undefined, configWithTools, new MemorySaver());
    });

    it('should filter resolved tools by the allowedTools allow-list', async () => {
      const resolveTools = vi
        .fn()
        .mockResolvedValue([
          { name: 'mcp__jira_getJiraIssue' },
          { name: 'mcp__jira_searchJiraIssuesUsingJql' },
          { name: 'gh_pr' },
        ] as StructuredToolInterface[]);
      const agent = new GthLangChainAgent(statusUpdateCallback, {
        resolveTools,
        resolveMiddleware: async (m) => m ?? [],
      });

      const config = {
        ...mockConfig,
        allowedTools: ['mcp__jira_getJiraIssue'],
      } as GthConfig;

      await agent.init(undefined, config, new MemorySaver());

      expect(resolveTools).toHaveBeenCalled();
      const toolsArg = createAgentMock.mock.calls.at(-1)?.[0].tools as StructuredToolInterface[];
      expect(toolsArg.map((t) => t.name)).toEqual(['mcp__jira_getJiraIssue']);
    });

    it('GS2-61: filters resolved tools by an allowedTools glob (mcp__unimarket_*)', async () => {
      const resolveTools = vi
        .fn()
        .mockResolvedValue([
          { name: 'mcp__unimarket_buy' },
          { name: 'mcp__unimarket_search' },
          { name: 'read_file' },
          { name: 'mcp__jira_getJiraIssue' },
        ] as StructuredToolInterface[]);
      const agent = new GthLangChainAgent(statusUpdateCallback, {
        resolveTools,
        resolveMiddleware: async (m) => m ?? [],
      });

      const config = {
        ...mockConfig,
        allowedTools: ['mcp__unimarket_*'],
      } as GthConfig;

      await agent.init(undefined, config, new MemorySaver());

      const toolsArg = createAgentMock.mock.calls.at(-1)?.[0].tools as StructuredToolInterface[];
      // Every mcp__unimarket_… tool is kept; the filesystem tool and the other MCP server drop.
      expect(toolsArg.map((t) => t.name)).toEqual(['mcp__unimarket_buy', 'mcp__unimarket_search']);
    });

    it('retains nameless server tools when an allowedTools allow-list is set', async () => {
      const resolveTools = vi.fn().mockResolvedValue([]);
      const agent = new GthLangChainAgent(statusUpdateCallback, {
        resolveTools,
        resolveMiddleware: async (m) => m ?? [],
      });

      const config = {
        ...mockConfig,
        // A ServerTool (provider-native "magic object") with no name alongside a named tool.
        tools: [
          { type: 'web_search_20250305' },
          { name: 'gh_pr' },
        ] as unknown as StructuredToolInterface[],
        allowedTools: ['gh_pr'],
      } as GthConfig;

      await agent.init(undefined, config, new MemorySaver());

      const toolsArg = createAgentMock.mock.calls.at(-1)?.[0].tools as StructuredToolInterface[];
      // The nameless server tool can never be named in the allow-list, so it is retained rather
      // than silently dropped; the named tool is still filtered normally.
      expect(toolsArg).toHaveLength(2);
      expect(toolsArg.map((t) => t.name)).toContain('gh_pr');
      expect(toolsArg.some((t) => !t.name)).toBe(true);
    });

    // BATCH-32 — the advertised-tool inventory `gth eval` reads as its coverage denominator.
    describe('getAdvertisedTools', () => {
      it('BATCH-32: the denominator keeps tools allowedTools removed, and names them separately', async () => {
        const resolveTools = vi
          .fn()
          .mockResolvedValue([
            { name: 'mcp__jira_getJiraIssue' },
            { name: 'mcp__jira_searchJiraIssuesUsingJql' },
            { name: 'gh_pr' },
          ] as StructuredToolInterface[]);
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools,
          resolveMiddleware: async (m) => m ?? [],
        });

        const config = {
          ...mockConfig,
          allowedTools: ['mcp__jira_getJiraIssue'],
        } as GthConfig;

        await agent.init(undefined, config, new MemorySaver());

        // The agent BOUND one tool (the assertion above this block pins that). The inventory must
        // still carry all three: a denominator taken from the bound list would read 1/1 — full
        // coverage over a surface narrowed to exactly what the allow-list let through.
        const advertised = agent.getAdvertisedTools();
        expect(advertised?.tools.map((t) => t.name)).toEqual([
          'mcp__jira_getJiraIssue',
          'mcp__jira_searchJiraIssuesUsingJql',
          'gh_pr',
        ]);
        expect(advertised?.filteredOut.map((t) => t.name)).toEqual([
          'mcp__jira_searchJiraIssuesUsingJql',
          'gh_pr',
        ]);
      });

      it('BATCH-32: attributes an MCP tool to the server it was loaded under, and a built-in to none', async () => {
        const jira = mcpToolRegisteredName('jira', 'getJiraIssue');
        const unimarket = mcpToolRegisteredName('unimarket', 'buy');
        const resolveTools = vi
          .fn()
          .mockResolvedValue([
            { name: jira },
            { name: unimarket },
            { name: 'read_file' },
          ] as StructuredToolInterface[]);
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools,
          resolveMiddleware: async (m) => m ?? [],
          getMcpToolBindings: () =>
            bindMcpToolsets([
              ['jira', [{ name: jira }]],
              ['unimarket', [{ name: unimarket }]],
            ]),
        });

        const config = {
          ...mockConfig,
          mcpServers: { jira: {}, unimarket: {} },
        } as unknown as GthConfig;

        await agent.init(undefined, config, new MemorySaver());

        expect(agent.getAdvertisedTools()?.tools).toEqual([
          { name: jira, server: 'jira' },
          { name: unimarket, server: 'unimarket' },
          { name: 'read_file' },
        ]);
      });

      it('EXT-211: keeps only the bindings for tools resolved at this init', async () => {
        // The resolver still holds a binding for a tool this init did not resolve: the agent must
        // not keep it, or a stale map could attribute a name nothing loaded.
        const jira = mcpToolRegisteredName('jira', 'getJiraIssue');
        const stale = mcpToolRegisteredName('jira', 'gone');
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([{ name: jira }] as StructuredToolInterface[]),
          resolveMiddleware: async (m) => m ?? [],
          getMcpToolBindings: () => bindMcpToolsets([['jira', [{ name: jira }, { name: stale }]]]),
        });

        await agent.init(
          undefined,
          { ...mockConfig, mcpServers: { jira: {} } } as unknown as GthConfig,
          new MemorySaver()
        );

        expect([...agent.getMcpToolBindings().keys()]).toEqual([jira]);
      });

      it('BATCH-32: an MCP-named tool with no binding is left unattributed, not guessed', async () => {
        const resolveTools = vi
          .fn()
          .mockResolvedValue([{ name: 'mcp__ghost_vanish' }] as StructuredToolInterface[]);
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools,
          resolveMiddleware: async (m) => m ?? [],
        });

        const config = { ...mockConfig, mcpServers: { jira: {} } } as unknown as GthConfig;

        await agent.init(undefined, config, new MemorySaver());

        // Still counted — it is a real advertised tool — but attributed to no server rather than
        // to the wrong one.
        expect(agent.getAdvertisedTools()?.tools).toEqual([
          { name: 'mcp__ghost_vanish', server: '' },
        ]);
      });

      it('BATCH-32: counts nameless server tools without putting them in the denominator', async () => {
        const resolveTools = vi.fn().mockResolvedValue([]);
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools,
          resolveMiddleware: async (m) => m ?? [],
        });

        const config = {
          ...mockConfig,
          tools: [
            { type: 'web_search_20250305' },
            { name: 'gh_pr' },
          ] as unknown as StructuredToolInterface[],
        } as GthConfig;

        await agent.init(undefined, config, new MemorySaver());

        const advertised = agent.getAdvertisedTools();
        // A nameless tool cannot be named in a trace, so counting it in the denominator would make
        // 100% unreachable. It is tallied instead.
        expect(advertised?.tools.map((t) => t.name)).toEqual(['gh_pr']);
        expect(advertised?.unnamed).toBe(1);
      });

      it('BATCH-32: records an EMPTY inventory when the agent advertised nothing', async () => {
        const resolveTools = vi.fn().mockResolvedValue([]);
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools,
          resolveMiddleware: async (m) => m ?? [],
        });

        await agent.init(undefined, mockConfig);

        // Observed-and-empty, NOT undefined: a run where every tool went missing must be
        // distinguishable from a target that cannot report an inventory at all, or a coverage floor
        // passes vacuously on exactly the run that broke.
        expect(agent.getAdvertisedTools()).toEqual({ tools: [], filteredOut: [], unnamed: 0 });
      });

      it('BATCH-32: reports no inventory before init', () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        expect(agent.getAdvertisedTools()).toBeUndefined();
      });
    });

    it('should disable all tools and skip resolution when allowedTools is empty', async () => {
      const resolveTools = vi
        .fn()
        .mockResolvedValue([{ name: 'gh_pr' }] as StructuredToolInterface[]);
      const agent = new GthLangChainAgent(statusUpdateCallback, {
        resolveTools,
        resolveMiddleware: async (m) => m ?? [],
      });

      const config = {
        ...mockConfig,
        tools: [{ name: 'cfg_tool' } as StructuredToolInterface],
        allowedTools: [],
        // The notice below is preamble, which belongs to `debug` alone (GS2-101 §2). Asked for
        // explicitly because this test is about the ALLOW-LIST, not about which rung shows it —
        // the rung's own behaviour for this line is pinned in the output.header block above.
        output: { header: 'debug' },
      } as GthConfig;

      await agent.init(undefined, config);

      // Empty allow-list must not contact MCP / trigger OAuth, so resolveTools is skipped.
      expect(resolveTools).not.toHaveBeenCalled();
      const toolsArg = createAgentMock.mock.calls.at(-1)?.[0].tools as StructuredToolInterface[];
      expect(toolsArg).toEqual([]);
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.INFO,
        'Tool loading disabled by allowedTools: []; MCP/A2A servers will not be contacted. Omit allowedTools for no filtering.'
      );
      expect(statusUpdateCallback).not.toHaveBeenCalledWith(
        StatusLevel.INFO,
        expect.stringContaining('Loaded tools')
      );
    });

    // EXT-21: the lean-path (exec / ask --write) shell-exit softener. A failed run_* command
    // throws a ShellCommandFailedError; this middleware must convert it into a status:'error'
    // ToolMessage (→ ✗) with the full body preserved, while leaving every other throw untouched.
    describe('GthLeanShellExitSoftening (run_* ✗ signal)', () => {
      const getSoftening = () => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;
          wrapToolCall?: (
            _request: unknown,
            _handler: (_r: unknown) => Promise<unknown>
          ) => Promise<ToolMessage>;
        }[];
        return middleware.find((m) => m.name === 'GthLeanShellExitSoftening');
      };

      it('is installed as the outermost wrapToolCall middleware', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[];
        expect(middleware[0]?.name).toBe('GthLeanShellExitSoftening');
      });

      it('converts a ShellCommandFailedError into an error ToolMessage, body preserved', async () => {
        const { ShellCommandFailedError } =
          await import('#src/core/shell/ShellCommandFailedError.js');
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        expect(softening).toBeDefined();
        const body =
          "Executing 'npm test'...\n\n<COMMAND_OUTPUT>\n1 failing\n</COMMAND_OUTPUT>\n" +
          "\n\nCommand 'npm test' exited with code 1";
        const handler = vi.fn().mockRejectedValue(
          new ShellCommandFailedError({
            output: body,
            exitCode: 1,
            command: 'npm test',
            toolName: 'run_tests',
          })
        );

        const result = await softening!.wrapToolCall!(
          { toolCall: { id: 'tc-shell', name: 'run_tests', args: {} } },
          handler
        );
        // Full stdout/stderr body preserved verbatim — the model's observation is unchanged...
        expect(String(result.content)).toBe(body);
        expect(result.tool_call_id).toBe('tc-shell');
        // ...except the status flips to 'error' (→ isError → ✗ glyph).
        expect(result.status).toBe('error');
        // BATCH-23 — and it is NAMED, which is what puts it in the run's tool trace at all.
        expect(result.name).toBe('run_tests');
      });

      it('recognises a structurally-shaped ShellCommandFailedError (dual-package fallback)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        // An error that does NOT pass instanceof (e.g. crossed a module/realm boundary) is still
        // recognised by its name + carried fields so the ✗ signal is never silently regressed.
        const body = "Executing 'bad'...\n\nCommand 'bad' exited with code 2";
        const err = Object.assign(new Error(body), {
          name: 'ShellCommandFailedError',
          output: body,
          exitCode: 2,
          command: 'bad',
          toolName: 'run_shell_command',
        });
        const handler = vi.fn().mockRejectedValue(err);

        const result = await softening!.wrapToolCall!(
          { toolCall: { id: 'tc-struct', name: 'run_shell_command', args: {} } },
          handler
        );
        expect(String(result.content)).toBe(body);
        expect(result.status).toBe('error');
        expect(result.name).toBe('run_shell_command');
      });

      it('rethrows a non-shell error untouched', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        const err = new Error('boom');
        const handler = vi.fn().mockRejectedValue(err);

        await expect(
          softening!.wrapToolCall!(
            { toolCall: { id: 'tc-other', name: 'run_shell_command', args: {} } },
            handler
          )
        ).rejects.toBe(err);
      });

      it('passes a successful tool result straight through', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        const ok = new ToolMessage({ content: 'done', tool_call_id: 'tc-ok', status: 'success' });
        const handler = vi.fn().mockResolvedValue(ok);

        const result = await softening!.wrapToolCall!(
          { toolCall: { id: 'tc-ok', name: 'run_lint', args: {} } },
          handler
        );
        expect(result).toBe(ok);
      });
    });

    // EXT-52: the lean backend must wire the humanInTheLoopMiddleware approval interrupt that the
    // now-removed deep backend got via its own interruptOn — otherwise the runner's approval stack
    // (decideToolApproval) is dead code on lean and gated shell commands run unprompted. These
    // assert the WIRING (gate present/absent per EXT-12 semantics, and its position relative to the
    // EXT-35 repair middleware); the end-to-end suspend/route behaviour is proven in a real
    // createAgent graph by GthLeanShellApprovalGate.spec.ts.
    describe('EXT-52: run_shell_command approval gate (humanInTheLoopMiddleware)', () => {
      const middlewareNames = (): string[] =>
        (createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[]).map(
          (m) => m.name
        );

      const initAgent = async (command: 'code' | 'exec' | undefined, config: GthConfig) => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init(command, config, new MemorySaver());
      };

      it('gates code mode by default (shell defaults ON in code) and announces the gate', async () => {
        // CFG-27 — the default rung is `assisted`, so the notice names the rater. The unrated
        // rungs are asserted separately below.
        await initAgent('code', mockConfig);
        expect(middlewareNames()).toContain('HumanInTheLoopMiddleware');
        expect(statusUpdateCallback).toHaveBeenCalledWith(
          StatusLevel.INFO,
          'Shell tool (run_shell_command) rated by the auto-rater (approvals: Assisted); ' +
            'anything it does not rate safe is still refused or escalated to you.'
        );
      });

      it('announces the per-command prompt at the unrated rung `write`', async () => {
        await initAgent('code', { ...mockConfig, approvals: 'write' } as GthConfig);
        expect(middlewareNames()).toContain('HumanInTheLoopMiddleware');
        expect(statusUpdateCallback).toHaveBeenCalledWith(
          StatusLevel.INFO,
          'Shell tool (run_shell_command) enabled with per-command approval (approvals: Write).'
        );
      });

      it('sits before the EXT-35 repair middleware in the array, so its afterModel runs LAST (a promoted text-emitted shell call is gated too)', async () => {
        await initAgent('code', mockConfig);
        const names = middlewareNames();
        const gate = names.indexOf('HumanInTheLoopMiddleware');
        const repair = names.indexOf('GthMiddlewareToolCallRepair');
        // afterModel hooks execute in REVERSE array order — earlier in the array = runs later.
        expect(gate).toBeGreaterThan(names.indexOf('GthLeanToolLoopGuard'));
        expect(gate).toBeLessThan(repair);
      });

      it('wires NO gate for a non-dev-tools command (chat/default: shell tool not emitted)', async () => {
        await initAgent(undefined, mockConfig);
        expect(middlewareNames()).not.toContain('HumanInTheLoopMiddleware');
      });

      it('wires NO gate when the shell tool is force-disabled in code mode', async () => {
        await initAgent('code', {
          ...mockConfig,
          builtInTools: { run_shell_command: false },
        } as GthConfig);
        expect(middlewareNames()).not.toContain('HumanInTheLoopMiddleware');
      });

      it('gates exec when the shell tool is enabled without bypass (fail-closed on non-interactive)', async () => {
        await initAgent('exec', {
          ...mockConfig,
          builtInTools: { run_shell_command: true },
        } as GthConfig);
        expect(middlewareNames()).toContain('HumanInTheLoopMiddleware');
      });

      /**
       * CFG-27 — `bypass` keeps the gate in EVERY context, `exec` included. CFG-26 left it
       * ungated outside interactive `code`; the ladder cannot afford that, because §2.5 makes the
       * declared deny list the one check `bypass` keeps and a deny entry can only fire if the call
       * reaches the runner's `decideToolApproval` — an ungated call never does.
       */
      it.each(['code', 'exec'] as const)(
        'keeps %s GATED under approvals: bypass, and warns without leaning on the floor',
        async (command) => {
          await initAgent(command, {
            ...mockConfig,
            approvals: 'bypass',
            // enabled must be explicit: outside `code` the absent-enabled default is OFF.
            builtInTools: { run_shell_command: { enabled: true } },
          } as GthConfig);
          expect(middlewareNames()).toContain('HumanInTheLoopMiddleware');
          expect(statusUpdateCallback).toHaveBeenCalledWith(
            StatusLevel.WARNING,
            'Shell tool (run_shell_command): commands run without asking and without rating ' +
              '(approvals: Bypass). Only your deny list still applies — type /approvals assisted ' +
              'to rate commands again.'
          );
        }
      );
    });

    // GS2-36: the retry budget caps a self-inflicted tool-error loop. A beforeModel guard walks the
    // trailing messages, counts CONSECUTIVE status:'error' tool results (reset by a successful tool
    // result or a fresh user turn), and once the cap is hit ends the run via jumpTo:'end' with an
    // action-oriented notice — a tighter complement to createAgent's coarse recursionLimit.
    describe('GthLeanToolErrorBudget (GS2-36 retry budget cap)', () => {
      let createToolErrorBudgetMiddleware: typeof import('#src/core/GthLangChainAgent.js').createToolErrorBudgetMiddleware;
      let MAX_CONSECUTIVE_TOOL_ERRORS: number;

      beforeEach(async () => {
        ({ createToolErrorBudgetMiddleware, MAX_CONSECUTIVE_TOOL_ERRORS } =
          await import('#src/core/GthLangChainAgent.js'));
      });

      const errTool = (id: string) =>
        new ToolMessage({ content: 'boom', tool_call_id: id, status: 'error' });
      const okTool = (id: string) =>
        new ToolMessage({ content: 'ok', tool_call_id: id, status: 'success' });
      const aiCall = (id: string) =>
        new AIMessage({ content: '', tool_calls: [{ name: 'run_shell_command', args: {}, id }] });
      // One ReAct round: the assistant tool-call request + its resulting tool message.
      const round = (id: string, tool: (_id: string) => ToolMessage) => [aiCall(id), tool(id)];

      const runHook = (mw: any, messages: unknown[]) => mw.beforeModel.hook({ messages });

      it('is installed after the softeners in the lean middleware array', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[];
        const idx = middleware.findIndex((m) => m.name === 'GthLeanToolErrorBudget');
        expect(idx).toBeGreaterThan(-1);
        // outboard of user middleware: right after the two softeners (indices 0 and 1).
        expect(idx).toBe(2);
      });

      it('trips jumpTo:end once N consecutive errored tool results accrue', () => {
        const mw = createToolErrorBudgetMiddleware(3);
        const messages = [
          new HumanMessage('go'),
          ...round('a', errTool),
          ...round('b', errTool),
          ...round('c', errTool),
        ];
        const res = runHook(mw, messages);
        expect(res?.jumpTo).toBe('end');
        expect(AIMessage.isInstance(res.messages[0])).toBe(true);
        expect(String(res.messages[0].content)).toContain('consecutive failed tool calls');
        // The action-oriented notice echoes the last error and steers away from repeating it.
        expect(String(res.messages[0].content)).toContain('last error: boom');
      });

      it('does NOT trip below the cap', () => {
        const mw = createToolErrorBudgetMiddleware(3);
        const messages = [new HumanMessage('go'), ...round('a', errTool), ...round('b', errTool)];
        expect(runHook(mw, messages)).toBeUndefined();
      });

      it('resets the streak on a successful tool result (only trailing errors count)', () => {
        const mw = createToolErrorBudgetMiddleware(3);
        // 3 total errors, but the success breaks the streak so only the trailing 2 count → no trip.
        const messages = [
          new HumanMessage('go'),
          ...round('a', errTool),
          ...round('ok', okTool),
          ...round('b', errTool),
          ...round('c', errTool),
        ];
        expect(runHook(mw, messages)).toBeUndefined();
      });

      it('counts 0 on a fresh turn (trailing human message only)', () => {
        const mw = createToolErrorBudgetMiddleware(3);
        expect(runHook(mw, [new HumanMessage('hi')])).toBeUndefined();
      });

      it('the default cap is MAX_CONSECUTIVE_TOOL_ERRORS', () => {
        const mw = createToolErrorBudgetMiddleware();
        const atCap: unknown[] = [new HumanMessage('go')];
        for (let i = 0; i < MAX_CONSECUTIVE_TOOL_ERRORS; i++)
          atCap.push(...round(`r${i}`, errTool));
        expect(runHook(mw, atCap)?.jumpTo).toBe('end');

        const belowCap: unknown[] = [new HumanMessage('go')];
        for (let i = 0; i < MAX_CONSECUTIVE_TOOL_ERRORS - 1; i++)
          belowCap.push(...round(`r${i}`, errTool));
        expect(runHook(mw, belowCap)).toBeUndefined();
      });
    });

    // EXT-36: the tool-loop guard — the ORTHOGONAL sibling of GS2-36's error budget. A stateless
    // beforeModel guard recomputes, each turn, the streak of CONSECUTIVE identical (tool, args)
    // signatures since the last Human/System boundary (a different signature = progress = reset).
    // WARN (default) SURFACES a user notice via onWarn and returns undefined — it must NEVER mutate
    // state.messages (appending + re-invoking the model is a provider-unsafe steer). It fires once
    // per streak, at the exact crossing (streak === threshold). HALT (opt-in) actively breaks the
    // loop via a terminal jumpTo:'end'. Unlike GS2-36 it counts repeats regardless of tool status, so
    // it also catches a no-progress "success" loop.
    describe('GthLeanToolLoopGuard (EXT-36 repeated-signature / no-progress guard)', () => {
      let createToolLoopGuardMiddleware: typeof import('#src/core/GthLangChainAgent.js').createToolLoopGuardMiddleware;
      let resolveToolLoopGuardOptions: typeof import('#src/core/GthLangChainAgent.js').resolveToolLoopGuardOptions;
      let DEFAULT_TOOL_LOOP_THRESHOLD: number;

      beforeEach(async () => {
        ({
          createToolLoopGuardMiddleware,
          resolveToolLoopGuardOptions,
          DEFAULT_TOOL_LOOP_THRESHOLD,
        } = await import('#src/core/GthLangChainAgent.js'));
      });

      const okTool = (id: string) =>
        new ToolMessage({ content: 'ok', tool_call_id: id, status: 'success' });
      // A tool-call request. Same (name, args) → same SIGNATURE; the id is unique per round (real
      // tool_call ids are), which is exactly how identical calls are recovered and counted.
      const aiCall = (id: string, name = 'read_file', args: unknown = { path: 'a.txt' }) =>
        new AIMessage({ content: '', tool_calls: [{ name, args: args as any, id }] });
      // One ReAct round: the assistant tool-call request + its resulting tool message.
      const round = (
        id: string,
        name = 'read_file',
        args: unknown = { path: 'a.txt' },
        tool: (_id: string) => ToolMessage = okTool
      ) => [aiCall(id, name, args), tool(id)];
      // n identical rounds (same signature, unique ids).
      const identicalRounds = (
        n: number,
        name = 'read_file',
        args: unknown = { path: 'a.txt' },
        tool: (_id: string) => ToolMessage = okTool
      ) => {
        const out: unknown[] = [];
        for (let i = 0; i < n; i++) out.push(...round(`c${i}`, name, args, tool));
        return out;
      };

      const runHook = (mw: any, messages: unknown[]) => mw.beforeModel.hook({ messages });

      it('is installed at index 3, immediately after the error budget (index 2)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[];
        // Pin the composition: EXT-36 sits at index 3, right after GS2-36's budget at index 2, and
        // outboard of user middleware (…configuredMiddleware follows).
        expect(middleware.findIndex((m) => m.name === 'GthLeanToolErrorBudget')).toBe(2);
        expect(middleware.findIndex((m) => m.name === 'GthLeanToolLoopGuard')).toBe(3);
      });

      it('WARN: SURFACES a notice at threshold and does NOT mutate state.messages (returns undefined)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        const res = runHook(mw, [new HumanMessage('go'), ...identicalRounds(3)]);
        // The default path must not change the model's input: NO injected message, NO jumpTo.
        expect(res).toBeUndefined();
        // The signal is SURFACED to the user instead — exactly once, naming the tool.
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0][0]).toContain('read_file');
        expect(notify.mock.calls[0][0]).toContain('same arguments');
      });

      it('WARN fires once per streak: does NOT re-surface at streak > threshold within the same streak', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        // Exactly at the crossing (streak === threshold): fires.
        expect(runHook(mw, [new HumanMessage('go'), ...identicalRounds(3)])).toBeUndefined();
        expect(notify).toHaveBeenCalledTimes(1);
        notify.mockClear();
        // One more identical round (streak 4 > threshold): the still-looping streak stays quiet.
        expect(runHook(mw, [new HumanMessage('go'), ...identicalRounds(4)])).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
      });

      it('WARN re-surfaces for a FRESH streak that re-reaches threshold after an interruption (per-streak, stateless)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        // An earlier over-threshold streak, a DIFFERENT call (progress) that breaks it, then a fresh
        // streak of exactly 3 at the tail. Statelessly the walk breaks at the interruption, so the
        // trailing streak is 3 → the crossing fires again.
        const messages = [
          new HumanMessage('go'),
          ...identicalRounds(5),
          ...round('d0', 'write_file', { path: 'b.txt' }),
          ...round('e0'),
          ...round('e1'),
          ...round('e2'),
        ];
        expect(runHook(mw, messages)).toBeUndefined();
        expect(notify).toHaveBeenCalledTimes(1);
      });

      it('resets the streak when the signature CHANGES before threshold (a different call = progress)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        // Two read_file, then a different call at the tail: the trailing streak is only 1.
        const messages = [
          new HumanMessage('go'),
          ...round('a', 'read_file', { path: 'a.txt' }),
          ...round('b', 'read_file', { path: 'a.txt' }),
          ...round('c', 'read_file', { path: 'DIFFERENT.txt' }),
        ];
        expect(runHook(mw, messages)).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
      });

      it('a Human/System boundary resets the streak (fresh user turn)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        // Three identical calls in total, but a fresh human turn splits them, so the trailing
        // streak is 1 — the boundary is a hard reset even for the same signature.
        const messages = [
          new HumanMessage('go'),
          ...round('a'),
          ...round('b'),
          new HumanMessage('actually, do this'),
          ...round('c'),
        ];
        expect(runHook(mw, messages)).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
      });

      it('passes through below threshold (undefined; nothing surfaced)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        expect(runHook(mw, [new HumanMessage('go'), ...identicalRounds(2)])).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
      });

      it('catches a no-progress SUCCESS loop (not only errors — the GS2-36 gap)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        // Every tool result is status:'success' yet the same call repeats — GS2-36's error budget
        // would never fire here; EXT-36 surfaces the loop (still with zero model-input mutation).
        const res = runHook(mw, [
          new HumanMessage('go'),
          ...identicalRounds(3, 'read_file', { path: 'a.txt' }, okTool),
        ]);
        expect(res).toBeUndefined();
        expect(notify).toHaveBeenCalledTimes(1);
      });

      it('identical NO-ARG calls collide by design (empty args are the loop signal)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ threshold: 3 }, notify);
        const res = runHook(mw, [
          new HumanMessage('go'),
          ...identicalRounds(3, 'gth_checklist', {}),
        ]);
        expect(res).toBeUndefined();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0][0]).toContain('gth_checklist');
      });

      it('WARN NEVER halts and NEVER mutates state.messages — it only surfaces (advisor guard)', () => {
        const notify = vi.fn();
        // Default construction is warn-on / halt-off.
        const mw = createToolLoopGuardMiddleware(undefined, notify);
        const res = runHook(mw, [new HumanMessage('go'), ...identicalRounds(3)]);
        // No jumpTo AND no injected message — the return is undefined; the signal went to the user.
        expect(res).toBeUndefined();
        expect(notify).toHaveBeenCalledTimes(1);
      });

      it('HALT (opt-in): trips jumpTo:end at threshold with a terminal AIMessage (no notice surfaced)', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ halt: true, threshold: 3 }, notify);
        const res = runHook(mw, [new HumanMessage('go'), ...identicalRounds(3)]);
        expect(res?.jumpTo).toBe('end');
        expect(AIMessage.isInstance(res.messages[0])).toBe(true);
        expect(String(res.messages[0].content)).toContain('Stopped after');
        expect(String(res.messages[0].content)).toContain('read_file');
        // HALT takes precedence over WARN — the terminal is the whole signal, nothing surfaced.
        expect(notify).not.toHaveBeenCalled();
      });

      it('HALT is opt-in only: the same input under the default (halt off) never jumps', () => {
        const mw = createToolLoopGuardMiddleware({ threshold: 3 });
        expect(
          runHook(mw, [new HumanMessage('go'), ...identicalRounds(3)])?.jumpTo
        ).toBeUndefined();
      });

      it('the default threshold is DEFAULT_TOOL_LOOP_THRESHOLD', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware(undefined, notify);
        runHook(mw, [new HumanMessage('go'), ...identicalRounds(DEFAULT_TOOL_LOOP_THRESHOLD)]);
        expect(notify).toHaveBeenCalledTimes(1);
        notify.mockClear();
        runHook(mw, [new HumanMessage('go'), ...identicalRounds(DEFAULT_TOOL_LOOP_THRESHOLD - 1)]);
        expect(notify).not.toHaveBeenCalled();
      });

      it('disabled (both modes off) is a no-op even over threshold', () => {
        const notify = vi.fn();
        const mw = createToolLoopGuardMiddleware({ warn: false, halt: false }, notify);
        expect(runHook(mw, [new HumanMessage('go'), ...identicalRounds(5)])).toBeUndefined();
        expect(notify).not.toHaveBeenCalled();
      });

      describe('resolveToolLoopGuardOptions (config union → options; warn-ON default)', () => {
        it('false → both modes off (a no-op guard)', () => {
          expect(resolveToolLoopGuardOptions(false)).toEqual({ warn: false, halt: false });
        });
        it('true / undefined / null → warn-on defaults (empty options)', () => {
          expect(resolveToolLoopGuardOptions(true)).toEqual({});
          expect(resolveToolLoopGuardOptions(undefined)).toEqual({});
          expect(resolveToolLoopGuardOptions(null)).toEqual({});
        });
        it('object → passes each field through', () => {
          expect(resolveToolLoopGuardOptions({ warn: false, halt: true, threshold: 7 })).toEqual({
            warn: false,
            halt: true,
            threshold: 7,
          });
        });
        it('config false, resolved + constructed, is a no-op even over threshold', () => {
          const mw = createToolLoopGuardMiddleware(resolveToolLoopGuardOptions(false));
          expect(runHook(mw, [new HumanMessage('go'), ...identicalRounds(5)])).toBeUndefined();
        });
      });
    });

    // An MCP tool that returns an `isError` result is surfaced by @langchain/mcp-adapters as a THROWN
    // ToolException; because gth installs wrapToolCall middleware, langchain's ToolNode would treat
    // that rethrow as a fatal "middleware error" and abort the turn. This middleware must instead
    // convert it into a status:'error' ToolMessage so the model can self-correct (MCP spec: clients
    // SHOULD relay tool-execution errors), while a user-cancellation (abort) still propagates.
    describe('GthMcpToolErrorSoftening (MCP isError → model, not abort)', () => {
      const getSoftening = () => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;
          wrapToolCall?: (
            _request: unknown,
            _handler: (_r: unknown) => Promise<unknown>
          ) => Promise<ToolMessage>;
        }[];
        return middleware.find((m) => m.name === 'GthMcpToolErrorSoftening');
      };
      // A ToolException as thrown by @langchain/mcp-adapters: an Error whose name is 'ToolException'.
      const toolException = (message: string) =>
        Object.assign(new Error(message), { name: 'ToolException' });

      it('is installed right after the shell softener (outboard of user middleware)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[];
        expect(middleware[0]?.name).toBe('GthLeanShellExitSoftening');
        expect(middleware[1]?.name).toBe('GthMcpToolErrorSoftening');
      });

      it('converts a thrown ToolException into an error ToolMessage, message preserved', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        expect(softening).toBeDefined();
        const message =
          "MCP tool 'contract_search' on server 'unimarket' returned an error: " +
          '{"code":"MODULE_NOT_ENABLED","message":"The CONTRACT module is not enabled."}';
        const handler = vi.fn().mockRejectedValue(toolException(message));

        const result = await softening!.wrapToolCall!(
          {
            toolCall: { id: 'tc-mcp', name: 'mcp__unimarket_contract_search', args: {} },
            runtime: { signal: undefined },
          },
          handler
        );
        // The adapter's message (which carries the server's error body) reaches the model verbatim...
        expect(String(result.content)).toBe(message);
        expect(result.tool_call_id).toBe('tc-mcp');
        // ...as a status:'error' observation (→ isError → ✗), NOT a turn-aborting throw.
        expect(result.status).toBe('error');
        // BATCH-23 — named, so `gth eval`'s must_error can see the denial at all.
        expect(result.name).toBe('mcp__unimarket_contract_search');
      });

      it('rethrows a ToolException when the run was aborted (user cancellation is never swallowed)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        // The adapter wraps a call-time AbortError into a ToolException; when the run's signal is
        // aborted we must rethrow so the graph cancels rather than reporting a benign tool result.
        const err = toolException('Error calling tool contract_search: AbortError');
        const handler = vi.fn().mockRejectedValue(err);

        await expect(
          softening!.wrapToolCall!(
            {
              toolCall: { id: 'tc-abort', name: 'mcp__unimarket_contract_search', args: {} },
              runtime: { signal: { aborted: true } },
            },
            handler
          )
        ).rejects.toBe(err);
      });

      it('rethrows a non-ToolException error untouched', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        const err = new Error('boom');
        const handler = vi.fn().mockRejectedValue(err);

        await expect(
          softening!.wrapToolCall!(
            {
              toolCall: { id: 'tc-other', name: 'mcp__unimarket_contract_search', args: {} },
              runtime: {},
            },
            handler
          )
        ).rejects.toBe(err);
      });

      it('passes a successful tool result straight through', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);

        const softening = getSoftening();
        const ok = new ToolMessage({ content: 'done', tool_call_id: 'tc-ok', status: 'success' });
        const handler = vi.fn().mockResolvedValue(ok);

        const result = await softening!.wrapToolCall!(
          { toolCall: { id: 'tc-ok', name: 'mcp__unimarket_ping', args: {} }, runtime: {} },
          handler
        );
        expect(result).toBe(ok);
      });
    });

    // BATCH-23 (#425) — the ACCEPTANCE bar: a softened error result must arrive in the run's tool
    // trace, which is what `gth eval`'s must_error / tool_result_json_path grade. The two halves
    // are separately tested above and in runStats.spec.ts; joined here because the defect lived in
    // the SEAM between them — a ToolMessage with no name is dropped whole by the harvester, so an
    // authorization suite saw an empty trace for exactly the denial it was written to assert.
    // Both middlewares are driven as the agent installed them (no local re-creation), and the
    // trace is harvested with the production accumulator the agent feeds during a run.
    describe('softened error results reach the run tool trace (BATCH-23)', () => {
      const getSoftening = (name: string) => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;
          wrapToolCall?: (
            _request: unknown,
            _handler: (_r: unknown) => Promise<unknown>
          ) => Promise<ToolMessage>;
        }[];
        return middleware.find((m) => m.name === name);
      };

      const initAgent = async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('exec', mockConfig);
        return agent;
      };

      /** Harvest a run's stats from the messages a turn produced, exactly as the agent does. */
      const traceOf = (...messages: unknown[]) => {
        const acc = createRunStatsAccumulator();
        for (const message of messages) accumulateMessage(acc, message);
        return finalizeRunStats(acc);
      };

      it('captures a denied MCP call with its name and isError (the #425 case)', async () => {
        await initAgent();
        const softening = getSoftening('GthMcpToolErrorSoftening');
        expect(softening).toBeDefined();

        const message =
          "MCP tool 'contract_search' on server 'unimarket' returned an error: " +
          '{"code":"MODULE_NOT_ENABLED"}';
        const call = new AIMessage({
          content: '',
          tool_calls: [
            { id: 'tc-mcp', name: 'mcp__unimarket_contract_search', args: { q: 'contracts' } },
          ],
        });
        const softened = await softening!.wrapToolCall!(
          {
            toolCall: { id: 'tc-mcp', name: 'mcp__unimarket_contract_search', args: {} },
            runtime: { signal: undefined },
          },
          vi.fn().mockRejectedValue(Object.assign(new Error(message), { name: 'ToolException' }))
        );

        const stats = traceOf(call, softened);
        expect(stats.toolResults).toEqual([
          { name: 'mcp__unimarket_contract_search', isError: true, content: message },
        ]);
        // The name set is unchanged by this (it already saw the REQUESTED call) — the record is
        // what was missing, so assert the trace gained one without disturbing the other half.
        expect(stats.tools).toEqual(['mcp__unimarket_contract_search']);
      });

      it('captures a failed shell/dev command with its name and isError', async () => {
        const { ShellCommandFailedError } =
          await import('#src/core/shell/ShellCommandFailedError.js');
        await initAgent();
        const softening = getSoftening('GthLeanShellExitSoftening');
        expect(softening).toBeDefined();

        const body = "Executing 'npm test'...\n\nCommand 'npm test' exited with code 1";
        const call = new AIMessage({
          content: '',
          tool_calls: [{ id: 'tc-shell', name: 'run_tests', args: { command: 'npm test' } }],
        });
        const softened = await softening!.wrapToolCall!(
          { toolCall: { id: 'tc-shell', name: 'run_tests', args: {} } },
          vi.fn().mockRejectedValue(
            new ShellCommandFailedError({
              output: body,
              exitCode: 1,
              command: 'npm test',
              toolName: 'run_tests',
            })
          )
        );

        const stats = traceOf(call, softened);
        expect(stats.toolResults).toEqual([{ name: 'run_tests', isError: true, content: body }]);
        expect(stats.tools).toEqual(['run_tests']);
      });
    });

    // The lean agent must install the `/debug` capture middleware, so the TUI's System-prompt /
    // Tools / Chat-history panels populate. Regression guard: capture was once installed only by
    // the removed deep backend, and the panels stayed empty on lean.
    describe('GthMiddlewareDebugCapture (TUI /debug sink)', () => {
      const getDebugMw = () => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;

          wrapModelCall?: (_request: any, _handler: any) => Promise<unknown>;
        }[];
        return middleware.find((m) => m.name === 'GthMiddlewareDebugCapture');
      };

      it('is installed in the lean middleware array', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());
        expect(getDebugMw()).toBeDefined();
      });

      it('is a transparent pass-through when no sink is attached', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const response = { content: 'yo' };
        const handler = vi.fn().mockResolvedValue(response);
        const result = await getDebugMw()!.wrapModelCall!(
          { messages: [{ content: 'hi' }] },
          handler
        );

        expect(handler).toHaveBeenCalledTimes(1);
        expect(result).toBe(response);
      });

      it('reports request history and the resolved response to the sink', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const onRequest = vi.fn();
        const onResponse = vi.fn();
        agent.debugCapture = { onRequest, onResponse };

        const messages = [{ content: 'system' }, { content: 'user turn' }];
        const response = { content: 'assistant reply' };
        const handler = vi.fn().mockResolvedValue(response);

        const result = await getDebugMw()!.wrapModelCall!({ messages }, handler);

        // The minimal request carries no tools/system/params, so extras is undefined.
        expect(onRequest).toHaveBeenCalledWith(messages, undefined);
        expect(onResponse).toHaveBeenCalledWith(response);
        expect(onRequest).toHaveBeenCalledBefore(onResponse);
        expect(result).toBe(response);
      });

      it('never breaks the run when a sink callback throws', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        agent.debugCapture = {
          onRequest: () => {
            throw new Error('sink boom');
          },
          onResponse: () => {
            throw new Error('sink boom 2');
          },
        };

        const response = { content: 'ok' };
        const handler = vi.fn().mockResolvedValue(response);
        await expect(getDebugMw()!.wrapModelCall!({ messages: [] }, handler)).resolves.toBe(
          response
        );
        expect(handler).toHaveBeenCalledTimes(1);
      });

      // GS2-56 — the ALWAYS-ON last-model-request snapshot. This is the crux of the node: the
      // snapshot must populate on EVERY model call regardless of whether a TUI `/debug` sink is
      // attached, because `/debug-dump` is run after something breaks (often with `/debug` never
      // opened, or on a non-TUI surface). Mutation check: move the `setLastModelRequest` stash to
      // AFTER `if (!capture) return handler(request)` in GthLangChainAgent's wrapModelCall and this
      // test goes red (with no sink the early-return skips the stash → lastModelRequest undefined).
      it('populates agent.lastModelRequest after ONE model call with NO debug sink attached (GS2-56)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        // Deliberately NO agent.debugCapture — the snapshot must not depend on it.
        expect(agent.debugCapture).toBeUndefined();
        expect(agent.lastModelRequest).toBeUndefined();

        const messages = [{ content: 'system' }, { content: 'user turn' }];
        // A request rich enough that extractDebugRequestExtras returns real extras (system prompt,
        // a tool WITH schema, model params) — so the snapshot proves the full model input, not just
        // the messages.
        const request = {
          messages,
          systemPrompt: 'You are a helpful test agent.',
          tools: [{ name: 'lookup', description: 'look something up', schema: { type: 'object' } }],
          model: { model: 'test-model-x', temperature: 0 },
        };
        const handler = vi.fn().mockResolvedValue({ content: 'reply' });

        const result = await getDebugMw()!.wrapModelCall!(request, handler);

        // The middleware is a transparent pass-through (still returns the handler's response).
        expect(result).toEqual({ content: 'reply' });
        expect(handler).toHaveBeenCalledTimes(1);

        // The snapshot is populated purely from the request, with NO sink involved.
        expect(agent.lastModelRequest).toBeDefined();
        // As-sent messages are the SAME array the model received (post-summarization/middleware).
        expect(agent.lastModelRequest!.messages).toBe(messages);
        // Extras carry the full picture: system prompt + a tool with its schema + model params.
        expect(agent.lastModelRequest!.extras).toBeDefined();
        expect(agent.lastModelRequest!.extras!.systemPrompt).toBe('You are a helpful test agent.');
        expect(agent.lastModelRequest!.extras!.tools).toEqual([
          { name: 'lookup', description: 'look something up', schema: { type: 'object' } },
        ]);
        expect(agent.lastModelRequest!.extras!.modelParams).toMatchObject({
          model: 'test-model-x',
          temperature: 0,
        });
      });

      it('overwrites lastModelRequest with only the MOST RECENT call (O(1), no accumulation) (GS2-56)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const first = [{ content: 'first turn' }];
        const second = [{ content: 'second turn' }];
        const handler = vi.fn().mockResolvedValue({ content: 'ok' });

        await getDebugMw()!.wrapModelCall!({ messages: first }, handler);
        await getDebugMw()!.wrapModelCall!({ messages: second }, handler);

        // Only the latest call is retained — a single overwritten reference, not an accumulation.
        expect(agent.lastModelRequest!.messages).toBe(second);
      });
    });

    /**
     * [[TUI-C109]] — **the level `Requested tools:` is announced at, and why anything pins it.**
     *
     * `consoleLevel: "display"` is asked to print a finished tool call's status row and to drop
     * the two lines that announce the same call before it happens. Keeping the row is one map
     * entry in `plainToolIndication.ts`; dropping this line is not a change at all — it is this
     * call site staying at INFO, one rung below DISPLAY, where `shouldDisplayLevel`
     * (`level >= current`) filters it out. Nothing else in the suite would notice it being raised,
     * so half of what was asked for would come back undone and silent.
     *
     * The behavioural other half — that an INFO line really is silent at `display`, through the
     * real console gate rather than by arithmetic — is asserted in
     * `plainToolIndicationOutcomeLevel.spec.ts`, which mocks only `systemUtils` and can therefore
     * reach the gate this file's mocked `consoleUtils` stands in for.
     */
    describe('GthMiddlewareToolCallStatusUpdate (TUI-C109 announcement level)', () => {
      const getStatusMw = () => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;

          afterModel?: (_state: any) => any;
        }[];
        return middleware.find((m) => m.name === 'GthMiddlewareToolCallStatusUpdate');
      };

      it('announces `Requested tools:` at INFO, below display, so a quieted run does not see it', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        await agent.init('code', mockConfig, new MemorySaver());

        const status = getStatusMw();
        expect(status).toBeDefined();
        // Drop the init preamble so the count below is about this round alone.
        statusUpdateCallback.mockClear();

        status!.afterModel!({
          messages: [
            new HumanMessage('read it'),
            new AIMessage({
              content: '',
              tool_calls: [
                { id: 'c1', name: 'read_file', args: { path: 'README.md' }, type: 'tool_call' },
              ],
            }),
          ],
        });

        const announcements = statusUpdateCallback.mock.calls.filter(([, message]) =>
          String(message).includes('Requested tools:')
        );
        expect(announcements).toHaveLength(1);
        const [level] = announcements[0];
        expect(level).toBe(StatusLevel.INFO);
        // The RELATION, not just the constant, is what the requirement is made of: any raise to
        // DISPLAY or above puts this line back on screen in the very run that asked it to go.
        expect(level).toBeLessThan(StatusLevel.DISPLAY);
      });
    });

    // EXT-35 — the lean agent installs an afterModel middleware that promotes a text-emitted tool
    // call (a small/local model serialising a call as assistant TEXT) into a native tool_call, so
    // the ReAct router sees tool_calls on the last message and CONTINUES the loop instead of ending
    // ("no tool calls = done"). The graph is mocked here, so we exercise the middleware directly (as
    // the softener tests do) and lean on the verified langchain routing contract (route-to-tools on
    // the last AIMessage having tool_calls) + the id-preserving reducer to conclude the loop runs on.
    describe('GthMiddlewareToolCallRepair (EXT-35 promote text-emitted tool call)', () => {
      const getRepairMw = () => {
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as {
          name: string;

          afterModel?: (_state: any) => any;
        }[];
        return middleware.find((m) => m.name === 'GthMiddlewareToolCallRepair');
      };

      async function initWithTool(config: Partial<GthConfig> = {}) {
        const agent = new GthLangChainAgent(statusUpdateCallback, {
          resolveTools: vi.fn().mockResolvedValue([]),
          resolveMiddleware: async (m) => m ?? [],
        });
        // get_weather is the only bound tool, so it is the repair allow-list.
        await agent.init(
          'code',
          {
            ...mockConfig,
            ...config,
            tools: [{ name: 'get_weather', invoke: vi.fn(), description: 'x' }],
          } as GthConfig,
          new MemorySaver()
        );
        return agent;
      }

      it('is installed AFTER the status middleware (so a promoted call is also reported)', async () => {
        await initWithTool();
        const middleware = createAgentMock.mock.calls.at(-1)?.[0].middleware as { name: string }[];
        const statusIdx = middleware.findIndex(
          (m) => m.name === 'GthMiddlewareToolCallStatusUpdate'
        );
        const repairIdx = middleware.findIndex((m) => m.name === 'GthMiddlewareToolCallRepair');
        expect(statusIdx).toBeGreaterThan(-1);
        expect(repairIdx).toBeGreaterThan(statusIdx);
      });

      it('promotes a text-emitted call and REPLACES the message (same id, length unchanged) so the loop continues', async () => {
        await initWithTool();
        const repair = getRepairMw();
        expect(repair).toBeDefined();

        const textMsg = new AIMessage({ id: 'lc1', content: '[tool:get_weather]{"city":"Paris"}' });
        const result = repair!.afterModel!({ messages: [new HumanMessage('hi'), textMsg] });

        // A messages update carrying the promoted native tool_call is returned...
        expect(result.messages).toHaveLength(1);
        const promoted = result.messages[0];
        // ...with the SAME id as the model's text message. This is the discriminating assertion:
        // LangGraph's message reducer merges by id, so a same-id message REPLACES the original
        // (routing to tools → loop continues) rather than APPENDING a duplicate/dangling message.
        expect(promoted.id).toBe('lc1');
        expect(promoted.tool_calls).toHaveLength(1);
        expect(promoted.tool_calls[0]).toMatchObject({
          name: 'get_weather',
          args: { city: 'Paris' },
        });
      });

      it('records the promoted call in the run stats, with its arguments', async () => {
        const agent = await initWithTool();
        const repair = getRepairMw();

        const textMsg = new AIMessage({ id: 'lc1', content: '[tool:get_weather]{"city":"Paris"}' });
        const promoted = repair!.afterModel!({ messages: [textMsg] }).messages[0];

        expect(agent.getRunStats().toolCalls).toEqual([
          { name: 'get_weather', id: promoted.tool_calls[0].id, args: '{"city":"Paris"}' },
        ]);
      });

      it('records the promoted call once when the run stats later fold the same message', async () => {
        // The non-streamed path: the repair records the call, then the agent's own run-stats fold
        // sees the promoted message as a whole message. Only the call-id dedupe keeps it to one.
        const agent = await initWithTool();
        const repair = getRepairMw();

        const textMsg = new AIMessage({ id: 'lc1', content: '[tool:get_weather]{"city":"Paris"}' });
        const promoted = repair!.afterModel!({ messages: [textMsg] }).messages[0];
        (agent as unknown as { recordRunStats(message: unknown): void }).recordRunStats(promoted);

        expect(agent.getRunStats().toolCalls).toEqual([
          { name: 'get_weather', id: promoted.tool_calls[0].id, args: '{"city":"Paris"}' },
        ]);
      });

      it('caps the promoted call’s arguments at the configured toolResultCaptureMaxBytes', async () => {
        const agent = await initWithTool({ toolResultCaptureMaxBytes: 8 });
        const repair = getRepairMw();

        const textMsg = new AIMessage({ id: 'lc1', content: '[tool:get_weather]{"city":"Paris"}' });
        repair!.afterModel!({ messages: [textMsg] });

        expect(agent.getRunStats().toolCalls).toMatchObject([
          { args: '{"city":', argsTruncated: true },
        ]);
      });

      it('leaves a native-tool_calls message untouched (returns state unchanged — happy path)', async () => {
        await initWithTool();
        const repair = getRepairMw();
        const nativeMsg = new AIMessage({
          content: '',
          tool_calls: [{ id: 't', name: 'get_weather', args: {}, type: 'tool_call' }],
        });
        const state = { messages: [nativeMsg] };
        expect(repair!.afterModel!(state)).toBe(state);
      });

      it('leaves ordinary prose untouched (returns state unchanged)', async () => {
        await initWithTool();
        const repair = getRepairMw();
        const state = { messages: [new AIMessage({ id: 'lc2', content: 'Looks sunny today.' })] };
        expect(repair!.afterModel!(state)).toBe(state);
      });

      it('does not promote a call naming an UNBOUND tool (allow-list = bound tools)', async () => {
        await initWithTool();
        const repair = getRepairMw();
        const state = {
          messages: [new AIMessage({ id: 'lc3', content: '[tool:rm_rf]{"path":"/"}' })],
        };
        expect(repair!.afterModel!(state)).toBe(state);
      });
    });

    // GS2-21: the lean agent must give the model a system prompt, composed exactly like the deep
    // agent (backstory + guidelines + mode prompt + system prompt) and handed to createAgent
    // as its `systemPrompt` (a static per-turn system message, NOT a mid-conversation SystemMessage
    // Anthropic would reject). Before the fix it passed NONE, so the robot (agent.backend: lean)
    // behaved as if it never received its guidelines.
    describe('system prompt composition (GS2-21)', () => {
      it('passes a systemPrompt to createAgent that includes the configured guidelines', async () => {
        const sentinel = 'GS2-21-SENTINEL-PROJECT-GUIDELINES';
        // buildSystemMessages composes backstory + guidelines + mode + system; echo the config's
        // prompts.guidelines path through so we can prove it reaches the model's system prompt.
        buildSystemMessagesMock.mockImplementation((cfg: GthConfig, modePrompt?: string) => [
          { content: `${cfg.prompts?.guidelines}\n${modePrompt ?? ''}`.trim() },
        ]);

        const agent = new GthLangChainAgent(statusUpdateCallback);
        const config = { ...mockConfig, prompts: { guidelines: sentinel } } as GthConfig;
        await agent.init(undefined, config);

        // Default command → chat-mode prompt, fed to buildSystemMessages together with the config.
        expect(readModePromptMock).toHaveBeenCalledWith(undefined, expect.anything());
        expect(buildSystemMessagesMock).toHaveBeenCalledWith(
          expect.objectContaining({ prompts: { guidelines: sentinel } }),
          'chat-mode-prompt',
          undefined
        );
        const systemPrompt = createAgentMock.mock.calls.at(-1)?.[0].systemPrompt as
          string | undefined;
        expect(typeof systemPrompt).toBe('string');
        expect(systemPrompt).toContain(sentinel);
      });

      it('selects the code-mode prompt for the code command', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init('code', mockConfig, new MemorySaver());

        expect(readModePromptMock).toHaveBeenCalledWith('code', expect.anything());
        expect(readModePromptMock).not.toHaveBeenCalledWith('chat', expect.anything());
        expect(buildSystemMessagesMock).toHaveBeenCalledWith(
          expect.anything(),
          'code-mode-prompt',
          undefined
        );
        // GS2-27: code mode now composes the SHARED code-mode notes on top of the base prompt (the
        // cwd/path-model note + OS/shell-dialect note the deep backend has always carried), so the
        // systemPrompt starts with the base and is no longer bare.
        const systemPrompt = createAgentMock.mock.calls.at(-1)?.[0].systemPrompt as string;
        expect(systemPrompt.startsWith('SYSTEM PROMPT')).toBe(true);
      });

      it('selects the exec-mode prompt for the exec command', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init('exec', mockConfig);

        expect(readModePromptMock).toHaveBeenCalledWith('exec', expect.anything());
        expect(buildSystemMessagesMock).toHaveBeenCalledWith(
          expect.anything(),
          'exec-mode-prompt',
          undefined
        );
      });

      // GS2-27: the OS + shell-dialect note (EXT-26) and the real-cwd / path-model note (EXT-13)
      // were composed ONLY in the deep backend, so a lean code session (e.g. on Windows) got NO
      // shell-dialect guidance and NO cwd value even though lean ALSO exposes run_shell_command and
      // runs on the real fs. Both are now composed in the shared code-mode path so the lean model
      // receives them too. (The virtual-fs-namespace note went with that backend.)
      it('composes the OS/shell-dialect note and the real-cwd note into the lean code prompt', async () => {
        systemUtilsMock.getCurrentWorkDir.mockReturnValue('/proj/work');

        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init('code', mockConfig, new MemorySaver());

        const systemPrompt = createAgentMock.mock.calls.at(-1)?.[0].systemPrompt as string;
        // OS/shell-dialect note (EXT-26): host OS + shell + the file-write steer.
        expect(systemPrompt).toContain('Host operating system:');
        expect(systemPrompt).toContain('run_shell_command');
        expect(systemPrompt).toContain('Prefer the built-in write_file / edit_file tools');
        // Real-cwd note (EXT-13): the dynamic cwd value, previously never provided to the lean model.
        expect(systemPrompt).toContain('Working directory: /proj/work');
        expect(systemPrompt).toContain('real absolute filesystem paths');
      });

      it('does NOT compose the code-mode notes for non-code commands (chat keeps the bare prompt)', async () => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init('chat', mockConfig);

        // Chat mode has no run_shell_command / real-fs cwd concern, so the shared code notes are
        // absent and the composed prompt is exactly what buildSystemMessages returned.
        // EXT-195: this fixture's `filesystem: 'none'` is what keeps the cwd note off. A chat
        // session with a real-path filesystem tool is a different case, asserted below.
        expect(createAgentMock.mock.calls.at(-1)?.[0].systemPrompt).toBe('SYSTEM PROMPT');
      });

      // EXT-195: the three notes follow the resolved toolset, not the command name. `code` used
      // to stand in for "the shell is registered"; CFG-18 made that false for exec and for
      // ask --write, and a filesystem other than 'none' is a real-path tool on its own. Each note
      // is asserted individually so one silently dropped fails on its own line.
      it('composes the cwd note only for chat with a read filesystem (EXT-195)', async () => {
        systemUtilsMock.getCurrentWorkDir.mockReturnValue('/proj/work');

        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init('chat', { ...mockConfig, filesystem: 'read' });

        const systemPrompt = createAgentMock.mock.calls.at(-1)?.[0].systemPrompt as string;
        expect(systemPrompt).toContain('Working directory: /proj/work');
        expect(systemPrompt).not.toContain('Host operating system:');
        expect(systemPrompt).not.toContain('Co-Authored-By:');
      });

      it('omits systemPrompt entirely when no prompt content is composed', async () => {
        // Empty composition (e.g. noDefaultPrompts with no on-disk overrides) → the agent must NOT
        // be handed an empty-string system message: createAgent is called without the key.
        buildSystemMessagesMock.mockReturnValue([]);

        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init(undefined, mockConfig);

        const params = createAgentMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect('systemPrompt' in params).toBe(false);
      });

      it('omits systemPrompt when the composed message content is non-string', async () => {
        // A SystemMessage with array (multi-block) content is not a plain string; guard against
        // passing a non-string through as the static prompt.
        buildSystemMessagesMock.mockReturnValue([{ content: [{ type: 'text', text: 'x' }] }]);

        const agent = new GthLangChainAgent(statusUpdateCallback);
        await agent.init(undefined, mockConfig);

        const params = createAgentMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect('systemPrompt' in params).toBe(false);
      });
    });
  });

  describe('invoke', () => {
    it('should throw error if not initialized', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };

      await expect(agent.invoke([new HumanMessage('test')], runConfig)).rejects.toThrow(
        'Agent not initialized. Call init() first.'
      );
    });

    // CFG-33 — the non-streaming path renders the final message's content BLOCKS. Gemini's thought
    // summary is a `thought: true` text block sitting beside the answer block, and
    // renderAssistantContent maps every text block, so the model's thinking would be displayed and
    // written to the output file as part of the answer. It must never reach the renderer.
    async function invokeWithThoughtBlock(writeBinaryOutputsToFile: boolean): Promise<string> {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: [
              { thought: true, type: 'text', text: 'MY PRIVATE THINKING' },
              { type: 'text', text: 'The answer.' },
            ],
          }),
        ],
      });

      const fakeListChatModel = new FakeListChatModel({ responses: ['x'] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, {
        ...mockConfig,
        llm: fakeListChatModel,
        writeBinaryOutputsToFile,
      });

      return agent.invoke([new HumanMessage('test message')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'cfg33-invoke' },
      });
    }

    it('does not render a Gemini thought-summary block as part of the answer', async () => {
      const result = await invokeWithThoughtBlock(false);

      expect(binaryOutputUtilsMock.renderAssistantContent.mock.calls[0][0]).toEqual([
        { type: 'text', text: 'The answer.' },
      ]);
      expect(result).not.toContain('MY PRIVATE THINKING');
    });

    it('keeps the thought summary out of the binary-output rendering path too', async () => {
      const result = await invokeWithThoughtBlock(true);

      expect(binaryOutputUtilsMock.materializeBinaryOutputs.mock.calls[0][0]).toEqual([
        { type: 'text', text: 'The answer.' },
      ]);
      expect(result).not.toContain('MY PRIVATE THINKING');
    });

    it('should invoke agent in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Explicitly mock the agent response
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'test response',
          }),
        ],
      });

      const fakeListChatModel = new FakeListChatModel({
        responses: ['test response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      const result = await agent.invoke([new HumanMessage('test message')], runConfig);

      // Check for the display call, ignoring other info/warning messages
      const displayCalls = statusUpdateCallback.mock.calls.filter(
        (call) => call[0] === StatusLevel.DISPLAY
      );
      expect(displayCalls.length).toBeGreaterThan(0);
      expect(displayCalls[0]).toEqual([StatusLevel.DISPLAY, 'test response']);
      expect(result).toBe('test response');
    });

    it('should display tool usage in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Mock agent to return a message with tool calls
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'test response',
            tool_calls: [
              { name: 'read_file', args: {}, id: '1' },
              { name: 'write_file', args: {}, id: '2' },
            ],
          }),
        ],
      });

      const fakeListChatModel = new FakeListChatModel({
        responses: ['test response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      await agent.invoke([new HumanMessage('test message')], runConfig);

      // Verify that agent.invoke was called with the correct parameters.
      // [[EXT-184]] — the run config reaches the graph with an abort signal added, which is what
      // makes Esc during a non-streaming turn able to cancel it. Every field the caller set is
      // still asserted; the signal is asserted on top of them rather than in place of them.
      //
      // Deliberately a plain object rather than `expect.objectContaining`: this cell's job is to
      // pin the WHOLE shape of what reaches the graph, so an unexpected extra key is a failure
      // here. `objectContaining` would permit one, which would have made this assertion weaker
      // than the exact-equality form it replaced rather than stronger.
      expect(agentMock.invoke).toHaveBeenCalledWith(
        { messages: [expect.any(HumanMessage)] },
        { ...runConfig, signal: expect.any(AbortSignal) }
      );
    });

    it('should handle errors in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Mock agent to reject with an error
      agentMock.invoke.mockRejectedValue(new Error('Test error'));

      const fakeListChatModel = new FakeListChatModel({
        responses: [],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      await expect(agent.invoke([new HumanMessage('test message')], runConfig)).rejects.toThrow(
        'Test error'
      );
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.ERROR,
        expect.stringContaining('LLM invocation failed: Test error')
      );
      expect(ProgressIndicatorInstanceMock.stop).toHaveBeenCalled();
    });

    /**
     * [[EXT-92]] scope (b) — **on every surface that is not the Ink TUI, this line is the whole
     * report**, so the blob has to leave it here rather than at one renderer downstream.
     *
     * The cell above is the control and stays as it was: an ordinary `Error('Test error')` carries
     * no provider payload and no serialized tail, so it must keep the exact wording it always had.
     * This one rejects with the flattened shape the reporter of #433 actually received — the
     * upstream joins its structured metadata onto the message with a separator and keeps the object
     * on the error beside it — and asserts the emitted status line is the provider's own sentence
     * and remedy, with nothing serialized left in it.
     *
     * Asserted on the exact string handed to `statusUpdate`, which is what a readline or
     * single-shot surface prints verbatim. No renderer sits between the two, so an absence
     * assertion here means what it says — unlike the same assertion against an Ink frame, where a
     * wrapped line can make a needle go missing for a reason that has nothing to do with the
     * product.
     */
    it('renders a provider refusal as prose, with no serialized payload in the status line', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      const metadata = {
        raw: 'google/gemini-3.6-flash is temporarily rate-limited upstream. Please retry shortly.',
        provider_name: 'Google',
        provider_error_code: '429',
        limit_source: 'upstream_provider_shared_pool',
        remedy_hint: 'Retry shortly, or add your own provider key',
        previous_errors: [{ code: 429 }],
      };
      const providerError = new Error(
        `Provider returned error${PROVIDER_ERROR_METADATA_SEPARATOR}${JSON.stringify(metadata)}`
      ) as Error & { metadata?: unknown; statusCode?: number };
      providerError.metadata = metadata;
      providerError.statusCode = 429;
      agentMock.invoke.mockRejectedValue(providerError);

      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      await expect(
        agent.invoke([new HumanMessage('test message')], {
          recursionLimit: 1000,
          configurable: { thread_id: 'test-thread-id' },
        })
      ).rejects.toThrow(providerError);

      const errorCalls = (statusUpdateCallback as Mock).mock.calls.filter(
        ([level]) => level === StatusLevel.ERROR
      );
      expect(errorCalls).toHaveLength(1);
      const line = errorCalls[0][1] as string;

      expect(line).toContain(metadata.raw);
      expect(line).toContain(metadata.remedy_hint);
      expect(line).toContain('Google');
      // What the node filed: none of this may reach the user's line.
      expect(line).not.toContain(PROVIDER_ERROR_METADATA_SEPARATOR);
      expect(line).not.toContain('previous_errors');
      expect(line).not.toContain('limit_source');
      expect(line).not.toContain('"remedy_hint"');
      // The error itself is unchanged, so the archive and the debug log still hold the original.
      expect(providerError.message).toContain(PROVIDER_ERROR_METADATA_SEPARATOR);
    });

    it('should invoke agent in non-streaming mode only', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({
        responses: ['test response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
        streamOutput: true, // This should be ignored by invoke method
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      const result = await agent.invoke([new HumanMessage('test message')], runConfig);

      // Check for the display call, ignoring other info/warning messages
      const displayCalls = statusUpdateCallback.mock.calls.filter(
        (call) => call[0] === StatusLevel.DISPLAY
      );
      expect(displayCalls.length).toBeGreaterThan(0);
      expect(displayCalls[0]).toEqual([StatusLevel.DISPLAY, 'test response']);
      expect(result).toBe('test response');
    });

    it('should display tool usage in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Mock agent to return a message with a single tool call
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'response done',
            tool_calls: [{ name: 'read_file', args: {}, id: '1' }],
          }),
        ],
      });

      const fakeListChatModel = new FakeListChatModel({
        responses: ['response done'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
        streamOutput: false,
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      await agent.invoke([new HumanMessage('test message')], runConfig);

      // Verify that agent.invoke was called with the correct parameters.
      // [[EXT-184]] — the run config reaches the graph with an abort signal added, which is what
      // makes Esc during a non-streaming turn able to cancel it. Every field the caller set is
      // still asserted; the signal is asserted on top of them rather than in place of them.
      //
      // Deliberately a plain object rather than `expect.objectContaining`: this cell's job is to
      // pin the WHOLE shape of what reaches the graph, so an unexpected extra key is a failure
      // here. `objectContaining` would permit one, which would have made this assertion weaker
      // than the exact-equality form it replaced rather than stronger.
      expect(agentMock.invoke).toHaveBeenCalledWith(
        { messages: [expect.any(HumanMessage)] },
        { ...runConfig, signal: expect.any(AbortSignal) }
      );
    });

    it('should handle multiple tool calls in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Mock agent to return a message with multiple tool calls
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'chunk content bye',
            tool_calls: [
              { name: 'read_file', args: {}, id: '1' },
              { name: 'write_file', args: {}, id: '2' },
            ],
          }),
        ],
      });

      const fakeListChatModel = new FakeListChatModel({
        responses: ['chunk content bye'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const mockTools = [
        {
          name: 'read_file',
          description: 'Mock read file tool',
          invoke: vi.fn().mockResolvedValue('file content'),
        } as Partial<StructuredToolInterface>,
        {
          name: 'write_file',
          description: 'Mock write file tool',
          invoke: vi.fn().mockResolvedValue('write success'),
        } as Partial<StructuredToolInterface>,
      ];

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
        streamOutput: false,
        tools: mockTools,
      } as GthConfig;
      await agent.init(undefined, config, new MemorySaver());

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      await agent.invoke([new HumanMessage('test message')], runConfig);

      // Verify that agent.invoke was called with the correct parameters.
      // [[EXT-184]] — the run config reaches the graph with an abort signal added, which is what
      // makes Esc during a non-streaming turn able to cancel it. Every field the caller set is
      // still asserted; the signal is asserted on top of them rather than in place of them.
      //
      // Deliberately a plain object rather than `expect.objectContaining`: this cell's job is to
      // pin the WHOLE shape of what reaches the graph, so an unexpected extra key is a failure
      // here. `objectContaining` would permit one, which would have made this assertion weaker
      // than the exact-equality form it replaced rather than stronger.
      expect(agentMock.invoke).toHaveBeenCalledWith(
        { messages: [expect.any(HumanMessage)] },
        { ...runConfig, signal: expect.any(AbortSignal) }
      );
    });

    it('should handle ToolException errors in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const error = new Error('Tool failed');
      error.name = 'ToolException';

      const fakeListChatModel = new FakeListChatModel({
        responses: ['test response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
        streamOutput: false,
      };
      await agent.init(undefined, config);

      const reactAgent = agent['agent'];
      if (reactAgent) {
        reactAgent.invoke = vi.fn().mockRejectedValue(error);
      }

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      const result = await agent.invoke([new HumanMessage('test message')], runConfig);
      expect(result).toBe('Tool execution failed: Tool failed');
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.ERROR,
        'Tool execution failed: Tool failed'
      );
    });

    it('should pass run config to agent', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({
        responses: ['test response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      const config = {
        ...mockConfig,
        llm: fakeListChatModel,
      };
      await agent.init(undefined, config);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      const result = await agent.invoke([new HumanMessage('test message')], runConfig);

      // Check for the display call to verify result
      const displayCalls = statusUpdateCallback.mock.calls.filter(
        (call) => call[0] === StatusLevel.DISPLAY
      );
      if (displayCalls.length > 0) {
        expect(displayCalls[0]).toEqual([StatusLevel.DISPLAY, 'test response']);
      }
      expect(result).toBe('test response');
    });

    it('should materialize binary outputs in non-streaming mode', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: [{ type: 'inlineData', inlineData: { mimeType: 'image/png', data: 'abc' } }],
          }),
        ],
      });
      binaryOutputUtilsMock.materializeBinaryOutputs.mockReturnValue({
        renderedContent: '[Binary model output saved: image/png -> /tmp/gth_test_ASK.png]',
        successMessages: ['Wrote model output (image/png) to /tmp/gth_test_ASK.png'],
      });

      const fakeListChatModel = new FakeListChatModel({
        responses: ['binary response'],
      });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      await agent.init('ask', { ...mockConfig, llm: fakeListChatModel });

      const result = await agent.invoke([new HumanMessage('test message')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      });

      expect(binaryOutputUtilsMock.materializeBinaryOutputs).toHaveBeenCalledWith(
        [{ type: 'inlineData', inlineData: { mimeType: 'image/png', data: 'abc' } }],
        'ask'
      );
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.DISPLAY,
        '[Binary model output saved: image/png -> /tmp/gth_test_ASK.png]'
      );
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.SUCCESS,
        'Wrote model output (image/png) to /tmp/gth_test_ASK.png'
      );
      expect(result).toContain('/tmp/gth_test_ASK.png');
    });
  });

  // EXT-37 — content-policy refusal surfacing in the run loop (GthAbstractAgent). A *successful*
  // response whose stop/finish reason is a refusal is detected here (the only layer where a
  // message's response_metadata is visible), surfaced as a clear WARNING, and returned as the
  // terminal answer — a SINGLE model/graph invocation, in contrast with the empty-response path
  // which retries. The model is "mocked" by attaching response_metadata to the AIMessage /
  // AIMessageChunk the mocked createAgent graph returns.
  describe('EXT-37 content-policy refusal', () => {
    const runConfig: RunnableConfig = {
      recursionLimit: 1000,
      configurable: { thread_id: 'test-thread-id' },
    };

    const SHAPES: Array<{ label: string; meta: Record<string, unknown> }> = [
      { label: 'OpenAI finish_reason=content_filter', meta: { finish_reason: 'content_filter' } },
      { label: 'Anthropic stop_reason=refusal', meta: { stop_reason: 'refusal' } },
      { label: 'Bedrock guardrail_intervened', meta: { stopReason: 'guardrail_intervened' } },
    ];

    function warningCalls() {
      return statusUpdateCallback.mock.calls.filter((c) => c[0] === StatusLevel.WARNING);
    }

    it.each(SHAPES)(
      'non-streaming: surfaces the refusal terminally in ONE invoke ($label)',
      async ({ meta }) => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        agentMock.invoke.mockResolvedValue({
          messages: [new AIMessage({ content: '', response_metadata: meta })],
        });
        const fakeListChatModel = new FakeListChatModel({ responses: [''] });
        fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
        await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

        const result = await agent.invoke([new HumanMessage('do something disallowed')], runConfig);

        // Terminal-but-clear: exactly one graph/model call (no retry), and the refusal is surfaced.
        expect(agentMock.invoke).toHaveBeenCalledTimes(1);
        expect(result).toContain('declined');
        expect(warningCalls().some((c) => /declined/.test(String(c[1])))).toBe(true);
        // The (empty) refusal content is NOT rendered as a normal DISPLAY answer.
        const displays = statusUpdateCallback.mock.calls.filter(
          (c) => c[0] === StatusLevel.DISPLAY
        );
        expect(displays).toHaveLength(0);
      }
    );

    it.each(SHAPES)(
      'streaming: surfaces the refusal terminally in ONE stream, no invoke fallback ($label)',
      async ({ meta }) => {
        const agent = new GthLangChainAgent(statusUpdateCallback);
        async function* refusalStream() {
          yield [new AIMessageChunk({ content: '', response_metadata: meta }), {}];
        }
        agentMock.stream.mockResolvedValue(refusalStream());
        const fakeStreamingChatModel = new FakeStreamingChatModel({ chunks: [] });
        fakeStreamingChatModel.bindTools = vi.fn().mockReturnValue(fakeStreamingChatModel);
        await agent.init(undefined, {
          ...mockConfig,
          llm: fakeStreamingChatModel,
          streamOutput: true,
        });

        const stream = await agent.stream([new HumanMessage('disallowed')], runConfig);
        let out = '';
        for await (const chunk of stream) out += chunk;

        expect(agentMock.stream).toHaveBeenCalledTimes(1);
        // The drained text is the non-empty refusal message → the run loop never retries.
        expect(out).toContain('declined');
        expect(warningCalls().some((c) => /declined/.test(String(c[1])))).toBe(true);
      }
    );

    it('carries the model-provided explanation into the surfaced message', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'I cannot assist with building that.',
            response_metadata: { stop_reason: 'refusal' },
          }),
        ],
      });
      const fakeListChatModel = new FakeListChatModel({ responses: ['irrelevant'] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      const result = await agent.invoke([new HumanMessage('build a weapon')], runConfig);
      expect(result).toContain('I cannot assist with building that.');
    });

    it('leaves a normal (non-refusal) response byte-for-byte unchanged', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      agentMock.invoke.mockResolvedValue({
        messages: [
          new AIMessage({
            content: 'here is your answer',
            response_metadata: { stop_reason: 'end_turn' },
          }),
        ],
      });
      const fakeListChatModel = new FakeListChatModel({ responses: ['here is your answer'] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      const result = await agent.invoke([new HumanMessage('hi')], runConfig);
      expect(result).toBe('here is your answer');
      expect(statusUpdateCallback).not.toHaveBeenCalledWith(
        StatusLevel.WARNING,
        expect.stringContaining('declined')
      );
    });
  });

  // EXT-41 — completes EXT-37 refusal surfacing at the two boundaries its review flagged.
  //  I-1 (streaming aggregate fallback): the DEFAULT streaming path must detect a refusal off the
  //      FINAL AGGREGATE, not only a per-chunk metadata field — so a provider that surfaces the
  //      reason only on the assembled message (here simulated by SPLITTING the reason token across
  //      two chunks, which no single chunk's detectRefusal can match but their concat can) is still
  //      surfaced, not swallowed by the empty-response retry.
  //  I-2 (typed-event path): streamWithEvents/processEventStream surfaces the refusal as a `text`
  //      event (rendered by the Ink TUI viewModel and AG-UI SSE alike) instead of a silent empty turn.
  describe('EXT-41 refusal surfacing (aggregate fallback + typed-event path)', () => {
    const runConfig: RunnableConfig = {
      recursionLimit: 1000,
      configurable: { thread_id: 'ext41-thread' },
    };

    function warningCalls() {
      return statusUpdateCallback.mock.calls.filter((c) => c[0] === StatusLevel.WARNING);
    }

    async function initStreaming(agent: GthLangChainAgent) {
      const model = new FakeStreamingChatModel({ chunks: [] });
      model.bindTools = vi.fn().mockReturnValue(model);
      await agent.init(undefined, { ...mockConfig, llm: model, streamOutput: true });
    }

    function textEvents(events: AgentStreamEvent[]) {
      return events.filter(
        (e): e is Extract<AgentStreamEvent, { type: 'text' }> => e.type === 'text'
      );
    }

    // ---- I-1: streaming aggregate-level fallback (string path) ----

    it('streaming: detects a refusal off the AGGREGATE when the reason is split across chunks', async () => {
      // Neither chunk carries a complete refusal reason; only their concat spells 'content_filter',
      // so this passes ONLY because of the aggregate fallback (per-chunk detection cannot match).
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* splitStream() {
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'content_' } }),
          {},
        ];
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'filter' } }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(splitStream());
      await initStreaming(agent);

      const stream = await agent.stream([new HumanMessage('disallowed')], runConfig);
      let out = '';
      for await (const chunk of stream) out += chunk;

      // The aggregate-only refusal is surfaced (non-empty text bypasses the empty-response retry).
      expect(out).toContain('declined');
      expect(warningCalls().some((c) => /declined/.test(String(c[1])))).toBe(true);
    });

    it('streaming: does NOT surface a refusal when the aggregate reason is normal (no false positive)', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* normalStream() {
        yield [new AIMessageChunk({ content: 'here is ', response_metadata: {} }), {}];
        yield [
          new AIMessageChunk({
            content: 'your answer',
            response_metadata: { finish_reason: 'stop' },
          }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(normalStream());
      await initStreaming(agent);

      const stream = await agent.stream([new HumanMessage('hi')], runConfig);
      let out = '';
      for await (const chunk of stream) out += chunk;

      expect(out).toBe('here is your answer');
      expect(out).not.toContain('declined');
      expect(warningCalls().some((c) => /declined/.test(String(c[1])))).toBe(false);
    });

    it('streaming: reset keeps an aggregate refusal detectable after a prior tool round (reset is load-bearing)', async () => {
      // The per-round reset is load-bearing: without it the FINAL turn's split content_filter would
      // concat onto round 1's 'tool_calls' ('tool_calls'+'content_'+'filter') → a non-matching
      // reason → a MISSED refusal (false negative). With the reset the final-turn aggregate is a
      // clean 'content_filter'.
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* roundedSplitRefusal() {
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
          {},
        ];
        yield [new ToolMessage({ content: 'ok', tool_call_id: 'tc-1' }), {}];
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'content_' } }),
          {},
        ];
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'filter' } }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(roundedSplitRefusal());
      await initStreaming(agent);

      const stream = await agent.stream([new HumanMessage('go')], runConfig);
      let out = '';
      for await (const chunk of stream) out += chunk;

      expect(out).toContain('declined');
      expect(warningCalls().some((c) => /declined/.test(String(c[1])))).toBe(true);
    });

    // ---- I-2: typed-event path (streamWithEvents / processEventStream) ----

    async function collectEvents(agent: GthLangChainAgent) {
      const events: AgentStreamEvent[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], runConfig)) {
        events.push(ev);
      }
      return events;
    }

    it('typed-event: surfaces a refusal as a text event (per-chunk Bedrock content_filtered)', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* refusalStream() {
        yield [
          new AIMessageChunk({
            content: '',
            response_metadata: { stopReason: 'content_filtered' },
          }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(refusalStream());
      await initStreaming(agent);

      const texts = textEvents(await collectEvents(agent));
      expect(texts.some((e) => /declined/.test(e.delta))).toBe(true);
    });

    it('typed-event: surfaces a refusal off the AGGREGATE when the reason is split across chunks', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* splitStream() {
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'content_' } }),
          {},
        ];
        yield [
          new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'filter' } }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(splitStream());
      await initStreaming(agent);

      const texts = textEvents(await collectEvents(agent));
      expect(texts.some((e) => /declined/.test(e.delta))).toBe(true);
    });

    it('typed-event: a normal run emits NO refusal text event (no false positive)', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      async function* normalStream() {
        yield [
          new AIMessageChunk({ content: 'hello', response_metadata: { finish_reason: 'stop' } }),
          {},
        ];
      }
      agentMock.stream.mockResolvedValue(normalStream());
      await initStreaming(agent);

      const texts = textEvents(await collectEvents(agent));
      // The normal answer text is still emitted, but nothing 'declined'.
      expect(texts.map((e) => e.delta).join('')).toBe('hello');
      expect(texts.some((e) => /declined/.test(e.delta))).toBe(false);
    });
  });

  describe('stream', () => {
    it('should throw error if not initialized', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };

      await expect(agent.stream([new HumanMessage('test')], runConfig)).rejects.toThrow(
        'Agent not initialized. Call init() first.'
      );
    });

    it('should stream agent responses', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // Mock agent stream to return an async generator
      const mockStreamChunks = [
        [new AIMessageChunk({ content: 'chunk1' }), {}],
        [new AIMessageChunk({ content: 'chunk2' }), {}],
      ];

      async function* mockStreamGenerator() {
        for (const chunk of mockStreamChunks) {
          yield chunk;
        }
      }

      agentMock.stream.mockResolvedValue(mockStreamGenerator());

      const fakeStreamingChatModel = new FakeStreamingChatModel({
        chunks: [
          new AIMessageChunk({ content: 'chunk1' }),
          new AIMessageChunk({ content: 'chunk2' }),
        ],
      });
      fakeStreamingChatModel.bindTools = vi.fn().mockReturnValue(fakeStreamingChatModel);

      const streamConfig = {
        ...mockConfig,
        llm: fakeStreamingChatModel,
        streamOutput: true,
      };
      await agent.init(undefined, streamConfig);

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      };
      const stream = await agent.stream([new HumanMessage('test message')], runConfig);

      const chunks: any[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual(['chunk1', 'chunk2']);
    });

    // CFG-33 — the plain console surface has never rendered reasoning: every other provider's
    // arrives out-of-band in additional_kwargs, which this path does not read. Gemini's arrives
    // INSIDE content as a `thought: true` text block, so `.text` would have printed the model's
    // thinking as part of the answer here, and written it to the output file.
    it('does not stream a Gemini thought-summary block as answer text', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      async function* mockStreamGenerator() {
        yield [
          new AIMessageChunk({
            content: [{ thought: true, type: 'text', text: 'MY PRIVATE THINKING' }],
          }),
          {},
        ];
        yield [new AIMessageChunk({ content: 'The answer.' }), {}];
      }
      agentMock.stream.mockResolvedValue(mockStreamGenerator());

      const fakeStreamingChatModel = new FakeStreamingChatModel({ chunks: [] });
      fakeStreamingChatModel.bindTools = vi.fn().mockReturnValue(fakeStreamingChatModel);
      await agent.init(undefined, {
        ...mockConfig,
        llm: fakeStreamingChatModel,
        streamOutput: true,
      });

      const stream = await agent.stream([new HumanMessage('test message')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'cfg33-plain-stream' },
      });
      const chunks: unknown[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual(['The answer.']);
      const streamed = statusUpdateCallback.mock.calls
        .filter((call) => call[0] === StatusLevel.STREAM)
        .map((call) => call[1])
        .join('');
      expect(streamed).toBe('The answer.');
    });

    it('should unregister the Escape listener when stream creation fails', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      // E.g. an expired-auth error thrown while initiating the stream, before any chunk.
      agentMock.stream.mockRejectedValue(new Error('invalid_grant'));

      const fakeStreamingChatModel = new FakeStreamingChatModel({ chunks: [] });
      fakeStreamingChatModel.bindTools = vi.fn().mockReturnValue(fakeStreamingChatModel);

      await agent.init(undefined, {
        ...mockConfig,
        llm: fakeStreamingChatModel,
        streamOutput: true,
      });

      await expect(
        agent.stream([new HumanMessage('test message')], {
          recursionLimit: 1000,
          configurable: { thread_id: 'test-thread-id' },
        })
      ).rejects.toThrow('invalid_grant');

      // Otherwise the raw-mode keypress listener keeps stdin ref'd and the process hangs
      // after the error, with Esc/Ctrl+C only printing "Interrupting...".
      expect(systemUtilsMock.waitForEscape).toHaveBeenCalled();
      expect(systemUtilsMock.stopWaitingForEscape).toHaveBeenCalled();
    });

    it('should materialize binary outputs after streaming completes', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const mockStreamChunks = [
        [new AIMessageChunk({ content: 'hello' }), {}],
        [
          new AIMessageChunk({
            content: [{ type: 'inlineData', inlineData: { mimeType: 'image/png', data: 'abc' } }],
          }),
          {},
        ],
      ];

      async function* mockStreamGenerator() {
        for (const chunk of mockStreamChunks) {
          yield chunk;
        }
      }

      agentMock.stream.mockResolvedValue(mockStreamGenerator());
      binaryOutputUtilsMock.extractInlineBinaryBlocks.mockReturnValue([
        { index: 0, mimeType: 'image/png', data: 'abc' },
      ]);
      binaryOutputUtilsMock.materializeBinaryOutputs.mockReturnValue({
        renderedContent: '[Binary model output saved: image/png -> /tmp/gth_test_ASK.png]',
        successMessages: ['Wrote model output (image/png) to /tmp/gth_test_ASK.png'],
      });

      const fakeStreamingChatModel = new FakeStreamingChatModel({
        chunks: [
          new AIMessageChunk({ content: 'hello' }),
          new AIMessageChunk({
            content: [{ type: 'inlineData', inlineData: { mimeType: 'image/png', data: 'abc' } }],
          }),
        ],
      });
      fakeStreamingChatModel.bindTools = vi.fn().mockReturnValue(fakeStreamingChatModel);

      await agent.init('ask', { ...mockConfig, llm: fakeStreamingChatModel, streamOutput: true });

      const stream = await agent.stream([new HumanMessage('test message')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'test-thread-id' },
      });

      const chunks: string[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual(['hello']);
      expect(binaryOutputUtilsMock.materializeBinaryOutputs).toHaveBeenCalledWith(
        [{ type: 'inlineData', inlineData: { mimeType: 'image/png', data: 'abc' } }],
        'ask'
      );
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.SUCCESS,
        'Wrote model output (image/png) to /tmp/gth_test_ASK.png'
      );
    });
  });

  describe('streamWithEvents', () => {
    it('should extract and materialize binary model outputs from stream chunks', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      binaryOutputUtilsMock.extractInlineBinaryBlocks.mockReturnValue([
        { index: 0, mimeType: 'image/jpeg', data: 'B64DATA' },
      ]);
      binaryOutputUtilsMock.materializeBinaryOutputs.mockReturnValue({
        renderedContent: '[Binary model output saved: image/jpeg -> /tmp/gth_123.jpg]',
        successMessages: ['Wrote model output (image/jpeg) to /tmp/gth_123.jpg'],
      });

      const aiChunk = new AIMessageChunk({
        content: [{ type: 'inlineData', inlineData: { mimeType: 'image/jpeg', data: 'B64DATA' } }],
      });

      async function* chunkStream() {
        yield [aiChunk, {}];
      }
      agentMock.stream.mockReturnValue(chunkStream());

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 't-binary' },
      };

      const events: any[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('draw')], runConfig)) {
        events.push(ev);
      }

      expect(binaryOutputUtilsMock.extractInlineBinaryBlocks).toHaveBeenCalledWith(aiChunk.content);
      expect(binaryOutputUtilsMock.materializeBinaryOutputs).toHaveBeenCalledWith(
        [{ type: 'inlineData', inlineData: { mimeType: 'image/jpeg', data: 'B64DATA' } }],
        undefined
      );
      expect(events).toContainEqual({
        type: 'text',
        delta: '\n[Binary model output saved: image/jpeg -> /tmp/gth_123.jpg]\n',
      });
    });

    it('should swallow GraphInterrupt and end the iterator', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // Underlying stream throws GraphInterrupt — simulates a tool calling interrupt()
      agentMock.stream.mockRejectedValue(new GraphInterrupt([{ value: 'paused' }]));

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 't1' },
      };
      const events: unknown[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], runConfig)) {
        events.push(ev);
      }

      // No events yielded — generator returned cleanly without throwing
      expect(events).toEqual([]);
    });

    it('should rethrow non-GraphInterrupt errors', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      agentMock.stream.mockRejectedValue(new Error('boom'));

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 't2' },
      };

      await expect(async () => {
        for await (const _ev of agent.streamWithEvents([new HumanMessage('go')], runConfig)) {
          // drain
        }
      }).rejects.toThrow('boom');
    });

    it('should forward the AbortSignal to the underlying agent.stream', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      async function* empty() {}
      agentMock.stream.mockResolvedValue(empty());

      const ac = new AbortController();
      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'abortable' },
      };
      for await (const _ev of agent.streamWithEvents(
        [new HumanMessage('go')],
        runConfig,
        ac.signal
      )) {
        // drain
      }

      const [, opts] = agentMock.stream.mock.calls[0];
      expect((opts as { signal?: AbortSignal }).signal).toBe(ac.signal);
    });

    it('should swallow AbortError and end the iterator (caller-cancelled run)', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      agentMock.stream.mockRejectedValue(abortError);

      const events: unknown[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'aborted' },
      })) {
        events.push(ev);
      }

      expect(events).toEqual([]);
    });

    it('should isolate tool_call_chunks per round so the second call gets its own args', async () => {
      // Repro for the bug where OpenAI restarts tool_call_chunks.index at 0
      // for each LLM round. Without per-round isolation, the second call's
      // index-0 chunks collide with the first call's group in collapseToolCallChunks
      // and the second call's args end up empty.
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // Round 1: list_directory(path: ".")
      const r1Start = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'tc-1', name: 'list_directory', args: '', index: 0 }],
      });
      const r1Body = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ args: '{"path":"."}', index: 0 }],
      });
      const r1Result = new ToolMessage({ content: '[FILE] start.js', tool_call_id: 'tc-1' });

      // Round 2: get_file_info(path: "start.js") — index restarts at 0
      const r2Start = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'tc-2', name: 'get_file_info', args: '', index: 0 }],
      });
      const r2Body = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ args: '{"path":"start.js"}', index: 0 }],
      });
      const r2Result = new ToolMessage({ content: 'size: 3001', tool_call_id: 'tc-2' });

      async function* streamed() {
        yield [r1Start, {}];
        yield [r1Body, {}];
        yield [r1Result, {}];
        yield [r2Start, {}];
        yield [r2Body, {}];
        yield [r2Result, {}];
      }
      agentMock.stream.mockResolvedValue(streamed());

      const events: { type: string; id?: string; delta?: string; content?: string }[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'multi-round' },
      })) {
        events.push(ev as { type: string; id?: string; delta?: string; content?: string });
      }

      const argEvents = events.filter((e) => e.type === 'tool_args');
      expect(argEvents).toHaveLength(2);
      expect(JSON.parse(argEvents[0].delta!)).toEqual({ path: '.' });
      expect(JSON.parse(argEvents[1].delta!)).toEqual({ path: 'start.js' });
    });

    it('should join tool_call_chunks across AIMessageChunks into final args', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // Each chunk carries a partial slice of the args JSON; only the joined
      // sequence parses to {path: "/home"}.
      const chunk1 = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'tc-1', name: 'list_directory', args: '{"pa', index: 0 }],
      });
      const chunk2 = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ args: 'th": ', index: 0 }],
      });
      const chunk3 = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ args: '"/home"}', index: 0 }],
      });
      const toolResult = new ToolMessage({ content: '[FILE] x', tool_call_id: 'tc-1' });

      async function* streamed() {
        yield [chunk1, {}];
        yield [chunk2, {}];
        yield [chunk3, {}];
        yield [toolResult, {}];
      }
      agentMock.stream.mockResolvedValue(streamed());

      const events: { type: string; id?: string; delta?: string; content?: string }[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'tc-stream' },
      })) {
        events.push(ev as { type: string; id?: string; delta?: string; content?: string });
      }

      expect(events.map((e) => e.type)).toEqual([
        'tool_start',
        'tool_args',
        'tool_end',
        'tool_result',
      ]);
      expect(events[0]).toMatchObject({ type: 'tool_start', id: 'tc-1', name: 'list_directory' });
      expect(events[1]).toMatchObject({ type: 'tool_args', id: 'tc-1' });
      expect(JSON.parse(events[1].delta!)).toEqual({ path: '/home' });
      expect(events[3]).toMatchObject({ type: 'tool_result', id: 'tc-1', content: '[FILE] x' });
    });

    it("maps a ToolMessage status:'error' to isError:true on the tool_result event (EXT-20 end-to-end)", async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // A failed run_* command reaches the stream as an error-status ToolMessage (produced by the
      // GthDeepShellExitSoftening middleware). The renderer contract must carry that through as
      // isError so the TUI draws ✗, without sniffing the body text. A success ToolMessage stays
      // flag-free.
      const failCall = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'tc-fail', name: 'run_tests', args: '{}', index: 0 }],
      });
      const failResult = new ToolMessage({
        content: "Command 'npm test' exited with code 1",
        tool_call_id: 'tc-fail',
        status: 'error',
      });
      const okCall = new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ id: 'tc-ok', name: 'run_lint', args: '{}', index: 0 }],
      });
      const okResult = new ToolMessage({ content: 'all good', tool_call_id: 'tc-ok' });

      async function* streamed() {
        yield [failCall, {}];
        yield [failResult, {}];
        yield [okCall, {}];
        yield [okResult, {}];
      }
      agentMock.stream.mockResolvedValue(streamed());

      const events: { type: string; id?: string; content?: string; isError?: boolean }[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'tc-iserror' },
      })) {
        events.push(ev as { type: string; id?: string; content?: string; isError?: boolean });
      }

      const toolResults = events.filter((e) => e.type === 'tool_result');
      const failEvent = toolResults.find((e) => e.id === 'tc-fail')!;
      const okEvent = toolResults.find((e) => e.id === 'tc-ok')!;
      expect(failEvent).toMatchObject({
        content: "Command 'npm test' exited with code 1",
        isError: true,
      });
      // Success tool_result must NOT carry the flag (consumers treat absent as success).
      expect(okEvent.content).toBe('all good');
      expect(okEvent.isError).toBeUndefined();
    });

    it('emits reasoning events for a non-chunk AIMessage carrying reasoning_content (TUI-C15)', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // A non-streamed / resumed reasoning message arrives as a plain AIMessage (NOT an
      // AIMessageChunk), carrying its thinking in additional_kwargs.reasoning_content plus the
      // final answer text. The non-chunk branch must still surface the reasoning series, not
      // just the text (the latent drop this ticket fixes).
      const reasoned = new AIMessage({
        content: 'The answer is 42.',
        additional_kwargs: { reasoning_content: 'Let me think step by step.' },
      });

      async function* streamed() {
        yield [reasoned, {}];
      }
      agentMock.stream.mockResolvedValue(streamed());

      const events: { type: string; delta?: string }[] = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'nonchunk-reasoning' },
      })) {
        events.push(ev as { type: string; delta?: string });
      }

      expect(events.map((e) => e.type)).toEqual([
        'reasoning_start',
        'reasoning_delta',
        'reasoning_end',
        'text',
      ]);
      expect(events[1]).toMatchObject({
        type: 'reasoning_delta',
        delta: 'Let me think step by step.',
      });
      expect(events[3]).toMatchObject({ type: 'text', delta: 'The answer is 42.' });
    });
  });

  describe('reasoning capture (TUI-C22)', () => {
    // Drive processEventStream with a hand-built [chunk, metadata] sequence and collect the typed
    // events, exercising the exact production path streamWithEvents uses.
    async function runStream(
      chunks: Array<[unknown, Record<string, unknown>]>
    ): Promise<Array<{ type: string; delta?: string }>> {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });
      async function* streamed() {
        for (const c of chunks) yield c;
      }
      agentMock.stream.mockResolvedValue(streamed());
      const events: Array<{ type: string; delta?: string }> = [];
      for await (const ev of agent.streamWithEvents([new HumanMessage('go')], {
        recursionLimit: 1000,
        configurable: { thread_id: 'tui-c22' },
      })) {
        events.push(ev as { type: string; delta?: string });
      }
      return events;
    }
    const reasoningText = (evs: Array<{ type: string; delta?: string }>) =>
      evs
        .filter((e) => e.type === 'reasoning_delta')
        .map((e) => e.delta)
        .join('');
    const answerText = (evs: Array<{ type: string; delta?: string }>) =>
      evs
        .filter((e) => e.type === 'text')
        .map((e) => e.delta)
        .join('');

    it('peels an inline <think>...</think> block within one chunk into reasoning and strips it', async () => {
      const events = await runStream([
        [new AIMessageChunk({ content: 'Hello <think>secret reasoning</think>world' }), {}],
      ]);
      expect(reasoningText(events)).toBe('secret reasoning');
      expect(answerText(events)).toBe('Hello world');
      expect(events.map((e) => e.type)).toEqual([
        'text',
        'reasoning_start',
        'reasoning_delta',
        'reasoning_end',
        'text',
      ]);
    });

    it('detects a <think> whose open AND close tags are split across chunk boundaries', async () => {
      // Neither `<think>` nor `</think>` lands whole in any single chunk.
      const events = await runStream([
        [new AIMessageChunk({ content: 'answer1 <thi' }), {}],
        [new AIMessageChunk({ content: 'nk>hidden th' }), {}],
        [new AIMessageChunk({ content: 'oughts</thi' }), {}],
        [new AIMessageChunk({ content: 'nk> answer2' }), {}],
      ]);
      expect(reasoningText(events)).toBe('hidden thoughts');
      // The literal answer text is preserved byte-for-byte (note the two spaces around the block).
      expect(answerText(events)).toBe('answer1  answer2');
    });

    it('handles multiple think blocks in one stream', async () => {
      const events = await runStream([
        [new AIMessageChunk({ content: '<think>a</think>mid<think>b</think>end' }), {}],
      ]);
      expect(reasoningText(events)).toBe('ab');
      expect(answerText(events)).toBe('midend');
    });

    it('treats an unterminated <think> at stream end as reasoning (answer keeps only pre-tag text)', async () => {
      const events = await runStream([
        [new AIMessageChunk({ content: 'visible <think>dangling reasoning' }), {}],
      ]);
      expect(reasoningText(events)).toBe('dangling reasoning');
      expect(answerText(events)).toBe('visible ');
      // The block is still closed exactly once at stream end.
      expect(events.filter((e) => e.type === 'reasoning_end')).toHaveLength(1);
    });

    it('REGRESSION: plain text with a literal `<` (no think tags) streams byte-identical', async () => {
      // The trailing-`<` hold-back must always be flushed — across a chunk boundary and at EOF —
      // so a non-thinking model streaming code like `a < b` / `<div>` loses nothing and emits no
      // spurious reasoning events. This is the real risk of routing all text through the splitter.
      const events = await runStream([
        [new AIMessageChunk({ content: 'if a <' }), {}],
        [new AIMessageChunk({ content: ' b then <div>' }), {}],
        [new AIMessageChunk({ content: ' done <' }), {}], // ends the whole stream on a bare `<`
      ]);
      expect(answerText(events)).toBe('if a < b then <div> done <');
      expect(events.some((e) => e.type.startsWith('reasoning'))).toBe(false);
    });

    it('REGRESSION: the reasoning_content happy path is unchanged (streaming chunk)', async () => {
      // DeepSeek/vLLM/Anthropic surface thinking in additional_kwargs.reasoning_content. This path
      // must route to the reasoning channel with the exact pre-existing event sequence.
      const events = await runStream([
        [
          new AIMessageChunk({
            content: 'Answer',
            additional_kwargs: { reasoning_content: 'thought' },
          }),
          {},
        ],
      ]);
      expect(events.map((e) => e.type)).toEqual([
        'reasoning_start',
        'reasoning_delta',
        'reasoning_end',
        'text',
      ]);
      expect(events.find((e) => e.type === 'reasoning_delta')?.delta).toBe('thought');
      expect(events.find((e) => e.type === 'text')?.delta).toBe('Answer');
    });

    it('captures reasoning_content on a streaming chunk', async () => {
      const events = await runStream([
        [
          new AIMessageChunk({
            content: 'The answer.',
            additional_kwargs: {
              reasoning_content: 'raw thinking',
            },
          }),
          {},
        ],
      ]);
      expect(reasoningText(events)).toBe('raw thinking');
      expect(answerText(events)).toBe('The answer.');
    });

    it('captures reasoning_content on a non-chunk AIMessage (resumed/replayed)', async () => {
      const events = await runStream([
        [
          new AIMessage({
            content: 'Final.',
            additional_kwargs: {
              reasoning_content: 'msg thinking',
            },
          }),
          {},
        ],
      ]);
      expect(reasoningText(events)).toBe('msg thinking');
      expect(answerText(events)).toBe('Final.');
    });

    it('keeps think-derived reasoning and answer ordered around an interleaving tool call', async () => {
      // A think block in round 1, a tool call, then answer text in round 2. The splitter state must
      // not leak the (closed) block across the ToolMessage boundary, and ordering must hold.
      const events = await runStream([
        [new AIMessageChunk({ content: '<think>plan</think>' }), {}],
        [
          new AIMessageChunk({
            content: '',
            tool_call_chunks: [{ id: 'tc-1', name: 'do_it', args: '{}', index: 0 }],
          }),
          {},
        ],
        [new ToolMessage({ content: 'ok', tool_call_id: 'tc-1' }), {}],
        [new AIMessageChunk({ content: 'All done.' }), {}],
      ]);
      expect(reasoningText(events)).toBe('plan');
      expect(answerText(events)).toBe('All done.');
      const toolResult = events.find((e) => e.type === 'tool_result');
      expect(toolResult).toBeDefined();
    });

    it('captures multi-chunk reasoning_content and aggregates tool-call chunks', async () => {
      const events = await runStream([
        [
          new AIMessageChunk({
            content: 'Hel',
            additional_kwargs: {
              reasoning_content: 'r1',
            },
            tool_call_chunks: [{ id: 'tc-1', name: 'do_it', args: '{"a":', index: 0 }],
          }),
          {},
        ],
        [
          new AIMessageChunk({
            content: 'lo',
            additional_kwargs: {
              reasoning_content: 'r2',
            },
            tool_call_chunks: [{ args: '1}', index: 0 }],
          }),
          {},
        ],
        [new ToolMessage({ content: 'ok', tool_call_id: 'tc-1' }), {}],
      ]);

      expect(reasoningText(events)).toBe('r1r2');
      expect(answerText(events)).toBe('Hello');

      const toolArgs = events
        .filter((e) => e.type === 'tool_args')
        .map((e) => e.delta)
        .join('');
      expect(JSON.parse(toolArgs)).toEqual({ a: 1 });
    });

    // CFG-33 — the standing per-provider reasoning-shape table.
    //
    // Three providers in a row have shipped with an EMPTY /reasoning panel, and every one was found
    // by a person noticing it, because no test anywhere failed when a provider surfaced nothing at
    // all. This is that test: each row is one provider family's reasoning SHAPE, and each must reach
    // the reasoning channel and stay out of the answer. A row that stops producing `reasoning_delta`
    // is a provider whose thinking is being thrown away.
    //
    // What it can and cannot catch: it proves the BRIDGE reads every shape we know of. It cannot
    // prove a provider still DELIVERS that shape — a library that changes what it emits (how the
    // OpenRouter bridge broke) is only caught by a live call.
    describe('provider reasoning shapes (CFG-33)', () => {
      const shapes: Array<{ provider: string; chunk: () => AIMessageChunk }> = [
        {
          provider: 'ollama / DeepSeek / Anthropic — additional_kwargs.reasoning_content',
          chunk: () =>
            new AIMessageChunk({
              content: 'answer',
              additional_kwargs: { reasoning_content: 'THOUGHT' },
            }),
        },
        {
          provider: 'OpenRouter — additional_kwargs.reasoning',
          chunk: () =>
            new AIMessageChunk({ content: 'answer', additional_kwargs: { reasoning: 'THOUGHT' } }),
        },
        {
          provider: 'OpenAI-compatible thinking models — inline <think> in content',
          chunk: () => new AIMessageChunk({ content: '<think>THOUGHT</think>answer' }),
        },
        {
          provider: 'google-genai / vertexai — a `thought: true` content block',
          chunk: () =>
            new AIMessageChunk({
              content: [
                { thought: true, type: 'text', text: 'THOUGHT' },
                { type: 'text', text: 'answer' },
              ],
            }),
        },
      ];

      for (const { provider, chunk } of shapes) {
        it(`routes reasoning to the reasoning channel: ${provider}`, async () => {
          const events = await runStream([[chunk(), {}]]);
          expect(reasoningText(events)).toBe('THOUGHT');
          expect(answerText(events)).toBe('answer');
          expect(events.map((e) => e.type)).toContain('reasoning_start');
          expect(events.map((e) => e.type)).toContain('reasoning_end');
        });
      }

      // The Gemini row above is a reduction of a REAL response. This is the shape verbatim as
      // `@langchain/google` delivered it from gemini-3.6-flash on the turn after a tool result —
      // the position Andrew reported as showing no reasoning at all. Note `additional_kwargs` is
      // EMPTY: nothing here is reachable through additional_kwargs, which is why the panel was bare.
      it('reads the captured gemini-3.6-flash post-tool chunk', async () => {
        const events = await runStream([
          [
            new AIMessageChunk({
              content: [
                {
                  thought: true,
                  type: 'text',
                  text: "**Analyzing Wellington's Weather**\n\nI've taken note of the 12°C temperature and the rain in Wellington.",
                },
              ],
              additional_kwargs: {},
            }),
            {},
          ],
          [new AIMessageChunk({ content: 'Since it is currently 12°C and raining' }), {}],
        ]);

        expect(reasoningText(events)).toContain("**Analyzing Wellington's Weather**");
        // The thought summary must NOT leak into the answer — `.text` would have folded it in.
        expect(answerText(events)).toBe('Since it is currently 12°C and raining');
      });

      // A `thought: true` block whose text is only part of the thinking still streams as a delta,
      // and a chunk mixing thinking and answer keeps them in order.
      it('keeps thought and answer blocks of one chunk in order', async () => {
        const events = await runStream([
          [
            new AIMessageChunk({
              content: [
                { thought: true, type: 'text', text: 'first I think' },
                { type: 'text', text: 'then I answer' },
                { thought: true, type: 'text', text: ' and think again' },
              ],
            }),
            {},
          ],
        ]);
        expect(events.map((e) => e.type)).toEqual([
          'reasoning_start',
          'reasoning_delta',
          'reasoning_end',
          'text',
          'reasoning_start',
          'reasoning_delta',
          'reasoning_end',
        ]);
        expect(reasoningText(events)).toBe('first I think and think again');
        expect(answerText(events)).toBe('then I answer');
      });

      // A non-chunk AIMessage (resumed / replayed turn) must read the same shape.
      it('reads a `thought: true` block on a non-chunk AIMessage', async () => {
        const events = await runStream([
          [
            new AIMessage({
              content: [
                { thought: true, type: 'text', text: 'THOUGHT' },
                { type: 'text', text: 'answer' },
              ],
            }),
            {},
          ],
        ]);
        expect(reasoningText(events)).toBe('THOUGHT');
        expect(answerText(events)).toBe('answer');
      });
    });
  });

  describe('streamWithEventsResume', () => {
    it('should throw if not initialized', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 't' },
      };
      await expect(async () => {
        for await (const _ of agent.streamWithEventsResume('value', runConfig)) {
          // drain
        }
      }).rejects.toThrow('Agent not initialized. Call init() first.');
    });

    it('should call underlying agent.stream with a Command({resume}) instance', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // Empty stream — we only care that stream() was invoked correctly
      async function* empty() {}
      agentMock.stream.mockResolvedValue(empty());

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'resumed-thread' },
      };
      for await (const _ev of agent.streamWithEventsResume(
        '{"mimeType":"image/jpeg","data":"AAA"}',
        runConfig
      )) {
        // drain
      }

      expect(agentMock.stream).toHaveBeenCalledOnce();
      const [arg, opts] = agentMock.stream.mock.calls[0];
      expect(arg).toBeInstanceOf(Command);
      expect((arg as Command).resume).toBe('{"mimeType":"image/jpeg","data":"AAA"}');
      expect(opts).toMatchObject({
        configurable: { thread_id: 'resumed-thread' },
        streamMode: 'messages',
      });
    });

    it('should attach queued messages via Command.update when provided', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      async function* empty() {}
      agentMock.stream.mockResolvedValue(empty());

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'steer-thread' },
      };
      const correction = new HumanMessage('turn around, wrong way');
      for await (const _ev of agent.streamWithEventsResume('resumeVal', runConfig, [correction])) {
        // drain
      }

      const [arg] = agentMock.stream.mock.calls[0];
      expect(arg).toBeInstanceOf(Command);
      expect((arg as Command).resume).toBe('resumeVal');
      expect((arg as unknown as { update: { messages: unknown[] } }).update.messages).toEqual([
        correction,
      ]);
    });

    it('should not set Command.update when queued messages are empty', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      async function* empty() {}
      agentMock.stream.mockResolvedValue(empty());

      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'no-steer-thread' },
      };
      for await (const _ev of agent.streamWithEventsResume('resumeVal', runConfig, [])) {
        // drain
      }

      const [arg] = agentMock.stream.mock.calls[0];
      expect((arg as unknown as { update?: unknown }).update).toBeUndefined();
    });

    it('should forward the AbortSignal to the underlying agent.stream', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      async function* empty() {}
      agentMock.stream.mockResolvedValue(empty());

      const ac = new AbortController();
      const runConfig: RunnableConfig = {
        recursionLimit: 1000,
        configurable: { thread_id: 'resume-abortable' },
      };
      for await (const _ev of agent.streamWithEventsResume('resumeVal', runConfig, [], ac.signal)) {
        // drain
      }

      const [, opts] = agentMock.stream.mock.calls[0];
      expect((opts as { signal?: AbortSignal }).signal).toBe(ac.signal);
    });

    it('should yield processed tool_result events from the resumed stream', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);
      await agent.init(undefined, { ...mockConfig, llm: fakeListChatModel });

      // Simulate a resumed run: AIMessage proposing a tool call, then a ToolMessage with result
      const aiWithToolCall = new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc-1', name: 'capture_image', args: {} }],
      });
      const toolResult = new ToolMessage({ content: 'IMAGE_BYTES', tool_call_id: 'tc-1' });

      async function* resumedStream() {
        yield [aiWithToolCall, {}];
        yield [toolResult, {}];
      }
      agentMock.stream.mockResolvedValue(resumedStream());

      const events: { type: string; id?: string; content?: string }[] = [];
      for await (const ev of agent.streamWithEventsResume('payload', {
        recursionLimit: 1000,
        configurable: { thread_id: 'resumed-thread' },
      })) {
        events.push(ev as { type: string; id?: string; content?: string });
      }

      expect(events.map((e) => e.type)).toEqual([
        'tool_start',
        'tool_args',
        'tool_end',
        'tool_result',
      ]);
      expect(events[3]).toMatchObject({ type: 'tool_result', id: 'tc-1', content: 'IMAGE_BYTES' });
    });
  });

  describe('extractAndFlattenTools — frontend-fulfilled tools', () => {
    it('should wrap tools with metadata.client === true so invoke() calls interrupt()', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      const originalInvoke = vi.fn().mockResolvedValue('original');
      const clientTool = {
        name: 'capture_image',
        description: 'client',
        invoke: originalInvoke,
        call: originalInvoke,
        metadata: { client: true },
        // Object.getPrototypeOf needs a prototype-bearing object
      } as unknown as StructuredToolInterface;

      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      await agent.init(
        undefined,
        {
          ...mockConfig,
          llm: fakeListChatModel,
          tools: [clientTool],
        } as GthConfig,
        new MemorySaver()
      );

      // The agent received a wrapped clone — extract it from createAgent's call
      const createAgentArg = createAgentMock.mock.calls[0][0] as {
        tools: StructuredToolInterface[];
      };
      const wrappedTool = createAgentArg.tools.find((t) => t.name === 'capture_image');
      expect(wrappedTool).toBeDefined();

      // Original tool's invoke must be untouched (the agent must clone before mutating)
      expect(clientTool.invoke).toBe(originalInvoke);
      expect(originalInvoke).not.toHaveBeenCalled();

      // Calling invoke() outside a graph run throws — confirms interrupt() was reached.
      // (Inside a real LangGraph node, this throws GraphInterrupt; outside, a regular Error
      // about "called outside the context".) Either way, the wrapper called interrupt(),
      // not the original invoke.
      await expect(
        (
          wrappedTool as StructuredToolInterface & {
            invoke: (_i: unknown) => Promise<unknown>;
          }
        ).invoke({})
      ).rejects.toThrow(/interrupt/i);
      expect(originalInvoke).not.toHaveBeenCalled();
    });

    it('should leave tools without metadata.client untouched', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      const serverInvoke = vi.fn().mockResolvedValue('server-result');
      const serverTool = {
        name: 'server_tool',
        description: 'server',
        invoke: serverInvoke,
        call: serverInvoke,
      } as unknown as StructuredToolInterface;

      const fakeListChatModel = new FakeListChatModel({ responses: [] });
      fakeListChatModel.bindTools = vi.fn().mockReturnValue(fakeListChatModel);

      await agent.init(
        undefined,
        {
          ...mockConfig,
          llm: fakeListChatModel,
          tools: [serverTool],
        } as GthConfig,
        new MemorySaver()
      );

      const createAgentArg = createAgentMock.mock.calls[0][0] as {
        tools: StructuredToolInterface[];
      };
      const passedTool = createAgentArg.tools.find((t) => t.name === 'server_tool');

      // Same instance passed through — no clone, no wrap
      expect(passedTool).toBe(serverTool);
      expect((passedTool as StructuredToolInterface).invoke).toBe(serverInvoke);
    });
  });

  describe('cleanup', () => {
    it('should cleanup and reset state', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const configWithMcp = {
        ...mockConfig,
        mcpServers: {
          custom: {
            transport: 'stdio' as const,
            command: 'custom-server',
            args: [],
          },
        },
      } as GthConfig;

      await agent.init(undefined, configWithMcp);
      await agent.cleanup();

      expect(agent['agent']).toBeNull();
      expect(agent['config']).toBeNull();
    });

    it('should handle cleanup when not initialized', async () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);

      await expect(agent.cleanup()).resolves.not.toThrow();
    });

    it('should call resolver cleanup functions', async () => {
      const cleanupTools = vi.fn().mockResolvedValue(undefined);
      const cleanupMiddleware = vi.fn().mockResolvedValue(undefined);
      const agent = new GthLangChainAgent(statusUpdateCallback, {
        cleanupTools,
        cleanupMiddleware,
      });

      await agent.init(undefined, mockConfig);
      await agent.cleanup();

      expect(cleanupTools).toHaveBeenCalled();
      expect(cleanupMiddleware).toHaveBeenCalled();
    });
  });

  describe('getEffectiveConfig', () => {
    it('should merge command-specific config', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const config = {
        ...mockConfig,
        filesystem: 'read',
        builtInTools: ['general'],
        commands: {
          code: {
            filesystem: 'all',
            builtInTools: ['specific'],
          },
        },
      } as GthConfig;

      const result = agent.getEffectiveConfig(config, 'code');

      expect(result.filesystem).toBe('all');
      expect(result.builtInTools).toEqual(['specific']);
    });

    it('should use default config when no command-specific config', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const config = {
        ...mockConfig,
        filesystem: 'read',
        builtInTools: ['general'],
      } as GthConfig;

      const result = agent.getEffectiveConfig(config, 'code');

      expect(result.filesystem).toBe('read');
      expect(result.builtInTools).toEqual(['general']);
    });

    it('should merge command-specific allowedTools and fall back to the top-level value', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const config = {
        ...mockConfig,
        allowedTools: ['global_tool'],
        commands: {
          pr: { allowedTools: [] },
        },
      } as GthConfig;

      // Command-level empty array overrides the top-level allow-list.
      expect(agent.getEffectiveConfig(config, 'pr').allowedTools).toEqual([]);
      // Commands without their own allowedTools fall back to the top-level value.
      expect(agent.getEffectiveConfig(config, 'code').allowedTools).toEqual(['global_tool']);
    });

    it('should warn when model does not support tools', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const config = {
        ...mockConfig,
        llm: {
          ...mockConfig.llm,
          bindTools: undefined,
        },
      } as GthConfig;

      agent.getEffectiveConfig(config, undefined);

      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.WARNING,
        'Model does not seem to support tools.'
      );
    });

    /**
     * EXT-186 — the absent case and the present-but-unusable case are ONE LINE apart in the source,
     * and before this node they were one line apart in behaviour too: the same dereference served
     * the good case and threw a `TypeError` naming nothing on the other.
     *
     * These three cells are a set and only mean something together:
     *
     *   - no `llm` key at all           -> refused by name, as a `ConfigDiscoveryError`
     *   - `llm: {}`                     -> NOT refused; the tools warning, exactly as before
     *   - `llm` with `bindTools` unset  -> NOT refused; the tools warning (the cell above)
     *
     * The middle one is the CONTROL, and it is the reason the guard is written as an absence test.
     * `llm: {}` is not a usable model — `isUsableModel` is false for it and for every raw
     * `{ type, model }` spec — so a refusal keyed on usability would throw here and silently
     * reverse CFG-61, whose whole ruling is that such a server boots and answers 503. An assertion
     * that fires for both cases is not testing this node.
     */
    it('should refuse a config with no llm at all, naming the key rather than throwing TypeError', async () => {
      const { isConfigDiscoveryError } = await import('#src/config/configDiscovery.js');
      const agent = new GthLangChainAgent(statusUpdateCallback);
      const config = { ...mockConfig } as Partial<GthConfig>;
      delete config.llm;

      let thrown: unknown;
      try {
        agent.getEffectiveConfig(config as GthConfig, 'code');
      } catch (e) {
        thrown = e;
      }

      // The class matters as much as the text: the CLI's top-level config guard prints exactly
      // this class and exits 1, which is what turns a crash into a message a person can act on.
      expect(isConfigDiscoveryError(thrown)).toBe(true);
      expect((thrown as Error).message).toContain('has no llm');
      expect((thrown as Error).message).toContain('llm.type');
      // and NOT the neighbouring case's message, which would be false here: there is no model to
      // lack the capability.
      expect(statusUpdateCallback).not.toHaveBeenCalledWith(
        StatusLevel.WARNING,
        'Model does not seem to support tools.'
      );
    });

    it('should NOT refuse an llm that is present but unusable — that stays the tools warning', () => {
      const agent = new GthLangChainAgent(statusUpdateCallback);
      // An empty object: present, so the config satisfies its own shape, and unusable, so
      // `isUsableModel` is false. This is the discriminator between the two candidate guards.
      const config = { ...mockConfig, llm: {} } as unknown as GthConfig;

      expect(() => agent.getEffectiveConfig(config, 'code')).not.toThrow();
      expect(statusUpdateCallback).toHaveBeenCalledWith(
        StatusLevel.WARNING,
        'Model does not seem to support tools.'
      );
    });
  });
});
