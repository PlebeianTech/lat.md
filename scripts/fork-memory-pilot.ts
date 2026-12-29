import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Result {
  recipient: number;
  section: string;
  ids: string[];
  unrelated: string[];
  foreign: string[];
  repeat: string[];
  bytes: number;
  ms: number;
}

interface Burst {
  readers: number;
  expectedBuilds: number;
  interrupted: number;
  expectedInterrupted: number;
  builds: number;
  expectedId: string;
  expectedSection: string;
  results: Result[];
}

const budget = 1024;

export function assess(burst: Burst) {
  const { readers, expectedBuilds, builds, expectedId, results } = burst;
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
  const ok =
    builds === expectedBuilds &&
    burst.interrupted === burst.expectedInterrupted &&
    results.length === readers &&
    results.every(
      (r, i) =>
        r.recipient === i &&
        r.section === burst.expectedSection &&
        r.ids.length === 1 &&
        r.ids[0] === expectedId &&
        !r.unrelated.length &&
        !r.foreign.length &&
        !r.repeat.length &&
        r.bytes > 0 &&
        r.bytes <= budget,
    );
  return {
    ok,
    p50: percentile(0.5),
    p95: percentile(0.95),
    bytes: results.reduce((n, r) => n + r.bytes, 0),
  };
}

const script = fileURLToPath(import.meta.url);
const target = 'a.ts#foo';
const deadline = () => Date.now() + 15000;

async function worker(root: string, recipient: number) {
  const { resolveScope } = await import('../src/fork/memory/scope.js');
  const { lookupReview } = await import('../src/fork/memory/review.js');
  const { runPipeline } = await import('../src/fork/memory/pipeline.js');

  process.on('message', async (phase: string) => {
    const sessionId = phase + '-' + recipient;
    const begin = performance.now();
    const until = deadline();
    const scope = resolveScope(root, { provider: 'claude', sessionId })!;
    let builds = 0;
    const review = await lookupReview(scope, target, until, async () => {
      builds++;
      if (phase === 'kill') {
        process.send!('inside');
        await once(process, 'message');
      }
    });
    if (phase === 'kill') throw new Error('Owner never held a lease');
    async function deliver(
      sessionId: string,
      provider: 'claude' | 'codex',
      subject: string,
      eventId: string,
    ) {
      const identity = { provider, sessionId };
      const reader = resolveScope(root, identity)!;
      const result = await runPipeline({
        event: { identity, scope: reader, subjects: [subject], eventId },
        bytes: budget,
        deadline: until,
      });
      result.ack();
      return result;
    }
    const { text, ids } = await deliver(sessionId, 'claude', target, 'first');
    const ms = performance.now() - begin;
    const result: Result = {
      recipient,
      ids,
      ms,
      bytes: Buffer.byteLength(text),
      section: review?.direct.map((row) => row.section.id).join(',') ?? '',
      repeat: (await deliver(sessionId, 'claude', target, 'repeat')).ids,
      unrelated: (
        await deliver('other-' + sessionId, 'claude', 'other.ts', 'other')
      ).ids,
      foreign: (await deliver(sessionId, 'codex', target, 'foreign')).ids,
    };
    process.send!({ result, builds });
  });
  process.send!('ready');
}

function receive<T = string>(child: ChildProcess): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 60000);
    function clear() {
      clearTimeout(timer);
      child.off('exit', fail);
      child.off('message', success);
    }
    function fail() {
      clear();
      reject(new Error('Pilot child exited or timed out'));
    }
    function success(value: T) {
      clear();
      resolve(value);
    }
    child.once('exit', fail);
    child.once('message', success);
  });
}

async function run(readers: number) {
  const home = mkdtempSync(join(tmpdir(), 'gliary-pilot-'));
  const root = join(home, 'repo');
  const children: ChildProcess[] = [];
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  process.env.LAT_MEMORY = '1';
  try {
    mkdirSync(join(root, 'lat.md'), { recursive: true });
    const rules = (heading: string) =>
      writeFileSync(
        join(root, 'lat.md/rule.md'),
        '# ' + heading + '\n\nSee [[./' + target + ']].\n',
      );
    rules('Rules');
    writeFileSync(join(root, 'other.ts'), 'export const other = true;');
    const { resolveScope } = await import('../src/fork/memory/scope.js');
    const { withDb } = await import('../src/fork/memory/db.js');
    const { makeFact, fileRevision } =
      await import('../src/fork/memory/facts.js');
    const { appendFact } = await import('../src/fork/memory/journal.js');
    const { lookupReview } = await import('../src/fork/memory/review.js');
    const sender = resolveScope(root, {
      provider: 'claude',
      sessionId: 'sender',
    })!;
    function seed(id: string) {
      writeFileSync(
        join(root, 'a.ts'),
        'export function foo() {return "' + id + '";}',
      );
      const fact = makeFact(sender, id, Date.now(), {
        kind: 'symbol',
        path: 'a.ts',
        symbol: 'foo',
        revision: fileRevision(sender, 'a.ts')!,
      })!;
      const entry = withDb(sender, deadline(), (db) =>
        appendFact(db, sender, fact),
      );
      if (!entry) throw new Error('No observation');
      return entry.id;
    }
    seed('stale');
    const expectedId = seed('current');
    async function launch(i: number) {
      const child = fork(script, [root, String(i)], {
        execArgv: ['--import', 'tsx'],
      });
      children.push(child);
      if ((await receive(child)) !== 'ready') throw new Error('Startup failed');
      return child;
    }
    const pool = await Promise.all(
      Array.from({ length: readers }, (_, i) => launch(i)),
    );
    for (const phase of ['cold', 'warm', 'edit', 'recovery']) {
      let interrupted = 0;
      if (phase === 'edit') {
        rules('Obsolete');
        const stale = await lookupReview(sender, target, deadline(), () => {
          interrupted++;
          rules('Edited');
        });
        if (stale)
          throw new Error('Published a review despite a concurrent edit');
      }
      if (phase === 'recovery') {
        rules('Recovered');
        const owner = await launch(-1);
        const signal = receive(owner);
        owner.send('kill');
        if ((await signal) !== 'inside') throw new Error('No lease owner');
        const exit = once(owner, 'exit');
        owner.kill('SIGKILL');
        if ((await exit)[1] !== 'SIGKILL') throw new Error('Kill failed');
        interrupted++;
      }
      const replies = await Promise.all(
        pool.map((child) => {
          const response = receive<{ result: Result; builds: number }>(child);
          child.send(phase);
          return response;
        }),
      );
      const burst = {
        readers,
        expectedId,
        interrupted,
        expectedInterrupted: Number(phase === 'edit' || phase === 'recovery'),
        expectedBuilds: phase === 'warm' ? 0 : 1,
        builds: replies.reduce((n, r) => n + r.builds, 0),
        results: replies.map((r) => r.result),
        expectedSection:
          'lat.md/rule#' +
          (phase === 'edit'
            ? 'Edited'
            : phase === 'recovery'
              ? 'Recovered'
              : 'Rules'),
      };
      const summary = assess(burst);
      if (!summary.ok) process.exitCode = 1;
      console.log(JSON.stringify({ phase, ...summary, ...burst }));
    }
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }),
    );
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === script) {
  if (process.send) await worker(process.argv[2], Number(process.argv[3]));
  else for (const readers of [1, 5, 10, 20]) await run(readers);
}
