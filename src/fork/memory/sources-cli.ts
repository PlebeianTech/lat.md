import type { Command } from 'commander';
import { printHistory } from './history-cli.js';

export function registerSourcesCommand(program: Command): void {
  program
    .command('sources')
    .description(
      'List local history sources and index states without refreshing',
    )
    .action(() =>
      printHistory(program, async (scope, publicOnly) => {
        const { historySources } = await import('./catalog.js');
        return historySources(scope, publicOnly);
      }),
    );
}
