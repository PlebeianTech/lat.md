import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearHistoryHost } from './fork-memory-host.js';
import { dispatchMemory } from '../src/fork/memory/dispatch.js';
import { lookupFailure } from '../src/fork/memory/failure.js';
import { runPipeline } from '../src/fork/memory/pipeline.js';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import { makeFact, type Observation } from '../src/fork/memory/facts.js';
import { withDb } from '../src/fork/memory/db.js';
import { appendFact } from '../src/fork/memory/journal.js';

let home: string;
let scope: MemoryScope;
const identity = { provider: 'claude' as const, sessionId: 'session' };
const failed = {
  kind: 'exit' as const,
  exitCode: 1,
  errorKey: 'TS1234',
  path: 'test.js',
  revision: '123abcd',
};
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gliary-failure-')));
  vi.stubEnv('HOME', home);
  const root = join(home, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'test.js'), 'abc');
  writeFileSync(join(root, 'unrelated.js'), 'abc');
  scope = resolveScope(root, identity)!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function event(eventId: string, observation: Observation = failed) {
  return {
    eventId,
    observation,
    scope,
    identity,
    subjects: ['test.js', 'TS1234'],
  };
}

function record(id: string, observation: Observation, age = 1000) {
  const now = Date.now() - age;
  const fact = makeFact(scope, id, now, observation)!;
  expect(
    withDb(scope, Date.now() + 1000, (db) => appendFact(db, scope, fact, now)),
  ).toBeTruthy();
}

it('uses journal evidence after restart with no index, excluding this execution and its replay', async () => {
  record('previous', failed);
  const { stdout: text } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import {runPipeline} from './src/fork/memory/pipeline.ts';
    import {lookupFailure} from './src/fork/memory/failure.ts';
    const result = await runPipeline({event:JSON.parse(process.argv[1]),deadline:Date.now()+3000,bytes:2048,extensions:[lookupFailure]});
    process.stdout.write(result.text);
    result.ack();
  `,
      JSON.stringify(event('next')),
    ],
    { encoding: 'utf8' },
  );
  expect(text.match(/TS1234/g)).toHaveLength(1);
  expect(text).not.toMatch(/lat history|fixed|because/i);
  const replay = () =>
    runPipeline({
      event: event('next'),
      deadline: Date.now() + 2000,
      bytes: 2048,
      extensions: [lookupFailure],
    });
  expect((await replay()).text).toBe('');
  rmSync(join(scope.dir, 'working.db'));
  expect((await replay()).text).toBe('');
}, 30000);

it('requires a matching subject and known failure, and dates subsequent passes separately', async () => {
  record('wrong', { ...failed, errorKey: 'TS12' }, 4000);
  record('unrelated', { ...failed, path: 'unrelated.js' }, 3000);
  record('prior', failed, 2000);
  record('passed', {
    kind: 'exit',
    exitCode: 0,
    path: 'test.js',
    revision: failed.revision,
  });
  const lookup = (observation: Observation) =>
    lookupFailure({
      scope,
      event: event('current', observation),
      deadline: Date.now() + 2000,
    });
  expect(lookup({ ...failed, exitCode: null })).toEqual([]);
  expect(lookup({ ...failed, exitCode: 0 })).toEqual([]);
  expect(lookup({ ...failed, errorKey: 'E404' })).toEqual([]);
  const matches = lookup(failed);
  expect(matches.map((item) => 'fact' in item && item.fact.eventId)).toEqual([
    'prior',
    'passed',
  ]);
  const result = await runPipeline({
    event: event('current'),
    bytes: 2048,
    deadline: Date.now() + 2000,
    extensions: [lookupFailure],
  });
  expect(result.text).toContain('TS1234');
  expect(result.text).not.toMatch(/resolved|fix|because|lat history/i);
});

it('ignores expired journal rows even when their scope and error match', () => {
  record('stale', failed, 2 * 86400_000);
  expect(
    lookupFailure({
      scope,
      event: event('current'),
      deadline: Date.now() + 2000,
    }),
  ).toEqual([]);
});

async function indexFailures() {
  const { enableHistory, disableHistory } =
    await import('../src/fork/memory/consent.js');
  const { searchHistory, readHistory } =
    await import('../src/fork/memory/catalog.js');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  const dir = join(
    home,
    '.claude',
    'projects',
    scope.root.replace(/[^a-zA-Z0-9]/g, '-'),
  );
  mkdirSync(dir, { recursive: true });
  const row = (type: string, content: object, age = 5000) =>
    JSON.stringify({
      type,
      cwd: scope.root,
      sessionId: identity.sessionId,
      timestamp: new Date(Date.now() - age).toISOString(),
      message: { role: type, content: [content] },
    });
  writeFileSync(
    join(dir, 'session.jsonl'),
    [
      row('assistant', {
        type: 'tool_use',
        id: 'indexed',
        name: 'Bash',
        input: { command: 'node test.js' },
      }),
      row('user', {
        type: 'tool_result',
        tool_use_id: 'indexed',
        is_error: true,
        content: 'Exit code 1\nerror TS1234 SECRET',
      }),
      ...[
        { id: 'later', path: 'test.js', age: 3000 },
        { id: 'other', path: 'unrelated.js', age: 2000 },
        { id: 'earlier', path: 'test.js', age: 6000 },
      ].flatMap(({ id, path, age }) => [
        row(
          'assistant',
          {
            type: 'tool_use',
            id,
            name: 'Bash',
            input: { command: 'node --test ' + path },
          },
          age,
        ),
        row(
          'user',
          { type: 'tool_result', tool_use_id: id, is_error: false },
          age,
        ),
      ]),
    ].join('\n') + '\n',
  );
  const lookup = () =>
    lookupFailure({
      scope,
      event: event('current'),
      deadline: Date.now() + 2000,
    });
  expect(lookup()).toEqual([]);
  // Discovery can see the child copy before the original live recipient.
  writeFileSync(
    join(dir, 'child.jsonl'),
    readFileSync(join(dir, 'session.jsonl'), 'utf8').replaceAll(
      '"sessionId":',
      '"agentId":"child","sessionId":',
    ),
  );
  enableHistory(scope, 'claude');
  expect(lookup()).toEqual([]);
  const { hits, sources } = searchHistory(scope, {
    source: 'claude',
    error: 'TS1234',
  });
  expect(hits, JSON.stringify(sources)).toHaveLength(1);
  expect(lookup()).toMatchObject([
    { historyId: hits[0].id },
    {
      historyId: expect.stringMatching(/^claude_/),
      fact: {
        kind: 'test',
        outcome: 'pass',
        eventId: 'later',
        path: 'test.js',
      },
    },
  ]);
  return { hits, lookup, disableHistory, readHistory };
}

it('delivers another recipient’s failure with the same tool ID once', async () => {
  record('shared', failed);
  const child = { ...identity, childId: 'child' };
  const run = () =>
    runPipeline({
      event: {
        ...event('shared'),
        identity: child,
        scope: resolveScope(scope.root, child)!,
      },
      deadline: Date.now() + 2000,
      bytes: 2048,
      extensions: [lookupFailure],
    });
  const result = await run();
  expect(result.text.match(/TS1234/g)).toHaveLength(1);
  result.ack();
  expect((await run()).text).toBe('');
});

it('suppresses the trigger in both original and copied transcripts', async () => {
  await indexFailures();
  function matches(childId?: string) {
    const agent = { ...identity, childId };
    const recipient = resolveScope(scope.root, agent)!;
    return lookupFailure({
      scope: recipient,
      event: { ...event('indexed'), scope: recipient, identity: agent },
      deadline: Date.now() + 2000,
    });
  }
  expect(matches()).toEqual([]);
  expect(matches('child')).toEqual([]);
  expect(matches('other')).toHaveLength(2);
  record('indexed', failed);
  expect(matches('child')).toEqual([]);
});

it('skips publication and private history when host markers contradict a hook', async () => {
  clearHistoryHost();
  const { hits, lookup } = await indexFailures();
  const dispatch = () =>
    dispatchMemory(
      'claude',
      'PostToolUseFailure',
      {
        hook_event_name: 'PostToolUseFailure',
        session_id: identity.sessionId,
        tool_use_id: 'boundary',
        cwd: scope.root,
        tool_name: 'Bash',
        tool_input: { command: 'node test.js' },
        error: 'Exit code 1\nerror TS1234',
      },
      2048,
      Date.now() + 3000,
    );
  vi.stubEnv('CODEX_THREAD_ID', 'opposite');
  expect((await dispatch()).text).toBe('');
  vi.stubEnv('CLAUDECODE', '1');
  expect((await dispatch()).text).toBe('');
  vi.stubEnv('CODEX_THREAD_ID', undefined);
  vi.stubEnv('GEMINI_CLI', '1');
  expect((await dispatch()).text).toBe('');
  expect(lookup()).toMatchObject([
    { historyId: hits[0].id },
    { fact: { eventId: 'later' } },
  ]);
  vi.stubEnv('GEMINI_CLI', undefined);
  expect((await dispatch()).text).toContain(hits[0].id);
});

it('adds a private expansion reference only after explicit indexing, and drops it on revocation', async () => {
  const { hits, lookup, disableHistory, readHistory } = await indexFailures();
  record('indexed', failed);
  expect(lookup()).toMatchObject([
    { fact: { recipient: scope.recipient }, historyId: hits[0].id },
  ]);
  rmSync(join(scope.dir, 'working.db'));
  const result = await runPipeline({
    event: event('current'),
    deadline: Date.now() + 2000,
    bytes: 2048,
    extensions: [lookupFailure],
  });
  expect(result.text).toContain('lat history read ' + hits[0].id);
  expect(result.text).toMatch(
    /claude [\d:T.Z-]+ test pass "test\.js" \(lat history read claude_/,
  );
  expect(result.text).not.toMatch(/SECRET|unrelated|resolved|fixed|because/i);
  expect(readHistory(scope, hits[0].id).hits).toHaveLength(1);
  result.ack();
  disableHistory(scope, 'claude');
  expect(lookup()).toEqual([]);
});

it('restricts prior failures by subject and trigger sequence before limiting', () => {
  const now = Date.now();
  expect(
    withDb(scope, now + 5000, (db) => {
      for (let i = 0; i <= 66; i++) {
        const observation =
          i < 2 || i === 66 ? failed : { ...failed, path: 'unrelated.js' };
        if (!appendFact(db, scope, makeFact(scope, 'e' + i, now, observation)!))
          return false;
      }
      return true;
    }),
  ).toBe(true);
  const ids = (id: string) =>
    lookupFailure({ scope, event: event(id), deadline: Date.now() + 2000 }).map(
      (item) => 'fact' in item && item.fact.eventId,
    );
  expect.soft(ids('e66')).toEqual(['e1', 'e0']);
  expect(ids('e1')).toEqual(['e0']);
});
