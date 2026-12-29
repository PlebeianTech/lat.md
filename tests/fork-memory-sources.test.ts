import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, test, vi } from 'vitest';
import { registerForkCli } from '../src/fork/usage/cli-registration.js';
import { rmDirBestEffort } from './util.js';

test('sources distinguishes availability without rebuilding or granting access', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'lat-sources-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmDirBestEffort(home);
  });
  vi.stubEnv('HOME', home);
  vi.stubEnv('BEADS_DIR', undefined);
  const root = join(home, 'repo');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'commit.gpgSign=false',
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.org',
    'commit',
    '-qm',
    'initial',
    '--allow-empty',
  ]);
  const program = new Command().option('--dir <path>');
  registerForkCli(program);
  expect(program.helpInformation()).toMatch(/^  sources\s/m);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  await program.parseAsync(['--dir', root, 'sources'], { from: 'user' });
  const raw = out.mock.calls.at(-1)![0];
  expect(raw).not.toContain(home);
  expect(JSON.parse(raw)).toEqual(
    expect.arrayContaining([
      { source: 'git', state: 'unindexed' },
      { source: 'beads', state: 'unavailable' },
      { source: 'codex', state: 'disabled' },
      { source: 'claude', state: 'disabled' },
    ]),
  );
  expect(
    readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((p) =>
      p.endsWith('.db'),
    ),
  ).toEqual([]);
  mkdirSync(join(root, 'lat.md'));
  const external = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/index.ts',
      '--dir',
      root,
      'external',
      'list',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(external)).toEqual([]);
}, 60000);
