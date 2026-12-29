import {
  existsSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  querySource,
  type HistoryRecord,
  type HistoryProvider,
  type HistoryQuery,
} from '../src/fork/memory/history.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import {
  disableHistory,
  enableHistory,
  historyConsent,
} from '../src/fork/memory/consent.js';
import { makeFact } from '../src/fork/memory/facts.js';

let home: string;
let scope: MemoryScope;
let records: HistoryRecord[];
let provider: HistoryProvider;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'history-index-'));
  vi.stubEnv('HOME', home);
  mkdirSync(join(home, 'repo'));
  scope = resolveScope(join(home, 'repo'), {
    provider: 'codex',
    sessionId: 'one',
  })!;
  records = ['one', 'two', 'three'].map((key, offset) => ({
    key,
    offset,
    text: 'alpha ' + key,
    group: 'main',
    revision: 'v1',
    observedAt: 100 + offset,
    files: [key + '.ts'],
  }));
  provider = {
    source: 'git',
    status: () => 'ready',
    scan: () => records,
    valid: (r) =>
      records.some(
        (a) =>
          a.key === r.key && a.revision === r.revision && a.offset === r.offset,
      ),
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function search(query: HistoryQuery = {}) {
  return querySource(scope, provider, { kind: 'search', query });
}
function read(id: string, before = 0, after = 0) {
  return querySource(scope, provider, { kind: 'read', id, before, after });
}

test('changed offsets, deleted records, other projects and forged IDs never expand', () => {
  const { id } = search({ terms: 'two' }).hits[0];
  expect(read(id).hits[0].text).toBe('alpha two');
  expect(read('../../unsafe').hits).toEqual([]);
  mkdirSync(join(home, 'other'));
  const other = resolveScope(join(home, 'other'))!;
  expect(
    querySource(other, provider, { kind: 'search', query: { terms: 'two' } })
      .hits[0].id,
  ).not.toBe(id);
  expect(querySource(other, provider, { kind: 'read', id }).hits).toEqual([]);
  records[1].offset = 99;
  expect(read(id, 10, 10)).toMatchObject({ state: 'expired', hits: [] });
  const newer = search({ terms: 'two' }).hits[0];
  expect(newer.id).not.toBe(id);
  records.splice(1, 1);
  expect(read(newer.id).hits).toEqual([]);
  expect(search({ terms: 'two' })).toMatchObject({ state: 'ready', hits: [] });
  records = [];
  expect(search().state).toBe('empty');
});

test('search quotes literal terms and applies exact and temporal filters before stable limiting', () => {
  records[0].text = 'alpha OR beta';
  records[0].error = 'TS123';
  expect(search({ terms: 'alpha OR beta' }).hits).toHaveLength(1);
  expect(search({ terms: '" OR *' }).hits.length).toBeLessThan(2);
  expect(search({ file: 'one.ts', limit: 1 }).hits[0].text).toContain('beta');
  expect(search({ file: 'one' }).hits).toEqual([]);
  expect(search({ since: 101, until: 101 }).hits).toHaveLength(1);
  expect(search({ error: 'TS123' }).hits).toHaveLength(1);
  expect(search({ error: 'TS12' }).hits).toEqual([]);
  expect(search({ source: 'beads' }).hits).toEqual([]);
  records.forEach((r) => (r.observedAt = 100));
  const first = search().hits;
  records.reverse();
  expect(search().hits).toEqual(first);
});

test('context uses source order and never crosses groups', () => {
  records.push({ ...records[0], key: 'four', group: 'other' });
  const id = search({ terms: 'two' }).hits[0].id;
  expect(read(id, 1, 1).hits.map((h) => h.text)).toEqual([
    'alpha one',
    'alpha two',
    'alpha three',
  ]);
});

test('expires a deleted private neighbor without hiding a valid target', () => {
  provider.source = 'codex';
  enableHistory(scope, 'codex');
  for (const record of records) {
    const path = record.key + '.ts';
    writeFileSync(join(scope.root, path), 'x');
    record.fact = makeFact(scope, record.key, record.observedAt, {
      kind: 'file',
      path,
      revision: '123abcd',
    })!;
  }
  const [last, target, first] = search().hits;
  rmSync(join(scope.root, 'one.ts'));
  expect(read(target.id, 1, 1)).toMatchObject({
    state: 'expired',
    hits: [target, last],
  });
  expect(read(first.id)).toMatchObject({ state: 'expired', hits: [] });
});
test('private storage retains only validated fields and checks consent during scan and read', () => {
  const fact = makeFact(scope, 'event', Date.now(), {
    kind: 'exit',
    exitCode: 2,
    errorKey: 'ENOENT',
  })!;
  records = [
    {
      key: 'event',
      revision: '12345678',
      group: 'one',
      offset: 1,
      observedAt: fact.observedAt,
      fact,
      text: 'ASSISTANT_SENTINEL',
    },
  ];
  provider.source = 'codex';
  const scan = vi.spyOn(provider, 'scan');
  expect(search().state).toBe('disabled');
  expect(scan).not.toHaveBeenCalled();
  enableHistory(scope, 'codex');
  const grant = historyConsent(scope, 'codex')!;
  const hit = search({ error: 'ENOENT' }).hits[0];
  expect(hit.fact).toEqual(fact);
  expect(hit.text).not.toContain('SENTINEL');
  expect(readFileSync(grant.path).includes('SENTINEL')).toBe(false);
  expect(existsSync(join(scope.dir, 'working.db'))).toBe(false);
  provider.valid = () => {
    disableHistory(scope, 'codex');
    return true;
  };
  expect(read(hit.id).hits).toEqual([]);
  enableHistory(scope, 'codex');
  const delayed = historyConsent(scope, 'codex')!;
  provider.scan = () => {
    disableHistory(scope, 'codex');
    return records;
  };
  expect(search().hits).toEqual([]);
  expect(existsSync(delayed.path)).toBe(false);
});

test('an unavailable source cannot expand a saved hit even if the old offset is valid', () => {
  const hit = search().hits[0];
  provider.status = () => 'unavailable';
  expect(read(hit.id)).toEqual({ state: 'unavailable', hits: [] });
});

test.each(['git', 'beads'] as const)(
  'cleans %s subjects and expanded evidence without flattening lines',
  (source) => {
    provider.source = source;
    records[0].text = 'alpha\u009b31m\u202eone';
    provider.read = () => 'patch\n+  left\u009b\u2066right';
    const [hit] = search({ terms: 'alpha', file: 'one.ts' }).hits;
    expect(hit.text).toBe('alpha 31mone');
    expect(read(hit.id).hits[0].text).toBe(
      'alpha 31mone\npatch\n+  left right',
    );
  },
);
