import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import {
  makeFact,
  makeProjectFact,
  validateFact,
  fileRevision,
  factId,
  factSubjects,
  type Observation,
} from '../src/fork/memory/facts.js';

let scope: MemoryScope, home: string, revision: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'facts-'));
  vi.stubEnv('HOME', home);
  const root = join(home, 'project');
  mkdirSync(join(root, 'lat.md'), { recursive: true });
  writeFileSync(join(root, 'a.ts'), 'function run() {}');
  writeFileSync(join(root, 'lat.md', 'guide.md'), '# Guide\n## Setup steps');
  scope = resolveScope(root, { provider: 'codex', sessionId: 's1' })!;
  revision = fileRevision(scope, 'a.ts')!;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
const record = (observation: Observation) =>
  makeFact(scope, 'evt', 100, observation);

it('rejects narrative, hidden fields and invented results on input and replay', () => {
  const exit = { kind: 'exit', exitCode: 1 } as const;
  const fact = record(exit)!;
  expect(fact).toMatchObject({
    version: 1,
    observedAt: 100,
    recipient: scope.recipient,
  });
  for (const fields of [
    { summary: 'A fixed B' },
    { stdout: 'PASS' },
    { command: 'echo ok' },
    { message: 'help' },
    { kind: 'assistant' },
    { scope: 'other' },
    { errorKey: 'fixed by a' },
    { eventId: 'not a result' },
  ]) {
    expect(record({ ...exit, ...fields } as Observation)).toBeNull();
    expect(validateFact(scope, { ...fact, ...fields })).toBeNull();
  }
  expect(
    record({
      kind: 'test',
      path: 'a.ts',
      revision,
      stdout: 'PASS',
    } as unknown as Observation),
  ).toBeNull();
  expect(record({ kind: 'exit', exitCode: null })).toMatchObject({
    exitCode: null,
  });
  expect(
    record({ kind: 'test', path: 'a.ts', revision, outcome: 'unknown' }),
  ).toMatchObject({ outcome: 'unknown' });
});
it('validates project files, symbols, actual sections and machine identifiers', () => {
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  const symbol = record({
    kind: 'symbol',
    path: 'a.ts',
    revision,
    symbol: 'run',
  })!;
  expect(factSubjects(symbol)).toEqual(['a.ts', 'a.ts#run']);
  expect(
    record({
      kind: 'section',
      section: 'lat.md/guide#Guide#Setup steps',
      revision,
    }),
  ).toBeTruthy();
  expect(
    record({ kind: 'exit', exitCode: 2, errorKey: 'TS1234' }),
  ).toBeTruthy();
  expect(
    makeProjectFact(scope, 'beads', 'event', 100, {
      kind: 'issue',
      issue: 'lat-3pi.2',
      status: 'open',
    }),
  ).toBeTruthy();
  expect(
    makeProjectFact(scope, 'git', 'event', 100, { kind: 'exit', exitCode: 0 }),
  ).toBeNull();
  for (const observation of [
    { kind: 'issue', issue: 'some message', status: 'open' },
    { kind: 'exit', exitCode: 999 },
    { kind: 'exit', exitCode: 1, path: 'a.ts' },
    { kind: 'file', path: 'a.ts', revision: 'invalid' },
    { kind: 'file', path: 'gone.ts', revision },
    { kind: 'symbol', path: 'a.ts', revision, symbol: 'absent' },
    { kind: 'section', section: 'lat.md/guide#made up', revision },
  ] as Observation[])
    expect(record(observation)).toBeNull();
});
it('identifies repeated executions independently and suppresses a replay', () => {
  const exit = { kind: 'exit', exitCode: 1 } as const;
  const fact = record(exit)!;
  expect(factId(makeFact(scope, 'evt', 101, exit)!)).toBe(factId(fact));
  expect(factId(makeFact(scope, 'repeat', 101, exit)!)).not.toBe(factId(fact));
  expect(
    validateFact(
      resolveScope(scope.root, { provider: 'codex', sessionId: 's2' })!,
      fact,
    ),
  ).toEqual(fact);
  expect(
    validateFact(
      resolveScope(scope.root, { provider: 'claude', sessionId: 's2' })!,
      fact,
    ),
  ).toBeNull();
  expect(makeFact({ ...scope, recipient: null }, 'e', 100, exit)).toBeNull();
});

it('excludes bare mentions, nested names and headings inside examples', () => {
  writeFileSync(
    join(scope.root, 'a.ts'),
    '// function hidden() {}\nclass A {}\nfunction run() {}',
  );
  for (const symbol of ['hidden', 'A#run'])
    expect
      .soft(record({ kind: 'symbol', path: 'a.ts', symbol, revision }))
      .toBeNull();
  writeFileSync(
    join(scope.root, 'lat.md', 'guide.md'),
    '# Guide\n~~~md\n## Example\n~~~',
  );
  expect(
    record({
      kind: 'section',
      section: 'lat.md/guide#Guide#Example',
      revision,
    }),
  ).toBeNull();
});
