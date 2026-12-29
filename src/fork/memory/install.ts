import { resolveLatBin } from '../../cli/agent-invocation.js';
import { CODEX_REVIEW_READ_MATCHER } from '../read-review-advice.js';

// @lat: [[memory-hosts#Memory hook boundaries#Delivery and limits]]
export function toolMatchers(agent: 'claude' | 'codex') {
  const post = (matcher: string) => ({ event: 'PostToolUse', matcher });
  return [
    post('Edit|Write|MultiEdit'),
    ...(agent === 'claude'
      ? [
          post('Read'),
          post('^Bash$'),
          { event: 'PostToolUseFailure', matcher: '^Bash$' },
        ]
      : [post(CODEX_REVIEW_READ_MATCHER)]),
  ];
}

/** Recognize generated lifecycle commands, including older local installs. */
export function isLatHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const hook =
    /^(.+) hook (?:claude|codex|cursor) (?:UserPromptSubmit|Stop|stop|PostToolUse|PostToolUseFailure|postToolUse)$/.exec(
      command.trim(),
    );
  if (!hook) return false;
  if (hook[1] === resolveLatBin()) return true;
  const launcher = hook[1].replaceAll('\\', '/');
  if (/^(?:lat|[^\s"]+\/lat|"[^"]+\/lat")$/.test(launcher)) return true;
  if (/^npx (?:@plebeiantech\/)?lat\.md(?:@[\w.-]+)?$/.test(launcher))
    return true;
  // A local source checkout can include Node loader flags before the script.
  return /^(?:node|[^\s"]+\/node(?:\.exe)?|"[^"]+\/node(?:\.exe)?") (?:.* )?(?:[^\s"]+|"[^"]+)\/src\/cli\/index\.[jt]s"?$/.test(
    launcher,
  );
}
