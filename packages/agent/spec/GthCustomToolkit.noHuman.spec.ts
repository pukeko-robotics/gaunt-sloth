/**
 * GS2-123 — a custom tool whose arguments fail validation, on a runner with no person at its
 * keyboard (the `api` command), is refused without touching the console.
 *
 * The readline stub answers `y` throughout. So if the prompt were reached at all, the command would
 * run and the call would resolve, and every refusal cell below would fail on its first assertion,
 * not merely on a count. The prompt method is also spied, and the stdin and stdout stand-ins are
 * checked for any use.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GthConfig } from '#src/config.js';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';

const childProcessMock = {
  spawn: vi.fn(),
  spawnSync: vi.fn(),
};
vi.mock('child_process', () => childProcessMock);

const consoleUtilsMock = {
  displayInfo: vi.fn(),
  displayError: vi.fn(),
  displayWarning: vi.fn(),
};
vi.mock('#src/utils/consoleUtils.js', () => consoleUtilsMock);

const mockRlQuestion = vi.fn();
const mockRlClose = vi.fn();
// A fixture parent env, never the real one: a failing assertion that serialises spawn options
// would otherwise print this machine's environment.
const mockEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/home/test' };
const systemUtilsMock = {
  stdout: { write: vi.fn() },
  stdin: { isTTY: true, isRaw: true, setRawMode: vi.fn() },
  createInterface: vi.fn(),
  env: mockEnv,
};
vi.mock('#src/utils/systemUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#src/utils/systemUtils.js')>();
  return { ...actual, ...systemUtilsMock };
});

vi.mock('#src/tools/GthFileSystemToolkit.js', () => ({
  default: class MockGthFileSystemToolkit {
    getTools() {
      return [];
    }
    getFilteredTools() {
      return [];
    }
  },
}));

/** A tool whose one parameter is interpolated into an `echo`, the review's probe shape. */
const GREET = {
  greet: {
    command: 'echo ${who}',
    description: 'Greet someone',
    parameters: { who: { description: 'Who to greet' } },
  },
};

/** The review's probe argument: a shell-injection attempt the validator refuses. */
const INJECTED = { who: 'x; touch pwned' };

describe('GthCustomToolkit with no one at the keyboard', () => {
  let GthCustomToolkit: typeof import('#src/tools/GthCustomToolkit.js').default;
  let builtIn: typeof import('#src/builtInToolsConfig.js');

  beforeEach(async () => {
    vi.resetAllMocks();
    const child = {
      on: vi.fn((event: string, callback: (code: number) => void) => {
        if (event === 'close') callback(0);
      }),
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
    };
    childProcessMock.spawn.mockReturnValue(child);
    systemUtilsMock.stdin.isTTY = true;
    systemUtilsMock.stdin.isRaw = true;
    // Answers yes: reaching the prompt would run the command and resolve the call.
    mockRlQuestion.mockResolvedValue('y');
    systemUtilsMock.createInterface.mockReturnValue({
      question: mockRlQuestion,
      close: mockRlClose,
    });
    ({ default: GthCustomToolkit } = await import('#src/tools/GthCustomToolkit.js'));
    builtIn = await import('#src/builtInToolsConfig.js');
  });

  const expectConsoleUntouched = (prompt: ReturnType<typeof vi.spyOn>) => {
    expect(prompt).not.toHaveBeenCalled();
    expect(systemUtilsMock.createInterface).not.toHaveBeenCalled();
    expect(mockRlQuestion).not.toHaveBeenCalled();
    expect(systemUtilsMock.stdout.write).not.toHaveBeenCalled();
    expect(systemUtilsMock.stdin.setRawMode).not.toHaveBeenCalled();
    expect(consoleUtilsMock.displayWarning).not.toHaveBeenCalled();
    expect(consoleUtilsMock.displayInfo).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  };

  it('refuses a validation failure with a tool error naming the tool and the failure', async () => {
    const toolkit = new GthCustomToolkit(GREET, undefined, { onValidationFailure: 'refuse' });
    const prompt = vi.spyOn(toolkit, 'promptUserForValidationOverride');
    const tool = toolkit.tools.find((t) => t.name === 'greet')!;

    await expect(tool.invoke(INJECTED)).rejects.toThrow(
      /Execution of 'greet' was refused: .*Validation error: Shell injection attempts are not allowed in parameter 'who'/
    );
    expectConsoleUntouched(prompt);
  });

  it('still runs a call whose arguments pass validation', async () => {
    const toolkit = new GthCustomToolkit(GREET, undefined, { onValidationFailure: 'refuse' });
    const tool = toolkit.tools.find((t) => t.name === 'greet')!;

    await expect(tool.invoke({ who: 'world' })).resolves.toContain('completed successfully');
    expect(childProcessMock.spawn).toHaveBeenCalledWith('echo world', expect.anything());
    expect(systemUtilsMock.createInterface).not.toHaveBeenCalled();
  });

  const configWith = (customTools: GthConfig['customTools']): GthConfig =>
    ({
      llm: {} as BaseChatModel,
      contentSource: 'github',
      requirementsSource: 'file',
      projectGuidelines: '.gsloth.guidelines.md',
      projectReviewInstructions: '.gsloth.review.md',
      filesystem: 'none',
      useColour: false,
      writeOutputToFile: true,
      streamOutput: false,
      customTools,
    }) as unknown as GthConfig;

  it('the api command builds refusing tools, so a served call never reaches the prompt', async () => {
    expect(builtIn.customToolValidationFailureFor('api')).toBe('refuse');
    const prompt = vi.spyOn(GthCustomToolkit.prototype, 'promptUserForValidationOverride');
    const tools = await builtIn.getDefaultTools(configWith(GREET), 'api');
    const tool = tools.find((t) => t.name === 'greet')!;

    await expect(tool.invoke(INJECTED)).rejects.toThrow(/Execution of 'greet' was refused/);
    expectConsoleUntouched(prompt);
  });

  it.each(['chat', 'code', 'exec', 'ask', undefined] as const)(
    'the %s command keeps the prompt (control)',
    async (command) => {
      expect(builtIn.customToolValidationFailureFor(command)).toBe('prompt');
      const tools = await builtIn.getDefaultTools(configWith(GREET), command);
      const tool = tools.find((t) => t.name === 'greet')!;

      // The stub answered yes, so the unvalidated command ran: the prompt was asked.
      await expect(tool.invoke(INJECTED)).resolves.toContain('completed successfully');
      expect(systemUtilsMock.createInterface).toHaveBeenCalledTimes(1);
      expect(childProcessMock.spawn).toHaveBeenCalledWith('echo x; touch pwned', expect.anything());
    }
  );
});
