import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, test, vi } from 'vitest';
import {
  registerHistoryCommand,
  searchInput,
} from '../src/fork/memory/history-cli.js';
import { eventFilePath } from '../src/fork/usage/writer.js';
import { rmDirBestEffort } from './util.js';

vi.mock('../src/fork/memory/bd-history.js', () => ({
  bdHistory: () => ({
    source: 'beads',
    status: () => 'ready',
    scan: () => [
      {
        key: 'bd-1',
        revision: 'v1',
        observedAt: Date.now(),
        text: 'sentinel result',
      },
    ],
    valid: () => true,
  }),
}));

test('CLI and MCP reject unsupported search terms before querying history', () => {
  const terms = Array(64).fill('a').join('\t');
  expect(searchInput.terms.safeParse(terms).success).toBe(true);
  expect(searchInput.terms.safeParse(terms + ' b').success).toBe(false);
  expect(searchInput.terms.safeParse('a\0b').success).toBe(false);
});

test('cold search combines sources and applies filters before the limit without a graph', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'lat-search-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmDirBestEffort(home);
  });
  vi.stubEnv('HOME', home);
  const root = join(home, 'project');
  function git(...args: string[]) {
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'commit.gpgSign=false',
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@example.org',
        ...args,
      ],
      { env: { ...process.env, GIT_COMMITTER_DATE: '2025-04-25T12:00:00Z' } },
    );
  }
  mkdirSync(root);
  git('init', '-q');
  writeFileSync(join(root, 'a.ts'), 'export {};');
  git('add', 'a.ts');
  git('commit', '-qm', 'sentinel "hostile"\x1b[31m');
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  async function search(...args: string[]) {
    const program = new Command().option('--dir <path>');
    registerHistoryCommand(program);
    await program.parseAsync(
      ['--dir', root, 'history', 'search', 'sentinel', ...args],
      { from: 'user' },
    );
    const text = out.mock.calls.at(-1)![0];
    expect(text).not.toContain('\x1b');
    return JSON.parse(text);
  }
  const all = await search();
  expect(all.hits).toMatchObject([
    {
      source: 'beads',
      id: expect.stringMatching(/^beads_/),
      observedAt: expect.any(Number),
    },
    {
      source: 'git',
      id: expect.stringMatching(/^git_/),
      text: expect.stringContaining('hostile'),
    },
  ]);
  expect(all.sources).toContainEqual({ source: 'codex', state: 'disabled' });
  expect((await search('--file', 'a.ts', '--limit', '1')).hits).toEqual([
    all.hits[1],
  ]);
  expect(
    (await search('--source', 'git', '--since', '2025-04-26')).hits,
  ).toEqual([]);
  expect((await search('--until', '2025-04-26')).hits).toEqual([all.hits[1]]);
  mkdirSync(join(root, 'lat.md'));
  const raw = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/index.ts',
      '--dir',
      root,
      'history',
      'search',
      'sentinel',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, LAT_USAGE: '1', BEADS_DIR: '' },
    },
  );
  expect(JSON.parse(raw).sources).toContainEqual({
    source: 'beads',
    state: 'unavailable',
  });
  expect(raw).toContain('hostile');
  const event = readFileSync(
    eventFilePath(root, new Date().toISOString()),
    'utf8',
  );
  expect(event).toContain('history search');
  expect(event).not.toMatch(/sentinel|hostile|git_[0-9a-f]{64}/);
}, 60000);
