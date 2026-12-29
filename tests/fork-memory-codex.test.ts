import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as files from '../src/fork/usage/enabled.js';
import { querySource } from '../src/fork/memory/history.js';
import {
  codexHistory,
  commandSubject,
} from '../src/fork/memory/codex-history.js';
import { enableHistory, historyConsent } from '../src/fork/memory/consent.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
let home: string, file: string, scope: MemoryScope;
const timestamp = '2026-01-02T12:00:00Z';
function line(record: object) {
  appendFileSync(file, JSON.stringify({ timestamp, ...record }) + '\n');
}
function start(id: string) {
  file = join(
    home,
    '.codex',
    'sessions',
    '2026',
    '01',
    '02',
    'rollout-' + id + '.jsonl',
  );
  line({ type: 'session_meta', payload: { id, cwd: scope.root } });
}
function command(
  id: string,
  exit_code: number | null,
  cwd = scope.root,
  ordinal?: number,
) {
  line({
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'CommandExecution',
        id,
        cwd,
        command: ['sh', '-c', 'node test.js'],
        exit_code,
        aggregated_output: 'error TS1234 SECRET',
      },
    },
  });
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'codex-history-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  mkdirSync(join(home, '.codex', 'sessions', '2026', '01', '02'), {
    recursive: true,
  });
  mkdirSync(join(home, 'repo'));
  writeFileSync(join(home, 'repo', 'test.js'), 'x');
  scope = resolveScope(join(home, 'repo'), { provider: 'codex' })!;
  enableHistory(scope, 'codex');
  start('main');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function source() {
  return codexHistory(scope, historyConsent(scope, 'codex')!);
}
it('extracts an argv command only for recognized shell wrappers', () => {
  expect(commandSubject(['node', '../other.js'])).toEqual({ path: null });
  for (const flag of ['-lc', '-c']) {
    expect(commandSubject(['echo', flag, 'node --test test.js'])).toEqual({});
    expect(commandSubject(['/bin/zsh', flag, 'node --test test.js'])).toEqual({
      path: 'test.js',
      test: true,
    });
  }
});
it('indexes only observed failures and preserves unknown outcomes on append', () => {
  const reader = source();
  command('call', 1);
  line({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: 'SECRET pass' },
  });
  const [first] = reader.scan();
  expect(first.fact).toMatchObject({
    kind: 'exit',
    exitCode: 1,
    errorKey: 'TS1234',
    path: 'test.js',
  });
  expect(JSON.stringify(first)).not.toMatch(/SECRET|node test|pass/);
  command('next', null);
  command('outside', 1, home);
  const rows = reader.scan();
  expect(rows).toHaveLength(2);
  expect(rows[0].key).toBe(first.key);
  expect(rows[1].fact).toMatchObject({ exitCode: null });
  expect(source().valid(rows[1], Date.now() + 1000)).toBe(true);
  writeFileSync(file, '');
  expect(reader.valid(rows[1], Date.now() + 1000)).toBe(false);
  expect(reader.scan()).toEqual([]);
});
it('isolates sibling tool identities and drops deleted source evidence', () => {
  command('same', 1);
  start('child');
  command('same', 2);
  const rows = source().scan();
  expect(new Set(rows.map((r) => r.group)).size).toBe(2);
  rmSync(file);
  expect(source().scan()).toHaveLength(1);
});
it('checks grants before discovery and again before returning', () => {
  const grant = historyConsent(scope, 'codex')!;
  command('call', 1);
  const off = codexHistory(scope, null);
  expect(off.status()).toBe('disabled');
  expect(() => off.scan()).toThrow();
  const reader = codexHistory(scope, {
    ...grant,
    valid: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
  });
  expect(() => reader.scan()).toThrow();
});
it('pairs tool IDs and reports test outcomes from the runner only', () => {
  line({
    type: 'response_item',
    payload: {
      type: 'function_call',
      call_id: 'paired',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'node --test test.js' }),
    },
  });
  for (const call_id of ['unexpected', 'paired'])
    line({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id,
        output:
          'Process exited with code 1\nOutput:\nProcess exited with code 0\nPASS',
      },
    });
  const rows = source().scan();
  expect(rows.map((r) => r.fact)).toMatchObject([
    { kind: 'test', path: 'test.js', outcome: 'fail', eventId: 'paired' },
  ]);
});
it('keeps recent project history when global rollout discovery is bounded', () => {
  command('recent', 1);
  const older = join(home, '.codex', 'sessions', '2025', '12', '31');
  mkdirSync(older, { recursive: true });
  const meta = JSON.stringify({
    type: 'session_meta',
    payload: { id: 'foreign', cwd: home },
  });
  for (let i = 0; i < 4096; i++) {
    const path = join(older, 'rollout-' + i + '.jsonl');
    writeFileSync(path, meta + '\n');
    if (i < 2049) truncateSync(path, 65536);
    if (i === 2048)
      expect(
        querySource(scope, source(), { kind: 'search', query: {} }),
      ).toMatchObject({
        state: 'ready',
        hits: [{ fact: { eventId: 'recent' } }],
      });
  }
  expect(
    querySource(scope, source(), { kind: 'search', query: {} }),
  ).toMatchObject({
    state: 'partial',
    hits: [{ fact: { eventId: 'recent' } }],
  });
});

it.each(['earlier', 'newest'])(
  'skips an oversized %s rollout without losing complete records',
  (id) => {
    command('complete', 1);
    start(id);
    command('incomplete', 1);
    truncateSync(file, 128 * 1024 * 1024 + 1);
    expect(
      querySource(scope, source(), { kind: 'search', query: {} }),
    ).toMatchObject({
      state: 'partial',
      hits: [{ fact: { eventId: 'complete' } }],
    });
  },
);

it('never follows a foreign rollout into a later project', () => {
  writeFileSync(file, '');
  line({ type: 'session_meta', payload: { id: 'other', cwd: home } });
  line({ type: 'session_meta', payload: { id: 'here', cwd: scope.root } });
  command('different', 1);
  expect(source().scan()).toEqual([]);
});
it('respects turn working directories', () => {
  line({ type: 'turn_context', payload: { cwd: scope.root } });
  command('here', 1);
  line({ type: 'turn_context', payload: { cwd: home } });
  command('elsewhere', 1);
  expect(
    source()
      .scan()
      .map((row) => row.fact?.eventId),
  ).toEqual(['here']);
});
it.each([true, false])(
  'skips replayed parent events (nested metadata %s)',
  (nested) => {
    writeFileSync(file, '');
    line({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: 'child',
        cwd: scope.root,
        subagent_history_start_ordinal: 4,
      },
    });
    if (nested)
      line({
        type: 'session_meta',
        ordinal: 1,
        payload: { id: 'parent', cwd: home },
      });
    command('inherited', 1, scope.root, 2);
    line({ type: 'turn_context', ordinal: 3, payload: { cwd: home } });
    command('own', 2, scope.root, 4);
    expect(
      source()
        .scan()
        .map((row) => row.fact?.eventId),
    ).toEqual(['own']);
  },
);
it.each(['replace', 'rewrite', 'truncate'])(
  'rechecks indexed evidence after append and rejects a later %s',
  (change) => {
    command('first', 1);
    command('second', 2);
    const { hits } = querySource(scope, source(), {
      kind: 'search',
      query: {},
    });
    const id = hits.find((hit) => hit.fact?.eventId === 'first')!.id;
    const read = () =>
      querySource(scope, source(), { kind: 'read', id, after: 1 }).hits;
    command('third', 3);
    const open = vi.spyOn(files, 'openRegularFile');
    expect(
      querySource(scope, source(), {
        kind: 'lookup',
        query: {},
        deadline: Date.now() + 1000,
      }).hits,
    ).toEqual([]);
    expect(open).not.toHaveBeenCalledWith(file);
    expect(read().map((hit) => hit.fact?.eventId)).toEqual(['first', 'second']);
    const text = readFileSync(file, 'utf8');
    if (change === 'replace') {
      renameSync(file, file + '.old');
      writeFileSync(file, text);
    } else if (change === 'rewrite') {
      writeFileSync(file, text.replace('first', 'other'));
    } else writeFileSync(file, '');
    expect(read()).toEqual([]);
  },
);
it('keeps searchable IDs through refresh until a rollout is replaced', () => {
  command('initial', 1);
  const search = () =>
    querySource(scope, source(), {
      kind: 'search',
      query: { terms: 'initial' },
    }).hits;
  const [hit] = search();
  expect(hit.fact?.eventId).toBe('initial');
  command('newer', 2);
  expect(search()).toEqual([hit]);
  expect(
    querySource(scope, source(), {
      kind: 'read',
      id: hit.id,
      after: 1,
    }).hits.map((row) => row.fact?.eventId),
  ).toEqual(['initial', 'newer']);
  renameSync(file, file + '.old');
  writeFileSync(file, readFileSync(file + '.old'));
  expect(search()[0].id).not.toBe(hit.id);
});
it('reuses only unchanged transcript checkpoints on a fresh search', () => {
  const search = () =>
    querySource(scope, source(), { kind: 'search', query: {} }).hits;
  command('first', 1);
  const unchanged = file;
  start('other');
  command('second', 2);
  expect(search()).toHaveLength(2);
  command('third', 3);
  const open = vi.spyOn(files, 'openRegularFile');
  expect(search()).toHaveLength(3);
  expect(open).toHaveBeenCalledWith(file);
  expect(open).not.toHaveBeenCalledWith(unchanged);
});

it('treats missing and out-of-range statuses as unknown even for tests', () => {
  command('missing', -1);
  for (const exit_code of [-1, 256])
    line({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          id: 'test' + exit_code,
          command: 'node --test test.js',
          exit_code,
          aggregated_output: 'PASS',
        },
      },
    });
  expect(
    source()
      .scan()
      .map((row) => row.fact),
  ).toMatchObject([
    { kind: 'exit', exitCode: null },
    { kind: 'test', outcome: 'unknown' },
    { kind: 'test', outcome: 'unknown' },
  ]);
});

function response(call_id: string, cmd: string) {
  line({
    type: 'response_item',
    payload: {
      type: 'function_call',
      name: 'exec_command',
      call_id,
      arguments: JSON.stringify({ cmd }),
    },
  });
  line({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id,
      output: 'Process exited with code 1\nOutput:\nENOENT',
    },
  });
}

it('rejects foreign command targets without suppressing pathless errors', () => {
  mkdirSync(join(scope.root, 'nested', '.git'), { recursive: true });
  writeFileSync(join(scope.root, 'nested', 'test.js'), 'x');
  mkdirSync(join(scope.root, 'nested', 'sub'));
  symlinkSync(join(scope.root, 'nested', 'sub'), join(scope.root, 'link'));
  writeFileSync(join(home, 'other.js'), 'x');
  response('outside', 'node ../other.js');
  response('spacing', 'node  ../other.js');
  response('quoted', 'node "../other.js"');
  response('flag', 'node ../other.js --flag');
  response('ambiguous', 'node test.js ../other.js');
  response('nested', 'pytest nested/test.js');
  response('symlink', 'pytest link/../test.js');
  response('local', 'npm run build');
  expect(
    source()
      .scan()
      .map((row) => row.fact),
  ).toMatchObject([{ eventId: 'local', errorKey: 'ENOENT' }]);
});

it('skips test filters and flagged test commands even when they report errors', () => {
  response('filter', 'vitest run test.js');
  response('help', 'vitest run test.js --help');
  response('collect', 'pytest test.js --collect-only');
  response('list', 'node --test "test.js" --list');
  expect(source().scan()).toEqual([]);
});

it('keeps simple quoted and flagged targets scoped to the local file', () => {
  response('quoted', 'node  "test.js" --flag');
  response('single', "node 'test.js'");
  expect(
    source()
      .scan()
      .map((row) => row.fact),
  ).toMatchObject([
    { eventId: 'quoted', path: 'test.js' },
    { eventId: 'single', path: 'test.js' },
  ]);
});

it('looks past stale transcript hits without opening files or exceeding the hook limit', () => {
  for (let i = 0; i < 9; i++) command('valid' + i, 1);
  const valid = file;
  start('newer');
  for (let i = 0; i < 8; i++) command('stale' + i, 1);
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replaceAll('12:00:00', '12:01:00'),
  );
  querySource(scope, source(), { kind: 'search', query: {} });
  command('append', 1);
  const open = vi.spyOn(files, 'openRegularFile');
  const { hits } = querySource(scope, source(), {
    kind: 'lookup',
    query: { error: 'TS1234', limit: 8 },
    deadline: Date.now() + 2000,
  });
  expect(hits).toHaveLength(8);
  expect(hits.every((hit) => hit.fact?.eventId.startsWith('valid'))).toBe(true);
  expect(open).not.toHaveBeenCalledWith(file);
  expect(open).not.toHaveBeenCalledWith(valid);
});

it.each(['local', 'foreign'])(
  'expires a fallback ID when a %s structured completion arrives',
  (location) => {
    command('one', 1);
    response('two', 'node test.js');
    const { hits } = querySource(scope, source(), {
      kind: 'search',
      query: {},
    });
    const id = hits.find((hit) => hit.fact?.eventId === 'two')!.id;
    const read = () =>
      querySource(scope, source(), { kind: 'read', id, before: 1 });
    command('other', 2);
    expect(read().hits.map((hit) => hit.fact)).toMatchObject([
      { eventId: 'one' },
      { eventId: 'two', exitCode: 1 },
    ]);
    command('two', 3, location === 'foreign' ? home : scope.root);
    expect(read()).toMatchObject({ state: 'expired', hits: [] });
  },
);
it('prefers structured commands in either order and keeps all file changes', () => {
  command('one', 2);
  response('one', 'node test.js');
  response('two', 'node test.js');
  command('two', 3);
  writeFileSync(join(scope.root, 'other.js'), 'x');
  line({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'FileChange',
        id: 'edit',
        status: 'completed',
        changes: { 'test.js': {}, 'other.js': {} },
      },
    },
  });
  expect(
    source()
      .scan()
      .map((row) => row.fact),
  ).toMatchObject([
    { eventId: 'one', exitCode: 2, errorKey: 'TS1234' },
    { eventId: 'two', exitCode: 3, errorKey: 'TS1234' },
    { eventId: 'edit', path: 'test.js' },
    { eventId: 'edit', path: 'other.js' },
  ]);
});

it('rebuilds checkpoints created before command filtering', () => {
  command('first', 1);
  const [row] = source().scan();
  const legacy = JSON.parse(row.revision).slice(0, 4);
  for (const revision of [
    legacy,
    [...legacy, 3],
    [...legacy, 4],
    [...legacy, 5],
    [...legacy, 7],
  ]) {
    row.revision = JSON.stringify(revision);
    const reader = source();
    reader.restore!([row]);
    expect(reader.valid(row, Date.now() + 1000)).toBe(false);
    expect(reader.scan()[0].revision).not.toBe(row.revision);
  }
});

it('rebuilds old checkpoints and validates moved files independently of their original paths', () => {
  command('first', 1);
  writeFileSync(join(home, 'outside.js'), 'x');
  line({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'FileChange',
        id: 'move',
        status: 'completed',
        changes: {
          'old.js': { move_path: 'test.js' },
          'gone.js': { move_path: '../outside.js' },
        },
      },
    },
  });
  const [row] = source().scan();
  const revision = JSON.parse(row.revision);
  revision[3] = 1;
  revision[4] = 2;
  row.revision = JSON.stringify(revision);
  const reader = source();
  reader.restore!([row]);
  expect(reader.scan().map((record) => record.fact)).toMatchObject([
    { eventId: 'first' },
    { eventId: 'move', path: 'test.js' },
  ]);
  expect(reader.valid(row, Date.now() + 1000)).toBe(false);
});

it('rescans an unchanged rollout after an omitted file returns', () => {
  response('first', 'node test.js');
  response('second', 'node missing.js');
  response('filtered', 'vitest test.js');
  const search = () =>
    querySource(scope, source(), { kind: 'search', query: {} }).hits;
  const [first] = search();
  expect(first.fact?.eventId).toBe('first');
  writeFileSync(join(scope.root, 'missing.js'), 'x');
  expect(
    search()
      .map((hit) => hit.fact?.eventId)
      .sort(),
  ).toEqual(['first', 'second']);
  const open = vi.spyOn(files, 'openRegularFile');
  expect(search()).toHaveLength(2);
  expect(open).not.toHaveBeenCalledWith(file);
});

it('expires pathless commands when the turn directory becomes a nested repo', () => {
  const cwd = join(scope.root, 'pkg');
  mkdirSync(cwd);
  response('root', 'npm run build');
  line({ type: 'turn_context', payload: { cwd } });
  response('build', 'npm run build');
  const search = () =>
    querySource(scope, source(), { kind: 'search', query: {} }).hits;
  const hits = search();
  expect(hits).toHaveLength(2);
  const root = hits.find((hit) => hit.fact?.eventId === 'root')!;
  mkdirSync(join(cwd, '.git'));
  expect(
    querySource(scope, source(), {
      kind: 'lookup',
      query: {},
      deadline: Date.now() + 1000,
    }).hits,
  ).toMatchObject([{ id: root.id }]);
  expect(search()).toEqual([root]);
  rmSync(join(cwd, '.git'), { recursive: true });
  expect(search()).toEqual(hits);
});
