import {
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
    await program.parseAsync(['--dir', dir, 'history', ...args], {
      from: 'user',
    });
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
