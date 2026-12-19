import type { Command } from 'commander';
import { registerReviewCommand } from '../../cli/fork-review.js';
import { registerResolveCommand } from '../../cli/fork-resolve.js';
import { registerImpactCommand } from '../../cli/impact.js';
import { installCliTap } from './cli-tap.js';
import { registerUsageCommand } from './usage-cli.js';

export function registerForkCli(program: Command): void {
  installCliTap(program);
  registerImpactCommand(program);
  registerReviewCommand(program);
  registerResolveCommand(program);
  registerUsageCommand(program);
}
