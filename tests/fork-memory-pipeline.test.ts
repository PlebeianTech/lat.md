import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runPipeline, type Extension } from '../src/fork/memory/pipeline.js';
import { resolveScope } from '../src/fork/memory/scope.js';
import { fileRevision, type Observation } from '../src/fork/memory/facts.js';

let home: string;
let root: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gliary-pipeline-'));
  vi.stubEnv('HOME', home);
  root = join(home, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'a.ts'), '1');
  writeFileSync(join(root, 'b.ts'), '2');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function event(
  childId: string,
  eventId: string,
  path = 'a.ts',
  observation?: Observation,
) {
  const identity = {
    provider: 'claude' as const,
    sessionId: 'parent',
    childId,
  };
  return {
    identity,
    scope: resolveScope(root, identity)!,
    eventId,
    subjects: [path],
    observation,
  };
}

function edit(id: string) {
  const input = event('A', id);
  const revision = fileRevision(input.scope, 'a.ts')!;
  return event('A', id, 'a.ts', { kind: 'file', path: 'a.ts', revision });
}

async function child(input: ReturnType<typeof event>) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import {runPipeline} from './src/fork/memory/pipeline.ts';
    const result = await runPipeline({event:JSON.parse(process.argv[1]),deadline: Date.now()+3000,bytes:1024});
    process.stdout.write(result.text);
    result.ack();
  `,
      JSON.stringify(input),
    ],
    { encoding: 'utf8' },
  );
  return stdout;
}

function run(
  input: ReturnType<typeof event>,
  bytes = 1024,
  extensions: Extension[] = [],
) {
  return runPipeline({
    event: input,
    deadline: Date.now() + 1000,
    bytes,
    extensions,
  });
}

it('delivers on a sibling’s next hook and to a late subscriber across independent processes', async () => {
  expect((await run(event('B', 'register'))).text).toBe('');
  expect(await child(edit('write'))).toBe('');
  expect((await run(event('C', 'elsewhere', 'b.ts'))).text).toBe('');
  expect(await child(event('B', 'next', 'b.ts'))).toContain('a.ts');
  expect((await run(event('B', 'again'))).text).toBe('');
  expect((await run(event('D', 'late'))).text).toContain('a.ts');
}, 30000);

it('only acknowledges emitted revisions, suppressing self echoes and replay', async () => {
  await run(edit('one'));
  expect((await run(event('A', 'self'))).text).toBe('');
  expect((await run(event('B', 'zero'), 0)).text).toBe('');
  (await run(event('B', 'small'), 1)).ack();
  const result = await run(event('B', 'read'));
  expect(result.text).toContain('a.ts');
  result.ack();
  result.ack();
  expect((await run(event('B', 'again'))).text).toBe('');
  writeFileSync(join(root, 'a.ts'), '3');
  await run(edit('two'));
  expect((await run(event('B', 'after'))).text).toContain('a.ts');
});

it('rechecks authorization, identity and private storage before publishing', async () => {
  const input = edit('one');
  const extension = vi.fn(() => []);
  await run(
    { ...input, identity: { ...input.identity, childId: 'other' } },
    1024,
    [extension],
  );
  await run(
    { ...input, identity: { provider: 'claude', sessionId: '', childId: '' } },
    1024,
    [extension],
  );
  vi.stubEnv('LAT_MEMORY', '0');
  await run(input, 1024, [extension]);
  vi.stubEnv('LAT_MEMORY', '1');
  expect((await run(event('B', 'read'))).text).toBe('');
  rmSync(input.scope.dir, { recursive: true, force: true });
  writeFileSync(input.scope.dir, 'broken');
  expect((await run(input, 1024, [extension])).text).toBe('');
  expect(extension).not.toHaveBeenCalled();
});

it('bounds stalled extensions with one deadline and skips recursion', async () => {
  vi.useFakeTimers();
  const input = event('B', 'read');
  const nested = vi.fn(() => []);
  const recurse: Extension = async () => {
    await run(input, 1024, [nested]);
    return [];
  };
  const stall = vi.fn<Extension>(() => new Promise(() => {}));
  const start = Date.now();
  const result = run(input, 1024, [recurse, stall, nested]);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await result).text).toBe('');
  expect(stall).toHaveBeenCalledWith(
    expect.objectContaining({ deadline: start + 1000 }),
  );
  expect(nested).not.toHaveBeenCalled();
});

it('delivers an earlier failure by the same agent once for each distinct trigger', async () => {
  const { lookupFailure } = await import('../src/fork/memory/failure.js');
  const failure = (id: string) =>
    run(
      event('A', id, 'TS1234', {
        kind: 'exit',
        exitCode: 1,
        errorKey: 'TS1234',
      }),
      1024,
      [lookupFailure],
    );
  expect((await failure('one')).text).toBe('');
  const second = await failure('two');
  expect(second.text.match(/TS1234/g)).toHaveLength(1);
  second.ack();
  expect((await failure('two')).text).toBe('');
});

it('delivers a pending edit before a stalled read lookup can exhaust the hook deadline', async () => {
  vi.useFakeTimers();
  await run(edit('write'));
  const read = { cwd: root, filePath: join(root, 'a.ts') };
  const pending = runPipeline({
    event: { ...event('B', 'read'), read },
    deadline: Date.now() + 400,
    bytes: 1024,
    extensions: [() => new Promise(() => {})],
  }).then((result) => {
    result.ack();
    return result.text;
  });
  await vi.advanceTimersByTimeAsync(400);
  expect(await pending).toContain('a.ts');
  expect((await run(event('B', 'again'))).text).toBe('');
  expect((await run(event('C', 'read'))).text).toContain('a.ts');
});
