import { dirname, resolve } from 'node:path';
import { isSourceFilePath } from '@plebeiantech/lat.md-core/source-formats';
import { findProjectRoot } from '@plebeiantech/lat.md-core/project-discovery';
import {
  CODEX_REVIEW_READ_MATCHER,
  type FileRead,
} from '../read-review-advice.js';
import { parseShell } from '../usage/sources/shell-parse.js';
import { fileRevision, type Observation } from './facts.js';
import {
  projectPath,
  resolveScope,
  type MemoryIdentity,
  type MemoryScope,
} from './scope.js';

export interface NormalizedEvent {
  scope: MemoryScope;
  identity: MemoryIdentity;
  eventId: string;
  observation?: Observation;
  subjects: string[];
  read?: FileRead;
}

const codexRead = new RegExp(CODEX_REVIEW_READ_MATCHER);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function subject(
  scope: MemoryScope,
  cwd: string,
  value: unknown,
  read = false,
) {
  if (typeof value !== 'string' || !value || value.split('/').includes('..'))
    return null;
  const absolute = resolve(cwd, value);
  const path = projectPath(scope, absolute);
  if (
    !path ||
    path.includes('#') ||
    findProjectRoot(dirname(absolute)) !== findProjectRoot(cwd)
  )
    return null;
  if (path.startsWith('lat.md/')) {
    // Graph documents supply interests only, never observations or review targets.
    if (
      !read ||
      !path.endsWith('.md') ||
      findProjectRoot(dirname(resolve(scope.root, path))) !== scope.root ||
      path
        .split('/')
        .some((part) => part.startsWith('.') || part === 'node_modules')
    )
      return null;
    return path;
  }
  return isSourceFilePath(path) ? path : null;
}

function shell(
  event: NormalizedEvent,
  cwd: string,
  command: unknown,
  exitCode: number,
  error: string,
): NormalizedEvent | null {
  if (
    typeof command !== 'string' ||
    command.length > 1024 ||
    !/^[a-zA-Z0-9_./ -]+$/.test(command)
  )
    return null;
  const [segment] = parseShell(command);
  if (!segment) return null;
  const [tool, ...args] = segment.words;
  const test = tool === 'node' && args.length === 2 && args[0] === '--test';
  if (!test && ((tool !== 'cat' && tool !== 'node') || args.length !== 1))
    return null;
  const file = args.at(-1)!;
  if (file.startsWith('-')) return null;
  const path = subject(event.scope, cwd, file, tool === 'cat');
  if (!path) return null;
  event.subjects = [path];
  if (tool === 'cat') {
    if (exitCode) return null;
    if (path.startsWith('lat.md/')) return event;
    event.read = {
      cwd,
      filePath: resolve(cwd, file),
      sessionId: event.scope.recipient,
    };
    return event;
  }
  const revision = fileRevision(event.scope, path);
  if (!revision) return null;
  const errorKey = error
    .slice(0, 4096)
    .match(
      /\b(?:TS\d{3,6}|E\d{3,5}|ENOENT|EACCES|ECONNREFUSED|EADDRINUSE|ERR_MODULE_NOT_FOUND)\b/,
    )?.[0];
  if (errorKey) event.subjects.push(errorKey);
  event.observation =
    test && !errorKey && exitCode <= 1
      ? { kind: 'test', path, revision, outcome: exitCode ? 'fail' : 'pass' }
      : {
          kind: 'exit',
          path,
          revision,
          exitCode,
          ...(errorKey ? { errorKey } : {}),
        };
  return event;
}

// @lat: [[memory-hosts#Memory hook boundaries#Observed host behavior]]
export function normalizeEvent(
  provider: 'claude' | 'codex',
  input: unknown,
): NormalizedEvent | null {
  if (!record(input) || !record(input.tool_input)) return null;
  const {
    cwd,
    tool_use_id: eventId,
    session_id: sessionId,
    agent_id: childId,
    tool_input: args,
    tool_name: name,
    tool_response: result,
    hook_event_name: hook,
  } = input;
  if (
    typeof cwd !== 'string' ||
    typeof name !== 'string' ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof eventId !== 'string' ||
    !/^[-\w.:]{1,128}$/.test(eventId) ||
    (childId !== undefined && typeof childId !== 'string') ||
    (input.agent_type !== undefined && !childId) ||
    input.parent_session_id !== undefined ||
    input.parent_id !== undefined ||
    (hook !== 'PostToolUse' && hook !== 'PostToolUseFailure')
  )
    return null;
  const identity: MemoryIdentity = {
    provider,
    sessionId,
    ...(childId !== undefined ? { childId, parentId: sessionId } : {}),
  };
  const scope = resolveScope(cwd, identity);
  if (!scope?.recipient) return null;
  const event: NormalizedEvent = { identity, scope, eventId, subjects: [] };
  const bash =
    provider === 'claude' && name === 'Bash' && !args.run_in_background;
  if (hook === 'PostToolUseFailure') {
    if (
      !bash ||
      input.is_interrupt === true ||
      result !== undefined ||
      typeof input.error !== 'string'
    )
      return null;
    const status = /^Exit code ([1-9]\d{0,2})(?:\n|$)/.exec(input.error);
    if (!status || Number(status[1]) > 255) return null;
    return shell(event, cwd, args.command, Number(status[1]), input.error);
  }
  if (
    input.error !== undefined ||
    input.status !== undefined ||
    input.success === false ||
    input.is_interrupt ||
    (result !== undefined && !record(result))
  )
    return null;
  if (
    result &&
    (result.isError ||
      result.error ||
      result.interrupted ||
      result.status !== undefined ||
      (result.success !== undefined && result.success !== true) ||
      (result.exit_code !== undefined && result.exit_code !== 0) ||
      (result.exitCode !== undefined && result.exitCode !== 0))
  )
    return null;
  if (bash) {
    if (
      result?.interrupted !== false ||
      typeof result.stdout !== 'string' ||
      typeof result.stderr !== 'string' ||
      result.backgroundTaskId
    )
      return null;
    return shell(event, cwd, args.command, 0, '');
  }
  const edit = provider === 'claude' && (name === 'Edit' || name === 'Write');
  if (
    !edit &&
    (provider === 'claude' ? name !== 'Read' : !codexRead.test(name))
  )
    return null;
  if (name.startsWith('mcp__') && result?.isError !== false) return null;
  const file =
    provider === 'claude'
      ? args.file_path
      : (args.path ?? args.file_path ?? args.filePath);
  const path = subject(scope, cwd, file, !edit);
  if (!path || typeof file !== 'string') return null;
  event.subjects = [path];
  if (edit) {
    if (subject(scope, cwd, result?.filePath) !== path) return null;
    const revision = fileRevision(scope, path);
    if (!revision) return null;
    event.observation = { kind: 'file', path, revision };
  } else {
    const firstLine = args.start_line ?? (args.offset === 0 ? 1 : args.offset);
    const lineCount = args.limit ?? args.head;
    if (
      args.tail !== undefined ||
      [firstLine, lineCount].some(
        (n) =>
          n !== undefined &&
          (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1),
      )
    )
      return null;
    if (path.startsWith('lat.md/')) return event;
    event.read = {
      cwd,
      filePath: resolve(cwd, file),
      sessionId: scope.recipient,
      firstLine,
      lineCount,
    };
  }
  return event;
}
