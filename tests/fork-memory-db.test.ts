import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type MemoryScope, resolveScope } from '../src/fork/memory/scope.js';
import { transaction, withDb, type MemoryDb } from '../src/fork/memory/db.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync) };
});

let home: string, scope: MemoryScope, file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-'));
  vi.stubEnv('HOME', home);
  mkdirSync(join(home, 'project'));
  scope = resolveScope(join(home, 'project'))!;
  file = join(scope.dir, 'working.db');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function initialize(db: MemoryDb) {
  db.exec('CREATE TABLE IF NOT EXISTS sample(v TEXT)');
  return db
    .prepare('SELECT v FROM sample')
    .all()
    .map((r) => r.v);
}

it('keeps a private WAL read snapshot while a child process commits', () => {
  let reachedRollback = false;
  const result = withDb(scope, Date.now() + 10000, (db) => {
    initialize(db);
    db.exec('BEGIN');
    const read = () =>
      db
        .prepare('SELECT v FROM sample')
        .all()
        .map((r) => r.v);
    const before = read();
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
     import {withDb,transaction} from './src/fork/memory/db.ts';
     const wrote=withDb(${JSON.stringify(scope)},Date.now()+5000,db=>transaction(db,()=>db.prepare('INSERT INTO sample VALUES (?)').run("it's bound").changes));
     if(wrote!==1)process.exit(1);
   `,
      ],
      { stdio: 'pipe' },
    );
    const during = read();
    db.exec('COMMIT');
    return [
      before,
      during,
      read(),
      ['', '-wal', '-shm'].map((s) => statSync(file + s).mode & 0o777),
    ];
  });
  expect(result).toEqual([[], [], ["it's bound"], [0o600, 0o600, 0o600]]);
});
it('bounds lock waits, rolls back callback failures and releases locks', () => {
  let reachedRollback = false;
  const result = withDb(scope, Date.now() + 1000, (db) => {
    initialize(db);
    return transaction(db, () => {
      db.exec("INSERT INTO sample VALUES ('rollback')");
      const start = Date.now();
      const blocked = withDb(scope, start + 20, (other) =>
        transaction(other, () => true),
      );
      if (blocked !== null || Date.now() - start > 250)
        return 'unexpected contention';
      reachedRollback = true;
      throw new Error('abort');
    });
  });
  expect(reachedRollback).toBe(true);
  expect(result).toBeNull();
  expect(withDb(scope, Date.now() + 1000, initialize)).toEqual([]);
  expect(withDb(scope, Date.now() - 1, () => true)).toBeNull();
});
it('recreates a deleted working store independently of a private index', () => {
  for (const name of ['working.db', 'history-codex-123.db']) {
    expect(
      withDb(
        scope,
        Date.now() + 1000,
        (db) => {
          initialize(db);
          return db.prepare('INSERT INTO sample VALUES (?)').run('saved')
            .changes;
        },
        name,
      ),
    ).toBe(1);
  }
  rmSync(file);
  expect(withDb(scope, Date.now() + 1000, initialize)).toEqual([]);
  expect(
    withDb(scope, Date.now() + 1000, initialize, 'history-codex-123.db'),
  ).toEqual(['saved']);
});
it('rejects unsafe paths, corruption, read-only files and unsupported runtimes', () => {
  const target = join(home, 'source');
  writeFileSync(target, 'untouched', { mode: 0o600 });
  for (const name of ['../source', 'test.db-wal', '/bad.db'])
    expect(withDb(scope, Date.now() + 1000, () => true, name)).toBeNull();
  for (const suffix of ['', '-shm', '-wal', '-journal']) {
    symlinkSync(target, file + suffix);
    expect(withDb(scope, Date.now() + 1000, () => true)).toBeNull();
    rmSync(file + suffix);
  }
  expect(readFileSync(target, 'utf8')).toBe('untouched');
  writeFileSync(file, 'not a database', { mode: 0o600 });
  expect(withDb(scope, Date.now() + 1000, initialize)).toBeNull();
  expect(readFileSync(file, 'utf8')).toBe('not a database');
  rmSync(file);
  writeFileSync(file, '', { mode: 0o400 });
  expect(withDb(scope, Date.now() + 1000, () => true)).toBeNull();
  chmodSync(file, 0o600);
  vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
  expect(withDb(scope, Date.now() + 1000, () => true)).toBeNull();
});

it('rechecks a sidecar removed by the last connection during inspection', async () => {
  const fs = (await import('node:fs')).default;
  const stat = fs.lstatSync;
  const removed = vi.mocked(lstatSync).mockImplementation(((
    path: string,
    opts: object,
  ) => {
    if (path === file + '-wal') {
      removed.mockImplementation(stat);
      return Object.assign(stat(file), { nlink: 0 });
    }
    return stat(path, opts);
  }) as typeof stat);
  expect(withDb(scope, Date.now() + 1000, initialize)).toEqual([]);
});

it('uses more than a short hook wait when a longer operation can afford it', () => {
  const busy = (db: MemoryDb) =>
    Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  expect(withDb(scope, Date.now() + 15000, busy)).toBeGreaterThan(100);
  expect(withDb(scope, Date.now() + 400, busy)).toBeLessThanOrEqual(100);
});
