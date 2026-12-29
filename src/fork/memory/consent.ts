import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRegularFile } from '../usage/enabled.js';
import { resolveScope, type MemoryScope } from './scope.js';

export type PrivateSource = 'codex' | 'claude';

export interface HistoryGrant {
  provider: PrivateSource;
  projectKey: string;
  generation: string;
  path: string;
  valid(): boolean;
}

function marker(scope: MemoryScope, provider: PrivateSource): string {
  const current = resolveScope(scope.root, { provider: scope.provider });
  if (
    (provider !== 'codex' && provider !== 'claude') ||
    (scope.provider !== 'cli' && scope.provider !== provider) ||
    !current ||
    current.projectKey !== scope.projectKey ||
    current.dir !== scope.dir
  )
    throw new Error('Invalid history scope or provider');
  return join(scope.dir, `history-${provider}.grant`);
}

function generationAt(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size !== 32 ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error('Unsafe history permission');
  const value = readRegularFile(path);
  if (!/^[a-f0-9]{32}$/.test(value))
    throw new Error('Invalid history permission');
  return value;
}

export function historyConsent(
  scope: MemoryScope,
  provider: PrivateSource,
): HistoryGrant | null {
  try {
    const generation = generationAt(marker(scope, provider));
    if (!generation) return null;
    return {
      provider,
      projectKey: scope.projectKey,
      generation,
      path: join(scope.dir, `history-${provider}-${generation}.db`),
      valid: () => historyConsent(scope, provider)?.generation === generation,
    };
  } catch {
    return null;
  }
}

export function enableHistory(scope: MemoryScope, provider: PrivateSource) {
  const path = marker(scope, provider);
  if (!generationAt(path)) {
    writeFileSync(path, randomBytes(16).toString('hex'), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  return {
    enabled: true,
    message:
      'History enabled. Local indexes retain tool evidence until purged or disabled. Hosted agents and their model providers may receive matching evidence.',
  };
}

function clearHistory(
  scope: MemoryScope,
  provider: PrivateSource,
  purge: boolean,
) {
  const path = marker(scope, provider);
  const enabled = generationAt(path) !== null;
  // Revoke first. Even if removal fails, old handles can never use the next index.
  if (enabled) unlinkSync(path);
  const derived = new RegExp(
    `^history-${provider}-[a-f0-9]{32}\\.db(?:-wal|-shm|-journal)?$`,
  );
  for (const name of readdirSync(scope.dir)) {
    if (derived.test(name)) {
      try {
        unlinkSync(join(scope.dir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  if (purge && enabled) enableHistory(scope, provider);
  return {
    enabled: purge && enabled,
    message: purge
      ? 'History index purged. Source logs retained.'
      : 'History disabled and index removed. Source logs retained.',
  };
}

export function disableHistory(scope: MemoryScope, provider: PrivateSource) {
  return clearHistory(scope, provider, false);
}

export function purgeHistory(scope: MemoryScope, provider: PrivateSource) {
  return clearHistory(scope, provider, true);
}
