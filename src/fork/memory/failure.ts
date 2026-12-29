import { lookupHistory } from './catalog.js';
import { historyConsent } from './consent.js';
import { withDb } from './db.js';
import type { Evidence } from './delivery.js';
import { factId, makeFact, type Fact } from './facts.js';
import { failureHistory } from './journal.js';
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
  const trigger = event.eventId;
  const execution = makeFact(scope, trigger, Date.now(), failure);
  if (!execution) return [];
  const triggerId = factId(execution);
  const { until, journal } = withDb(scope, deadline, (db) =>
    failureHistory(db, scope, execution, errorKey, path),
  ) ?? { until: Date.now(), journal: [] };
  const prior = new Map<string, Match>();
  const passes: Match[] = [];
  function consider(item: Match, copies?: string[]) {
    const { fact } = item;
    if (fact.observedAt > until) return;
    if (
      (fact.eventId === trigger && fact.recipient === scope.recipient) ||
      copies?.includes(triggerId)
    ) {
      // A transcript can identify a journal entry as a copy of this call.
      prior.delete(item.id);
      for (const id of copies ?? []) prior.delete(id);
      return;
    }
    if (
      fact.kind === 'exit' &&
      fact.path === path &&
      fact.errorKey === errorKey &&
      fact.exitCode
    ) {
      // A copied Claude transcript can name another child for the same tool
      // call. Attach its expansion link to the live execution only once.
      if (copies && !prior.has(item.id)) {
        const live = copies
          .map((id) => prior.get(id))
          .find((entry) => entry?.fact.eventId === fact.eventId);
        if (live) {
          prior.set(live.id, { ...item, id: live.id, fact: live.fact });
          return;
        }
      }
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
  for (const { id, fact } of journal) {
    consider({ id, fact, trigger });
  }
  const grant = Date.now() < deadline && historyConsent(scope, scope.provider);
  if (grant) {
    try {
      const indexed = (
        filter: { error: string } | { passesOnly: true; since: number },
      ) => {
        if (Date.now() >= deadline || !grant.valid()) return;
        const { hits } = lookupHistory(
          scope,
          { source: grant.provider, file: path, until, limit: 8, ...filter },
          deadline,
        );
        for (const hit of hits) {
          if (hit.fact && hit.source === scope.provider && grant.valid())
            consider(
              {
                id: factId(hit.fact),
                fact: hit.fact,
                historyId: hit.id,
                authorized: grant.valid,
                trigger,
              },
              hit.copies,
            );
        }
      };
      indexed({ error: errorKey });
      if (path && prior.size) {
        const latest = Math.max(
          ...[...prior.values()].map((item) => item.fact.observedAt),
        );
        if (latest < until) indexed({ passesOnly: true, since: latest + 1 });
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
