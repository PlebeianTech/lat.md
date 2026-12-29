import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveScope, type MemoryScope } from '../src/fork/memory/scope.js';
import { singleflight } from '../src/fork/memory/singleflight.js';

let scope: MemoryScope, home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lease-'));
  vi.stubEnv('HOME', home);
  const root = join(home, 'root');
  mkdirSync(root);
  scope = resolveScope(root, { provider: 'claude', sessionId: 's' })!;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function child(index: number, crash = false) {
  return promisify(execFile)(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    `
 import {appendFileSync,readdirSync,writeFileSync} from 'node:fs';
 import {setTimeout as sleep} from 'node:timers/promises';
 import {singleflight} from './src/fork/memory/singleflight.ts';
 const home=process.env.HOME;
 writeFileSync(home+'/ready-'+${index},'');
 const deadline=Date.now()+15000;
 while(${!crash}&&readdirSync(home).filter(f=>f.startsWith('ready-')).length<5&&Date.now()<deadline)await sleep(5);
 const result=await singleflight(${JSON.stringify(scope)},'cold',{
 deadline,leaseMs:${crash ? 50 : 5000},
 probe(db){db.exec('CREATE TABLE IF NOT EXISTS cached(v TEXT)');return db.prepare('SELECT v FROM cached').get()?.v??null},
 async compute(){
   appendFileSync(home+'/calls','X');
   if(${crash})process.kill(process.pid,'SIGKILL');
   await sleep(70);
   return 'computed';
 },
 publish(db,value){db.prepare('INSERT INTO cached VALUES(?)').run(value)}
 });
 console.log(result);
 `,
  ]);
}

it('counts a single computation after five independent processes cross a barrier', async () => {
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) => child(i)),
  );
  expect(results.map((r) => r.stdout.trim())).toEqual(
    Array(5).fill('computed'),
  );
  expect(readFileSync(join(home, 'calls'), 'utf8')).toBe('X');
}, 30000);

const options = () => ({
  deadline: Date.now() + 3000,
  probe: () => null,
  compute: () => 42,
  publish: vi.fn(() => true),
});

it('recovers the expired lease of a killed owner', async () => {
  await expect(child(0, true)).rejects.toMatchObject({ signal: 'SIGKILL' });
  expect(readFileSync(join(home, 'calls'), 'utf8')).toBe('X');
  expect(await singleflight(scope, 'cold', options())).toBe(42);
}, 15000);

it('bounds waiters, permits other keys, rejects a late owner and retries failures', async () => {
  let release!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const slow = {
    ...options(),
    leaseMs: 1000,
    compute: async () => {
      await wait;
      return 1;
    },
  };
  const owner = singleflight(scope, 'busy', slow);
  expect(await singleflight(scope, 'other', options())).toBe(42);
  expect(
    await singleflight(scope, 'busy', {
      ...options(),
      deadline: Date.now() + 10,
    }),
  ).toBeNull();
  const time = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(time + 1100);
  expect(await singleflight(scope, 'busy', options())).toBe(42);
  release();
  expect(await owner).toBeNull();
  expect(slow.publish).not.toHaveBeenCalled();
  now.mockRestore();
  expect(
    await singleflight(scope, 'fail', {
      ...options(),
      compute() {
        throw new Error('callback');
      },
    }),
  ).toBeNull();
  expect(await singleflight(scope, 'fail', options())).toBe(42);
  expect(
    await singleflight(scope, 'reject', { ...options(), publish: () => false }),
  ).toBeNull();
});
it('checks after acquiring before starting expensive work', async () => {
  const probe = vi.fn().mockReturnValueOnce(null).mockReturnValue(7);
  const compute = vi.fn(() => 42);
  expect(
    await singleflight(scope, 'probe', { ...options(), probe, compute }),
  ).toBe(7);
  expect(compute).not.toHaveBeenCalled();
});

it('can keep probing a live lease while another connection holds the writer lock', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  let finish!: () => void;
  const pending = new Promise<null>((resolve) => {
    finish = () => resolve(null);
  });
  const owner = singleflight(scope, 'active', {
    ...options(),
    compute: () => pending,
  });
  const writer = new DatabaseSync(join(scope.dir, 'working.db'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const probe = vi.fn().mockReturnValueOnce(null).mockReturnValue(7);
    expect(await singleflight(scope, 'active', { ...options(), probe })).toBe(
      7,
    );
  } finally {
    writer.close();
    finish();
    await owner;
  }
});
