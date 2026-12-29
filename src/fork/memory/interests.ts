import type { MemoryDb } from './db.js';
import { expandSubjects } from './links.js';
import type { MemoryScope } from './scope.js';

const lifetime = 15 * 60_000;
const maxSubjects = 64;

function initialize(db: MemoryDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS interests (
 scope TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, touched INTEGER NOT NULL,
 PRIMARY KEY(scope,recipient,subject)
 );
 CREATE INDEX IF NOT EXISTS interest_age ON interests(touched)`);
}

export function trackInterests(
  db: MemoryDb,
  scope: MemoryScope,
  subjects: string[],
  now = Date.now(),
): void {
  if (!scope.recipient) return;
  initialize(db);
  db.prepare('DELETE FROM interests WHERE touched <= ?').run(now - lifetime);
  const record = db.prepare(`INSERT INTO interests VALUES(?,?,?,?)
 ON CONFLICT(scope,recipient,subject) DO UPDATE SET touched=max(touched,excluded.touched)`);
  for (const subject of subjects.slice(0, maxSubjects)) {
    if (
      !subject ||
      subject.length > 1024 ||
      subject.endsWith('/') ||
      subject === '.' ||
      subject === '..'
    )
      continue;
    record.run(scope.key, scope.recipient, subject, now);
  }
}

export function activeInterests(
  db: MemoryDb,
  scope: MemoryScope,
  deadline: number,
  now = Date.now(),
): string[] {
  if (!scope.recipient || Date.now() >= deadline) return [];
  initialize(db);
  const exact = db
    .prepare(
      `SELECT subject FROM interests WHERE scope=? AND recipient=? AND touched>?
 ORDER BY touched DESC, subject LIMIT ?`,
    )
    .all(scope.key, scope.recipient, now - lifetime, maxSubjects)
    .map((row) => String(row.subject));
  // Recompute only the direct neighbors on read so deleted links never become subscriptions.
  if (!exact.length || exact.length === maxSubjects) return exact;
  const related = expandSubjects(db, scope, exact, maxSubjects, deadline);
  return [...new Set([...exact, ...related.sort()])].slice(0, maxSubjects);
}
