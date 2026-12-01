import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  writeInitMeta,
  type InitValidation,
} from '@plebeiantech/lat.md-core/init-version';
import { writeExperiments } from '../src/cli/experiments.js';
import {
  extractLastUserPrompt,
  handleAntigravityPreInvocation,
  handleAntigravityPreToolUse,
  handleAntigravityPostToolUse,
  handleAntigravityStop,
  handleAntigravityHook,
  isManualValidationOptOut,
} from '../src/fork/antigravity-hook.js';

const cliPath = join(import.meta.dirname, '..', 'src', 'cli', 'index.ts');
const tsxLoader = pathToFileURL(
  join(import.meta.dirname, '../node_modules/tsx/dist/loader.mjs'),
).href;

function runCliHook(
  agent: string,
  event: string,
  cwd: string,
): { stdout: string; stderr: string; exitCode: number } {
  const result = spawnSync(
    process.execPath,
    ['--import', tsxLoader, cliPath, 'hook', agent, event],
    {
      cwd,
      encoding: 'utf-8',
      input: JSON.stringify({ stop_hook_active: false }),
    },
  );
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: result.status ?? 1,
  };
}

describe('antigravity hook handler', () => {
  describe('extractLastUserPrompt', () => {
    it('extracts the last USER_INPUT from a transcript file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'lat-agy-transcript-'));
      try {
        const transcriptPath = join(dir, 'transcript.jsonl');
        const lines = [
          JSON.stringify({ type: 'USER_INPUT', content: 'First message' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Replying...' }),
          JSON.stringify({ type: 'USER_INPUT', content: 'Target user prompt' }),
          JSON.stringify({ type: 'TOOL_CALL', name: 'run_command' }),
        ].join('\n');
        writeFileSync(transcriptPath, lines);

        const prompt = extractLastUserPrompt(transcriptPath);
        expect(prompt).toBe('Target user prompt');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('extracts user prompt from role: user and parts array', () => {
      const dir = mkdtempSync(join(tmpdir(), 'lat-agy-transcript-'));
      try {
        const transcriptPath = join(dir, 'transcript.jsonl');
        const lines = [
          JSON.stringify({ role: 'user', parts: [{ text: 'Structured prompt' }] }),
          JSON.stringify({ role: 'model', parts: [{ text: 'Answer' }] }),
        ].join('\n');
        writeFileSync(transcriptPath, lines);

        const prompt = extractLastUserPrompt(transcriptPath);
        expect(prompt).toBe('Structured prompt');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('returns null if transcript file does not exist', () => {
      expect(extractLastUserPrompt('/nonexistent/path.jsonl')).toBeNull();
    });
  });

  describe('handleAntigravityPreInvocation', () => {
    it('returns ephemeralMessage with lat.md update reminder', async () => {
      const input = JSON.stringify({
        conversationId: 'test-conv-id',
        user_prompt: 'Hello lat',
      });
      const output = await handleAntigravityPreInvocation(input, false);
      expect(output.injectSteps).toHaveLength(1);
      expect(output.injectSteps[0].ephemeralMessage).toContain('lat.md/');
      expect(output.injectSteps[0].ephemeralMessage).toContain('lat search');
    });

    it('fails open on corrupted json input', async () => {
      const output = await handleAntigravityPreInvocation('not-json{', false);
      expect(output.injectSteps).toBeDefined();
    });
  });

  describe('handleAntigravityPreToolUse', () => {
    it('allows non-edit tools', async () => {
      const input = JSON.stringify({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'ls' },
        },
      });
      const output = await handleAntigravityPreToolUse(input, false);
      expect(output.decision).toBe('allow');
    });

    it('allows clean code edits without rationale comments', async () => {
      const input = JSON.stringify({
        toolCall: {
          name: 'write_to_file',
          args: {
            TargetFile: '/path/to/file.ts',
            CodeContent: 'export const value = 42;\n',
          },
        },
      });
      const output = await handleAntigravityPreToolUse(input, false);
      expect(output.decision).toBe('allow');
    });

    it('denies edits containing multi-line rationale comments in replace_file_content', async () => {
      const commentProse =
        '// We decided to use 42 because\n' +
        '// the upstream service demands an integer\n' +
        '// and previous attempts failed with timeout.\n';
      const input = JSON.stringify({
        toolCall: {
          name: 'replace_file_content',
          args: {
            TargetFile: '/path/to/service.ts',
            TargetContent: 'const old = 1;\n',
            ReplacementContent: commentProse + 'export const val = 42;\n',
          },
        },
      });
      const output = await handleAntigravityPreToolUse(input, false);
      expect(output.decision).toBe('deny');
      expect(output.reason).toContain('Blocked by the lat.md comment convention');
      expect(output.reason).toContain('Put the reasoning in a lat.md/ section');
    });

    it('denies writes containing multi-line rationale comments in write_to_file', async () => {
      const commentProse =
        '// We decided to use 42 because\n' +
        '// the upstream service demands an integer\n' +
        '// and previous attempts failed with timeout.\n';
      const input = JSON.stringify({
        toolCall: {
          name: 'write_to_file',
          args: {
            TargetFile: '/path/to/service.ts',
            CodeContent: commentProse + 'export const val = 42;\n',
          },
        },
      });
      const output = await handleAntigravityPreToolUse(input, false);
      expect(output.decision).toBe('deny');
    });

    it('fails open on malformed json', async () => {
      const output = await handleAntigravityPreToolUse('invalid-json', false);
      expect(output.decision).toBe('allow');
    });

    it('handles namespaced tool name and relative file path', async () => {
      const commentProse =
        '// We decided to use 42 because\n' +
        '// the upstream service demands an integer\n' +
        '// and previous attempts failed with timeout.\n';
      const input = JSON.stringify({
        toolCall: {
          name: 'default_api:replace_file_content',
          args: {
            TargetFile: 'src/service.ts',
            TargetContent: 'const old = 1;\n',
            ReplacementContent: commentProse + 'export const val = 42;\n',
          },
        },
        workspacePaths: ['/fake/project'],
      });
      const output = await handleAntigravityPreToolUse(input, false);
      expect(output.decision).toBe('deny');
    });
  });

  describe('handleAntigravityPostToolUse', () => {
    it('returns empty object and fails open', async () => {
      const output = await handleAntigravityPostToolUse('{}', false);
      expect(output).toEqual({});
    });
  });

  describe('handleAntigravityStop', () => {
    it('does not continue if executionNum > 1 to avoid infinite loop', async () => {
      const input = JSON.stringify({ executionNum: 2 });
      const output = await handleAntigravityStop(input, false);
      expect(output.decision).toBeUndefined();
    });

    it('does not continue if execution_num > 1 (snake_case) to avoid loop', async () => {
      const input = JSON.stringify({ execution_num: 3 });
      const output = await handleAntigravityStop(input, false);
      expect(output.decision).toBeUndefined();
    });

    it('does not continue if stop_hook_active is true', async () => {
      const input = JSON.stringify({ stop_hook_active: true });
      const output = await handleAntigravityStop(input, false);
      expect(output.decision).toBeUndefined();
    });

    describe('with a failing lat check', () => {
      async function withBrokenProject(
        options: {
          commitHooks: boolean;
          git?: boolean;
          validation?: InitValidation;
          malformedInitMeta?: boolean;
        },
        run: (projectDir: string) => Promise<void>,
      ) {
        const projectDir = mkdtempSync(join(tmpdir(), 'lat-agy-stop-'));
        try {
          if (options.git) {
            execFileSync('git', ['-c', 'init.templateDir=', 'init', '-q'], {
              cwd: projectDir,
              stdio: 'pipe',
            });
          }
          const latDir = join(projectDir, 'lat.md');
          mkdirSync(latDir);
          writeFileSync(
            join(latDir, 'notes.md'),
            '# Notes\n\nSee [[missing#Nowhere]].\n',
          );
          writeExperiments(projectDir, { 'commit-hooks': options.commitHooks });
          if (options.validation) {
            writeInitMeta(latDir, {}, options.validation);
          } else if (options.malformedInitMeta) {
            mkdirSync(join(latDir, '.cache'), { recursive: true });
            writeFileSync(join(latDir, '.cache', 'lat_init.json'), '{invalid');
          }
          await run(projectDir);
        } finally {
          rmSync(projectDir, { recursive: true, force: true });
        }
      }

      it('allows the stop when commit-hooks is enabled inside a Git worktree', () =>
        withBrokenProject({ commitHooks: true, git: true }, async (projectDir) => {
          const input = JSON.stringify({ workspacePaths: [projectDir] });
          const output = await handleAntigravityStop(input, false);
          expect(output).toEqual({});
        }));

      it('continues with a reason when commit-hooks is enabled outside Git without manual opt-out', () =>
        withBrokenProject({ commitHooks: true, git: false }, async (projectDir) => {
          const input = JSON.stringify({ workspacePaths: [projectDir] });
          const output = await handleAntigravityStop(input, false);
          expect(output.decision).toBe('continue');
          expect(output.reason).toBeTruthy();

          const claude = runCliHook('claude', 'Stop', projectDir);
          expect(claude.exitCode).toBe(0);
          expect(JSON.parse(claude.stdout).decision).toBe('block');
        }));

      it('allows Antigravity Stop and silences claude/codex/cursor stop when validation is manual outside Git', () =>
        withBrokenProject(
          { commitHooks: true, git: false, validation: 'manual' },
          async (projectDir) => {
            expect(isManualValidationOptOut(join(projectDir, 'lat.md'))).toBe(
              true,
            );
            const input = JSON.stringify({ workspacePaths: [projectDir] });
            const output = await handleAntigravityStop(input, false);
            expect(output).toEqual({});

            for (const [agent, event] of [
              ['claude', 'Stop'],
              ['codex', 'Stop'],
              ['cursor', 'stop'],
            ] as const) {
              const res = runCliHook(agent, event, projectDir);
              expect(res.exitCode).toBe(0);
              expect(res.stdout + res.stderr).toBe('');
            }
          },
        ));

      it('continues and blocks when validation is completion outside Git', () =>
        withBrokenProject(
          { commitHooks: true, git: false, validation: 'completion' },
          async (projectDir) => {
            expect(isManualValidationOptOut(join(projectDir, 'lat.md'))).toBe(
              false,
            );
            const input = JSON.stringify({ workspacePaths: [projectDir] });
            const output = await handleAntigravityStop(input, false);
            expect(output.decision).toBe('continue');
            expect(output.reason).toBeTruthy();

            const claude = runCliHook('claude', 'Stop', projectDir);
            expect(claude.exitCode).toBe(0);
            expect(JSON.parse(claude.stdout).decision).toBe('block');

            const codex = runCliHook('codex', 'Stop', projectDir);
            expect(codex.exitCode).toBe(0);
            expect(JSON.parse(codex.stdout).decision).toBe('block');

            const cursor = runCliHook('cursor', 'stop', projectDir);
            expect(cursor.exitCode).toBe(0);
            expect(JSON.parse(cursor.stdout).followup_message).toContain(
              'lat check',
            );
          },
        ));

      it('continues and blocks when commit-hooks is disabled even with stale manual validation', () =>
        withBrokenProject(
          { commitHooks: false, git: false, validation: 'manual' },
          async (projectDir) => {
            expect(isManualValidationOptOut(join(projectDir, 'lat.md'))).toBe(
              false,
            );
            const input = JSON.stringify({ workspacePaths: [projectDir] });
            const output = await handleAntigravityStop(input, false);
            expect(output.decision).toBe('continue');
            expect(output.reason).toBeTruthy();

            const claude = runCliHook('claude', 'Stop', projectDir);
            expect(claude.exitCode).toBe(0);
            expect(JSON.parse(claude.stdout).decision).toBe('block');
          },
        ));

      it('returns false from isManualValidationOptOut on null latDir or malformed lat_init.json', () =>
        withBrokenProject(
          { commitHooks: true, git: false, malformedInitMeta: true },
          async (projectDir) => {
            expect(isManualValidationOptOut(null)).toBe(false);
            expect(isManualValidationOptOut(join(projectDir, 'lat.md'))).toBe(
              false,
            );
            const input = JSON.stringify({ workspacePaths: [projectDir] });
            const output = await handleAntigravityStop(input, false);
            expect(output.decision).toBe('continue');
          },
        ));

      it('continues with a reason when the experiment is disabled', () =>
        withBrokenProject({ commitHooks: false, git: true }, async (projectDir) => {
          const input = JSON.stringify({ workspacePaths: [projectDir] });
          const output = await handleAntigravityStop(input, false);
          expect(output.decision).toBe('continue');
          expect(output.reason).toBeTruthy();
        }));
    });
  });

  describe('handleAntigravityHook', () => {
    it('dispatches case-insensitively', async () => {
      await expect(
        handleAntigravityHook('posttooluse', '{}'),
      ).resolves.toBeUndefined();
    });
  });

  describe('hookCmd dispatch', () => {
    it('dispatches antigravity and gemini events in hookCmd', async () => {
      const { hookCmd } = await import('../src/cli/hook.js');
      await expect(hookCmd('antigravity', 'PostToolUse')).resolves.toBeUndefined();
      await expect(hookCmd('gemini', 'PostToolUse')).resolves.toBeUndefined();
    });
  });
});
