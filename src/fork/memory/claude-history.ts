import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  commandSubject,
  type CommandSubject,
  commandEvidence,
  fileEvidence,
  localDirectory,
  transcriptHistory,
} from './codex-history.js';
import type { HistoryGrant } from './consent.js';
import type { MemoryScope } from './scope.js';

export function claudeHistory(scope: MemoryScope, grant: HistoryGrant | null) {
  const home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const dir = join(home, 'projects', scope.root.replace(/[^a-zA-Z0-9]/g, '-'));
  return transcriptHistory(
    scope,
    grant,
    'claude',
    dir,
    /^(?:[\w.-]+\/subagents\/)?[\w.-]+\.jsonl$/,
    () => {
      const calls = new Map<
        string,
        { name: string; subject: CommandSubject; background: boolean }
      >();
      return (row, emit) => {
        const cwd = localDirectory(scope, row.cwd);
        if (!cwd || !row.sessionId || !Array.isArray(row.message?.content))
          return;
        for (const part of row.message.content) {
          const id = part?.type === 'tool_use' ? part.id : part?.tool_use_id;
          if (typeof id !== 'string') continue;
          const key = JSON.stringify([row.sessionId, row.agentId, cwd, id]);
          if (row.type === 'assistant' && part.type === 'tool_use') {
            const { name, input } = part;
            if (['Read', 'Write', 'Edit', 'Bash'].includes(name) && input)
              calls.set(key, {
                name,
                subject:
                  name === 'Bash'
                    ? commandSubject(input.command)
                    : { path: input.file_path },
                background: !!input.run_in_background,
              });
          }
          if (row.type !== 'user' || part.type !== 'tool_result') continue;
          const call = calls.get(key);
          if (!call) continue;
          calls.delete(key);
          if (call.name === 'Bash') {
            const text = typeof part.content === 'string' ? part.content : '';
            const code =
              part.is_error === true
                ? /^Exit code (\d+)\b/.exec(text)?.[1]
                : undefined;
            const exit = call.background
              ? null
              : code
                ? Number(code)
                : part.is_error === false
                  ? 0
                  : null;
            emit(
              row.sessionId,
              row.agentId,
              id,
              commandEvidence(scope, cwd, call.subject, id, exit, text),
            );
          } else if (!part.is_error) {
            const file = fileEvidence(scope, cwd, call.subject.path, id);
            if (file) emit(row.sessionId, row.agentId, id, file);
          }
        }
      };
    },
  );
}
