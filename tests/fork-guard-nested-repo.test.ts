import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const GUARD = join(REPO_ROOT, 'hooks', 'lat-guard.sh');

const projects: string[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) {
    rmSync(project, { recursive: true, force: true });
  }
});

function makeProject(options: { nestedRepo: boolean }): string {
  const project = mkdtempSync(join(tmpdir(), 'lat-guard-nested-'));
  projects.push(project);
  const docs = join(project, 'lat.md');
  mkdirSync(join(docs, 'other'), { recursive: true });
  for (const name of ['a.md', 'c.md', 'd.md']) {
    writeFileSync(join(docs, 'other', name), `# ${name}\n\nBody.\n`);
  }
  if (options.nestedRepo) mkdirSync(join(docs, '.git'));
  return project;
}

function runGuard(project: string, args: string[]) {
  const env = { ...process.env };
  delete env.LAT_DISABLE;
  return spawnSync('sh', [GUARD, ...args], {
    env: {
      ...env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      CLAUDE_PROJECT_DIR: project,
    },
    cwd: project,
    encoding: 'utf-8',
  });
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

describe('lat-guard.sh with a nested repository', () => {
  // @lat: [[tests/fork-guard-nested-repo#Fork Guard Nested Repo#A nested repository named lat.md is not a docs directory]]
  it('writes nothing when lat.md is a git repository', () => {
    const project = makeProject({ nestedRepo: true });
    const before = listFiles(project);
    runGuard(project, ['check', 'index', '--fix']);
    expect(listFiles(project)).toEqual(before);
  });

  // @lat: [[tests/fork-guard-nested-repo#Fork Guard Nested Repo#A plain lat.md directory is still indexed]]
  it('still writes the missing index for a plain lat.md directory', () => {
    const project = makeProject({ nestedRepo: false });
    runGuard(project, ['check', 'index', '--fix']);
    expect(existsSync(join(project, 'lat.md', 'other', 'other.md'))).toBe(true);
  });

  // @lat: [[tests/fork-guard-nested-repo#Fork Guard Nested Repo#A nested repository gets no init notice]]
  it('prints nothing on UserPromptSubmit when lat.md is a git repository', () => {
    const project = makeProject({ nestedRepo: true });
    const result = runGuard(project, ['hook', 'claude', 'UserPromptSubmit']);
    expect(result.stdout).toBe('');
  });

  // @lat: [[tests/fork-guard-nested-repo#Fork Guard Nested Repo#A project with no lat.md still gets the init notice]]
  it('prints the init notice when there is no lat.md anywhere', () => {
    const project = mkdtempSync(join(tmpdir(), 'lat-guard-empty-'));
    projects.push(project);
    const result = runGuard(project, ['hook', 'claude', 'UserPromptSubmit']);
    expect(result.stdout).toContain('has no `lat.md/` directory');
  });
});

it.each([
  ['@plebeiantech/lat.md', '1.0.0', true],
  ['', '0.13.15-fork.3', true],
  ['', '1.0.0', false],
  ['', '0.13.14', false],
])('checks PATH identity %s for version %s', (identity, version, accepted) => {
  const project = makeProject({ nestedRepo: false });
  writeFileSync(
    join(project, 'lat'),
    `#!/bin/sh
case "$1" in
  --distribution) echo '${identity}';;
  --version) echo '${version}';;
  *) echo dispatched;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    'sh',
    [GUARD, 'hook', 'claude', 'UserPromptSubmit'],
    {
      cwd: project,
      env: {
        PATH: project + ':' + process.env.PATH,
        CLAUDE_PROJECT_DIR: project,
        CLAUDE_PLUGIN_ROOT: project,
      },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(accepted ? 'dispatched' : '');
});

it('identifies Gliary independently of its version number', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/cli/index.ts', '--distribution'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('@plebeiantech/lat.md');
});
