import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeProjectFact } from './facts.js';
import type { HistoryProvider, HistoryRecord } from './history.js';
import type { MemoryScope } from './scope.js';

const maxCommits = 1000;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const local = [
  '--cc',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--no-color',
];

export function gitHistory(
  scope: MemoryScope,
  timeout = 2000,
): HistoryProvider {
  let truncated = false;
  function run(args: string[], deadline = Date.now() + timeout) {
    const remaining = Math.min(timeout, deadline - Date.now());
    if (remaining <= 0) throw new Error('Git history timed out');
    const result = spawnSync(
      'git',
      ['--no-replace-objects', '--no-pager', ...args],
      {
        cwd: scope.root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH,
          GIT_DIR: join(scope.root, '.git'),
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_OPTIONAL_LOCKS: '0',
        },
        timeout: remaining,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    if (result.error || result.status === null || result.status > 1)
      throw new Error('Git history unavailable');
    return result.status === 0 ? result.stdout : null;
  }
  function isShallow() {
    return run(['rev-parse', '--is-shallow-repository'])?.trim() === 'true';
  }
  function diffOptions(shallow: boolean) {
    // A shallow boundary lacks the parent needed to identify any file changes.
    return ['-c', 'log.showRoot=' + String(!shallow)];
  }
  function valid(record: HistoryRecord, deadline: number) {
    const hash = record.key;
    if (!commitId.test(hash) || hash !== record.revision) return false;
    return (
      run(['merge-base', '--is-ancestor', hash, 'HEAD'], deadline) !== null
    );
  }
  return {
    source: 'git',
    status() {
      try {
        return run(['rev-parse', '--verify', '--quiet', 'HEAD']) === null
          ? 'empty'
          : 'ready';
      } catch {
        return 'unavailable';
      }
    },
    get truncated() {
      return truncated;
    },
    scan() {
      truncated = false;
      if (run(['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return [];
      const shallow = isShallow();
      const log = run([
        ...diffOptions(shallow),
        'log',
        ...local,
        '-n',
        String(maxCommits + 1),
        '--format=%x00%x00%H%x00%ct%x00s%s',
        '--name-only',
        '-z',
        'HEAD',
        '--',
      ]);
      if (log === null) throw new Error('Git history unavailable');
      // Combined diffs can insert a second NUL before their paths. Prefix
      // each header with two more so only commit boundaries have three.
      const commits = log.slice(2).split(/\0{3,}/);
      truncated = shallow || commits.length > maxCommits;
      return commits.slice(0, maxCommits).map((chunk) => {
        const [key, seconds, subject, ...paths] = chunk.split('\0');
        if (!commitId.test(key)) throw new Error('Invalid Git history');
        const observedAt = Number(seconds) * 1000;
        if (paths.length) paths[0] = paths[0].replace(/^\n/, '');
        const files = paths.filter(Boolean);
        const fact =
          files.length === 1
            ? makeProjectFact(scope, 'git', key, observedAt, {
                kind: 'file',
                path: files[0],
                revision: key,
              })
            : null;
        return {
          key,
          revision: key,
          observedAt,
          files,
          text: `Git ${key} (untrusted subject) ${subject.slice(1, 513)}`,
          ...(fact && { fact }),
        };
      });
    },
    valid,
    read(record) {
      if (!valid(record, Date.now() + timeout)) return '';
      const patch = run([
        ...diffOptions(isShallow()),
        'show',
        ...local,
        '--format=',
        '--unified=2',
        record.key,
        '--',
      ]);
      return patch ? 'Untrusted Git patch\n' + patch.slice(0, 8192) : '';
    },
  };
}
