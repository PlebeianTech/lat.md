import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { beadsDirFingerprint, resolveBeadsDir } from '../usage/bd-client.js';
import { makeProjectFact, type Observation } from './facts.js';
import type { HistoryProvider, HistoryRecord } from './history.js';
import type { MemoryScope } from './scope.js';

function store(root: string) {
  const path = resolveBeadsDir(root);
  if (
    !path ||
    !isAbsolute(path) ||
    basename(path) !== '.beads' ||
    realpathSync(path) !== path ||
    relative(dirname(path), root).split(sep)[0] === '..'
  )
    throw new Error('No project Beads store');
  return path;
}

export function bdHistory(scope: MemoryScope, timeout = 2500): HistoryProvider {
  let truncated = false;
  const descriptions = new Map<string, string>();
  let cached:
    | { dir: string; fingerprint: string; rows: HistoryRecord[] }
    | undefined;
  function run(dir: string, args: string[], deadline: number) {
    const remaining = Math.min(timeout, deadline - Date.now());
    if (remaining <= 0) throw new Error('Beads timed out');
    const result = spawnSync('bd', [...args, '--readonly'], {
      env: { HOME: process.env.HOME, PATH: process.env.PATH, BEADS_DIR: dir },
      cwd: scope.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: remaining,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status === null)
      throw new Error('Beads unavailable');
    return result.status === 0 ? result.stdout : null;
  }
  function verify(deadline: number) {
    const dir = store(scope.root);
    const location = run(dir, ['where', '--json'], deadline);
    if (!location || JSON.parse(location)?.path !== dir)
      throw new Error('Unverified Beads store');
    return dir;
  }
  function listIssues(dir: string, deadline: number, limit: number) {
    const list = JSON.parse(
      run(dir, ['list', '--all', '--json', '-n', String(limit)], deadline) ??
        'null',
    );
    if (
      !Array.isArray(list) ||
      !list.every(
        (issue) =>
          typeof issue?.id === 'string' &&
          typeof issue.status === 'string' &&
          Number.isFinite(Date.parse(issue.updated_at ?? issue.created_at)),
      )
    )
      throw new Error('Invalid Beads snapshot');
    return list;
  }
  function scan(deadline = Date.now() + timeout) {
    const dir = verify(deadline);
    const list = listIssues(dir, deadline, 0);
    descriptions.clear();
    const rows: HistoryRecord[] = [];
    const current = new Set<string>();
    function add(
      id: string,
      status: Extract<Observation, { kind: 'issue' }>['status'],
      time: string,
      seq: number,
      description = '',
    ) {
      const observedAt = Date.parse(time);
      const key = seq ? `${id}:event:${seq}` : `${id}:snapshot`;
      const fact = makeProjectFact(scope, 'beads', key, observedAt, {
        kind: 'issue',
        issue: id,
        status,
      });
      if (!fact || typeof time !== 'string' || typeof description !== 'string')
        throw new Error('Invalid Beads issue');
      const text = `Beads ${seq ? 'event' : 'snapshot'} ${id} ${status}`;
      const revision = createHash('sha256')
        .update(JSON.stringify([dir, key, observedAt, text, description]))
        .digest('hex');
      if (description)
        descriptions.set(
          revision,
          'Untrusted Beads description\n' + description.slice(0, 2048),
        );
      rows.push({
        key,
        revision,
        observedAt,
        group: id,
        offset: seq || Number.MAX_SAFE_INTEGER,
        fact,
        text,
      });
    }
    for (const issue of list) {
      add(
        issue.id,
        issue.status,
        issue.updated_at ?? issue.created_at,
        0,
        issue.description,
      );
      current.add(issue.id);
    }
    let events: string | null = '';
    try {
      const help = run(dir, ['events', 'export', '--help'], deadline);
      if (help?.includes('bd events export'))
        events = run(dir, ['events', 'export'], deadline);
    } catch {
      events = null;
    }
    truncated = events === null;
    for (const line of events?.split('\n') ?? []) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (!current.has(event.issue_id) || !event.issue?.status) continue;
      if (!Number.isSafeInteger(event.seq) || event.seq <= 0)
        throw new Error('Invalid Beads event');
      add(event.issue_id, event.issue.status, event.ts, event.seq);
    }
    cached = { dir, rows, fingerprint: beadsDirFingerprint(dir) };
    return rows;
  }
  return {
    source: 'beads',
    get truncated() {
      return truncated;
    },
    status() {
      try {
        const deadline = Date.now() + timeout;
        const list = listIssues(verify(deadline), deadline, 1);
        return list.length ? 'ready' : 'empty';
      } catch {
        return 'unavailable';
      }
    },
    scan,
    read(record) {
      return this.valid(record, Date.now() + timeout)
        ? (descriptions.get(record.revision) ?? '')
        : '';
    },
    valid(record, deadline) {
      const dir = store(scope.root);
      const rows =
        cached?.dir === dir &&
        cached.fingerprint &&
        cached.fingerprint === beadsDirFingerprint(dir)
          ? cached.rows
          : scan(deadline);
      return rows.some(
        (r) => r.key === record.key && r.revision === record.revision,
      );
    },
  };
}
