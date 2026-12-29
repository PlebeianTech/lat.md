import { registerSourcesCommand } from '../memory/sources-cli.js';
import { registerHistoryCommand } from '../memory/history-cli.js';
import type { Command } from 'commander';
import { registerReviewCommand } from '../../cli/fork-review.js';
import { registerReadReviewAdvice } from '../read-review-advice.js';
import { registerResolveCommand } from '../../cli/fork-resolve.js';
import { registerImpactCommand } from '../../cli/impact.js';
import { installCliTap } from './cli-tap.js';
import { registerUsageCommand } from './usage-cli.js';

export function registerForkCli(program: Command): void {
  program.option('--distribution', 'Print the CLI package name', () => {
    console.log('@plebeiantech/lat.md');
    process.exit(0);
  });
  installCliTap(program);
  registerImpactCommand(program);
  registerReviewCommand(program);
  registerReadReviewAdvice(program);
  registerResolveCommand(program);
  registerUsageCommand(program);
  registerHistoryCommand(program);
  registerSourcesCommand(program);
}
