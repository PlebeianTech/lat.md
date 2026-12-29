import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { querySource } from '../src/fork/memory/history.js';
import { claudeHistory } from '../src/fork/memory/claude-history.js';
import { enableHistory, historyConsent } from '../src/fork/memory/consent.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
let home: string, file: string, scope: MemoryScope;
function line(
  type: string,
  content: object,
  agentId?: string,
  cwd = scope.root,
) {
  appendFileSync(
    file,
    JSON.stringify({
      type,
      agentId,
      cwd,
      sessionId: 'parent',
      timestamp: '2026-01-02T12:00:00Z',
      message: { role: type, content: [content] },
    }) + '\n',
  );
}
function call(agentId?: string) {
  line(
    'assistant',
    {
      type: 'tool_use',
      id: 'same',
      name: 'Bash',
      input: { command: 'node test.js' },
    },
    agentId,
  );
}
function result(agentId?: string, cwd = scope.root) {
  line(
    'user',
    {
      type: 'tool_result',
      tool_use_id: 'same',
      is_error: true,
      content: 'Exit code 1\nerror TS1234 SECRET',
    },
    agentId,
    cwd,
  );
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'claude-history-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  mkdirSync(join(home, 'repo'));
  writeFileSync(join(home, 'repo', 'test.js'), 'x');
  scope = resolveScope(join(home, 'repo'), { provider: 'claude' })!;
  const dir = join(
    home,
    '.claude',
    'projects',
    scope.root.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  mkdirSync(dir, { recursive: true });
  file = join(dir, 'parent.jsonl');
  enableHistory(scope, 'claude');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function source() {
  return claudeHistory(scope, historyConsent(scope, 'claude')!);
}
it('keeps complete Claude records when a transcript exceeds the byte budget', () => {
  call();
  result();
  const oversized = join(dirname(file), 'large.jsonl');
  writeFileSync(oversized, '');
  truncateSync(oversized, 128 * 1024 * 1024 + 1);
  const reader = source();
  const search = () =>
    querySource(scope, reader, { kind: 'search', query: {} });
  expect(search()).toMatchObject({
    state: 'partial',
    hits: [{ fact: { errorKey: 'TS1234' } }],
  });
  rmSync(oversized);
  expect(search().state).toBe('ready');
});

it('retains complete Claude records at the file count limit', () => {
  call();
  result();
  file = join(dirname(file), 'second.jsonl');
  call();
  result();
  for (let i = 0; i < 4095; i++)
    writeFileSync(join(dirname(file), i + '.jsonl'), '');
  const reader = source();
  expect(reader.scan()).toHaveLength(1);
  expect(reader.truncated).toBe(true);
});

it('pairs only matching results and ignores assistant claims on append', () => {
  const reader = source();
  call();
  result('other');
  result(undefined, home);
  expect(reader.scan()).toEqual([]);
  result();
  line('assistant', { type: 'text', text: 'SECRET pass' });
  const rows = reader.scan();
  expect(rows).toHaveLength(1);
  expect(rows[0].fact).toMatchObject({
    kind: 'exit',
    exitCode: 1,
    errorKey: 'TS1234',
    path: 'test.js',
  });
  expect(JSON.stringify(rows)).not.toMatch(/SECRET|node test|pass/);
  expect(source().valid(rows[0], Date.now() + 1000)).toBe(true);
  call('sibling');
  line(
    'user',
    { type: 'tool_result', tool_use_id: 'same', content: 'SECRET' },
    'sibling',
  );
  const after = reader.scan();
  expect(after[0].key).toBe(rows[0].key);
  expect(after[1].fact).toMatchObject({ exitCode: null });
  expect(after[1].group).not.toBe(rows[0].group);
  writeFileSync(file, '');
  expect(reader.valid(after[1], Date.now() + 1000)).toBe(false);
  expect(reader.scan()).toEqual([]);
  rmSync(file);
  expect(reader.scan()).toEqual([]);
});
it('checks grants before discovery and again before returning', () => {
  const grant = historyConsent(scope, 'claude')!;
  call();
  result();
  const off = claudeHistory(scope, null);
  expect(off.status()).toBe('disabled');
  expect(() => off.scan()).toThrow();
  const reader = claudeHistory(scope, {
    ...grant,
    valid: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
  });
  expect(() => reader.scan()).toThrow();
});
it.each([
  ['node --test', 1, { kind: 'test', outcome: 'fail' }],
  ['node --test', 0, { kind: 'test', outcome: 'unknown' }],
  ['node --test', 2, { kind: 'exit', exitCode: 2 }],
  ['node --test', 127, { kind: 'exit', exitCode: 127 }],
  ['pytest', 5, { kind: 'exit', exitCode: 5 }],
])(
  'interprets %s error results with reported code %i conservatively',
  (runner, code, expected) => {
    line('assistant', {
      type: 'tool_use',
      id: 'run',
      name: 'Bash',
      input: { command: runner + ' test.js' },
    });
    line('user', {
      type: 'tool_result',
      tool_use_id: 'run',
      is_error: true,
      content: 'Exit code ' + code + '\nPASS',
    });
    expect(source().scan()[0].fact).toMatchObject({
      ...expected,
      path: 'test.js',
    });
  },
);

it('keeps a copied child execution once and preserves distinct sibling calls across refreshes', () => {
  const reader = source();
  const dir = join(file, '..', 'parent', 'subagents');
  mkdirSync(dir, { recursive: true });
  file = join(dir, 'agent-a.jsonl');
  call('a');
  result('a');
  const [original] = reader.scan();
  file = join(dir, 'agent-b.jsonl');
  call('b');
  result('b');
  line(
    'assistant',
    {
      type: 'tool_use',
      id: 'own',
      name: 'Bash',
      input: { command: 'node test.js' },
    },
    'b',
  );
  line(
    'user',
    {
      type: 'tool_result',
      tool_use_id: 'own',
      is_error: true,
      content: 'Exit code 1\nerror TS1234',
    },
    'b',
  );
  const rows = reader.scan();
  expect(rows.map((row) => row.fact?.eventId)).toEqual(['same', 'own']);
  expect(rows[0].key).toBe(original.key);
  const restored = source();
  restored.restore!(rows);
  expect(restored.scan()).toEqual(rows);
});

it('rejects foreign command targets without suppressing pathless errors', () => {
  mkdirSync(join(scope.root, 'nested', '.git'), { recursive: true });
  writeFileSync(join(scope.root, 'nested', 'test.js'), 'x');
  mkdirSync(join(scope.root, 'nested', 'sub'));
  symlinkSync(join(scope.root, 'nested', 'sub'), join(scope.root, 'link'));
  writeFileSync(join(home, 'other.js'), 'x');
  for (const [i, command] of [
    'node ../other.js',
    'pytest nested/test.js',
    'npm run build',
    'node  ../other.js',
    'node "../other.js"',
    'node ../other.js --flag',
    'node --unknown ../other.js',
    'pytest link/../test.js',
  ].entries()) {
    line('assistant', {
      type: 'tool_use',
      id: 'call' + i,
      name: 'Bash',
      input: { command },
    });
    line('user', {
      type: 'tool_result',
      tool_use_id: 'call' + i,
      is_error: true,
      content: 'Exit code 1 TS1234',
    });
  }
  expect(
    source()
      .scan()
      .map((row) => row.fact),
  ).toMatchObject([{ eventId: 'call2', errorKey: 'TS1234' }]);
});

it('does not treat a filter, help or collection as a successful test or exit', () => {
  for (const [index, command] of [
    'vitest run test.js',
    'vitest run test.js --help',
    'pytest test.js --collect-only',
  ].entries()) {
    const id = 'call-' + index;
    line('assistant', {
      type: 'tool_use',
      id,
      name: 'Bash',
      input: { command },
    });
    line('user', {
      type: 'tool_result',
      tool_use_id: id,
      is_error: false,
    });
  }
  expect(source().scan()).toEqual([]);
});

it.each([4, 5, 6, 7])(
  'rejects outdated Claude checkpoint version %i',
  (version) => {
    call();
    result();
    const [row] = source().scan();
    row.revision = JSON.stringify([
      ...JSON.parse(row.revision).slice(0, 4),
      version,
    ]);
    const reader = source();
    reader.restore!([row]);
    expect(reader.valid(row, Date.now() + 1000)).toBe(false);
    expect(reader.scan()[0].revision).not.toBe(row.revision);
  },
);

it('rescans an unchanged transcript after an omitted read target returns', () => {
  call();
  result();
  line('assistant', {
    type: 'tool_use',
    name: 'Read',
    id: 'read',
    input: { file_path: 'missing.js' },
  });
  line('user', { type: 'tool_result', tool_use_id: 'read' });
  const search = () =>
    querySource(scope, source(), { kind: 'search', query: {} }).hits;
  expect(search()).toMatchObject([{ fact: { eventId: 'same' } }]);
  writeFileSync(join(scope.root, 'missing.js'), 'x');
  expect(
    search()
      .map((hit) => hit.fact?.eventId)
      .sort(),
  ).toEqual(['read', 'same']);
});

it('expires pathless Bash results when their directory becomes a nested repo', () => {
  const cwd = join(scope.root, 'pkg');
  mkdirSync(cwd);
  line(
    'assistant',
    {
      type: 'tool_use',
      id: 'same',
      name: 'Bash',
      input: { command: 'npm run build' },
    },
    undefined,
    cwd,
  );
  result(undefined, cwd);
  const search = () =>
    querySource(scope, source(), { kind: 'search', query: {} }).hits;
  const [hit] = search();
  expect(hit.fact).toMatchObject({ errorKey: 'TS1234' });
  mkdirSync(join(cwd, '.git'));
  expect(querySource(scope, source(), { kind: 'read', id: hit.id })).toEqual({
    state: 'expired',
    hits: [],
  });
  expect(search()).toEqual([]);
});
