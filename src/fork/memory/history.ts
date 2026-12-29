import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  historyConsent,
  type HistoryGrant,
  type PrivateSource,
} from './consent.js';
import { transaction, withDb, type MemoryDb } from './db.js';
import { validateFact, type Fact } from './facts.js';
import type { MemoryScope } from './scope.js';

export type HistorySource = 'git' | 'beads' | PrivateSource;
export type HistoryState =
  | 'disabled'
  | 'unavailable'
  | 'expired'
  | 'empty'
  | 'unindexed'
  | 'ready';

export interface HistoryRecord {
  key: string;
  revision: string;
  observedAt: number;
  text?: string;
  files?: string[];
  error?: string;
  group?: string;
  offset?: number;
  fact?: Fact;
}

export interface HistoryProvider {
  source: HistorySource;
  status(): HistoryState;
  scan(): HistoryRecord[];
  valid(record: HistoryRecord, deadline: number): boolean;
  read?(record: HistoryRecord): string;
}

export interface HistoryQuery {
  terms?: string;
  source?: HistorySource;
  since?: number;
  until?: number;
  file?: string;
  error?: string;
  limit?: number;
  publicOnly?: boolean;
}

export interface HistoryHit {
  id: string;
  source: HistorySource;
  observedAt: number;
  text: string;
  fact?: Fact;
}
export interface HistoryStatus {
  source: HistorySource;
  state: HistoryState;
}
export interface HistoryResult {
  hits: HistoryHit[];
  sources: HistoryStatus[];
  partial: boolean;
}
export type HistoryRequest =
  | { kind: 'search'; query: HistoryQuery }
  | { kind: 'lookup'; query: HistoryQuery; deadline: number }
  | {
      kind: 'read';
      id: string;
      before?: number;
      after?: number;
      publicOnly?: boolean;
    }
  | { kind: 'status' };
interface SourceResult {
  hits: HistoryHit[];
  state: HistoryState;
}

function empty(state: HistoryState): SourceResult {
  return { state, hits: [] };
}
export function historyLimit(value = 10) {
  return Number.isSafeInteger(value) ? Math.max(0, Math.min(50, value)) : 0;
}

function recordForIndex(
  scope: MemoryScope,
  source: HistorySource,
  record: HistoryRecord,
  grant?: HistoryGrant,
): HistoryRecord {
  const { key, group, offset, revision, observedAt } = record;
  if (!Number.isSafeInteger(observedAt) || !key || !revision)
    throw new Error('Invalid record');
  const fact = record.fact && validateFact(scope, record.fact);
  if (!grant)
    return {
      key,
      group,
      offset,
      revision,
      observedAt,
      text: record.text?.slice(0, 4096),
      files: record.files,
      error: record.error,
      fact: fact?.provider === source ? fact : undefined,
    };
  const identifier = /^[a-zA-Z0-9_.:-]{1,128}$/;
  if (
    !fact ||
    fact.provider !== source ||
    fact.observedAt !== observedAt ||
    !group ||
    !identifier.test(group) ||
    !identifier.test(key) ||
    !Number.isSafeInteger(offset) ||
    revision.length > 8192
  )
    throw new Error('Invalid private record');
  // Private search terms and display text come exclusively from typed evidence.
  return {
    key,
    group,
    offset,
    revision,
    observedAt,
    fact,
    files: 'path' in fact && fact.path ? [fact.path] : [],
    error: fact.kind === 'exit' ? fact.errorKey : undefined,
    text: JSON.stringify(fact),
  };
}

function opaqueId(
  scope: MemoryScope,
  source: HistorySource,
  r: HistoryRecord,
  grant?: HistoryGrant,
) {
  // A private source's locator may change when later events are appended.
  const identity = [
    scope.projectKey,
    source,
    grant?.generation,
    r.group,
    r.key,
    r.offset,
    grant ? r.fact : r.revision,
  ];
  return (
    source +
    '_' +
    createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  );
}

function dropRow(db: MemoryDb, id: string) {
  db.prepare(
    'DELETE FROM terms WHERE rowid=(SELECT rowid FROM records WHERE id=?)',
  ).run(id);
  db.prepare('DELETE FROM records WHERE id=?').run(id);
}

// Reconcile one complete adapter snapshot. Only changed records reach the FTS writer.
function refresh(
  db: MemoryDb,
  source: HistorySource,
  rows: Map<string, HistoryRecord>,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS records(
    id TEXT UNIQUE, source TEXT, at INTEGER, subject TEXT, position INTEGER,
    error TEXT, body TEXT);
    CREATE INDEX IF NOT EXISTS recent ON records(source,at DESC,id);
    CREATE INDEX IF NOT EXISTS failures ON records(source,error,at DESC,id);
    CREATE INDEX IF NOT EXISTS context ON records(source,subject,position,id);
    CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(content);
    CREATE TABLE IF NOT EXISTS indexed(source TEXT PRIMARY KEY)`);
  const old = db
    .prepare('SELECT id,body FROM records WHERE source=?')
    .all(source);
  for (const { id, body } of old) {
    const key = String(id);
    if (JSON.stringify(rows.get(key)) === body) rows.delete(key);
    else dropRow(db, key);
  }
  const insert = db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,?)');
  const index = db.prepare('INSERT INTO terms(rowid,content) VALUES(?,?)');
  for (const [id, row] of rows) {
    const added = insert.run(
      id,
      source,
      row.observedAt,
      row.group ?? '',
      row.offset ?? row.observedAt,
      row.error ?? null,
      JSON.stringify(row),
    );
    index.run(
      added.lastInsertRowid,
      [row.text, row.error, ...(row.files ?? [])].join(' '),
    );
  }
  db.prepare('INSERT OR IGNORE INTO indexed VALUES(?)').run(source);
}

function matches(db: MemoryDb, source: HistorySource, q: HistoryQuery) {
  const where = ['source=?', 'at BETWEEN ? AND ?'];
  const values: (string | number)[] = [
    source,
    q.since ?? 0,
    q.until ?? Number.MAX_SAFE_INTEGER,
  ];
  if (q.error !== undefined) {
    where.push('error=?');
    values.push(q.error);
  }
  if (q.file !== undefined) {
    where.push("EXISTS(SELECT 1 FROM json_each(body,'$.files') WHERE value=?)");
    values.push(q.file);
  }
  if (q.terms?.trim()) {
    if (q.terms.length > 512 || q.terms.includes('\0')) return [];
    const terms = q.terms.trim().split(/\s+/);
    if (terms.length > 64) return [];
    where.push('rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)');
    values.push(
      terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' AND '),
    );
  }
  return db
    .prepare(
      `SELECT id,body FROM records WHERE ${where.join(' AND ')} ORDER BY at DESC,id LIMIT ?`,
    )
    .all(...values, historyLimit(q.limit));
}

function context(
  db: MemoryDb,
  source: HistorySource,
  request: Extract<HistoryRequest, { kind: 'read' }>,
) {
  const target = db
    .prepare('SELECT * FROM records WHERE source=? AND id=?')
    .get(source, request.id);
  if (!target) return [];
  function near(direction: '<' | '>', count = 0) {
    if (!target || !Number.isSafeInteger(count) || count <= 0) return [];
    const order = direction === '<' ? 'DESC' : 'ASC';
    return db
      .prepare(
        `SELECT id,body FROM records WHERE source=? AND subject=?
      AND (position,id) ${direction} (?,?) ORDER BY position ${order},id ${order} LIMIT ?`,
      )
      .all(
        source,
        target.subject,
        target.position,
        request.id,
        Math.min(count, 10),
      );
  }
  return [
    ...near('<', request.before).reverse(),
    target,
    ...near('>', request.after),
  ];
}

export function querySource(
  scope: MemoryScope,
  provider: HistoryProvider,
  request: HistoryRequest,
  authorized?: HistoryGrant,
): SourceResult {
  const { source } = provider;
  const hook = request.kind === 'lookup';
  const deadline = hook ? request.deadline : Date.now() + 10000;
  const options = 'query' in request ? request.query : request;
  if (
    ('source' in options && options.source && options.source !== source) ||
    (request.kind === 'read' && !request.id.startsWith(source + '_'))
  )
    return empty('expired');
  let grant: HistoryGrant | undefined;
  if (source === 'codex' || source === 'claude') {
    if ('publicOnly' in options && options.publicOnly) return empty('disabled');
    grant = historyConsent(scope, source) ?? undefined;
    if (!grant || (authorized && authorized.generation !== grant.generation))
      return empty('disabled');
  }
  const path = grant?.path ?? join(scope.dir, 'history.db');
  try {
    if (Date.now() >= deadline) return empty('unavailable');
    if (request.kind === 'status' || request.kind === 'search') {
      const state = provider.status();
      if (
        state !== 'ready' &&
        state !== 'unindexed' &&
        !(state === 'empty' && request.kind === 'search')
      )
        return empty(state);
    }
    const rows = new Map<string, HistoryRecord>();
    if (request.kind === 'search') {
      if (grant && !grant.valid()) return empty('disabled');
      const snapshot = provider.scan();
      if (snapshot.length > 50000) return empty('unavailable');
      for (const row of snapshot) {
        const clean = recordForIndex(scope, source, row, grant);
        rows.set(opaqueId(scope, source, clean, grant), clean);
      }
    } else if (!existsSync(path)) return empty('unindexed');
    if (grant && !grant.valid()) return empty('disabled');

    const result = withDb(
      scope,
      deadline,
      (db) => {
        if (request.kind === 'search') {
          transaction(db, () => {
            if (grant && !grant.valid()) throw new Error('Revoked');
            refresh(db, source, rows);
            if (grant && !grant.valid()) throw new Error('Revoked');
          });
        }
        if (!db.prepare('SELECT 1 FROM indexed WHERE source=?').get(source))
          return empty('unindexed');
        const populated = !!db
          .prepare('SELECT 1 FROM records WHERE source=?')
          .get(source);
        if (request.kind === 'status')
          return empty(populated ? 'ready' : 'empty');
        const candidates =
          request.kind === 'read'
            ? context(db, source, request)
            : matches(db, source, request.query);
        const hits: HistoryHit[] = [];
        let state: HistoryState = populated ? 'ready' : 'empty';
        for (const { id, body } of candidates) {
          if (Date.now() >= deadline) return empty('unavailable');
          const record = recordForIndex(
            scope,
            source,
            JSON.parse(String(body)),
            grant,
          );
          if (grant && !grant.valid()) return empty('disabled');
          if (
            opaqueId(scope, source, record, grant) !== id ||
            !provider.valid(record, deadline)
          ) {
            state = 'expired';
            if (!hook) transaction(db, () => dropRow(db, String(id)));
            continue;
          }
          if (hook && !record.fact) continue;
          const detail =
            request.kind === 'read' && !grant && id === request.id
              ? provider.read?.(record)
              : undefined;
          hits.push({
            id: String(id),
            source,
            observedAt: record.observedAt,
            text: hook
              ? ''
              : [record.text, detail?.slice(0, 8192)]
                  .filter(Boolean)
                  .join('\n'),
            ...(record.fact && { fact: record.fact }),
          });
        }
        if (
          request.kind === 'read' &&
          !hits.some((hit) => hit.id === request.id)
        )
          return empty('expired');
        return { state, hits };
      },
      basename(path),
    );
    if (grant && !grant.valid()) return empty('disabled');
    if (!result || Date.now() >= deadline) return empty('unavailable');
    return result;
  } catch {
    return empty('unavailable');
  }
}
