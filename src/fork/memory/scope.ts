import { cleanUntrustedLines } from '@plebeiantech/lat.md-core/untrusted';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  belongsToProject,
  findWorktreeRoot,
} from '../usage/sources/worktrees.js';
import { isInside } from '../usage/sources/shell-parse.js';

export type MemoryProvider = 'codex' | 'claude' | 'cli';
export interface MemoryIdentity {
  provider: MemoryProvider;
  sessionId?: string | null;
  childId?: string | null;
  parentId?: string | null;
}

export interface MemoryScope {
  root: string;
  projectKey: string;
  key: string;
  provider: MemoryProvider;
  recipient: string | null;
  dir: string;
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function providerKey(projectKey: string, provider: MemoryProvider) {
  return digest(projectKey, provider);
}

function privateDirectory(dir: string, uid: number): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  return (
    stat.isDirectory() && stat.uid === uid && (stat.mode & 0o777) === 0o700
  );
}

function recipient(key: string, identity: MemoryIdentity): string | null {
  const { provider, sessionId, childId, parentId } = identity;
  if (provider === 'cli') return null;
  for (const id of [sessionId, childId, parentId]) {
    if (id != null && (typeof id !== 'string' || !/^[\w.:\-]{1,128}$/.test(id)))
      return null;
  }
  const id = childId ?? sessionId;
  if (!id || id === parentId || (childId === sessionId && childId != null))
    return null;
  return digest(
    key,
    childId ? 'child' : 'session',
    childId ? (sessionId ?? parentId ?? '') : '',
    id,
  );
}

// Project reads remain available to callers without a known recipient.
export function resolveScope(
  path: string,
  identity: MemoryIdentity = { provider: 'cli' },
  purpose: 'automatic' | 'history' = 'automatic',
): MemoryScope | null {
  try {
    if (
      (purpose === 'automatic' &&
        process.env.LAT_MEMORY === '0' &&
        !!(identity.sessionId || identity.childId)) ||
      !isAbsolute(path) ||
      !process.getuid ||
      !['codex', 'claude', 'cli'].includes(identity.provider)
    )
      return null;
    if (
      Object.keys(identity).some(
        (k) => !['provider', 'sessionId', 'parentId', 'childId'].includes(k),
      )
    )
      return null;
    const uid = process.getuid();
    const cwd = realpathSync(path);
    if (!statSync(cwd).isDirectory()) return null;
    const root = findWorktreeRoot(cwd, new Map());
    const stat = statSync(root, { bigint: true });
    const projectKey = digest(
      String(uid),
      root,
      String(stat.dev),
      String(stat.ino),
    );
    const home = realpathSync(homedir());
    const base = join(home, '.gliary-memory');
    const dir = join(base, projectKey);
    if (
      isInside(root, base) ||
      isInside(base, root) ||
      !privateDirectory(base, uid) ||
      !privateDirectory(dir, uid)
    )
      return null;
    const key = providerKey(projectKey, identity.provider);
    return {
      root,
      projectKey,
      key,
      dir,
      provider: identity.provider,
      recipient: recipient(key, identity),
    };
  } catch {
    return null;
  }
}

export function projectPath(scope: MemoryScope, path: string): string | null {
  try {
    if (
      !path ||
      path.length > 4096 ||
      cleanUntrustedLines(path) !== path ||
      /[\x00-\x1f\x7f\\]/.test(path) ||
      path.split('/').some((p) => p === '..' || p === '.git')
    )
      return null;
    const requested = resolve(scope.root, path);
    const file = realpathSync(requested);
    if (
      !isInside(scope.root, file) ||
      (isInside(scope.root, requested) && requested !== file) ||
      !statSync(file).isFile()
    )
      return null;
    if (!belongsToProject([scope.root], dirname(file), new Map())) return null;
    return relative(scope.root, file);
  } catch {
    return null;
  }
}
