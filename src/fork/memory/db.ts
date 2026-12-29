import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { resolveScope, type MemoryScope } from './scope.js';

export type MemoryDb = DatabaseSync;

function privateFiles(file: string): boolean {
  // SQLite derives sidecar permissions from the database at first open.
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return ['', '-wal', '-shm', '-journal'].every((suffix) => {
    let stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    // The last WAL connection can unlink a sidecar during lstat on macOS.
    // Check its replacement with the same ownership and mode rules.
    if (suffix && stat?.nlink === 0)
      stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    return stat
      ? stat.isFile() &&
          stat.nlink === 1 &&
          stat.uid === process.getuid?.() &&
          (stat.mode & 0o777) === 0o600
      : !!suffix;
  });
}

// Two first opens can both hold read locks while upgrading the journal.
// SQLite can fail that upgrade immediately, even with a busy timeout.
function enableWal(db: MemoryDb, deadline: number): boolean {
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    try {
      return (
        db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === 'wal'
      );
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5 || attempt >= 4)
        throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(2 ** attempt, deadline - Date.now()),
      );
    }
  }
  return false;
}

export function withDb<T>(
  scope: MemoryScope,
  deadline: number,
  fn: (db: MemoryDb) => T,
  filename = 'working.db',
): T | null {
  try {
    if (
      !Number.isFinite(deadline) ||
      Date.now() >= deadline ||
      !/^[a-zA-Z0-9][\w.-]{0,160}\.db$/.test(filename)
    )
      return null;
    const current = resolveScope(scope.root, { provider: scope.provider });
    if (
      !current ||
      current.key !== scope.key ||
      current.dir !== scope.dir ||
      current.projectKey !== scope.projectKey
    )
      return null;
    const sqlite = process.getBuiltinModule('node:sqlite');
    const file = join(current.dir, filename);
    if (!sqlite || !privateFiles(file)) return null;
    const db = new sqlite.DatabaseSync(file);
    try {
      // Only a bounded integer is interpolated. SQLite PRAGMAs cannot bind parameters.
      const remaining = Math.floor(deadline - Date.now());
      // Leave budget for the remaining statements and acknowledgement.
      const timeout = Math.min(1000, Math.max(1, Math.floor(remaining / 4)));
      if (remaining <= 0) return null;
      db.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA trusted_schema=OFF`);
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1) return null;
      if (!enableWal(db, deadline)) return null;
      if (version === 0) db.exec('PRAGMA user_version=1');
      if (Date.now() >= deadline) return null;
      return fn(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function transaction<T>(db: MemoryDb, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
