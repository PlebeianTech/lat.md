import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { transaction, withDb, type MemoryDb } from './db.js';
import type { MemoryScope } from './scope.js';

interface Options<T> {
  deadline: number;
  leaseMs?: number;
  probe: (db: MemoryDb) => T | null;
  compute: () => Promise<T | null> | T | null;
  publish: (db: MemoryDb, value: T) => void | boolean;
}

export async function singleflight<T>(
  scope: MemoryScope,
  key: string,
  { deadline, leaseMs = 10000, probe, compute, publish }: Options<T>,
): Promise<T | null> {
  if (
    !Number.isFinite(deadline) ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs <= 0
  )
    return null;
  const token = randomUUID();
  let generation: number | undefined;
  const release = (db: MemoryDb) =>
    db
      .prepare(
        'DELETE FROM leases WHERE scope=? AND key=? AND token=? AND generation=?',
      )
      .run(scope.key, key, token, generation!);
  try {
    while (Date.now() < deadline) {
      const claim = withDb(scope, deadline, (db) => {
        const cached = probe(db);
        if (cached !== null) return { value: cached };
        db.exec(`CREATE TABLE IF NOT EXISTS leases(
       scope TEXT,key TEXT,token TEXT,generation INTEGER,expires INTEGER,PRIMARY KEY(scope,key))`);
        const now = Date.now();
        // Polling a live lease must not compete with the owner for the writer lock.
        const active = db
          .prepare('SELECT 1 FROM leases WHERE scope=? AND key=? AND expires>?')
          .get(scope.key, key, now);
        if (active) return { waiting: true };
        const row = db
          .prepare(
            `INSERT INTO leases VALUES(?,?,?,1,?)
      ON CONFLICT(scope,key) DO UPDATE SET token=excluded.token,generation=generation+1,expires=excluded.expires
      WHERE expires<=? RETURNING generation`,
          )
          .get(scope.key, key, token, Math.min(now + leaseMs, deadline), now);
        if (!row) return { waiting: true };
        generation = Number(row.generation);
        return { value: probe(db) };
      });
      if (!claim || Date.now() >= deadline) return null;
      if ('value' in claim && claim.value != null) return claim.value;
      if (generation !== undefined) break;
      await sleep(Math.min(15, deadline - Date.now()));
    }
    if (generation === undefined) return null;
    const value = await compute();
    if (value === null || Date.now() >= deadline) return null;
    return withDb(scope, deadline, (db) =>
      transaction(db, () => {
        const owner = db
          .prepare(
            'SELECT expires FROM leases WHERE scope=? AND key=? AND token=? AND generation=?',
          )
          .get(scope.key, key, token, generation!);
        if (!owner || Number(owner.expires) <= Date.now()) return null;
        if (publish(db, value) === false || Number(owner.expires) <= Date.now())
          throw new Error('Stale result');
        release(db);
        generation = undefined;
        return value;
      }),
    );
  } catch {
    return null;
  } finally {
    if (generation !== undefined) withDb(scope, deadline, release);
  }
}
