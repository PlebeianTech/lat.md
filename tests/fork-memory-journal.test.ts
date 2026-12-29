import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withDb } from '../src/fork/memory/db.js';
import { makeFact } from '../src/fork/memory/facts.js';
import { appendFact, readFacts } from '../src/fork/memory/journal.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';

let scope: MemoryScope, home: string;
const now = 5000;
const fact = (id: string, errorKey = 'ENOENT') =>
  makeFact(scope, id, now, { kind: 'exit', exitCode: 1, errorKey })!;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'journal-'));
  vi.stubEnv('HOME', home);
  const root = join(home, 'root');
  mkdirSync(root);
  scope = resolveScope(root, { provider: 'claude', sessionId: 's' })!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('deduplicates a replay by separate concurrent producers and isolates scopes', async () => {
  const child = () =>
    promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
   import {withDb} from './src/fork/memory/db.ts';
   import {appendFact} from './src/fork/memory/journal.ts';
   const scope=${JSON.stringify(scope)};
   const row=withDb(scope,Date.now()+5000,db=>appendFact(db,scope,${JSON.stringify(fact('same'))},5000));
   console.log(row?.seq);
 `,
    ]);
  const results = await Promise.all([child(), child()]);
  expect(results.map((r) => r.stdout.trim())).toEqual(['1', '1']);
  const other = resolveScope(scope.root, {
    provider: 'codex',
    sessionId: 's',
  })!;
  const sibling = resolveScope(scope.root, {
    provider: 'claude',
    sessionId: 'other',
  })!;
  const read = (target: MemoryScope) =>
    withDb(scope, Date.now() + 1000, (db) => readFacts(db, target, { now }));
  expect(read(sibling)).toHaveLength(1);
  expect(read(other)).toEqual([]);
});

it('orders ties by sequence, filters subjects and expires old observations', () => {
  const result = withDb(scope, Date.now() + 2000, (db) => {
    const row = appendFact(db, scope, fact('first'), now)!;
    appendFact(db, scope, fact('second', 'EACCES'), now);
    const older = readFacts(db, scope, { now, before: row.seq + 1 });
    const recent = readFacts(db, scope, { now, after: row.seq });
    const subjects = readFacts(db, scope, {
      now,
      subjects: ['ENOENT'],
      limit: 1,
    });
    const fresh = readFacts(db, scope, { now: now + 1, since: now + 1 });
    const expired = readFacts(db, scope, { now: row.expiresAt });
    const later = makeFact(scope, 'later', row.expiresAt, {
      kind: 'exit',
      exitCode: 0,
    })!;
    appendFact(db, scope, later, row.expiresAt);
    return [
      older.map((r) => r.fact.eventId),
      recent.map((r) => r.fact.eventId),
      subjects.map((r) => r.fact.eventId),
      fresh,
      expired,
      db.prepare('SELECT count(*) n FROM observations').get()?.n,
    ];
  });
  expect(result).toEqual([['first'], ['second'], ['first'], [], [], 1]);
});
it('rejects malformed rows on both sides and suppresses unknown authors', () => {
  const result = withDb(scope, Date.now() + 1000, (db) => {
    const first = fact('first');
    const denied = appendFact(
      db,
      scope,
      Object.assign({}, first, { message: 'bad' }),
      now,
    );
    const unknown = appendFact(db, { ...scope, recipient: null }, first, now);
    appendFact(db, scope, first, now);
    appendFact(db, scope, fact('next'), now);
    db.prepare('UPDATE observations SET payload=? WHERE seq=1').run('{');
    return [
      denied,
      unknown,
      readFacts(db, scope, { now }).map((r) => r.fact.eventId),
    ];
  });
  expect(result).toEqual([null, null, ['next']]);
});
