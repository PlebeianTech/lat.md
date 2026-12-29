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
import { bdHistory } from '../src/fork/memory/bd-history.js';
import { searchHistory } from '../src/fork/memory/catalog.js';
import { resolveScope } from '../src/fork/memory/scope.js';

let home: string, root: string, dir: string;
const ts = '2026-01-01T01:00:00Z';
const issue = {
  id: 'lat-abc',
  status: 'open',
  updated_at: ts,
  description: 'untrusted prose',
};
function fake(list = JSON.stringify([issue]), where = dir, history = 'exit 1') {
  writeFileSync(
    join(home, 'bd'),
    `#!/bin/sh
if read line; then exit 2; fi
case "$*" in *--readonly*) ;; *) exit 1;; esac
case "$*" in
  where*) echo '{"path":"${where}"}';;
  list*) echo '${list}';;
  events*) ${history};;
  *) exit 2;;
esac\n`,
    { mode: 0o755 },
  );
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-history-')));
  root = join(home, 'project');
  mkdirSync(root);
  dir = join(home, '.beads');
  mkdirSync(dir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', home + ':' + process.env.PATH);
  vi.stubEnv('BEADS_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
it('rejects mis-scoped stores, failed binaries and malformed schemas', () => {
  fake('[]', home);
  const provider = bdHistory(resolveScope(root)!);
  expect(provider.status()).toBe('unavailable');
  expect(() => provider.scan()).toThrow();
  for (const list of ['{bad', '{}', '[{"id":"x"}]']) {
    fake(list);
    expect(provider.status()).toBe('unavailable');
    expect(() => provider.scan()).toThrow();
  }
  writeFileSync(join(home, 'bd'), '#!/bin/sh\nexit 1');
  expect(provider.status()).toBe('unavailable');
  writeFileSync(join(home, 'bd'), '#!/bin/sh\nexec sleep 3');
  expect(bdHistory(resolveScope(root)!, 40).status()).toBe('unavailable');
});
it('honors explicit parent binding only and invalidates changes and deletions', () => {
  fake();
  const provider = bdHistory(resolveScope(root)!);
  const [first] = provider.scan();
  expect(first.text).toContain('snapshot');
  expect(first.text).not.toContain(issue.description);
  expect(provider.read!(first)).toContain(issue.description);
  expect(JSON.stringify(first.fact)).not.toContain('untrusted');
  expect(first.fact).toMatchObject({
    provider: 'beads',
    issue: issue.id,
    status: 'open',
  });
  fake(JSON.stringify([{ ...issue, status: 'closed' }]));
  expect(provider.valid(first, Date.now() + 1000)).toBe(false);
  expect(provider.scan()[0].fact).toMatchObject({ status: 'closed' });
  fake('[]');
  expect(provider.scan()).toEqual([]);
  vi.stubEnv('BEADS_DIR', undefined);
  expect(provider.status()).toBe('unavailable');
});
it('separates retained events from current snapshots', () => {
  const event = {
    seq: 3,
    ts,
    op: 'close',
    issue_id: issue.id,
    issue: { status: 'closed' },
  };
  fake(
    undefined,
    dir,
    `case "$*" in *--help*) echo 'bd events export';; *) echo '${JSON.stringify(event)}';; esac`,
  );
  const rows = bdHistory(resolveScope(root)!).scan();
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.text?.includes('event'))?.fact).toMatchObject({
    status: 'closed',
  });
});

it('keeps snapshots and reports partial coverage when supported event export fails', () => {
  fake(
    undefined,
    dir,
    `case "$*" in *--help*) echo 'bd events export';; *) exit 1;; esac`,
  );
  const scope = resolveScope(root)!;
  expect(searchHistory(scope, { source: 'beads' })).toMatchObject({
    hits: [{ text: expect.stringContaining('snapshot') }],
    partial: true,
    sources: [{ source: 'beads', state: 'partial' }],
  });
  fake();
  expect(searchHistory(scope, { source: 'beads' }).partial).toBe(false);
});

it('discards output from a timed-out export while retaining verified snapshots', () => {
  const event = { seq: 1, ts, issue_id: issue.id, issue: { status: 'closed' } };
  fake(
    undefined,
    dir,
    `case "$*" in *--help*) echo 'bd events export';; *) echo '${JSON.stringify(event)}'; exec sleep 3;; esac`,
  );
  const provider = bdHistory(resolveScope(root)!, 1000);
  expect(provider.scan()).toMatchObject([{ key: 'lat-abc:snapshot' }]);
  expect(provider.truncated).toBe(true);
});

it('rejects malformed output from a successful export', () => {
  fake(
    undefined,
    dir,
    `case "$*" in *--help*) echo 'bd events export';; *) echo '{bad';; esac`,
  );
  expect(() => bdHistory(resolveScope(root)!).scan()).toThrow(SyntaxError);
});
