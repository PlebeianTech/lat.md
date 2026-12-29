import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, test, vi } from 'vitest';
import { registerHistoryCommand } from '../src/fork/memory/history-cli.js';
import { registerSourcesCommand } from '../src/fork/memory/sources-cli.js';
import { clearHistoryHost } from './fork-memory-host.js';
import { rmDirBestEffort } from './util.js';

test('read enforces worktree, session, availability and current grant', async ({
  onTestFinished,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lat-read-')));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmDirBestEffort(home);
  });
  clearHistoryHost();
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  const root = join(home, 'repo');
  const other = join(home, 'other');
  mkdirSync(root);
  mkdirSync(other);
  const dir = join(
    home,
    '.claude',
    'projects',
    root.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  mkdirSync(dir, { recursive: true });
  function session(sessionId: string, errors: string[]) {
    const file = join(dir, sessionId + '.jsonl');
    const lines = errors.flatMap((error, id) => {
      const stamp = {
        cwd: root,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 2, 1, 0, 0, id)).toISOString(),
      };
      return [
        {
          ...stamp,
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 't' + id,
                name: 'Bash',
                input: { command: 'echo SECRET' },
              },
            ],
          },
        },
        {
          ...stamp,
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 't' + id,
                is_error: true,
                content: 'Exit code 1\nerror ' + error + ' SECRET',
              },
            ],
          },
        },
      ];
    });
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  }
  const file = session('one', ['TS1234', 'TS1235', 'TS1236']);
  session('two', ['TS9999']);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  async function run(dir: string, ...args: string[]) {
    const program = new Command()
      .exitOverride()
      .configureOutput({ writeErr: () => {} })
      .option('--dir <path>');
    registerHistoryCommand(program);
    registerSourcesCommand(program);
    await program.parseAsync(
      ['--dir', dir, ...(args[0] === 'sources' ? args : ['history', ...args])],
      {
        from: 'user',
      },
    );
    const text = out.mock.calls.at(-1)![0];
    expect(text).not.toContain('SECRET');
    return JSON.parse(text);
  }
  const fake = 'claude_' + '0'.repeat(64);
  expect((await run(root, 'read', fake)).hits).toEqual([]);
  await expect(run(root, 'read', '../../etc/passwd')).rejects.toThrow();
  await expect(run(root, 'read', fake, '--before', '11')).rejects.toThrow();
  await run(root, 'enable', 'claude');
  const [hit] = (await run(root, 'search', 'TS1235', '--source', 'claude'))
    .hits;
  vi.stubEnv('LAT_MEMORY', '0');
  expect(
    (await run(root, 'search', 'TS1235', '--source', 'claude')).hits,
  ).toEqual([hit]);
  vi.stubEnv('CURSOR_AGENT', '1');
  expect((await run(root, 'read', hit.id)).hits).toEqual([]);
  vi.stubEnv('CURSOR_AGENT', undefined);
  vi.stubEnv('CODEX_THREAD_ID', 'thread');
  expect((await run(root, 'read', hit.id)).hits).toEqual([]);
  expect(
    (await run(root, 'search', 'TS1235', '--source', 'claude')).hits,
  ).toEqual([]);
  expect(await run(root, 'sources')).toContainEqual({
    source: 'claude',
    state: 'disabled',
  });
  await expect(run(root, 'disable', 'claude')).rejects.toThrow();
  vi.stubEnv('CLAUDECODE', '1');
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session');
  expect((await run(root, 'read', hit.id)).hits).toEqual([]);
  await expect(run(root, 'enable', 'codex')).rejects.toThrow();
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  await expect(run(root, 'enable', 'codex')).rejects.toThrow();
  vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', '1');
  vi.stubEnv('OPENCODE', '1');
  expect((await run(root, 'read', hit.id)).hits).toEqual([]);
  vi.stubEnv('OPENCODE', undefined);
  appendFileSync(file, '{"type":"assistant","text":"SECRET"}\n');
  const result = await run(
    root,
    'read',
    hit.id,
    '--before',
    '10',
    '--after',
    '10',
  );
  expect(
    result.hits.map((h: { fact: { errorKey: string } }) => h.fact.errorKey),
  ).toEqual(['TS1234', 'TS1235', 'TS1236']);
  expect(result.hits[1]).toMatchObject({
    id: hit.id,
    observedAt: hit.observedAt,
    source: 'claude',
  });
  await expect(run(root, 'enable', 'claude')).rejects.toThrow();
  vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', undefined);
  vi.stubEnv('CLAUDECODE', undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  await run(other, 'enable', 'claude');
  expect((await run(other, 'read', hit.id)).hits).toEqual([]);
  await run(root, 'disable', 'claude');
  expect((await run(root, 'read', hit.id)).hits).toEqual([]);
  await run(root, 'enable', 'claude');
  const [next] = (await run(root, 'search', 'TS1235', '--source', 'claude'))
    .hits;
  unlinkSync(file);
  expect((await run(root, 'read', next.id)).hits).toEqual([]);
});
