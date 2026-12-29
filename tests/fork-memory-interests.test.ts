import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  activeInterests,
  trackInterests,
} from '../src/fork/memory/interests.js';
import { expandSubjects } from '../src/fork/memory/links.js';
import type { MemoryScope } from '../src/fork/memory/scope.js';

vi.mock('../src/fork/memory/links.js', () => ({ expandSubjects: vi.fn() }));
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
  vi.mocked(expandSubjects).mockReturnValue([]);
});
afterEach(() => db.close());

it('matches two siblings via one common section and drops the edge on invalidation', () => {
  vi.mocked(expandSubjects).mockImplementation((_db, _scope, subjects) =>
    subjects.some((s) => ['a.ts', 'b.ts'].includes(s)) ? ['rules#Rules'] : [],
  );
  trackInterests(db, scope, ['a.ts'], 1);
  trackInterests(db, b, ['b.ts'], 1);
  trackInterests(db, c, ['other/a.ts'], 1);
  expect(read(scope)).toEqual(['a.ts', 'rules#Rules']);
  expect(read(b)).toEqual(['b.ts', 'rules#Rules']);
  expect(read(c)).toEqual(['other/a.ts']);
  vi.mocked(expandSubjects).mockReturnValue([]);
  expect(read(b)).toEqual(['b.ts']);
});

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
  vi.mocked(expandSubjects).mockReturnValue(
    Array.from({ length: 500 }, (_, i) => 'edge' + i),
  );
  trackInterests(db, b, ['source.ts'], 1);
  expect(read(b).length).toBeLessThanOrEqual(64);
  expect(read(b)[0]).toBe('source.ts');
});
