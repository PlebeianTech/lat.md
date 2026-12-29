import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  commandSubject,
  type CommandSubject,
  commandEvidence,
  fileEvidence,
  transcriptHistory,
} from './codex-history.js';
import type { HistoryGrant } from './consent.js';
import { factId } from './facts.js';
import type { HistoryProvider, HistoryRecord } from './history.js';
import type { MemoryScope } from './scope.js';

export function claudeHistory(
  scope: MemoryScope,
  grant: HistoryGrant | null,
): HistoryProvider {
  const home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const dir = join(home, 'projects', scope.root.replace(/[^a-zA-Z0-9]/g, '-'));
  const provider = transcriptHistory(
    scope,
    grant,
    'claude',
    dir,
    /^(?:[\w.-]+\/subagents\/)?[\w.-]+\.jsonl$/,
    (_, directory) => {
      const calls = new Map<
        string,
        {
          name: string;
          subject: CommandSubject;
          background: boolean;
          messageId?: string;
        }
      >();
      return (row, emit) => {
        const cwd = directory(row.cwd);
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
                messageId: row.message.id,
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
                ? Number(code) || null
                : part.is_error === false
                  ? 0
                  : null;
            emit(
              row.sessionId,
              row.agentId,
              id,
              commandEvidence(scope, cwd, call.subject, id, exit, text),
              [cwd],
              call.messageId,
            );
          } else if (!part.is_error) {
            const file = fileEvidence(scope, cwd, call.subject.path, id);
            emit(row.sessionId, row.agentId, id, file, [cwd], call.messageId);
          }
        }
      };
    },
  );
  // Child transcripts may replay an earlier call under a different agent ID.
  // Keep the previous source reference when a copy appears later.
  const preferred = new Map<string, string>();
  return {
    ...provider,
    get truncated() {
      return provider.truncated;
    },
    restore(rows) {
      provider.restore!(rows);
      for (const row of rows)
        if (row.execution) preferred.set(row.execution, row.key);
    },
    scan() {
      const rows = provider.scan();
      const executions = new Map<string, HistoryRecord[]>();
      for (const row of rows) {
        const group = executions.get(row.execution!) ?? [];
        group.push(row);
        executions.set(row.execution!, group);
      }
      return Array.from(executions, ([execution, group]) => {
        const original =
          group.find((row) => row.key === preferred.get(execution)) ?? group[0];
        preferred.set(execution, original.key);
        const { copies: previous, ...record } = original;
        const copies = group
          .filter((row) => row !== original)
          .map((row) => factId(row.fact!));
        return copies.length ? { ...record, copies } : record;
      });
    },
  };
}
