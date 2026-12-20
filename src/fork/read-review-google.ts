import { buildReadReviewAdvice } from './read-review-advice.js';

export async function geminiReadHook(
  raw: string,
): Promise<Record<string, unknown>> {
  try {
    const input = JSON.parse(raw);
    if (input.tool_name !== 'read_file' || input.tool_response?.error)
      return {};
    const args = input.tool_input ?? {};
    const currentRange =
      args.start_line !== undefined || args.end_line !== undefined;
    const first = currentRange
      ? (args.start_line ?? 1)
      : (args.offset ?? 0) + 1;
    const lineCount =
      args.end_line === undefined
        ? currentRange
          ? undefined
          : args.limit
        : args.end_line - first + 1;
    const hint = await buildReadReviewAdvice({
      filePath: args.file_path,
      firstLine: first,
      lineCount,
      sessionId: input.session_id,
      cwd: input.cwd,
    });
    return hint ? { hookSpecificOutput: { additionalContext: hint } } : {};
  } catch {
    return {};
  }
}

export async function antigravityReadHook(input: {
  toolCall: { args?: Record<string, unknown> };
  cwd?: string;
  workspacePaths?: string[];
  conversationId?: string;
  result?: unknown;
  error?: unknown;
}): Promise<Record<string, unknown>> {
  if (input.error || typeof input.result !== 'string' || !input.result)
    return {};
  const args = input.toolCall.args ?? {};
  if (args.ByteOffset) return {};
  const first = args.StartLine ?? 1;
  const end = args.EndLine;
  const hint = await buildReadReviewAdvice({
    filePath: args.Path ?? args.AbsolutePath,
    cwd: input.cwd ?? input.workspacePaths?.[0],
    firstLine: first,
    lineCount:
      typeof end === 'number' && typeof first === 'number'
        ? end - first + 1
        : undefined,
    sessionId: input.conversationId,
  });
  return hint ? { overwriteResult: `${input.result}\n\n${hint}` } : {};
}
