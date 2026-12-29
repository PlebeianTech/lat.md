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
it('accepts an observed test outcome but never a printed PASS', () => {
  line('assistant', {
    type: 'tool_use',
    id: 'run',
    name: 'Bash',
    input: { command: 'node --test test.js' },
  });
  line('user', {
    type: 'tool_result',
    tool_use_id: 'run',
    is_error: true,
    content: 'Exit code 2\nPASS',
  });
  expect(source().scan()[0].fact).toMatchObject({
    kind: 'test',
    outcome: 'fail',
    path: 'test.js',
  });
});
