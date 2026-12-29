import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  writeFileSync(join(root, 'git'), '#!/bin/sh\nexec sleep 5\n', {
    mode: 0o755,
  });
  vi.stubEnv('PATH', root + ':' + process.env.PATH);
  expect(gitHistory(resolveScope(root)!, 30).status()).toBe('unavailable');
});
