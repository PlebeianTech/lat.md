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
