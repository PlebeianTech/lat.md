import { realpathSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmDirBestEffort } from './util.js';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  activeInterests,
  trackInterests,
} from '../src/fork/memory/interests.js';
import {
  buildLinks,
  linkGeneration,
  publishLinks,
} from '../src/fork/memory/links.js';
import type { MemoryScope } from '../src/fork/memory/scope.js';

let db: DatabaseSync;
const scope: MemoryScope = {
  projectKey: 'project',
  key: 'key',
  root: '/project',
  dir: '/memory',
  provider: 'codex',
  recipient: 'a',
};
const b = { ...scope, recipient: 'b' },
  c = { ...scope, recipient: 'c' };
const read = (agent: MemoryScope, now = 1) =>
  activeInterests(db, agent, Date.now() + 1000, now);
beforeEach(() => {
  db = new DatabaseSync(':memory:');
});
afterEach(() => db.close());

it('matches two siblings via one common section and drops the edge on invalidation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'interests-')));
  try {
    const left = { ...scope, root },
      right = { ...b, root };
    mkdirSync(join(root, 'lat.md'));
    const doc = join(root, 'lat.md', 'rules.md');
    writeFileSync(doc, '# Rules\n\n[[./a.ts#left]] and [[./b.ts#right]]');
    const deadline = () => Date.now() + 5000;
    for (const [file, symbol] of [
      ['a.ts', 'left'],
      ['b.ts', 'right'],
    ]) {
      writeFileSync(join(root, file), 'export function ' + symbol + '() {}');
      const target = file + '#' + symbol;
      const generation = linkGeneration(left, target, deadline())!;
      const links = await buildLinks(left, target, generation);
      expect(publishLinks(db, left, links!, deadline())).toBe(true);
    }
    trackInterests(db, left, ['a.ts'], 1);
    trackInterests(db, right, ['b.ts'], 1);
    trackInterests(db, c, ['other/a.ts'], 1);
    expect(read(left)).toContain('lat.md/rules#Rules');
    expect(read(right)).toContain('lat.md/rules#Rules');
    expect(read(c)).toEqual(['other/a.ts']);
    writeFileSync(doc, '# Rules');
    expect(read(right)).toEqual(['b.ts']);
  } finally {
    rmDirBestEffort(root);
  }
}, 60_000);

it('keeps exact subjects on a cold index, bounds fanout and expires idle interests independently', () => {
  trackInterests(
    db,
    scope,
    ['src/', 'src/test.ts', 'ENOENT', 'src/test.ts#run'],
    1,
  );
  expect(read(scope)).toEqual(['ENOENT', 'src/test.ts', 'src/test.ts#run']);
  expect(read({ ...scope, key: 'other' })).toEqual([]);
  expect(read({ ...scope, recipient: null })).toEqual([]);
  const minute = 60_000;
  trackInterests(db, scope, ['ENOENT'], 10 * minute);
  expect(read(scope, 16 * minute)).toEqual(['ENOENT']);
  expect(read(scope, 30 * minute)).toEqual([]);
  trackInterests(
    db,
    b,
    Array.from({ length: 500 }, (_, i) => 'edge' + i),
    1,
  );
  expect(read(b)).toHaveLength(64);
});
