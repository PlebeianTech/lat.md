import { resolve } from 'node:path';
import { Argument, type Command } from 'commander';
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
}
