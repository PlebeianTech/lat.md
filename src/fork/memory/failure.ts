import { lookupHistory } from './catalog.js';
import { historyConsent } from './consent.js';
import { withDb } from './db.js';
import type { Evidence } from './delivery.js';
import { factId, type Fact } from './facts.js';
import { readFacts } from './journal.js';
import type { ExtensionInput } from './pipeline.js';

type Match = Extract<Evidence, { fact: Fact }>;

export function lookupFailure({
  scope,
  event,
  deadline,
}: ExtensionInput): Evidence[] {
  const failure = event.observation;
  if (
    failure?.kind !== 'exit' ||
    !failure.exitCode ||
    !failure.errorKey ||
    !scope.recipient ||
    scope.provider === 'cli' ||
    Date.now() >= deadline
  )
    return [];
  const { errorKey, path } = failure;
  const subjects = path ? [path, errorKey] : [errorKey];
  const trigger = event.eventId;
  const journal =
    withDb(scope, deadline, (db) =>
      readFacts(db, scope, { subjects, limit: 64 }),
    ) ?? [];
  const current = journal.find(
    (entry) =>
      entry.fact.eventId === trigger &&
      entry.fact.recipient === scope.recipient,
  );
  const until = current?.fact.observedAt ?? Date.now();
  const prior = new Map<string, Match>();
  const passes: Match[] = [];
  function consider(item: Match) {
    const { fact } = item;
    if (fact.eventId === trigger || fact.observedAt > until) return;
    if (
      fact.kind === 'exit' &&
      fact.path === path &&
      fact.errorKey === errorKey &&
      fact.exitCode
    ) {
      prior.set(item.id, item);
    } else if (
      path &&
      ((fact.kind === 'exit' && fact.exitCode === 0) ||
        (fact.kind === 'test' && fact.outcome === 'pass')) &&
      fact.path === path
    ) {
      passes.push(item);
    }
  }
  for (const { seq, id, fact } of journal) {
    if (current && seq >= current.seq) continue;
    consider({ id, fact, trigger });
  }
  const grant = Date.now() < deadline && historyConsent(scope, scope.provider);
  if (grant) {
    try {
      const { hits } = lookupHistory(
        scope,
        {
          source: scope.provider,
          error: errorKey,
          file: path,
          until,
          limit: 8,
        },
        deadline,
      );
      for (const hit of hits) {
        if (hit.fact && hit.source === scope.provider && grant.valid())
          consider({
            id: factId(hit.fact),
            fact: hit.fact,
            historyId: hit.id,
            authorized: grant.valid,
            trigger,
          });
      }
    } catch {
      // The live journal remains usable without an index.
    }
  }
  const matched = [...prior.values()]
    .sort((a, b) => b.fact.observedAt - a.fact.observedAt)
    .slice(0, 3);
  const latest = matched[0]?.fact.observedAt;
  if (latest !== undefined) {
    const pass = passes.find((item) => item.fact.observedAt > latest);
    if (pass) matched.push(pass);
  }
  return matched;
}
