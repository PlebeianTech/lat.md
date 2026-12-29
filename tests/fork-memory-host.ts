import { vi } from 'vitest';

// Run synthetic history sessions independently of the host running Vitest.
export function clearHistoryHost() {
  const marker =
    /^(AI_AGENT|ANTIGRAVITY_|AUGMENT_AGENT|CLAUDE|CODEX_|COPILOT_|CURSOR_|GEMINI_CLI|OPENCODE|PI_CODING_AGENT|REPL_ID)/;
  for (const key of Object.keys(process.env))
    if (marker.test(key)) vi.stubEnv(key, undefined);
}
