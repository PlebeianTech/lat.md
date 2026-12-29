import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { clearHistoryHost } from './fork-memory-host.js';
import { lookupReview } from '../src/fork/memory/review.js';
import { resolveScope } from '../src/fork/memory/scope.js';

let root: string;
let home: string;
let session: string;
beforeEach(() => {
  clearHistoryHost();
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gliary-dispatch-')));
  root = join(home, 'repo');
  session = randomUUID();
  mkdirSync(join(root, 'lat.md', 'tests'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(
    join(root, 'lat.md', 'rules.md'),
    '# Rules\n\nSee [[api.ts#run]].\n',
  );
  writeFileSync(
    join(root, 'lat.md', 'tests', 'api.md'),
    '# API test\n\nTests [[rules#Rules]].\n',
  );
  writeFileSync(join(root, 'api.ts'), 'export function run() {}\n');
  writeFileSync(join(root, 'other.ts'), '\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

// Keep graph construction outside the CLI hook's interactive deadline.
async function cacheReview(provider: 'claude' | 'codex') {
  vi.stubEnv('HOME', home);
  const scope = resolveScope(root, { provider })!;
  expect(
    await lookupReview(scope, 'api.ts#run', Date.now() + 15000),
  ).toBeTruthy();
}

async function hook(
  agent: string,
  tool: string,
  input: object,
  details: object = {},
  provider = 'claude',
  name = 'PostToolUse',
): Promise<string> {
  const payload = {
    hook_event_name: name,
    session_id: session,
    agent_id: agent,
    agent_type: 'worker',
    tool_use_id: randomUUID(),
    cwd: root,
    tool_name: tool,
    tool_input: input,
    ...details,
  };
  const result = promisify(execFile)(
    process.execPath,
    [
      join(import.meta.dirname, '..', 'dist', 'src', 'cli', 'index.js'),
      'hook',
      provider,
      name,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
      },
      encoding: 'utf8',
    },
  );
  result.child.stdin!.end(JSON.stringify(payload));
  const { stdout: out } = await result;
  if (!out) return '';
  const { hookSpecificOutput } = JSON.parse(out);
  expect(hookSpecificOutput.hookEventName).toBe(name);
  expect(
    Buffer.byteLength(hookSpecificOutput.additionalContext),
  ).toBeLessThanOrEqual(2048);
  return hookSpecificOutput.additionalContext;
}

it('keeps edit reminders, delivers to interested siblings at their next verified boundary and deduplicates', async () => {
  const file_path = join(root, 'api.ts');
  const other = { file_path: join(root, 'other.ts') };
  const first = await hook('B', 'Read', { file_path });
  expect(first).toContain('lat review "api.ts#run"');
  expect(first).toContain('lat.md/rules#Rules');
  expect(first).toContain('lat.md/tests/api#API test');
  const edit = await hook(
    'A',
    'Edit',
    {
      file_path,
      new_string:
        '// This text explains why.\n// It continues.\n// More details.',
    },
    { tool_response: { filePath: file_path } },
  );
  expect(edit).toContain('@lat:');
  expect(await hook('C', 'Read', other)).toBe('');
  expect(await hook('B', 'Bash', { command: 'cat api.ts' })).toBe('');
  expect(await hook('B', 'Read', other)).toContain('file changed "api.ts"');
  expect(await hook('B', 'Read', { file_path })).toBe('');
  const late = await hook('D', 'Read', { file_path });
  expect(late).toContain('file changed "api.ts"');
  expect(late).toContain('lat.md/rules#Rules');
  expect(late).toContain('lat.md/tests/api#API test');
  expect(late.indexOf('file changed')).toBeLessThan(
    late.indexOf('lat.md/rules'),
  );
  expect(await hook('D', 'Read', { file_path })).toBe('');
}, 60000);

it('refreshes evidence after the same reader has consumed the reminder', async () => {
  const read = () => hook('A', 'Read', { file_path: join(root, 'api.ts') });
  expect(await read()).toContain('lat.md/rules#Rules');
  expect(await read()).toBe('');
  writeFileSync(
    join(root, 'lat.md', 'rules.md'),
    '# Updated\n\nSee [[api.ts#run]].\n',
  );
  const refreshed = await read();
  expect(refreshed).toContain('lat.md/rules#Updated');
  expect(refreshed).toContain('lat review "api.ts#run"');
  expect(refreshed).not.toContain('lat.md/rules#Rules');
  expect(refreshed).not.toContain('lat.md/tests/api#API test');
}, 30000);

it('delivers source edits when a reader opens a directly linked document', async () => {
  writeFileSync(join(root, 'lat.md', 'other.md'), '# Other\n\nUnlinked.\n');
  await cacheReview('claude');
  const file_path = join(root, 'api.ts');
  await hook(
    'A',
    'Edit',
    { file_path },
    { tool_response: { filePath: file_path } },
  );
  expect(await hook('B', 'Read', { file_path: 'lat.md/other.md' })).toBe('');
  const text = await hook(
    'B',
    'Read',
    { file_path: 'lat.md/rules.md' },
    {
      tool_response: { content: 'SECRET TOOL OUTPUT' },
    },
  );
  expect(text).toContain('file changed "api.ts"');
  expect(text).not.toMatch(/SECRET|See |lat review/);
}, 30000);

it('keeps ordinary review advice and skips memory under an opposite host', async () => {
  await cacheReview('claude');
  vi.stubEnv('CODEX_THREAD_ID', 'other');
  const text = await hook('A', 'Read', { file_path: join(root, 'api.ts') });
  expect(text).toContain('lat review "api.ts#run"');
  expect(text).not.toContain('lat.md/rules#Rules');
}, 30000);

it('reports a previous Claude failure and skips an interrupted tool', async () => {
  const command = { command: 'node api.ts' };
  const failed = (id: string, interrupted = false) =>
    hook(
      'A',
      'Bash',
      command,
      {
        tool_use_id: id,
        error: 'Exit code 1\nerror TS1234',
        is_interrupt: interrupted,
      },
      'claude',
      'PostToolUseFailure',
    );
  expect(await failed('one')).toBe('');
  expect(await failed('interrupted', true)).toBe('');
  expect(await failed('two')).toContain('exit 1 TS1234');
  expect(await failed('two')).toBe('');
}, 45000);

it('supports verified Codex MCP reads and skips shell payloads with no exit metadata', async () => {
  expect(await hook('A', 'Bash', { command: 'cat api.ts' }, {}, 'codex')).toBe(
    '',
  );
  const text = await hook(
    'A',
    'mcp__sample__read_file',
    { path: 'api.ts' },
    {
      tool_response: {
        isError: false,
        content: [{ type: 'text', text: 'SECRET TOOL OUTPUT' }],
      },
    },
    'codex',
  );
  expect(text).toContain('lat review "api.ts#run"');
  expect(text).toContain('lat.md/rules#Rules');
  expect(text).not.toContain('SECRET TOOL OUTPUT');
}, 30000);
