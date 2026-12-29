import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { codexHistory } from '../src/fork/memory/codex-history.js';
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
function command(id: string, exit_code: number | null, cwd = scope.root) {
  line({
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
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function source() {
  return codexHistory(scope, historyConsent(scope, 'codex')!);
}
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
