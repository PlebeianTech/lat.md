import type { PostToolUseInput } from '../../cli/comment-reminder.js';
import { hostAllows } from './history-cli.js';
import { normalizeEvent } from './normalize.js';

type Host = 'claude' | 'codex';
type Boundary = 'PostToolUse' | 'PostToolUseFailure';

const empty = { text: '', ids: [] as string[], ack() {} };

export async function dispatchMemory(
  provider: Host,
  hook: Boundary,
  input: unknown,
  bytes: number,
  deadline = Date.now() + 400,
) {
  try {
    if (
      !input ||
      typeof input !== 'object' ||
      !('hook_event_name' in input) ||
      input.hook_event_name !== hook ||
      !hostAllows(provider) ||
      Date.now() >= deadline
    )
      return empty;
    const event = normalizeEvent(provider, input);
    if (!event || Date.now() >= deadline) return empty;
    const { runPipeline } = await import('./pipeline.js');
    return await runPipeline({
      event,
      bytes,
      deadline,
      extensions: event.read
        ? [
            async (options) =>
              (await import('./auto-review.js')).autoReview(options),
          ]
        : event.observation?.kind === 'exit' && event.observation.exitCode
          ? [
              async (options) =>
                (await import('./failure.js')).lookupFailure(options),
            ]
          : [],
    });
  } catch {
    return empty;
  }
}

export async function emitPostToolContext(
  provider: Host,
  hook: Boundary,
  input: PostToolUseInput,
  advice: string | null,
  output: (name: string, text: string) => void,
) {
  const bytes = 2048 - (advice ? Buffer.byteLength(advice) + 2 : 0);
  const result = await dispatchMemory(provider, hook, input, bytes);
  const context = [advice, result.text].filter(Boolean).join('\n\n');
  if (context) {
    output(input.hook_event_name ?? hook, context);
    result.ack();
  }
}
