import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRegularFile } from '../usage/enabled.js';
import { sessionEventId } from '../usage/schema.js';
import { isInside } from '../usage/sources/shell-parse.js';
import { belongsToProject } from '../usage/sources/worktrees.js';
import type { HistoryGrant, PrivateSource } from './consent.js';
import { makeFact, type Observation } from './facts.js';
import type { HistoryProvider, HistoryRecord } from './history.js';
import { projectPath, resolveScope, type MemoryScope } from './scope.js';

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
type Line = Record<string, any>;
type Emit = (
  sessionId: string,
  childId: string | undefined,
  id: string,
  observation: Observation,
) => void;
type Parser = (row: Line, emit: Emit) => void | false;

export function localDirectory(
  scope: MemoryScope,
  value: unknown,
): string | null {
  if (typeof value !== 'string') return null;
  try {
    const path = value.startsWith('file://') ? fileURLToPath(value) : value;
    if (!isAbsolute(path)) return null;
    const cwd = realpathSync(path);
    return belongsToProject([scope.root], cwd, new Map()) ? cwd : null;
  } catch {
    return null;
  }
}

export interface CommandSubject {
  path?: string;
  test?: boolean;
}
export function commandSubject(command: unknown): CommandSubject {
  if (Array.isArray(command)) {
    if (command.length !== 3 || !['-lc', '-c'].includes(command[1])) return {};
    command = command[2];
  }
  if (typeof command !== 'string') return {};
  const match =
    /^(node(?: --test)?|python3?|pytest|vitest(?: run)?) ([\w./-]+)$/.exec(
      command,
    );
  if (!match || match[2].startsWith('-')) return {};
  return {
    path: match[2],
    test: /^(node --test|pytest|vitest)/.test(match[1]),
  };
}

// The revision identifies the historical observation, not today's working file.
export function fileEvidence(
  scope: MemoryScope,
  cwd: string,
  path: unknown,
  id: string,
): Extract<Observation, { kind: 'file' }> | null {
  if (typeof path !== 'string' || typeof id !== 'string') return null;
  const file = projectPath(scope, resolve(cwd, path));
  return file
    ? { kind: 'file', path: file, revision: digest([id, file]) }
    : null;
}

export function commandEvidence(
  scope: MemoryScope,
  cwd: string,
  subject: CommandSubject,
  id: string,
  code: unknown,
  output: unknown,
): Observation {
  const exitCode =
    typeof code === 'number' && Number.isInteger(code) ? code : null;
  const errorKey =
    exitCode && typeof output === 'string'
      ? /\b(TS\d{3,6}|E\d{3,5}|ENOENT|EACCES|ECONNREFUSED|EADDRINUSE|ERR_MODULE_NOT_FOUND)\b/.exec(
          output.slice(0, 4096),
        )?.[1]
      : undefined;
  const file = fileEvidence(scope, cwd, subject.path, id);
  if (file && subject.test && !errorKey) {
    return {
      ...file,
      kind: 'test',
      outcome: exitCode === null ? 'unknown' : exitCode ? 'fail' : 'pass',
    };
  }
  return { ...file, kind: 'exit', exitCode, ...(errorKey && { errorKey }) };
}

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.uid !== BigInt(process.getuid!()) ||
    stat.nlink !== 1n ||
    realpathSync(path) !== path
  )
    throw new Error('Unsafe transcript');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':');
}

// Usage discovery also includes sibling worktrees and is asynchronous. Restrict
// the same source layouts to the authorized root and retain only typed results.
export function transcriptHistory(
  scope: MemoryScope,
  grant: HistoryGrant | null,
  source: PrivateSource,
  dir: string,
  pattern: RegExp,
  parser: () => Parser,
): HistoryProvider {
  const allowed = () =>
    grant?.provider === source &&
    grant.projectKey === scope.projectKey &&
    scope.provider === source &&
    grant.valid();
  function check() {
    if (!allowed()) throw new Error('History disabled');
    if (
      !isAbsolute(dir) ||
      isInside(scope.root, dir) ||
      realpathSync(dir) !== dir
    )
      throw new Error('Unsafe transcript directory');
  }
  const cache = new Map<string, { stamp: string; rows: HistoryRecord[] }>();
  function scan() {
    check();
    const rows: HistoryRecord[] = [];
    const seen = new Set<string>();
    let remaining = 128 * 1024 * 1024;
    function visit(folder: string, depth: number) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory() && depth < 3) {
          visit(path, depth + 1);
          continue;
        }
        const name = relative(dir, path);
        if (!entry.isFile() || !pattern.test(name)) continue;
        seen.add(name);
        if (seen.size > 4096) throw new Error('Transcript count exceeded');
        const version = stamp(path);
        const previous = cache.get(name);
        if (previous?.stamp === version) {
          rows.push(...previous.rows);
          continue;
        }
        check();
        const fd = openRegularFile(path);
        const records: HistoryRecord[] = [];
        try {
          const size = fstatSync(fd).size;
          const parse = parser();
          let offset = 0;
          let chunk = Buffer.alloc(0);
          lines: for (let position = 0; position < size; ) {
            const bytes = Math.min(65536, size - position);
            if ((remaining -= bytes) < 0 || chunk.length > 8 * 1024 * 1024)
              throw new Error('Transcript size exceeded');
            const next = Buffer.alloc(bytes);
            if (readSync(fd, next, 0, bytes, position) !== bytes)
              throw new Error('Transcript changed');
            position += bytes;
            chunk = Buffer.concat([chunk, next]);
            for (
              let end = chunk.indexOf(10);
              end >= 0;
              end = chunk.indexOf(10)
            ) {
              const line = chunk.subarray(0, end).toString();
              chunk = chunk.subarray(end + 1);
              const start = offset;
              offset += end + 1;
              if (!line.trim()) continue;
              const row = JSON.parse(line);
              const observedAt = Date.parse(row.timestamp);
              const result = parse(
                row,
                (sessionId, childId, id, observation) => {
                  if (
                    !sessionId ||
                    typeof id !== 'string' ||
                    !Number.isSafeInteger(observedAt)
                  )
                    return;
                  const identity = resolveScope(scope.root, {
                    provider: source,
                    sessionId,
                    childId,
                  });
                  if (!identity?.recipient) return;
                  const fact = makeFact(identity, id, observedAt, observation);
                  if (!fact) return;
                  const group = digest([name, identity.recipient]);
                  const key = digest([
                    sessionEventId(name, start),
                    group,
                    fact,
                  ]);
                  records.push({
                    group,
                    key,
                    offset: start,
                    observedAt,
                    fact,
                    revision: JSON.stringify([name, version]),
                  });
                },
              );
              if (result === false) break lines;
            }
          }
        } finally {
          closeSync(fd);
        }
        if (stamp(path) !== version) throw new Error('Transcript changed');
        cache.set(name, { stamp: version, rows: records });
        rows.push(...records);
      }
    }
    visit(dir, 0);
    for (const name of cache.keys()) if (!seen.has(name)) cache.delete(name);
    check();
    return rows;
  }
  return {
    source,
    status() {
      if (!allowed()) return 'disabled';
      try {
        check();
        return 'ready';
      } catch {
        return 'unavailable';
      }
    },
    scan,
    valid(record, deadline) {
      if (Date.now() >= deadline || !allowed()) return false;
      try {
        check();
        const [name, version] = JSON.parse(record.revision);
        if (
          typeof name !== 'string' ||
          !pattern.test(name) ||
          name.split('/').includes('..')
        )
          return false;
        const { group, offset, fact } = record;
        return (
          !!fact &&
          offset !== undefined &&
          group === digest([name, fact.recipient]) &&
          record.key === digest([sessionEventId(name, offset), group, fact]) &&
          stamp(join(dir, name)) === version &&
          Date.now() < deadline &&
          allowed()
        );
      } catch {
        return false;
      }
    },
  };
}

export function codexHistory(scope: MemoryScope, grant: HistoryGrant | null) {
  const dir = join(
    process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    'sessions',
  );
  return transcriptHistory(
    scope,
    grant,
    'codex',
    dir,
    /^\d{4}\/\d{2}\/\d{2}\/rollout-[\w.-]+\.jsonl$/,
    () => {
      let session: string | undefined;
      let cwd: string | null = null;
      const pending = new Map<
        string,
        { cwd: string; subject: CommandSubject }
      >();
      return (row, emit) => {
        const p = row.payload;
        if (!session && row.type !== 'session_meta') return false;
        if (!p) return;
        if (row.type === 'session_meta') {
          if (session) return false;
          cwd = localDirectory(scope, p.cwd);
          if (!cwd) return false;
          session = p.id;
          pending.clear();
          return;
        }
        if (!session) return;
        if (row.type === 'turn_context' && p.cwd !== undefined) {
          cwd = localDirectory(scope, p.cwd);
          pending.clear();
        }
        if (!cwd) return;
        if (row.type === 'response_item') {
          if (p.type === 'function_call' && p.name === 'exec_command') {
            try {
              const input = JSON.parse(p.arguments);
              const local = localDirectory(scope, input.workdir ?? cwd);
              if (local)
                pending.set(p.call_id, {
                  cwd: local,
                  subject: commandSubject(input.cmd),
                });
            } catch {
              return;
            }
          }
          if (p.type === 'function_call_output' && pending.has(p.call_id)) {
            const call = pending.get(p.call_id)!;
            pending.delete(p.call_id);
            const code =
              typeof p.output === 'string'
                ? /^Process exited with code (\d+)$/m.exec(
                    p.output.split('Output:', 1)[0],
                  )?.[1]
                : undefined;
            emit(
              session,
              undefined,
              p.call_id,
              commandEvidence(
                scope,
                call.cwd,
                call.subject,
                p.call_id,
                code ? Number(code) : null,
                p.output,
              ),
            );
          }
          return;
        }
        if (row.type !== 'event_msg' || p.type !== 'item_completed' || !p.item)
          return;
        const item = p.item;
        const local = localDirectory(scope, item.cwd ?? cwd);
        if (!local) return;
        if (item.type === 'CommandExecution') {
          emit(
            session,
            undefined,
            item.id,
            commandEvidence(
              scope,
              local,
              commandSubject(item.command),
              item.id,
              item.exit_code,
              item.aggregated_output,
            ),
          );
        } else if (item.type === 'FileChange' && item.status === 'completed') {
          for (const path of Object.keys(item.changes ?? {})) {
            const file = fileEvidence(scope, local, path, item.id);
            if (file) emit(session, undefined, item.id, file);
          }
        }
      };
    },
  );
}
