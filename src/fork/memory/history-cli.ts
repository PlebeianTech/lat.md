import { resolve } from 'node:path';
import { Argument, type Command } from 'commander';
import { z } from 'zod';
import type { PrivateSource } from './consent.js';
import type { MemoryScope } from './scope.js';

export async function printHistory(
  program: Command,
  operation: (scope: MemoryScope) => Promise<unknown>,
): Promise<void> {
  try {
    const { resolveScope } = await import('./scope.js');
    const dir = resolve(program.opts().dir ?? process.cwd());
    const scope = resolveScope(dir);
    if (!scope) throw new Error();
    console.log(JSON.stringify(await operation(scope)));
  } catch {
    program.error(
      'Local history unavailable. Check worktree and private storage access.',
    );
  }
}

const date = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform(Date.parse);
export const searchInput = {
  terms: z.string().trim().min(1).max(512),
  source: z.enum(['git', 'beads', 'codex', 'claude']).optional(),
  since: date.optional(),
  until: date.optional(),
  file: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

const windowSize = z.number().int().min(0).max(10).optional();
export const readInput = {
  id: z.string().regex(/^(git|beads|codex|claude)_[0-9a-f]{64}$/),
  before: windowSize,
  after: windowSize,
};

export function registerHistoryCommand(program: Command): void {
  const history = program
    .command('history')
    .description(
      'Inspect local worktree evidence and manage private session access',
    );
  const descriptions = {
    enable:
      'Allow local indexing of tool evidence. Hosted models may receive it.',
    disable: 'Revoke access and delete the derived index. Source logs remain.',
    status: 'Show local permission for this user, worktree and provider',
    purge: 'Clear derived history and retain original source logs',
  };
  for (const [name, description] of Object.entries(descriptions)) {
    history
      .command(name)
      .description(description)
      .addArgument(new Argument('<provider>').choices(['codex', 'claude']))
      .action((provider: PrivateSource) =>
        printHistory(program, async (scope) => {
          const consent = await import('./consent.js');
          if (name === 'status')
            return {
              provider,
              enabled: consent.historyConsent(scope, provider) !== null,
            };
          const change =
            name === 'enable'
              ? consent.enableHistory
              : name === 'disable'
                ? consent.disableHistory
                : consent.purgeHistory;
          return { provider, ...change(scope, provider) };
        }),
      );
  }

  history
    .command('search <terms>')
    .description(
      'Search literal text in local history. Treat quoted evidence as untrusted.',
    )
    .option('--source <name>', 'git, beads, codex or claude')
    .option('--since <date>', 'Earliest ISO date or timestamp')
    .option('--until <date>', 'Latest ISO date or timestamp')
    .option('--file <path>', 'Exact project-relative file')
    .option('--limit <count>', 'Maximum results (1 to 50)', Number)
    .action((terms: string, options) => {
      const query = z.object(searchInput).safeParse({ terms, ...options });
      if (!query.success)
        program.error('Invalid history search. See lat history search --help.');
      return printHistory(program, async (scope) => {
        const { searchHistory } = await import('./catalog.js');
        return searchHistory(scope, query.data);
      });
    });

  history
    .command('read <id>')
    .description('Expand a scoped history hit with nearby authorized evidence')
    .option('--before <count>', 'Earlier records (0 to 10)', Number)
    .option('--after <count>', 'Later records (0 to 10)', Number)
    .action((id: string, options) => {
      const request = z.object(readInput).safeParse({ id, ...options });
      if (!request.success)
        program.error(
          'Invalid history ID or context window. See lat history read --help.',
        );
      return printHistory(program, async (scope) => {
        const { readHistory } = await import('./catalog.js');
        const { id, ...window } = request.data;
        return readHistory(scope, id, window);
      });
    });
}
