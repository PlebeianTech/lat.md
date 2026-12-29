import { createHash } from 'node:crypto';
import { normalizeRepositoryPath } from '@plebeiantech/lat.md-core/repository-path';
import type { MemoryScope } from './scope.js';
import {
  buildLinks,
  linkGeneration,
  publishLinks,
  readLinks,
  type Links,
} from './links.js';

// Only the authored references are reusable. Callers have no reliable revision.
export async function lookupReview(
  scope: MemoryScope,
  query: string,
  deadline: number,
  onBuild?: () => void | Promise<void>,
  includeCallers = false,
): Promise<Links | undefined> {
  const [path, ...names] = query.split('#');
  const file = normalizeRepositoryPath(path);
  if (!file || !names.length || !Number.isFinite(deadline)) return;
  const target = [file, ...names].join('#');
  const generation = linkGeneration(scope, target, deadline);
  if (!generation) return;
  const cache = includeCallers
    ? { ...scope, key: scope.key + ':callers' }
    : scope;
  const key = createHash('sha256')
    .update(JSON.stringify(['review-v1', cache.key, target, generation]))
    .digest('hex');
  try {
    const { singleflight } = await import('./singleflight.js');
    const value = await singleflight<Links>(scope, key, {
      deadline,
      leaseMs: 5000,
      probe: (db) => readLinks(db, cache, target, generation, deadline),
      compute: async () =>
        (await buildLinks(scope, target, generation, onBuild)) ?? null,
      publish: (db, links) => publishLinks(db, cache, links, deadline),
    });
    if (value && generation === linkGeneration(scope, target, deadline))
      return value;
  } catch {
    // Optional on hooks. Explicit review can still use the uncached path.
  }
}
