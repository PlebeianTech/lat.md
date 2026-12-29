import type { ImpactIndex } from '../../cli/impact.js';
import { createHash } from 'node:crypto';
import { normalizeRepositoryPath } from '@plebeiantech/lat.md-core/repository-path';
import { withDb } from './db.js';
import { providerKey, type MemoryScope } from './scope.js';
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
  onBuild?: (index: ImpactIndex, generation: string) => void | Promise<void>,
  includeCallers = false,
): Promise<Links | undefined> {
  const [path, ...names] = query.split('#');
  const file = normalizeRepositoryPath(path);
  if (!file || !names.length || !Number.isFinite(deadline)) return;
  const target = [file, ...names].join('#');
  const short = !!scope.recipient && deadline - Date.now() <= 1000;
  const docs = { entries: 0, bytes: 0 };
  const generation = linkGeneration(scope, target, deadline, docs);
  if (!generation) return;
  let cache = includeCallers
    ? { ...scope, key: scope.key + ':callers' }
    : scope;
  if (short) {
    const hit = withDb(scope, deadline, (db) => {
      const full = readLinks(db, cache, target, generation, deadline);
      if (full || includeCallers) return full;
      const cli = { ...scope, key: providerKey(scope.projectKey, 'cli') };
      return readLinks(db, cli, target, generation, deadline);
    });
    if (hit || includeCallers) return hit ?? undefined;
    // Bound the in-process graph before reading any Markdown. Its wiki links
    // can't replace a full review, which also scans source comments.
    if (docs.entries > 128 || docs.bytes > 32 * 1024) return;
    cache = { ...scope, key: scope.key + ':docs' };
  }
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
        (await buildLinks(
          scope,
          target,
          generation,
          onBuild,
          short ? deadline : undefined,
        )) ?? null,
      publish: (db, links) => publishLinks(db, cache, links, deadline),
    });
    if (value && generation === linkGeneration(scope, target, deadline))
      return value;
  } catch {
    // Optional on hooks. Explicit review can still use the uncached path.
  }
}
