import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import {
  buildLinks,
  linkGeneration,
  publishLinks,
  readLinks,
  expandSubjects,
} from '../src/fork/memory/links.js';
import { withDb } from '../src/fork/memory/db.js';
import { rmDirBestEffort } from './util.js';

let root: string, home: string, scope: MemoryScope;
const target = 'a.ts#App#go';
const write = (file: string, text: string) =>
  writeFileSync(join(root, file), text);
const deadline = () => Date.now() + 5000;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'links-'));
  vi.stubEnv('HOME', home);
  root = join(home, 'repo');
  mkdirSync(join(root, 'lat.md/tests'), { recursive: true });
  write('a.ts', 'class App {\n // @lat: [[rule#Rule]]\n go() {}\n}');
  write(
    'lat.md/rule.md',
    '# Rule\n\nPrivate excerpt [[./a.ts#App#go]] [[out#Out]]',
  );
  write('lat.md/tests/in.md', '# In\n\n[[rule#Rule]]');
  write('lat.md/tests/out.md', '# Out');
  scope = resolveScope(root)!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmDirBestEffort(home);
});
const generation = () => linkGeneration(scope, target, deadline())!;
const build = () => buildLinks(scope, target, generation());
const expand = () =>
  withDb(scope, deadline(), (db) =>
    expandSubjects(db, scope, ['a.ts'], 5, deadline()),
  );
it('bypasses cached links when Git uses an alternate index', async () => {
  const value = (await build())!;
  withDb(scope, deadline(), (db) => publishLinks(db, scope, value, deadline()));
  expect(expand()).toContain('lat.md/rule#Rule');
  vi.stubEnv('GIT_INDEX_FILE', join(home, 'alternate-index'));
  expect(generation()).toBeNull();
  expect(expand()).toEqual(['a.ts']);
});

it('reads indexed relationships in another process and drops deleted links without a commit', async () => {
  const value = (await build())!;
  expect(value.direct[0].sources).toEqual(['wiki link', '@lat']);
  expect(value.specs.map((x) => x.section.id).sort()).toEqual([
    'lat.md/tests/in#In',
    'lat.md/tests/out#Out',
  ]);
  expect(JSON.stringify(value)).not.toContain('Private excerpt');
  expect(expand()).toEqual(['a.ts']);
  expect(
    withDb(scope, deadline(), (db) =>
      publishLinks(db, scope, value, deadline()),
    ),
  ).toBe(true);
  expect(expand()).toContain('lat.md/rule#Rule');
  const script = `
 import {withDb} from './src/fork/memory/db.ts';
 import {readLinks} from './src/fork/memory/links.ts';
 const scope=${JSON.stringify(scope)};
 console.log(JSON.stringify(withDb(scope,Date.now()+5000,db=>readLinks(db,scope,'${target}','${value.generation}',Date.now()+5000))));
 `;
  expect(
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        { encoding: 'utf8' },
      ),
    ),
  ).toEqual(value);
  write('a.ts', 'class App { go() {} }');
  expect(expand()).toEqual(['a.ts']);
  expect(
    withDb(scope, deadline(), (db) =>
      readLinks(db, scope, target, value.generation, deadline()),
    ),
  ).toBeNull();
  expect((await build())!.direct[0].sources).toEqual(['wiki link']);
});
it('rejects stale publication on additions, removals, renames and configuration changes', async () => {
  const value = (await build())!;
  for (const edit of [
    () => write('lat.md/new.md', '# New\n\n[[a.ts#App#go]]'),
    () =>
      renameSync(join(root, 'lat.md/new.md'), join(root, 'lat.md/other.md')),
    () => unlinkSync(join(root, 'lat.md/rule.md')),
    () => write('.gitignore', 'a.ts'),
  ]) {
    const before = generation();
    edit();
    expect(generation()).not.toBe(before);
    expect(
      withDb(scope, deadline(), (db) =>
        publishLinks(db, scope, value, deadline()),
      ),
    ).toBe(false);
  }
});
it('bypasses cached parent links when an ancestor becomes a nested project', async () => {
  mkdirSync(join(root, 'pkg/src'), { recursive: true });
  renameSync(join(root, 'a.ts'), join(root, 'pkg/src/a.ts'));
  const nested = 'pkg/src/' + target;
  const before = linkGeneration(scope, nested, deadline())!;
  const value = (await buildLinks(scope, nested, before))!;
  expect(value.direct[0].sources).toEqual(['@lat']);
  expect(
    withDb(scope, deadline(), (db) =>
      publishLinks(db, scope, value, deadline()),
    ),
  ).toBe(true);
  const read = () =>
    withDb(scope, deadline(), (db) =>
      readLinks(db, scope, nested, before, deadline()),
    );
  expect(read()).toEqual(value);
  mkdirSync(join(root, 'pkg/lat.md'));
  write('pkg/lat.md/index.md', '# Nested');
  expect(read()).toBeNull();
  expect(linkGeneration(scope, nested, deadline())).toBeNull();
});
it('rejects ambiguous declarations', async () => {
  write('a.ts', 'class App { get go(){return 1} set go(x:number){} }');
  await expect(build()).rejects.toThrow('ambiguous symbol');
});
it('follows the separate index in a linked worktree', () => {
  const git = join(home, 'metadata');
  mkdirSync(git);
  write('.git', 'gitdir: ' + git + '\n');
  const before = generation();
  expect(before).toBeTruthy();
  writeFileSync(join(git, 'index'), 'changed');
  expect(generation()).not.toBe(before);
});
it('does not publish when a generation cannot be determined', async () => {
  const value = (await build())!;
  unlinkSync(join(root, 'a.ts'));
  const missing = linkGeneration(scope, target, deadline());
  expect(missing).toBeNull();
  expect(
    withDb(scope, deadline(), (db) =>
      publishLinks(db, scope, { ...value, generation: missing! }, deadline()),
    ),
  ).toBe(false);
});
it('expires both evidence and edges, with a bounded exact-only fallback', async () => {
  const value = (await build())!;
  expect(
    withDb(scope, deadline(), (db) => {
      publishLinks(db, scope, value, deadline());
      return expandSubjects(db, scope, ['a.ts'], 2, deadline());
    }),
  ).toHaveLength(2);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 3600001);
  try {
    expect(expand()).toEqual(['a.ts']);
    expect(
      withDb(scope, deadline(), (db) =>
        readLinks(db, scope, target, value.generation, deadline()),
      ),
    ).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});
