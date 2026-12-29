import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, test, vi } from 'vitest';
import { registerHistoryCommand } from '../src/fork/memory/history-cli.js';
import { clearHistoryHost } from './fork-memory-host.js';
import { rmDirBestEffort } from './util.js';

test('lat history requires a known provider and revokes its grant without a graph', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'lat-manage-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmDirBestEffort(home);
  });
  clearHistoryHost();
  vi.stubEnv('HOME', home);
  vi.stubEnv('LAT_USAGE', '1');
  const root = join(home, 'project');
  mkdirSync(root);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  async function run(...args: string[]) {
    const program = new Command()
      .exitOverride()
      .configureOutput({ writeErr: () => {} })
      .option('--dir <path>');
    registerHistoryCommand(program);
    await program.parseAsync(['--dir', root, 'history', ...args], {
      from: 'user',
    });
    const text = out.mock.calls.at(-1)![0];
    expect(text).not.toContain(home);
    return JSON.parse(text);
  }
  await expect(run('enable', 'other')).rejects.toThrow();
  await expect(run('enable')).rejects.toThrow();
  expect((await run('status', 'codex')).enabled).toBe(false);
  const response = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/index.ts',
      '--dir',
      root,
      'history',
      'enable',
      'codex',
    ],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(response)).toMatchObject({
    provider: 'codex',
    enabled: true,
    message: expect.stringMatching(/model|hosted/i),
  });
  expect((await run('status', 'codex')).enabled).toBe(true);
  expect((await run('status', 'claude')).enabled).toBe(false);
  for (const [key, value] of Object.entries({
    OPENCODE: '1',
    GEMINI_CLI: '1',
    CURSOR_AGENT: '1',
    AI_AGENT: 'codex',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_SESSION_ID: 'session',
    CODEX_CI: '1',
  })) {
    vi.stubEnv(key, value);
    expect((await run('status', 'codex')).enabled, key).toBe(false);
    await expect(run('purge', 'codex')).rejects.toThrow();
    vi.stubEnv(key, undefined);
  }
  expect((await run('disable', 'codex')).enabled).toBe(false);
  expect((await run('status', 'codex')).enabled).toBe(false);
  expect((await run('purge', 'codex')).enabled).toBe(false);
}, 60000);
