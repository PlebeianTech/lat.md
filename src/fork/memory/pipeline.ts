import { AsyncLocalStorage } from 'node:async_hooks';
import { withDb } from './db.js';
import {
  acknowledgeDelivery,
  reserveDelivery,
  type Evidence,
} from './delivery.js';
import { makeFact } from './facts.js';
import { trackInterests } from './interests.js';
import { appendFact } from './journal.js';
import type { NormalizedEvent } from './normalize.js';
import { renderEvidence } from './render.js';
import { resolveScope, type MemoryScope } from './scope.js';

export interface ExtensionInput {
  scope: MemoryScope;
  event: NormalizedEvent;
  deadline: number;
}

export type Extension = (
  input: ExtensionInput,
) => Evidence[] | Promise<Evidence[]>;

interface PipelineOptions {
  event: NormalizedEvent;
  deadline: number;
  bytes: number;
  extensions?: Extension[];
}

const active = new AsyncLocalStorage<boolean>();
const empty = { text: '', ids: [] as string[], ack() {} };

function authorized(event: NormalizedEvent) {
  const scope = resolveScope(event.scope.root, event.identity);
  return scope?.recipient &&
    scope.recipient === event.scope.recipient &&
    scope.key === event.scope.key &&
    scope.dir === event.scope.dir
    ? scope
    : null;
}

async function lookup(input: ExtensionInput, extensions: Extension[]) {
  const extras: Evidence[] = [];
  for (const extension of extensions) {
    const remaining = input.deadline - Date.now();
    if (remaining <= 0) break;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<Evidence[]>((resolve) => {
        timer = setTimeout(() => resolve([]), remaining);
      });
      extras.push(...(await Promise.race([extension(input), timeout])));
    } catch {
      // A failed optional lookup must not suppress ordinary delivery.
    } finally {
      clearTimeout(timer);
    }
  }
  return extras;
}

export async function runPipeline({
  event,
  deadline,
  bytes,
  extensions = [],
}: PipelineOptions) {
  if (active.getStore() || !Number.isFinite(deadline) || Date.now() >= deadline)
    return empty;
  return active.run(true, async () => {
    try {
      const scope = authorized(event);
      if (
        !scope ||
        typeof event.eventId !== 'string' ||
        !/^[\w.:-]{1,128}$/.test(event.eventId)
      )
        return empty;
      const recorded = withDb(scope, deadline, (db) => {
        if (event.observation) {
          const fact = makeFact(
            scope,
            event.eventId,
            Date.now(),
            event.observation,
          );
          if (!fact || !appendFact(db, scope, fact)) return false;
        }
        if (Date.now() >= deadline) return false;
        trackInterests(db, scope, event.subjects);
        return true;
      });
      if (!recorded || !Number.isSafeInteger(bytes) || bytes <= 0) return empty;
      const failureLookup =
        event.observation?.kind === 'exit' && !!event.observation.exitCode;
      // Keep time for journal delivery and acknowledgement even if review stalls.
      const lookupDeadline = event.read
        ? deadline - Math.ceil((deadline - Date.now()) / 4)
        : deadline;
      const extras = extensions.length
        ? await lookup({ event, scope, deadline: lookupDeadline }, extensions)
        : [];
      if (Date.now() >= deadline || !authorized(event)) return empty;
      const reserved = withDb(scope, deadline, (db) =>
        reserveDelivery(db, scope, deadline, extras, Date.now(), failureLookup),
      );
      if (!reserved?.items.length || Date.now() >= deadline) return empty;
      const { text, ids } = renderEvidence(reserved.items, bytes);
      let acknowledged = false;
      const ack = () => {
        if (acknowledged || Date.now() >= deadline || !authorized(event))
          return;
        acknowledged = true;
        withDb(scope, deadline, (db) =>
          acknowledgeDelivery(db, scope, reserved.token, ids),
        );
      };
      if (!text) ack();
      return { text, ids, ack };
    } catch {
      return empty;
    }
  });
}
