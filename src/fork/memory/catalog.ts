import { bdHistory } from './bd-history.js';
import { claudeHistory } from './claude-history.js';
import { codexHistory } from './codex-history.js';
import { historyConsent, type HistoryGrant } from './consent.js';
import { gitHistory } from './git-history.js';
import {
  historyLimit,
  querySource,
  type HistoryHit,
  type HistoryProvider,
  type HistoryQuery,
  type HistoryRequest,
  type HistoryResult,
  type HistorySource,
  type HistoryStatus,
} from './history.js';
import { resolveScope, type MemoryScope } from './scope.js';

const sources: HistorySource[] = ['git', 'beads', 'codex', 'claude'];

function catalog(scope: MemoryScope, request: HistoryRequest): HistoryResult {
  const query = 'query' in request ? request.query : undefined;
  const selected =
    request.kind === 'read' ? request.id.split('_')[0] : query?.source;
  const publicOnly =
    'query' in request ? request.query.publicOnly : request.publicOnly;
  const status: HistoryStatus[] = [];
  const hits: HistoryHit[] = [];
  const grants = new Map<HistorySource, HistoryGrant>();
  for (const source of sources) {
    if (selected && selected !== source) continue;
    if (request.kind === 'lookup' && source !== scope.provider) continue;
    const state: HistoryStatus = { source, state: 'disabled' };
    status.push(state);
    try {
      let provider: HistoryProvider;
      let current = scope;
      let grant: HistoryGrant | undefined;
      if (source === 'codex' || source === 'claude') {
        if (publicOnly) continue;
        grant = historyConsent(scope, source) ?? undefined;
        if (!grant) continue;
        const scoped = resolveScope(scope.root, { provider: source });
        if (!scoped || scoped.projectKey !== grant.projectKey) continue;
        current = scoped;
        grants.set(source, grant);
        provider =
          source === 'codex'
            ? codexHistory(current, grant)
            : claudeHistory(current, grant);
      } else provider = source === 'git' ? gitHistory(scope) : bdHistory(scope);
      if (provider.source !== source) throw new Error('Invalid source');
      const result = querySource(current, provider, request, grant);
      state.state = result.state;
      hits.push(...result.hits);
    } catch {
      state.state = 'unavailable';
    }
  }
  // Another provider may have taken time. Recheck grants at the return boundary.
  for (const entry of status) {
    const grant = grants.get(entry.source);
    if (grant && !grant.valid()) entry.state = 'disabled';
  }
  const visible = hits.filter((hit) =>
    status.some((s) => s.source === hit.source && s.state !== 'disabled'),
  );
  if (query) {
    visible.sort(
      (a, b) =>
        b.observedAt - a.observedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    visible.splice(historyLimit(query.limit));
  }
  const partial = status.some(
    (s) =>
      s.state === 'unavailable' ||
      s.state === 'partial' ||
      s.state === 'expired' ||
      s.state === 'unindexed',
  );
  return { hits: visible, sources: status, partial };
}

export function historySources(scope: MemoryScope, publicOnly = false) {
  return catalog(scope, { kind: 'status', publicOnly }).sources;
}

export function searchHistory(scope: MemoryScope, query: HistoryQuery) {
  return catalog(scope, { kind: 'search', query });
}

export function readHistory(
  scope: MemoryScope,
  id: string,
  options: { before?: number; after?: number; publicOnly?: boolean } = {},
): HistoryResult {
  if (!/^(git|beads|codex|claude)_[a-f0-9]{64}$/.test(id))
    return { hits: [], sources: [], partial: true };
  return catalog(scope, { ...options, kind: 'read', id });
}

export function lookupHistory(
  scope: MemoryScope,
  query: HistoryQuery,
  deadline: number,
): HistoryResult {
  if (!scope.recipient || !Number.isFinite(deadline) || Date.now() >= deadline)
    return { hits: [], sources: [], partial: true };
  return catalog(scope, { kind: 'lookup', query, deadline });
}
