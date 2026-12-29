import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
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
  observation: Observation | null | undefined,
  directories: string[],
  messageId?: string,
) => void;
type Parser = (row: Line, emit: Emit, offset: number) => void | false;

export function localDirectory(
  scope: MemoryScope,
  value: unknown,
): string | null {
  if (typeof value !== 'string') return null;
  try {
    const path = value.startsWith('file://') ? fileURLToPath(value) : value;
    if (!isAbsolute(path)) return null;
    const cwd = realpathSync(path);
    return belongsToProject([scope.root], cwd, new Map()) &&
      statSync(cwd).isDirectory()
      ? cwd
      : null;
  } catch {
    return null;
  }
}

export interface CommandSubject {
  // Absent for pathless commands, null for ambiguous targets.
  path?: string | null;
  test?: boolean;
}
export function commandSubject(command: unknown): CommandSubject {
  if (Array.isArray(command)) {
    if (
      command.length !== 3 ||
      typeof command[0] !== 'string' ||
      !/^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)$/.test(command[0]) ||
      !['-lc', '-c'].includes(command[1])
    )
      return command.some((arg) => typeof arg === 'string' && arg.includes('/'))
        ? { path: null }
        : {};
    command = command[2];
  }
  if (typeof command !== 'string') return {};
  const text = command.trim();
  // Vitest treats even a file-shaped argument as a substring filter.
  if (/^vitest\s/.test(text)) return { path: null };
  const match =
    /^(node(?:[ \t]+--test)?|python3?|pytest)[ \t]+(?:([\w./-]+)|"([\w ./-]+)"|'([\w ./-]+)')([ \t]+--?[\w-]+)*$/.exec(
      text,
    );
  const path = match?.[2] ?? match?.[3] ?? match?.[4];
  if (!match || !path || path.startsWith('-')) {
    // Do not turn compound commands or unparsed file arguments into pathless errors.
    return /^[\w: \t-]+$/.test(text) ? {} : { path: null };
  }
  const test = /^(node[ \t]+--test|pytest)/.test(match[1]);
  // Help and collection modes can exit successfully without running tests.
  if (test && match[5]) return { path: null };
  return { path, test };
}

// The revision identifies the historical observation, not today's working file.
export function fileEvidence(
  scope: MemoryScope,
  cwd: string,
  path: unknown,
  id: string,
): Extract<Observation, { kind: 'file' }> | null {
  if (typeof path !== 'string' || typeof id !== 'string') return null;
  // resolve() would collapse link/.. before projectPath can check the symlink.
  if (path.split('/').includes('..')) return null;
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
): Observation | null | undefined {
  // An ambiguous command stays excluded even if the filesystem changes.
  if (subject.path === null) return undefined;
  const exitCode =
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 0 &&
    code <= 255
      ? code
      : null;
  const errorKey =
    exitCode && typeof output === 'string'
      ? /\b(TS\d{3,6}|E\d{3,5}|ENOENT|EACCES|ECONNREFUSED|EADDRINUSE|ERR_MODULE_NOT_FOUND)\b/.exec(
          output.slice(0, 4096),
        )?.[1]
      : undefined;
  const file = fileEvidence(scope, cwd, subject.path, id);
  if (subject.path !== undefined && !file) return null;
  if (
    file &&
    subject.test &&
    !errorKey &&
    (exitCode === null || exitCode <= 1)
  ) {
    return {
      ...file,
      kind: 'test',
      outcome: exitCode === null ? 'unknown' : exitCode ? 'fail' : 'pass',
    };
  }
  return { ...file, kind: 'exit', exitCode, ...(errorKey && { errorKey }) };
}

const maxTranscriptFiles = 4096;
const maxTranscriptBytes = 128 * 1024 * 1024;

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.uid !== BigInt(process.getuid!()) ||
    stat.nlink !== 1n ||
    realpathSync(path) !== path
  )
    throw new Error('Unsafe transcript');
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join('-');
  return [identity, stat.size, stat.ctimeNs].join(':');
}

// Usage discovery also includes sibling worktrees and is asynchronous. Restrict
// the same source layouts to the authorized root and retain only typed results.
export function transcriptHistory(
  scope: MemoryScope,
  grant: HistoryGrant | null,
  source: PrivateSource,
  dir: string,
  pattern: RegExp,
  parser: (
    discarded: Set<number>,
    directory: (value: unknown) => string | null,
    onLocal?: () => void,
  ) => Parser,
): HistoryProvider {
  // Older checkpoints lack working directories and can hide skipped files.
  const parserVersion = 8;
  function directoriesCurrent(directories: unknown) {
    return (
      Array.isArray(directories) &&
      directories.every((dir) => {
        const path = resolve(scope.root, dir);
        return (
          isInside(scope.root, path) && localDirectory(scope, path) === path
        );
      })
    );
  }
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
  function restore(previous: HistoryRecord[]) {
    check();
    cache.clear();
    const snapshots = new Map<string, HistoryRecord[]>();
    for (const row of previous) {
      const checkpoint = JSON.stringify(JSON.parse(row.revision).slice(0, 5));
      const group = snapshots.get(checkpoint) ?? [];
      group.push(row);
      snapshots.set(checkpoint, group);
    }
    // A prior read can prune individual stale rows. Only reuse complete files.
    for (const [revision, rows] of snapshots) {
      const [name, version, , count, format] = JSON.parse(revision);
      if (
        format === parserVersion &&
        rows.length === count &&
        (source !== 'claude' || rows.every((row) => row.execution))
      )
        cache.set(name, { stamp: version, rows });
    }
  }
  // Feed the same complete JSONL rows and byte offsets to scans and explicit reads.
  function transcriptLines(
    parse: Parser,
    emitFor?: (row: Line, start: number) => Emit,
  ) {
    const ignore: Emit = () => {};
    let offset = 0;
    let chunk = Buffer.alloc(0);
    return (next: Buffer) => {
      if (chunk.length > 8 * 1024 * 1024)
        throw new Error('Transcript size exceeded');
      chunk = Buffer.concat([chunk, next]);
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10)) {
        const line = chunk.subarray(0, end).toString();
        chunk = chunk.subarray(end + 1);
        const start = offset;
        offset += end + 1;
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (parse(row, emitFor?.(row, start) ?? ignore, start) === false)
          return false;
      }
      return true;
    };
  }
  let truncated = false;
  function scan() {
    truncated = false;
    check();
    const rows: HistoryRecord[] = [];
    const seen = new Set<string>();
    let remaining = maxTranscriptBytes;
    let discovery = maxTranscriptBytes;
    function visit(folder: string, depth: number) {
      const entries = readdirSync(folder, { withFileTypes: true });
      // Codex dates both its directories and rollout names.
      if (source === 'codex')
        entries.sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        if (seen.size > maxTranscriptFiles || discovery < 0) return;
        const path = join(folder, entry.name);
        if (entry.isDirectory() && depth < 3) {
          visit(path, depth + 1);
          continue;
        }
        const name = relative(dir, path);
        if (!entry.isFile() || !pattern.test(name)) continue;
        seen.add(name);
        if (seen.size > maxTranscriptFiles) {
          truncated = true;
          return;
        }
        const version = stamp(path);
        const [fileId] = version.split(':');
        const previous = cache.get(name);
        if (
          previous?.stamp === version &&
          previous.rows.every(
            ({ revision, fact }) =>
              directoriesCurrent(JSON.parse(revision)[5]) &&
              fact &&
              (!('path' in fact) ||
                !fact.path ||
                projectPath(scope, fact.path) === fact.path),
          )
        ) {
          rows.push(...previous.rows);
          continue;
        }
        check();
        const fd = openRegularFile(path);
        const parsed: (Omit<HistoryRecord, 'revision'> & {
          directories: string[];
        })[] = [];
        let complete = true;
        function directory(value: unknown) {
          const cwd = localDirectory(scope, value);
          if (!cwd && typeof value === 'string') complete = false;
          return cwd;
        }
        const discarded = new Set<number>();
        const prefix = createHash('sha256');
        let local = source !== 'codex';
        try {
          const size = fstatSync(fd).size;
          const parse = parser(discarded, directory, () => {
            local = true;
          });
          const feed = transcriptLines(parse, (row, start) => {
            const observedAt = Date.parse(row.timestamp);
            return (
              sessionId,
              childId,
              id,
              observation,
              directories,
              messageId,
            ) => {
              if (!observation) {
                if (observation === null) complete = false;
                return;
              }
              if (
                !sessionId ||
                typeof id !== 'string' ||
                !Number.isSafeInteger(observedAt)
              )
                return;
              const identity = resolveScope(
                scope.root,
                {
                  provider: source,
                  sessionId,
                  childId,
                },
                'history',
              );
              if (!identity?.recipient) return;
              const fact = makeFact(identity, id, observedAt, observation);
              if (!fact) return;
              const group = digest([name, fileId, identity.recipient]);
              const key = digest([sessionEventId(name, start), group, fact]);
              parsed.push({
                group,
                key,
                ...(source === 'claude' && {
                  execution: digest([
                    sessionId,
                    messageId,
                    id,
                    observedAt,
                    observation,
                  ]),
                }),
                offset: start,
                observedAt,
                fact,
                directories: [...new Set(directories)]
                  .filter((dir) => dir !== scope.root)
                  .map((dir) => relative(scope.root, dir)),
              });
            };
          });
          for (let position = 0; position < size; ) {
            if (local && size > remaining) break;
            // Probe the global session header before spending the project budget.
            const bytes = Math.min(
              !local && !position ? 4096 : 65536,
              size - position,
            );
            if (!local) discovery -= bytes;
            if (discovery < 0) {
              truncated = true;
              return;
            }
            const next = Buffer.alloc(bytes);
            if (readSync(fd, next, 0, bytes, position) !== bytes)
              throw new Error('Transcript changed');
            prefix.update(next);
            position += bytes;
            if (!feed(next)) break;
          }
          if (!local) continue;
          // Only checkpoint whole files. Smaller transcripts may still fit.
          if (size > remaining) {
            truncated = true;
            continue;
          }
          remaining -= size;
        } finally {
          closeSync(fd);
        }
        if (stamp(path) !== version) throw new Error('Transcript changed');
        const kept = parsed.filter((row) => !discarded.has(row.offset!));
        // A missing target may return without the transcript changing.
        // Keep the evidence but never reuse an incomplete scan.
        const checkpoint = [
          name,
          version,
          prefix.digest('hex'),
          complete ? kept.length : null,
          parserVersion,
        ];
        const records = kept.map(({ directories, ...record }) => ({
          ...record,
          revision: JSON.stringify([...checkpoint, directories]),
        }));
        if (complete) cache.set(name, { stamp: version, rows: records });
        else cache.delete(name);
        rows.push(...records);
      }
    }
    visit(dir, 0);
    for (const name of cache.keys()) if (!seen.has(name)) cache.delete(name);
    check();
    return rows;
  }
  // Context rows share a checkpoint. Validate it once per observed file version.
  let verified:
    | {
        version: string;
        expected: string;
        current: string;
        matches: boolean;
        discarded: Set<number>;
      }
    | undefined;
  function stillCurrent(
    offset: number,
    path: string,
    version: string,
    expected: string,
    deadline: number,
    hook: boolean,
  ) {
    const current = stamp(path);
    if (version === current) return true;
    if (hook) return false;
    if (
      verified?.version === version &&
      verified.expected === expected &&
      verified.current === current
    )
      return verified.matches && !verified.discarded.has(offset);
    const [fileId, oldSize] = version.split(':');
    const [nowId, nowSize] = current.split(':');
    const length = Number(oldSize);
    if (
      fileId !== nowId ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > maxTranscriptBytes ||
      Number(nowSize) <= length
    )
      return false;
    // A later structured Codex completion can supersede an earlier fallback.
    // Replay just this rollout, retaining only the offsets the parser discards.
    const size = source === 'codex' ? Number(nowSize) : length;
    if (size > maxTranscriptBytes) return false;
    const discarded = new Set<number>();
    const feed =
      source === 'codex'
        ? transcriptLines(
            parser(discarded, (value) => localDirectory(scope, value)),
          )
        : undefined;
    const fd = openRegularFile(path);
    try {
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(65536);
      for (let pos = 0; pos < size; ) {
        if (Date.now() >= deadline) return false;
        const bytes = Math.min(chunk.length, size - pos);
        if (readSync(fd, chunk, 0, bytes, pos) !== bytes) return false;
        if (pos < length)
          hash.update(chunk.subarray(0, Math.min(bytes, length - pos)));
        if (feed && !feed(chunk.subarray(0, bytes))) break;
        pos += bytes;
      }
      if (stamp(path) !== current) return false;
      const matches = hash.digest('hex') === expected;
      verified = { version, expected, current, matches, discarded };
      return matches && !discarded.has(offset);
    } finally {
      closeSync(fd);
    }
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
    restore,
    scan,
    get truncated() {
      return truncated;
    },
    valid(record, deadline, hook = false) {
      if (Date.now() >= deadline || !allowed()) return false;
      try {
        check();
        const [name, version, prefix, , format, directories] = JSON.parse(
          record.revision,
        );
        if (
          format !== parserVersion ||
          !directoriesCurrent(directories) ||
          typeof name !== 'string' ||
          typeof prefix !== 'string' ||
          !pattern.test(name) ||
          name.split('/').includes('..')
        )
          return false;
        const { group, offset, fact } = record;
        return (
          !!fact &&
          offset !== undefined &&
          group === digest([name, version.split(':')[0], fact.recipient]) &&
          record.key === digest([sessionEventId(name, offset), group, fact]) &&
          stillCurrent(
            offset,
            join(dir, name),
            version,
            prefix,
            deadline,
            hook,
          ) &&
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
    (discarded, directory, onLocal) => {
      // One rollout can report the same command in both formats, in either order.
      // A number points to the fallback row. Null marks a structured completion.
      const commands = new Map<string, number | null>();
      let session: string | undefined;
      let replayedBefore = 0;
      let sessionCwd: string;
      let cwd: string | null = null;
      const pending = new Map<
        string,
        { cwd: string; subject: CommandSubject }
      >();
      return (row, emit, offset) => {
        const p = row.payload;
        if (!session && row.type !== 'session_meta') return false;
        if (
          replayedBefore &&
          (!Number.isSafeInteger(row.ordinal) || row.ordinal < replayedBefore)
        )
          return;
        if (!p) return;
        if (row.type === 'session_meta') {
          if (session) return false;
          cwd = directory(p.cwd);
          if (!cwd) return false;
          sessionCwd = cwd;
          onLocal?.();
          session = p.id;
          replayedBefore = p.subagent_history_start_ordinal ?? 0;
          if (!Number.isSafeInteger(replayedBefore) || replayedBefore < 0)
            return false;
          pending.clear();
          return;
        }
        if (!session) return;
        if (row.type === 'turn_context' && p.cwd !== undefined) {
          cwd = directory(p.cwd);
          pending.clear();
        }
        if (!cwd) return;
        if (row.type === 'response_item') {
          if (p.type === 'function_call' && p.name === 'exec_command') {
            try {
              const input = JSON.parse(p.arguments);
              const local = directory(input.workdir ?? cwd);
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
            if (commands.has(p.call_id)) return;
            commands.set(p.call_id, offset);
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
              [sessionCwd, cwd, call.cwd],
            );
          }
          return;
        }
        if (row.type !== 'event_msg' || p.type !== 'item_completed' || !p.item)
          return;
        const item = p.item;
        if (item.type === 'CommandExecution') {
          const output = commands.get(item.id);
          if (output === null) return;
          commands.set(item.id, null);
          if (output !== undefined) discarded.add(output);
        }
        const local = directory(item.cwd ?? cwd);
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
            [sessionCwd, cwd, local],
          );
        } else if (item.type === 'FileChange' && item.status === 'completed') {
          const paths = new Set<string>();
          for (const [path, change] of Object.entries<{ move_path?: unknown }>(
            item.changes ?? {},
          )) {
            paths.add(path);
            if (typeof change?.move_path === 'string')
              paths.add(change.move_path);
          }
          for (const path of paths) {
            const file = fileEvidence(scope, local, path, item.id);
            emit(session, undefined, item.id, file, [sessionCwd, cwd, local]);
          }
        }
      };
    },
  );
}
