import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeEvent } from '../src/fork/memory/normalize.js';

let home: string, cwd: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gliary-normalize-'));
  vi.stubEnv('HOME', home);
  cwd = join(home, 'project');
  mkdirSync(join(cwd, 'lat.md'), { recursive: true });
  writeFileSync(join(cwd, 'a.js'), 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function payload(extra: object = {}) {
  return {
    cwd,
    session_id: 'parent',
    agent_id: 'child',
    agent_type: 'worker',
    tool_use_id: 'tool',
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: 'a.js', offset: 2, limit: 3 },
    ...extra,
  };
}
const claude = (extra: object) => normalizeEvent('claude', payload(extra));
const bash = (command: string, extra: object = {}) =>
  claude({
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: {
      interrupted: false,
      stdout: 'DO_NOT_SEND_THIS',
      stderr: '',
    },
    ...extra,
  });
const failed = {
  hook_event_name: 'PostToolUseFailure',
  tool_response: undefined,
  is_interrupt: false,
  error: 'Exit code 1\nerror TS1234: secret',
};

it('separates child identities, execution IDs and exact read interests', () => {
  const a = claude({})!,
    b = claude({ agent_id: 'second' })!;
  expect(a.scope.recipient).toBeTruthy();
  expect(a.scope.recipient).not.toBe(b.scope.recipient);
  expect(a).toMatchObject({
    identity: { sessionId: 'parent', childId: 'child' },
    eventId: 'tool',
    subjects: ['a.js'],
    read: { firstLine: 2, lineCount: 3 },
  });
  expect(a.observation).toBeUndefined();
  for (const bad of [
    { agent_id: undefined },
    { agent_id: 'parent' },
    { agent_id: '' },
    { session_id: undefined },
    { tool_use_id: null },
    { parent_session_id: 'other' },
    { tool_response: { isError: true } },
  ])
    expect(claude(bad)).toBeNull();
  const mcp = payload({
    tool_name: 'mcp__sample__read_file',
    tool_input: { path: 'a.js' },
    tool_response: { isError: false },
  });
  expect(normalizeEvent('codex', mcp)?.subjects).toEqual(['a.js']);
  expect(normalizeEvent('codex', { ...mcp, tool_response: {} })).toBeNull();
});

it.each(['Edit', 'Write'])(
  'requires confirmed %s success and a current file',
  (tool_name) => {
    const edit = { tool_name, tool_response: { filePath: 'a.js' } };
    const a = claude(edit)?.observation;
    expect(a).toEqual({
      kind: 'file',
      path: 'a.js',
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    writeFileSync(join(cwd, 'a.js'), 'false');
    expect(claude(edit)?.observation).not.toEqual(a);
    for (const bad of [
      { tool_response: undefined },
      { tool_response: { filePath: 'else.js' } },
      { tool_response: { filePath: 'a.js', success: false } },
      { tool_response: { filePath: 'a.js', status: 'failed' } },
      { tool_response: { filePath: 'a.js', exit_code: 1 } },
      { hook_event_name: 'PostToolUseFailure' },
      { error: 'denied' },
    ])
      expect(claude({ ...edit, ...bad })).toBeNull();
    expect(normalizeEvent('codex', payload(edit))).toBeNull();
    rmSync(join(cwd, 'a.js'));
    expect(claude(edit)).toBeNull();
  },
);

it('keeps only unambiguous successful file reads in the same project', () => {
  expect(bash('cat a.js')?.subjects).toEqual(['a.js']);
  expect(JSON.stringify(bash('cat a.js'))).not.toContain('DO_NOT_SEND_THIS');
  for (const command of [
    'lat review a.js',
    'cat a.js | less',
    'cat a.js b.js',
    'cat a.js # x',
    'cat a.js <b',
    'cat $(touch bad)',
    'cat a.js; echo yes',
    'cat *.js',
  ])
    expect(bash(command)).toBeNull();
  for (const tool_response of [
    'Exit code 0',
    { stdout: '' },
    { interrupted: true },
    { exitCode: 1 },
  ])
    expect(bash('cat a.js', { tool_response })).toBeNull();
  mkdirSync(join(cwd, 'nested', '.git'), { recursive: true });
  writeFileSync(join(cwd, 'nested', 'b.js'), 'false');
  expect(bash('cat nested/b.js')).toBeNull();
  writeFileSync(join(cwd, '.env'), 'private');
  expect(bash('cat .env')).toBeNull();
  expect(
    normalizeEvent(
      'codex',
      payload({
        tool_name: 'Bash',
        tool_input: { command: 'cat a.js' },
        tool_response: 'true',
      }),
    ),
  ).toBeNull();
});

it('treats local graph document reads as interests only', () => {
  const path = 'lat.md/tests/rule.md';
  mkdirSync(join(cwd, 'lat.md/tests'));
  writeFileSync(join(cwd, path), 'PRIVATE');
  const mcp = payload({
    tool_name: 'mcp__sample__read_file',
    tool_input: { path },
    tool_response: { isError: false },
  });
  for (const event of [bash('cat ' + path), normalizeEvent('codex', mcp)]) {
    expect(event?.subjects).toEqual([path]);
    expect(event?.read).toBeUndefined();
    expect(event?.observation).toBeUndefined();
    expect(JSON.stringify(event)).not.toMatch(/PRIVATE|DO_NOT_SEND_THIS/);
  }
  expect(bash('node ' + path)).toBeNull();
  expect(
    claude({
      tool_name: 'Edit',
      tool_input: { file_path: path },
      tool_response: { filePath: path },
    }),
  ).toBeNull();
  expect(bash('cat lat.md/tests/../tests/rule.md')).toBeNull();
  mkdirSync(join(cwd, 'lat.md/tests/lat.md'));
  expect(bash('cat ' + path)).toBeNull();
  mkdirSync(join(cwd, '.git'));
  writeFileSync(join(cwd, 'lat.md/tests/lat.md/inner.md'), 'PRIVATE');
  expect(
    bash('cat lat.md/inner.md', { cwd: join(cwd, 'lat.md/tests') }),
  ).toBeNull();
});

it('uses structured command status and bounded identifiers, never printed outcomes', () => {
  const exit = bash('node a.js', failed);
  expect(exit).toMatchObject({
    subjects: ['a.js', 'TS1234'],
    observation: {
      kind: 'exit',
      path: 'a.js',
      exitCode: 1,
      errorKey: 'TS1234',
    },
  });
  expect(JSON.stringify(exit)).not.toContain('secret');
  for (const key of ['ECONNREFUSED', 'ERR_MODULE_NOT_FOUND']) {
    expect(
      bash('node a.js', { ...failed, error: 'Exit code 1\n' + key })
        ?.observation,
    ).toMatchObject({ errorKey: key });
  }
  expect(
    bash('node a.js', {
      ...failed,
      error: 'Exit code 1\nERR_ARBITRARY_MESSAGE',
    })?.observation,
  ).not.toHaveProperty('errorKey');
  expect(bash('node --test a.js')?.observation).toMatchObject({
    kind: 'test',
    path: 'a.js',
    outcome: 'pass',
  });
  expect(
    bash('node --test a.js', { ...failed, error: 'Exit code 1' })?.observation,
  ).toMatchObject({ kind: 'test', outcome: 'fail' });
  expect(
    bash('node --test a.js', { ...failed, error: 'Exit code 127' })
      ?.observation,
  ).toMatchObject({ kind: 'exit', exitCode: 127 });
  expect(bash('echo PASS')).toBeNull();
  expect(bash('lat check', failed)).toBeNull();
  for (const error of [
    'TS1234',
    'Exit code 0',
    'Exit code 1234',
    'Exit code 1oops',
  ])
    expect(bash('node a.js', { ...failed, error })).toBeNull();
  expect(
    bash('node a.js', { ...failed, error: 'Exit code 1\nTS1234_more' })
      ?.observation,
  ).not.toHaveProperty('errorKey');
});
