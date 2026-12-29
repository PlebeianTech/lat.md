import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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

function rotateGrant(path: string, previous: string) {
  // Rotate only an existing grant. A concurrent unlink makes this descriptor
  // anonymous, so even a delayed write cannot undo a successful disable.
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || generationAt(path) !== previous)
      throw new Error('History permission changed');
    writeFileSync(fd, randomBytes(16).toString('hex'));
  } finally {
    closeSync(fd);
  }
}

function clearHistory(
  scope: MemoryScope,
  provider: PrivateSource,
  purge: boolean,
) {
  const path = marker(scope, provider);
  const previous = generationAt(path);
  if (previous) {
    if (purge) {
      rotateGrant(path, previous);
    } else unlinkSync(path);
  }
  const derived = new RegExp(
    `^history-${provider}-([a-f0-9]{32})\\.db(?:-wal|-shm|-journal)?$`,
  );
  const names = readdirSync(scope.dir);
  const active = generationAt(path);
  for (const name of names) {
    const generation = derived.exec(name)?.[1];
    if (generation && generation !== active) {
      try {
        unlinkSync(join(scope.dir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return {
    enabled: active !== null,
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
