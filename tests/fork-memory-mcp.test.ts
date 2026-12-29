import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, test, vi } from 'vitest';
import { registerForkMcp } from '../src/fork/usage/mcp-registration.js';
import { eventFilePath } from '../src/fork/usage/writer.js';
import { enableHistory, disableHistory } from '../src/fork/memory/consent.js';
import { resolveScope } from '../src/fork/memory/scope.js';
import { clearHistoryHost } from './fork-memory-host.js';
import { rmDirBestEffort } from './util.js';

test('MCP follows CLI hits only for a trusted host and current worktree grant', async ({
  onTestFinished,
}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lat-history-mcp-')));
  const cli = join(process.cwd(), 'src/cli/index.ts');
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmDirBestEffort(home);
  });
  vi.stubEnv('HOME', home);
  vi.stubEnv('LAT_USAGE', '1');
  clearHistoryHost();
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('AI_AGENT', 'codex');
  vi.stubEnv('CODEX_THREAD_ID', 'thread-1');
  function project(name: string) {
    const root = join(home, name);
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'lat.md'));
    const scope = resolveScope(root)!;
    enableHistory(scope, 'codex');
    return scope;
  }
  const scope = project('repo');
  const dir = join(home, '.codex', 'sessions', '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  const timestamp = '2026-01-02T12:00:00Z';
  const cwd = scope.root;
  const item = {
    type: 'CommandExecution',
    id: 'tool',
    cwd,
    command: ['sh', '-c', 'true'],
    exit_code: 1,
    aggregated_output: 'error TS9876 SECRET',
  };
  writeFileSync(
    join(dir, 'rollout-one.jsonl'),
    [
      { timestamp, type: 'session_meta', payload: { id: 's1', cwd } },
      {
        timestamp,
        type: 'event_msg',
        payload: { type: 'item_completed', item },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  const current = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  async function connect() {
    const server = new McpServer({ name: 'lat', version: '1' });
    registerForkMcp(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    onTestFinished(() => client.close());
    return client;
  }
  const subdir = join(cwd, 'src');
  mkdirSync(subdir);
  const nested = join(cwd, 'nested');
  execFileSync('git', ['init', '-q', nested]);
  current.mockReturnValue(nested);
  const nestedClient = await connect();
  const nestedTools = nestedClient.getServerCapabilities()?.tools
    ? (await nestedClient.listTools()).tools
    : [];
  expect(nestedTools.some((t) => t.name.startsWith('lat_history'))).toBe(false);
  current.mockReturnValue(subdir);
  const client = await connect();
  const { tools } = await client.listTools();
  expect(
    tools
      .map((t) => t.name)
      .filter((n) => n.startsWith('lat_history'))
      .sort(),
  ).toEqual(['lat_history_read', 'lat_history_search']);
  async function call(
    client: Client,
    verb: string,
    args: Record<string, unknown>,
  ) {
    const result = await client.callTool({
      name: 'lat_history_' + verb,
      arguments: args,
    });
    const text = (result.content as { text: string }[])[0].text;
    expect(result.isError, text).toBeFalsy();
    expect(text).not.toContain('SECRET');
    return JSON.parse(text);
  }
  current.mockReturnValue(cwd);
  const terms = 'TS9876';
  const raw = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      cli,
      '--dir',
      cwd,
      'history',
      'search',
      terms,
      '--source',
      'codex',
    ],
    { encoding: 'utf8', cwd: import.meta.dirname },
  );
  const hits = JSON.parse(raw).hits;
  expect(hits).toHaveLength(1);
  const id = hits[0].id;
  expect(
    (await call(client, 'search', { terms, source: 'codex' })).hits,
  ).toEqual(hits);
  expect((await call(client, 'read', { id })).hits).toEqual(hits);
  expect(
    (
      await call(client, 'search', {
        terms,
        source: 'codex',
        since: '2026-02-01',
      })
    ).hits,
  ).toEqual([]);
  vi.stubEnv('LAT_MEMORY', '0');
  expect((await call(client, 'read', { id })).hits).toEqual(hits);
  vi.stubEnv('LAT_MEMORY', '1');
  const tooWide = await client.callTool({
    name: 'lat_history_read',
    arguments: { id, before: 11 },
  });
  expect(tooWide.isError).toBe(true);
  const other = project('other');
  current.mockReturnValue(other.root);
  expect((await call(await connect(), 'read', { id })).hits).toEqual([]);
  current.mockReturnValue(cwd);
  vi.stubEnv('GEMINI_CLI', '1');
  expect((await call(await connect(), 'read', { id })).hits).toEqual([]);
  vi.stubEnv('GEMINI_CLI', undefined);
  vi.stubEnv('AI_AGENT', undefined);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const anonymous = await connect();
  expect(
    (await call(anonymous, 'search', { terms, source: 'git' })).sources,
  ).toEqual([{ source: 'git', state: 'empty' }]);
  expect(
    (await call(anonymous, 'read', { id, provider: 'codex' })).hits,
  ).toEqual([]);
  expect(
    (await call(anonymous, 'search', { terms, source: 'codex' })).hits,
  ).toEqual([]);
  vi.stubEnv('CODEX_THREAD_ID', 'thread-1');
  vi.stubEnv('CLAUDECODE', '1');
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-1');
  expect((await call(await connect(), 'read', { id })).hits).toEqual([]);
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  const fromClaude = execFileSync(
    process.execPath,
    ['--import', 'tsx', cli, '--dir', cwd, 'history', 'read', id],
    { encoding: 'utf8', cwd: import.meta.dirname },
  );
  expect(JSON.parse(fromClaude).hits).toEqual([]);
  disableHistory(scope, 'codex');
  expect((await call(client, 'read', { id })).hits).toEqual([]);
  const events = readFileSync(
    eventFilePath(cwd, new Date().toISOString()),
    'utf8',
  );
  expect(events).toContain('history_search');
  expect(events).toContain('history search');
  expect(events).toContain('history_read');
  expect(events).not.toMatch(/TS9876|SECRET|codex_[a-f0-9]{64}/);
}, 60000);
