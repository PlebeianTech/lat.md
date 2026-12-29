import { randomUUID } from 'node:crypto';
import { transaction, type MemoryDb } from './db.js';
import {
  factId,
  factSubjects,
  fileRevision,
  validateFact,
  type Fact,
} from './facts.js';
import { activeInterests } from './interests.js';
import { readFacts, type JournalEntry } from './journal.js';
import type { MemoryScope } from './scope.js';

type ObservationEvidence = {
  id: string;
  fact: Fact;
  trigger?: string;
  historyId?: string;
  authorized?: () => boolean;
};
export type Evidence =
  | ObservationEvidence
  | {
      kind: 'review';
      id: string;
      target: string;
      revision: string;
      section: string;
      path: string;
      line: number;
      test: boolean;
    };

const leaseMs = 30_000;
const retentionMs = 7 * 86400_000;

function initialize(db: MemoryDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery(
 scope TEXT NOT NULL, recipient TEXT NOT NULL, trigger_id TEXT NOT NULL, evidence TEXT NOT NULL, revision TEXT NOT NULL,
 token TEXT, expires INTEGER NOT NULL,
 PRIMARY KEY(scope,recipient,trigger_id,evidence,revision)
 );
 CREATE INDEX IF NOT EXISTS delivery_expiry ON delivery(expires);
 CREATE INDEX IF NOT EXISTS delivery_token ON delivery(token)`);
}

function candidates(
  db: MemoryDb,
  scope: MemoryScope,
  deadline: number,
  extras: Evidence[],
  now: number,
  failureLookup: boolean,
): Evidence[] {
  const subjects = activeInterests(db, scope, deadline, now);
  const failures = extras.filter(
    (item): item is ObservationEvidence => 'fact' in item,
  );
  const keys = new Set(subjects);
  for (const item of failures) {
    if (!item.historyId)
      for (const key of factSubjects(item.fact)) keys.add(key);
  }
  // A busy producer can fill a journal page with self echoes or previously seen events.
  const journal: JournalEntry[] = [];
  const seen = db.prepare(
    `SELECT 1 FROM delivery WHERE scope=? AND recipient=? AND trigger_id='' AND evidence=? AND expires>?`,
  );
  let before = Number.MAX_SAFE_INTEGER;
  while (keys.size && Date.now() < deadline) {
    const page = readFacts(db, scope, {
      now,
      subjects: [...keys],
      limit: 500,
      before,
    });
    if (!page.length) break;
    for (const entry of page) {
      if (
        failures.some((item) => item.id === entry.id) ||
        (entry.fact.recipient !== scope.recipient &&
          !seen.get(scope.key, scope.recipient, entry.id, now))
      )
        journal.push(entry);
    }
    if (journal.length >= 64 || page.length < 500) break;
    before = page[page.length - 1].seq;
  }
  const live = new Set(journal.map((entry) => entry.id));
  const selected: Evidence[] = [];
  const prior = new Set<string>();
  for (const item of extras) {
    if (Date.now() >= deadline) break;
    if (!('fact' in item)) {
      selected.push(item);
      continue;
    }
    const fact = validateFact(scope, item.fact);
    if (
      !fact ||
      !item.trigger ||
      item.trigger === fact.eventId ||
      fact.observedAt > now
    )
      continue;
    const id = factId(fact);
    if (item.historyId) {
      if (!item.authorized?.()) continue;
    } else if (!live.has(id) || item.id !== id) continue;
    prior.add(id);
    selected.push({ ...item, fact });
  }
  // Consult live rows on every read. A sequence watermark alone misses late interests.
  const ranked: { id: string; fact: Fact; rank: number }[] = [];
  for (const { id, fact } of journal) {
    if (Date.now() >= deadline) break;
    if (fact.recipient === scope.recipient || prior.has(id)) continue;
    if (failureLookup && (fact.kind === 'test' || fact.kind === 'exit'))
      continue;
    const keys = factSubjects(fact);
    const rank = subjects.findIndex((key) => keys.includes(key));
    if (rank < 0) continue;
    if (
      fact.kind === 'symbol' &&
      fileRevision(scope, fact.path) !== fact.revision
    )
      continue;
    if (
      fact.kind === 'section' &&
      fileRevision(scope, fact.section.split('#')[0] + '.md') !== fact.revision
    )
      continue;
    ranked.push({ id, fact, rank });
  }
  // Stable sort preserves newest journal sequence within an interest.
  for (const { id, fact } of ranked.sort((a, b) => a.rank - b.rank))
    selected.push({ id, fact });
  return selected;
}

export function reserveDelivery(
  db: MemoryDb,
  scope: MemoryScope,
  deadline: number,
  extras: Evidence[] = [],
  now = Date.now(),
  failureLookup = false,
): { token: string; items: Evidence[] } {
  const token = randomUUID();
  const items: Evidence[] = [];
  if (!scope.recipient || Date.now() >= deadline) return { token, items };
  initialize(db);
  const available = candidates(db, scope, deadline, extras, now, failureLookup);
  if (!available.length || Date.now() >= deadline) return { token, items };
  const recipient = scope.recipient;
  transaction(db, () => {
    db.prepare('DELETE FROM delivery WHERE expires<=?').run(now);
    const reserve = db.prepare(
      'INSERT OR IGNORE INTO delivery VALUES(?,?,?,?,?,?,?)',
    );
    for (const item of available) {
      if (Date.now() >= deadline || items.length >= 64) break;
      const trigger = 'fact' in item ? (item.trigger ?? '') : '';
      const revision = 'fact' in item ? '' : item.revision;
      if (
        reserve.run(
          scope.key,
          recipient,
          trigger,
          item.id,
          revision,
          token,
          now + leaseMs,
        ).changes
      )
        items.push(item);
    }
  });
  return { token, items };
}

export function acknowledgeDelivery(
  db: MemoryDb,
  scope: MemoryScope,
  token: string,
  ids: string[],
): void {
  if (!scope.recipient) return;
  initialize(db);
  const recipient = scope.recipient;
  transaction(db, () => {
    const mark = db.prepare(
      `UPDATE delivery SET token=NULL,expires=expires+? WHERE scope=? AND recipient=? AND token=? AND evidence=?`,
    );
    for (const id of ids)
      mark.run(retentionMs, scope.key, recipient, token, id);
    db.prepare(
      'DELETE FROM delivery WHERE scope=? AND recipient=? AND token=?',
    ).run(scope.key, recipient, token);
  });
}
