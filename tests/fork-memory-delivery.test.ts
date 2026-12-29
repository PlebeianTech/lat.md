import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acknowledgeDelivery,
  reserveDelivery,
  type Evidence,
} from '../src/fork/memory/delivery.js';
import {
  makeFact,
  fileRevision,
  type Observation,
} from '../src/fork/memory/facts.js';
import { trackInterests } from '../src/fork/memory/interests.js';
import { appendFact } from '../src/fork/memory/journal.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import { rmDirBestEffort } from './util.js';

let root: string,
  db: DatabaseSync,
  a: MemoryScope,
  b: MemoryScope,
  c: MemoryScope;
const now = Date.now();
const read = (
  scope: MemoryScope,
  extras: Evidence[] = [],
  at = now,
  connection = db,
) => reserveDelivery(connection, scope, Date.now() + 2000, extras, at);
const publish = (id: string, observation: Observation) =>
  appendFact(db, a, makeFact(a, id, now, observation)!, now)!;
const change = (id: string) =>
  publish(id, {
    kind: 'file',
    path: 'a.ts',
    revision: fileRevision(a, 'a.ts')!,
  });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'delivery-'));
  vi.stubEnv('HOME', mkdtempSync(join(root, 'home-')));
  const project = mkdtempSync(join(root, 'project-'));
  writeFileSync(join(project, 'a.ts'), 'export function run() {}');
  const scope = (sessionId: string) =>
    resolveScope(project, { provider: 'codex', sessionId })!;
  a = scope('a');
  b = scope('b');
  c = scope('c');
  db = new DatabaseSync(join(root, 'test.db'));
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmDirBestEffort(root);
});

it('replays earlier facts on a late interest, once per recipient and revision', () => {
  const first = change('first');
  trackInterests(db, b, ['other.ts'], now);
  expect(read(b).items).toEqual([]);
  for (const scope of [a, b, c]) trackInterests(db, scope, ['a.ts'], now);
  expect(read(a).items).toEqual([]);
  expect(read({ ...b, recipient: null }).items).toEqual([]);
  expect(read({ ...b, key: 'another' }).items).toEqual([]);
  const batch = read(b);
  expect(batch.items.map((item) => item.id)).toEqual([first.id]);
  acknowledgeDelivery(db, b, batch.token, [first.id]);
  expect(read(b).items).toEqual([]);
  expect(read(c).items).toHaveLength(1);
  writeFileSync(join(a.root, 'a.ts'), 'new');
  const next = change('next');
  expect(read(b).items.map((item) => item.id)).toEqual([next.id]);
});

it('keeps a dated edit, omits stale symbol references and expires old evidence', () => {
  change('edit');
  publish('symbol', {
    kind: 'symbol',
    path: 'a.ts',
    symbol: 'run',
    revision: fileRevision(a, 'a.ts')!,
  });
  writeFileSync(join(a.root, 'a.ts'), 'removed');
  trackInterests(db, b, ['a.ts'], now);
  expect(read(b).items).toMatchObject([{ fact: { kind: 'file' } }]);
  const later = now + 7 * 86400000;
  trackInterests(db, b, ['a.ts'], later);
  expect(read(b, [], later).items).toEqual([]);
});

it('reserves across connections, releases truncation and retries crash losses', () => {
  const first = change('first');
  writeFileSync(join(a.root, 'a.ts'), 'next');
  const second = change('second');
  trackInterests(db, b, ['a.ts'], now);
  const one = read(b);
  expect(one.items.map((item) => item.id)).toEqual([second.id, first.id]);
  const other = new DatabaseSync(join(root, 'test.db'));
  try {
    expect(read(b, [], now, other).items).toEqual([]);
    acknowledgeDelivery(db, b, one.token, [second.id]);
    const retry = read(b, [], now, other);
    expect(retry.items.map((item) => item.id)).toEqual([first.id]);
    const recovered = read(b, [], now + 60000);
    expect(recovered.items.map((item) => item.id)).toEqual([first.id]);
    acknowledgeDelivery(db, b, retry.token, [first.id]);
    expect(read(b, [], now + 60000).items).toEqual([]);
    acknowledgeDelivery(db, b, recovered.token, []);
    expect(read(b, [], now + 60000).items).toHaveLength(1);
  } finally {
    other.close();
  }
});

it('delivers one earlier failure per trigger, including same-session repeats, without leaking revoked history', () => {
  const failure = { kind: 'exit', exitCode: 1, errorKey: 'ENOENT' } as const;
  const first = publish('first', failure);
  const second = publish('second', failure);
  const extra = [first, second].map(({ id, fact }) => ({
    id,
    fact,
    trigger: 'second',
  }));
  const batch = read(a, extra);
  expect(batch.items.map((item) => item.id)).toEqual([first.id]);
  acknowledgeDelivery(db, a, batch.token, [first.id]);
  expect(read(a, extra).items).toEqual([]);
  expect(
    read(a, [
      {
        ...extra[0],
        trigger: 'third',
        historyId: 'codex_' + 'a'.repeat(64),
        authorized: () => false,
      },
    ]).items,
  ).toEqual([]);
  expect(read(a, [{ ...extra[0], trigger: 'third' }]).items).toHaveLength(1);
});

it('uses only the failure lookup matches at a failed command boundary', () => {
  publish('wrong', { kind: 'exit', exitCode: 1, errorKey: 'ENOENT' });
  trackInterests(db, b, ['ENOENT'], now);
  expect(
    reserveDelivery(db, b, Date.now() + 1000, [], now, true).items,
  ).toEqual([]);
  expect(read(b).items).toHaveLength(1);
});

it('drops a section whose heading survived an edit to its text', () => {
  mkdirSync(join(a.root, 'lat.md'));
  const doc = 'lat.md/rules.md';
  const section = 'lat.md/rules#Rules';
  writeFileSync(join(a.root, doc), '# Rules\nOriginal');
  publish('old', { kind: 'section', section, revision: fileRevision(a, doc)! });
  trackInterests(db, b, [section], now);
  expect(read(b).items).toHaveLength(1);
  writeFileSync(join(a.root, doc), '# Rules\nChanged');
  trackInterests(db, c, [section], now);
  expect(read(c).items).toEqual([]);
});

it('can reach an earlier match behind a full page of self echoes', () => {
  db.exec('PRAGMA synchronous=OFF');
  const first = publish('first', {
    kind: 'exit',
    exitCode: 1,
    errorKey: 'ENOENT',
  });
  trackInterests(db, b, ['ENOENT'], now);
  for (let i = 0; i < 500; i++) {
    const fact = makeFact(b, 'repeat-' + i, now, {
      kind: 'exit',
      exitCode: 1,
      errorKey: 'ENOENT',
    })!;
    appendFact(db, b, fact, now);
  }
  expect(read(b).items.map((item) => item.id)).toEqual([first.id]);
});

it('revalidates an older failure independently of the ordinary delivery page', () => {
  db.exec('PRAGMA synchronous=OFF');
  const prior = publish('failure', {
    kind: 'exit',
    path: 'a.ts',
    revision: '123abcd',
    exitCode: 1,
    errorKey: 'ENOENT',
  });
  trackInterests(db, b, ['a.ts'], now);
  for (let i = 0; i < 500; i++) change('later' + i);
  expect(read(b, [{ ...prior, trigger: 'next' }]).items[0].id).toBe(prior.id);
});

it('suppresses acknowledged sibling failures on ordinary reads but allows new triggers', () => {
  const prior = publish('failure', {
    kind: 'exit',
    path: 'a.ts',
    revision: '123abcd',
    exitCode: 1,
    errorKey: 'ENOENT',
  });
  trackInterests(db, b, ['a.ts'], now);
  const first = read(b, [{ ...prior, trigger: 'next' }]);
  acknowledgeDelivery(db, b, first.token, [prior.id]);
  expect(read(b).items).toEqual([]);
  expect(read(b, [{ ...prior, trigger: 'later' }]).items).toHaveLength(1);
});

it.each(['removed', 'export function run() {return 1}'])(
  'reaches older evidence behind a whole page of stale symbols after edit to %s',
  (text) => {
    db.exec('PRAGMA synchronous=OFF');
    const first = change('first');
    trackInterests(db, b, ['a.ts'], now);
    const revision = fileRevision(a, 'a.ts')!;
    for (let i = 0; i < 500; i++)
      publish('stale' + i, {
        kind: 'symbol',
        path: 'a.ts',
        symbol: 'run',
        revision,
      });
    writeFileSync(join(a.root, 'a.ts'), text);
    expect(read(b).items.map((item) => item.id)).toEqual([first.id]);
  },
);
