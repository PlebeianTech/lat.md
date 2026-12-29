import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { rmDirBestEffort } from './util.js';

test('lat history requires a known provider and revokes its grant without a graph', ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'lat-manage-'));
  onTestFinished(() => rmDirBestEffort(home));
  const root = join(home, 'project');
  mkdirSync(root);
  function run(...args: string[]) {
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/cli/index.ts',
        '--dir',
        root,
        'history',
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, LAT_USAGE: '1' },
      },
    );
  }
  expect(run('enable', 'other').status).toBe(1);
  expect(run('enable').status).toBe(1);
  function operation(action: string, provider = 'codex') {
    const result = run(action, provider);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(home);
    return JSON.parse(result.stdout);
  }
  expect(operation('status').enabled).toBe(false);
  expect(operation('enable')).toMatchObject({
    provider: 'codex',
    enabled: true,
    message: expect.stringMatching(/model|hosted/i),
  });
  expect(operation('status').enabled).toBe(true);
  expect(operation('status', 'claude').enabled).toBe(false);
  expect(operation('disable').enabled).toBe(false);
  expect(operation('status').enabled).toBe(false);
  expect(operation('purge').enabled).toBe(false);
}, 90000);
