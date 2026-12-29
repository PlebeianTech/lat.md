import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { searchHistory } from '../src/fork/memory/catalog.js';
import { gitHistory } from '../src/fork/memory/git-history.js';
import { resolveScope } from '../src/fork/memory/scope.js';

let root: string, home: string;
function git(...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}
function commit(name: string) {
  writeFileSync(join(root, name), 'patch material');
  git('add', '--', name);
  git('commit', '-qm', 'Untrusted ' + name);
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'git-history-'));
  vi.stubEnv('HOME', home);
  root = join(home, 'repo');
  mkdirSync(root);
  git('init', '-qb', 'main');
  git('config', 'user.email', 'fixture@example.org');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgSign', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('matches earlier changes but stops expanding unreachable revisions on checkout', () => {
  commit('--help');
  git('switch', '-qc', 'topic');
  commit('topic.ts');
  const provider = gitHistory(resolveScope(root)!);
  const [topic, earlier] = provider.scan();
  expect(earlier.files).toEqual(['--help']);
  expect(earlier.text).toContain('Untrusted --help');
  expect(topic.fact).toMatchObject({
    provider: 'git',
    path: 'topic.ts',
    revision: topic.revision,
  });
  expect(JSON.stringify(topic.fact)).not.toContain('Untrusted');
  expect(provider.read!(topic)).toContain('+patch material');
  git('switch', '-q', 'main');
  expect(provider.valid(topic, Date.now() + 1000)).toBe(false);
  expect(provider.read!(topic)).not.toContain('patch material');
  expect(provider.scan()).toEqual([earlier]);
  expect(provider.valid({ ...earlier, key: '--help' }, Date.now() + 1000)).toBe(
    false,
  );
});
it('handles unborn HEAD, shallow history and timeouts without network access', () => {
  const provider = gitHistory(resolveScope(root)!);
  expect(provider.scan()).toEqual([]);
  commit('first');
  commit('second');
  writeFileSync(join(root, '.git', 'shallow'), git('rev-parse', 'HEAD'));
  const shallow = provider.scan();
  expect(shallow).toHaveLength(1);
  expect(shallow[0].files).toEqual([]);
  expect(provider.read!(shallow[0])).toBe('');
  const query = { source: 'git' as const, file: 'second' };
  expect(searchHistory(resolveScope(root)!, query)).toMatchObject({
    hits: [],
    partial: true,
    sources: [{ source: 'git', state: 'partial' }],
  });
  rmSync(join(root, '.git', 'shallow'));
  expect(provider.scan()).toHaveLength(2);
  expect(provider.truncated).toBe(false);
  writeFileSync(join(root, 'git'), '#!/bin/sh\nexec sleep 5\n', {
    mode: 0o755,
  });
  vi.stubEnv('PATH', root + ':' + process.env.PATH);
  expect(gitHistory(resolveScope(root)!, 30).status()).toBe('unavailable');
});

it('reports partial coverage even when an earlier date filter excludes all indexed commits', () => {
  const commits = Array.from(
    { length: 1001 },
    (_, i) =>
      `commit refs/heads/main\ncommitter Fixture <fixture@example.org> ${1700000000 + i} +0000\ndata 5\nentry\n\n`,
  ).join('');
  execFileSync('git', ['fast-import', '--quiet'], {
    cwd: root,
    input: commits,
  });
  const scope = resolveScope(root)!;
  const query = { source: 'git' as const, until: 1700000000000 };
  expect(searchHistory(scope, query)).toMatchObject({
    hits: [],
    partial: true,
    sources: [{ source: 'git', state: 'partial' }],
  });
  git('reset', '--soft', 'HEAD~1');
  const complete = searchHistory(scope, query);
  expect(complete.hits).toHaveLength(1);
  expect(complete.partial).toBe(false);
});

it('indexes only paths changed from every parent of a merge', () => {
  commit('base');
  git('switch', '-qc', 'topic');
  commit('topic');
  git('switch', '-q', 'main');
  commit('main');
  git('merge', '-q', '--no-commit', 'topic');
  commit('resolution.ts');
  git('switch', '-qc', 'other');
  commit('other');
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'clean merge', 'other');

  const scope = resolveScope(root)!;
  const provider = gitHistory(scope);
  const commits = provider.scan();
  expect(commits).toHaveLength(6);
  expect(commits[0].files).toEqual([]);
  const merge = commits.find((record) =>
    record.text?.includes('resolution.ts'),
  )!;
  expect(provider.read!(merge)).toContain('resolution.ts');
  expect(merge.files).toEqual(['resolution.ts']);
  expect(
    searchHistory(scope, { source: 'git', file: 'resolution.ts' }).hits,
  ).toHaveLength(1);
});
