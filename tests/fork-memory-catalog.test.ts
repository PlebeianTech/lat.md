import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  historySources,
  lookupHistory,
  readHistory,
  searchHistory,
} from '../src/fork/memory/catalog.js';
import {
  disableHistory,
  enableHistory,
  historyConsent,
} from '../src/fork/memory/consent.js';
import { makeFact } from '../src/fork/memory/facts.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import type { HistoryProvider } from '../src/fork/memory/history.js';

const factories = vi.hoisted(() => ({
  git: vi.fn<() => HistoryProvider>(),
  beads: vi.fn<() => HistoryProvider>(),
  codex: vi.fn<() => HistoryProvider>(),
  claude: vi.fn<() => HistoryProvider>(),
}));
vi.mock('../src/fork/memory/git-history.js', () => ({
  gitHistory: factories.git,
}));
vi.mock('../src/fork/memory/bd-history.js', () => ({
  bdHistory: factories.beads,
}));
vi.mock('../src/fork/memory/codex-history.js', () => ({
  codexHistory: factories.codex,
}));
vi.mock('../src/fork/memory/claude-history.js', () => ({
  claudeHistory: factories.claude,
}));

let home: string, scope: MemoryScope, agent: MemoryScope;
let git: HistoryProvider, beads: HistoryProvider, codex: HistoryProvider;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'history-catalog-'));
  vi.stubEnv('HOME', home);
  mkdirSync(join(home, 'project'));
  scope = resolveScope(join(home, 'project'))!;
  agent = resolveScope(scope.root, { provider: 'codex', sessionId: 'writer' })!;
  const record = {
    key: 'same',
    group: 'session',
    revision: '12345678',
    offset: 1,
    observedAt: Date.now(),
    text: 'example',
  };
  const fact = makeFact(agent, 'run', record.observedAt, {
    kind: 'exit',
    exitCode: 1,
    errorKey: 'ENOENT',
  })!;
  git = {
    source: 'git',
    scan: vi.fn(() => [record]),
    status: () => 'ready',
    valid: () => true,
  };
  beads = { ...git, source: 'beads', scan: () => [record] };
  codex = {
    ...git,
    source: 'codex',
    scan: vi.fn(() => [{ ...record, fact }]),
    valid: vi.fn(() => true),
  };
  factories.git.mockReturnValue(git);
  factories.beads.mockReturnValue(beads);
  factories.codex.mockReturnValue(codex);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('disabled sources are never opened and an unavailable source gives partial results', () => {
  beads.scan = () => {
    throw new Error('timeout with private path');
  };
  expect(historySources(scope)).toContainEqual({
    source: 'git',
    state: 'unindexed',
  });
  expect(git.scan).not.toHaveBeenCalled();
  const result = searchHistory(scope, { terms: 'example' });
  expect(result.partial).toBe(true);
  expect(result.hits).toHaveLength(1);
  expect(result.sources).toContainEqual({
    source: 'beads',
    state: 'unavailable',
  });
  expect(result.sources).toContainEqual({ source: 'codex', state: 'disabled' });
  expect(factories.codex).not.toHaveBeenCalled();
  expect(factories.claude).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(/private path|history-catalog/);
});

test('a truncated index stays partial until its source refreshes completely', () => {
  factories.git.mockReturnValueOnce({ ...git, truncated: true });
  const result = searchHistory(scope, { source: 'git' });
  const [hit] = result.hits;
  expect(result.partial).toBe(true);
  searchHistory(scope, { source: 'beads' });
  expect(historySources(scope)).toContainEqual({
    source: 'git',
    state: 'partial',
  });
  expect(readHistory(scope, hit.id, { before: 1 })).toMatchObject({
    partial: true,
    hits: [hit],
  });
  searchHistory(scope, { source: 'git' });
  expect(historySources(scope)).toContainEqual({
    source: 'git',
    state: 'ready',
  });
  expect(readHistory(scope, hit.id).partial).toBe(false);
});

test('scoped expansion dispatches to one source even when keys overlap', () => {
  const results = searchHistory(scope, {});
  expect(new Set(results.hits.map((h) => h.id)).size).toBe(2);
  const hit = results.hits.find((h) => h.source === 'git')!;
  factories.beads.mockClear();
  expect(readHistory(scope, hit.id).hits).toEqual([hit]);
  expect(factories.beads).not.toHaveBeenCalled();
  expect(readHistory(scope, '../../etc').hits).toEqual([]);
});

test('hooks use an existing validated provider index with no discovery or refresh', () => {
  enableHistory(scope, 'codex');
  const path = historyConsent(scope, 'codex')!.path;
  const lookup = () =>
    lookupHistory(agent, { error: 'ENOENT' }, Date.now() + 500);
  expect(lookup().hits).toEqual([]);
  expect(existsSync(path)).toBe(false);
  const hit = searchHistory(scope, { source: 'codex' }).hits[0];
  expect(hit.fact).toBeTruthy();
  expect(readHistory(scope, hit.id, { publicOnly: true }).hits).toEqual([]);
  expect(
    searchHistory(scope, { source: 'codex', publicOnly: true }).hits,
  ).toEqual([]);
  expect(lookup().hits).toEqual([{ ...hit, text: '' }]);
  expect(codex.scan).toHaveBeenCalledTimes(1);
  expect(factories.git).not.toHaveBeenCalled();
  codex.valid = () => false;
  expect(lookup().hits).toEqual([]);
  disableHistory(scope, 'codex');
  expect(readHistory(scope, hit.id).hits).toEqual([]);
  expect(lookup().hits).toEqual([]);
});

test('withdrawn consent during another source scan suppresses earlier hits', () => {
  enableHistory(scope, 'codex');
  enableHistory(scope, 'claude');
  factories.claude.mockReturnValue({
    ...codex,
    source: 'claude',
    scan: () => {
      disableHistory(scope, 'codex');
      return [];
    },
  });
  expect(searchHistory(scope, {}).hits.map((h) => h.source)).not.toContain(
    'codex',
  );
});
