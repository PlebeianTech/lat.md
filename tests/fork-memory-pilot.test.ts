import { expect, it } from 'vitest';
import { assess } from '../scripts/fork-memory-pilot.js';

const burst = {
  readers: 1,
  interrupted: 0,
  expectedInterrupted: 0,
  expectedBuilds: 1,
  builds: 1,
  expectedId: 'current',
  expectedSection: 'Rules',
  results: [
    {
      recipient: 0,
      ids: ['current'],
      unrelated: [],
      foreign: [],
      repeat: [],
      section: 'Rules',
      bytes: 80,
      ms: 3,
    },
  ],
};

it('rejects duplicate cold work even if every recipient got the right evidence', () => {
  expect(assess(burst).ok).toBe(true);
  expect(assess({ ...burst, builds: 2 }).ok).toBe(false);
});

it('rejects unauthorized deliveries and stale or missing results per recipient', () => {
  for (const failure of [
    { foreign: ['current'] },
    { unrelated: ['current'] },
    { repeat: ['current'] },
    { ids: ['stale'] },
    { section: 'Old' },
    { ids: [] },
  ]) {
    expect(
      assess({ ...burst, results: [{ ...burst.results[0], ...failure }] }).ok,
    ).toBe(false);
  }
  expect(
    assess({
      ...burst,
      readers: 2,
      results: [...burst.results, ...burst.results],
    }).ok,
  ).toBe(false);
});

it('reports nearest-rank latencies, injected bytes and every interrupted build', () => {
  const results = [4, 1, 3, 2, 5].map((ms, recipient) => ({
    ...burst.results[0],
    ms,
    recipient,
  }));
  const edit = {
    ...burst,
    results,
    readers: 5,
    interrupted: 1,
    expectedInterrupted: 1,
  };
  expect(assess(edit)).toEqual({ ok: true, bytes: 400, p50: 3, p95: 5 });
  expect(assess({ ...edit, interrupted: 0 }).ok).toBe(false);
});
