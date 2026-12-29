import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Command } from 'commander';
import { findProjectRoot } from '@plebeiantech/lat.md-core/project-discovery';
import { toPosix } from '@plebeiantech/lat.md-core/path';
import { isSourceFilePath } from '@plebeiantech/lat.md-core/source-formats';
import { alreadyReminded } from '../cli/comment-reminder.js';

export type FileRead = {
  filePath?: unknown;
  cwd?: unknown;
  firstLine?: unknown;
  lineCount?: unknown;
  sessionId?: unknown;
};

function lineNumber(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

function containsPath(root: string, path: string): boolean {
  const rel = toPosix(relative(root, path));
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

// @lat: [[cli#CLI#review]]
export async function readReviewTarget(
  read: FileRead,
): Promise<{ projectRoot: string; target: string } | null> {
  try {
    if (typeof read.filePath !== 'string' || !read.filePath) return null;
    if (typeof read.sessionId !== 'string' || !read.sessionId) return null;

    const cwd = typeof read.cwd === 'string' ? read.cwd : process.cwd();
    const requestedPath = resolve(cwd, read.filePath);
    if (!isSourceFilePath(requestedPath)) return null;
    const root = findProjectRoot(dirname(requestedPath));
    if (!root) return null;

    const projectRoot = realpathSync(root);
    const filePath = realpathSync(requestedPath);
    if (!containsPath(projectRoot, filePath)) return null;
    const workspace = findProjectRoot(cwd);
    if (!workspace || realpathSync(workspace) !== projectRoot) return null;
    const path = toPosix(relative(projectRoot, filePath));
    if (
      path.startsWith('lat.md/') ||
      path.includes('#') ||
      !isSourceFilePath(path)
    )
      return null;

    const first = lineNumber(read.firstLine, 1);
    const count = lineNumber(read.lineCount, 2000);
    if (!first || !count) return null;
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return null;

    const { parseSourceSymbols } =
      await import('@plebeiantech/lat.md-core/source-parser');
    const symbols = await parseSourceSymbols(
      path,
      readFileSync(filePath, 'utf8'),
    );
    const last = first + count - 1;
    const visible = symbols.filter(
      ({ startLine, endLine }) => startLine <= last && endLine >= first,
    );
    const specific = visible.filter(
      (candidate) =>
        !visible.some(
          (child) =>
            child.parent === candidate.name &&
            child.startLine >= candidate.startLine &&
            child.endLine <= candidate.endLine,
        ),
    );
    if (specific.length !== 1) return null;
    const { name, parent } = specific[0];
    if (
      symbols.filter(
        (symbol) => symbol.name === name && symbol.parent === parent,
      ).length !== 1
    )
      return null;

    const target = `${path}#${parent ? `${parent}#` : ''}${name}`;
    if (target.length > 240 || !/^[\p{L}\p{N} /._#\-]+$/u.test(target))
      return null;
    return { projectRoot, target };
  } catch {
    return null;
  }
}

export async function buildReadReviewAdvice(
  read: FileRead,
): Promise<string | null> {
  try {
    const selected = await readReviewTarget(read);
    if (!selected || typeof read.sessionId !== 'string') return null;
    const { projectRoot, target } = selected;
    const reminder = alreadyReminded(
      read.sessionId,
      `read-review:${projectRoot}:${target}`,
    );
    if (reminder.seen || !reminder.markAsSeen()) return null;
    return `Before editing this symbol, run lat review "${target}" to see its linked rules and test specs.`;
  } catch {
    return null;
  }
}

export function registerReadReviewAdvice(program: Command): void {
  program
    .command('read-review-advice', { hidden: true })
    .argument('<json>')
    .action(async (payload: string) => {
      let read: FileRead;
      try {
        read = JSON.parse(payload);
      } catch {
        return;
      }
      const hint = await buildReadReviewAdvice(read);
      if (hint) console.log(hint);
    });
}

export const CODEX_REVIEW_READ_MATCHER =
  '^(?:Read|read_file|mcp__[a-zA-Z0-9_.-]+__read_(?:text_)?file)$';
const codexReadTool = new RegExp(CODEX_REVIEW_READ_MATCHER);

export async function reviewAdviceForPostToolUse(
  input: {
    tool_name?: string;
    tool_input?: unknown;
    tool_response?: unknown;
    session_id?: string;
    cwd?: string;
  },
  agent: 'claude' | 'codex',
): Promise<string | null> {
  const name = input.tool_name ?? '';
  if (agent === 'claude' ? name !== 'Read' : !codexReadTool.test(name))
    return null;
  const args = input.tool_input as Record<string, unknown> | undefined;
  const result = input.tool_response as
    | { isError?: boolean; error?: unknown }
    | undefined;
  if (!args || args.tail !== undefined || result?.isError || result?.error)
    return null;
  return buildReadReviewAdvice({
    filePath: args.file_path ?? args.filePath ?? args.path,
    cwd: input.cwd,
    firstLine: args.start_line ?? (args.offset === 0 ? 1 : args.offset),
    lineCount: args.limit ?? args.head,
    sessionId: input.session_id,
  });
}
