import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  disableHistory,
  enableHistory,
  historyConsent,
  purgeHistory,
} from '../src/fork/memory/consent.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';

let home: string;
let scope: MemoryScope;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'history-consent-'));
  vi.stubEnv('HOME', home);
  mkdirSync(join(home, 'repo'));
  scope = resolveScope(join(home, 'repo'))!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('usage and checkout markers cannot authorize history', () => {
  vi.stubEnv('LAT_USAGE', '1');
  mkdirSync(join(scope.root, '.lat', 'usage'), { recursive: true });
  writeFileSync(join(scope.root, 'history-codex.grant'), 'a'.repeat(32));
  expect(historyConsent(scope, 'codex')).toBeNull();
  expect(enableHistory(scope, 'codex').message).toMatch(/hosted/i);
  const grant = historyConsent(scope, 'codex')!;
  expect(grant.valid()).toBe(true);
  expect(historyConsent(scope, 'claude')).toBeNull();
  expect(
    historyConsent(resolveScope(scope.root, { provider: 'claude' })!, 'codex'),
  ).toBeNull();
  mkdirSync(join(home, 'other'));
  expect(
    historyConsent(resolveScope(join(home, 'other'))!, 'codex'),
  ).toBeNull();
  expect(() => enableHistory(scope, 'other' as 'codex')).toThrow();
});

test('unsafe paths and linked or exposed permissions cannot authorize a read', () => {
  expect(() => enableHistory({ ...scope, dir: scope.root }, 'codex')).toThrow();
  enableHistory(scope, 'codex');
  const grant = historyConsent(scope, 'codex')!;
  const marker = join(scope.dir, 'history-codex.grant');
  chmodSync(marker, 0o644);
  expect(grant.valid()).toBe(false);
  const target = join(home, 'target');
  writeFileSync(target, readFileSync(marker), { mode: 0o600 });
  unlinkSync(marker);
  symlinkSync(target, marker);
  expect(grant.valid()).toBe(false);
  expect(() => enableHistory(scope, 'codex')).toThrow();
});

test('purge rotates access and disable revokes it without deleting any source logs', () => {
  const source = join(home, 'transcript');
  writeFileSync(source, 'private raw input');
  enableHistory(scope, 'codex');
  enableHistory(scope, 'claude');
  const other = historyConsent(scope, 'claude')!;
  writeFileSync(other.path, 'unrelated');
  for (const action of [purgeHistory, disableHistory]) {
    const old = historyConsent(scope, 'codex')!;
    const files = ['', '-wal', '-shm', '-journal'].map((s) => old.path + s);
    for (const path of files) writeFileSync(path, 'derived');
    action(scope, 'codex');
    expect(old.valid()).toBe(false);
    expect(files.some((path) => existsSync(path))).toBe(false);
    expect(historyConsent(scope, 'codex')?.generation).not.toEqual(
      old.generation,
    );
  }
  expect(historyConsent(scope, 'codex')).toBeNull();
  expect(readFileSync(source, 'utf8')).toBe('private raw input');
  expect(readFileSync(other.path, 'utf8')).toBe('unrelated');
  expect(other.valid()).toBe(true);
  expect(readdirSync(scope.dir)).not.toContain('working.db');
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

test('disable during purge cleanup cannot revive a revoked grant', () => {
  enableHistory(scope, 'codex');
  const original = historyConsent(scope, 'codex')!;
  vi.mocked(readdirSync).mockImplementationOnce((dir, options) => {
    disableHistory(scope, 'codex');
    return readdirSync(dir, options);
  });
  const result = purgeHistory(scope, 'codex');
  expect(original.valid()).toBe(false);
  expect(historyConsent(scope, 'codex')).toBeNull();
  expect(result.enabled).toBe(false);
});
