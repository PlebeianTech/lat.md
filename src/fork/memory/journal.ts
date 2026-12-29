import { transaction, type MemoryDb } from './db.js';
import { factId, factSubjects, validateFact, type Fact } from './facts.js';
import type { MemoryScope } from './scope.js';

export interface JournalEntry {
  seq: number;
  id: string;
  fact: Fact;
  expiresAt: number;
}
const lifetime = 24 * 60 * 60 * 1000;

function initialize(db: MemoryDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS observations(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL,
 observed INTEGER NOT NULL, expires INTEGER NOT NULL,
 subject TEXT, secondary TEXT, payload TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS observations_expiry ON observations(expires);
 CREATE INDEX IF NOT EXISTS observations_scope ON observations(scope,seq);
 CREATE INDEX IF NOT EXISTS observations_subject ON observations(scope,subject,seq);
 CREATE INDEX IF NOT EXISTS observations_secondary ON observations(scope,secondary,seq)`);
}

function decode(
  scope: MemoryScope,
  row: Record<string, unknown>,
  now: number,
): JournalEntry | null {
  try {
    const { seq, id, payload, observed, expires } = row;
    if (
      typeof payload !== 'string' ||
      payload.length > 8192 ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq <= 0
    )
      return null;
    const fact = validateFact(scope, JSON.parse(payload));
    if (
      !fact ||
      fact.scope !== scope.key ||
      factId(fact) !== id ||
      fact.observedAt !== observed ||
      observed > now ||
      expires !== observed + lifetime ||
      expires <= now
    )
      return null;
    const [subject = null, secondary = null] = factSubjects(fact);
    if (subject !== row.subject || secondary !== row.secondary) return null;
    return { seq, id, fact, expiresAt: expires };
  } catch {
    return null;
  }
}

export function appendFact(
  db: MemoryDb,
  scope: MemoryScope,
  input: Fact,
  now = Date.now(),
): JournalEntry | null {
  const fact = validateFact(scope, input);
  if (
    !fact ||
    !scope.recipient ||
    scope.recipient !== fact.recipient ||
    scope.key !== fact.scope ||
    !Number.isSafeInteger(now) ||
    fact.observedAt > now ||
    fact.observedAt + lifetime <= now
  )
    return null;
  const id = factId(fact);
  const [subject = null, secondary = null] = factSubjects(fact);
  initialize(db);
  const row = transaction(db, () => {
    db.prepare(
      'DELETE FROM observations WHERE seq IN (SELECT seq FROM observations WHERE expires<=? ORDER BY expires LIMIT 64)',
    ).run(now);
    db.prepare(
      `INSERT INTO observations(id,scope,observed,expires,subject,secondary,payload)
   VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).run(
      id,
      scope.key,
      fact.observedAt,
      fact.observedAt + lifetime,
      subject,
      secondary,
      JSON.stringify(fact),
    );
    return db.prepare('SELECT * FROM observations WHERE id=?').get(id);
  });
  return row ? decode(scope, row, now) : null;
}

interface Range {
  now?: number;
  after?: number;
  before?: number;
  since?: number;
  subjects?: string[];
  limit?: number;
}

export function readFacts(
  db: MemoryDb,
  scope: MemoryScope,
  range: Range = {},
): JournalEntry[] {
  return readFactPage(db, scope, range).entries;
}

export function readFactPage(
  db: MemoryDb,
  scope: MemoryScope,
  {
    now = Date.now(),
    after = 0,
    before = Number.MAX_SAFE_INTEGER,
    since = 0,
    subjects,
    limit = 100,
  }: Range,
  deadline = Infinity,
) {
  if (
    !scope.recipient ||
    ![now, after, before, since, limit].every(Number.isSafeInteger) ||
    limit <= 0 ||
    subjects?.length === 0
  )
    return { entries: [], next: null };
  initialize(db);
  const pageSize = Math.min(500, limit);
  const keys = subjects?.slice(0, 512) ?? [];
  const placeholders = keys.map(() => '?').join(',');
  const match = keys.length
    ? `AND (subject IN (${placeholders}) OR secondary IN (${placeholders}))`
    : '';
  const rows = db
    .prepare(
      `SELECT * FROM observations WHERE scope=? AND seq>? AND seq<? AND observed>=? AND observed<=? AND expires>? ${match} ORDER BY seq DESC LIMIT ?`,
    )
    .all(scope.key, after, before, since, now, now, ...keys, ...keys, pageSize);
  const entries: JournalEntry[] = [];
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    const entry = decode(scope, row, now);
    if (entry) entries.push(entry);
  }
  // Even a full page of invalid rows can have older matches.
  const next = rows.length === pageSize ? Number(rows.at(-1)!.seq) : null;
  return { entries, next };
}

export function readFact(
  db: MemoryDb,
  scope: MemoryScope,
  id: string,
  now = Date.now(),
): JournalEntry | null {
  if (!scope.recipient) return null;
  initialize(db);
  const row = db
    .prepare('SELECT * FROM observations WHERE scope=? AND id=?')
    .get(scope.key, id);
  return row ? decode(scope, row, now) : null;
}

export function failureHistory(
  db: MemoryDb,
  scope: MemoryScope,
  trigger: Fact,
  error: string,
  path?: string,
) {
  const now = Date.now();
  const current = readFact(db, scope, factId(trigger), now);
  const before = current?.seq ?? Number.MAX_SAFE_INTEGER;
  const until = current?.fact.observedAt ?? now;
  const rows = db
    .prepare(
      `SELECT * FROM observations
    WHERE scope=? AND seq<? AND observed<=? AND expires>?
      AND subject=? AND secondary IS ?
      AND CASE WHEN json_valid(payload) THEN
        json_extract(payload,'$.errorKey')=? AND json_extract(payload,'$.exitCode')>0 END
    ORDER BY seq DESC LIMIT 64`,
    )
    .all(
      scope.key,
      before,
      until,
      now,
      path ?? error,
      path ? error : null,
      error,
    );
  if (path) {
    const pass = db
      .prepare(
        `SELECT * FROM observations
      WHERE scope=? AND seq<? AND observed<=? AND expires>? AND subject=?
        AND CASE WHEN json_valid(payload) THEN
          json_extract(payload,'$.exitCode')=0 OR json_extract(payload,'$.outcome')='pass' END
      ORDER BY observed DESC, seq DESC LIMIT 1`,
      )
      .get(scope.key, before, until, now, path);
    if (pass) rows.push(pass);
  }
  return {
    until,
    journal: rows.flatMap((row) => decode(scope, row, now) ?? []),
  };
}
