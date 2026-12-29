import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectPath, resolveScope } from '../src/fork/memory/scope.js';

let home: string;
let root: string;
const session = { provider: 'claude', sessionId: 'parent' } as const;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'scope-'));
  vi.stubEnv('HOME', home);
  root = join(home, 'project');
  for (const dir of [root, join(root, 'nested'), join(home, 'worktree')]) {
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, 'same.ts'), '');
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('shares project scope across siblings and keeps recipients distinct', () => {
  const a = resolveScope(root, { ...session, childId: 'a' })!;
  const b = resolveScope(root, { ...session, childId: 'b' })!;
  expect(a.key).toBe(b.key);
  expect(a.recipient).toBeTruthy();
  expect(a.recipient).not.toBe(b.recipient);
  expect(a.dir.startsWith(root)).toBe(false);
  expect(statSync(a.dir).mode & 0o777).toBe(0o700);
  for (const dir of [join(root, 'nested'), join(home, 'worktree')]) {
    expect(resolveScope(dir, session)!.key).not.toBe(a.key);
    expect(projectPath(a, join(dir, 'same.ts'))).toBeNull();
  }
  expect(resolveScope(root, { provider: 'codex' })!.key).not.toBe(a.key);
  expect(resolveScope(root)!.projectKey).toBe(a.projectKey);
  expect(projectPath(a, join(root, 'same.ts'))).toBe('same.ts');
});
it('provides a CLI project but denies ambiguous identities or untrusted grants', () => {
  expect(resolveScope(root)!.recipient).toBeNull();
  for (const identity of [
    { provider: 'claude', parentId: 'p' },
    { ...session, childId: '' },
    { ...session, parentId: 'parent' },
    { ...session, sessionId: 'bad/id' },
  ] as const) {
    expect(resolveScope(root, identity)?.recipient).toBeNull();
  }
  expect(
    resolveScope(root, { ...session, grants: ['codex'] } as typeof session),
  ).toBeNull();
  expect(resolveScope('../relative', session)).toBeNull();
});
it('refuses symlink escapes and caches within the checkout', () => {
  const scope = resolveScope(root, session)!;
  symlinkSync(join(home, 'worktree'), join(root, 'escape'));
  expect(projectPath(scope, 'escape/same.ts')).toBeNull();
  expect(projectPath(scope, '../worktree/same.ts')).toBeNull();
  expect(projectPath(scope, 'missing.ts')).toBeNull();
  rmSync(scope.dir, { recursive: true });
  symlinkSync(root, scope.dir);
  expect(resolveScope(root)).toBeNull();
  vi.stubEnv('HOME', root);
  expect(resolveScope(root)).toBeNull();
});
it('fails closed when existing private location loses privacy', () => {
  const scope = resolveScope(root)!;
  chmodSync(scope.dir, 0o755);
  expect(resolveScope(root)).toBeNull();
});
it('disables automatic recipients independently of explicit CLI reads', () => {
  vi.stubEnv('LAT_MEMORY', '0');
  expect(resolveScope(root, session)).toBeNull();
  expect(resolveScope(root)?.projectKey).toBeTruthy();
});
