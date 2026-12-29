import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSections } from '@plebeiantech/lat.md-core/lattice';
import { flattenSections } from '@plebeiantech/lat.md-core/lattice-model';
import { lookupReview } from '../fork/memory/review.js';
import {
  resolveScope,
  projectPath,
  type MemoryScope,
} from '../fork/memory/scope.js';
import { linkGeneration, type Links } from '../fork/memory/links.js';
import type { Command } from 'commander';
import { handleResult } from '@plebeiantech/lat.md-core/cli';
import { resolveContext } from '@plebeiantech/lat.md-core/cli/context';
import type { CmdContext, CmdResult } from '@plebeiantech/lat.md-core/context';
import type { Section } from '@plebeiantech/lat.md-core/lattice-model';
import {
  cleanUntrustedId,
  quoteUntrusted,
  UNTRUSTED_NOTICE,
} from '@plebeiantech/lat.md-core/untrusted';
import { lookupCallers } from '../knowledge/callers.js';
import { truncateToUtf8Bytes } from './fork-prompt-search.js';
import {
  AmbiguousReviewSymbol,
  collectSymbolEvidence,
  loadImpactIndex,
  type ImpactIndex,
} from './impact.js';

const BUDGET_BYTES = 2500;

function describe(
  section: Pick<Section, 'id' | 'filePath' | 'startLine'>,
  label: string,
  excerpt = '',
): string {
  const id = cleanUntrustedId(section.id);
  const location = `${cleanUntrustedId(section.filePath)}:${section.startLine}`;
  return `- [${label}] [[${id}]] (${location})${excerpt}`;
}

function formatReview(header: string, rows: string[], note: string): string {
  const lines = [UNTRUSTED_NOTICE, header, note].filter(Boolean);
  const size = (line: string) => Buffer.byteLength(line) + 1;
  const hidden = (count: number) => `${count} more not shown.`;
  let remaining =
    BUDGET_BYTES - lines.reduce((bytes, line) => bytes + size(line), 0);
  if (rows.reduce((bytes, row) => bytes + size(row), 0) <= remaining) {
    return [...lines, ...rows].join('\n');
  }
  remaining -= size(hidden(rows.length));
  let dropped = 0;
  for (const row of rows) {
    if (size(row) > remaining) {
      dropped++;
      continue;
    }
    lines.push(row);
    remaining -= size(row);
  }
  return [...lines, hidden(dropped)].join('\n');
}

function currentSections(scope: MemoryScope, links: Links) {
  const sections = new Map<string, Section>();
  for (const path of new Set(
    links.direct.map(({ section }) => section.filePath),
  )) {
    if (!path.startsWith('lat.md/') || projectPath(scope, path) !== path)
      return;
    const file = join(scope.root, path);
    for (const section of flattenSections(
      parseSections(file, readFileSync(file, 'utf8'), scope.root),
    ))
      sections.set(section.id, section);
  }
  const direct = [];
  for (const { section, sources } of links.direct) {
    const current = sections.get(section.id);
    if (
      !current ||
      current.filePath !== section.filePath ||
      current.startLine !== section.startLine
    )
      return;
    direct.push({ section: current, sources });
  }
  return { ...links, direct };
}

async function reviewEvidence(
  ctx: CmdContext,
  query: string,
  includeCallers: boolean,
) {
  const scope = resolveScope(ctx.projectRoot);
  let index: ImpactIndex | undefined;
  if (scope && join(scope.root, 'lat.md') === ctx.latDir) {
    let generation: string | undefined;
    const deadline = Date.now() + 10000;
    const links = await lookupReview(
      scope,
      query,
      deadline,
      (built, stamp) => {
        generation = stamp;
        index = built;
      },
      includeCallers,
    );
    if (links) {
      try {
        const current = currentSections(scope, links);
        if (current) return { evidence: current, index };
      } catch {
        // The file moved between lookup and display. Resolve again below.
      }
      index = undefined;
    } else if (index && generation !== linkGeneration(scope, query, deadline)) {
      index = undefined;
    }
  }
  index ??= await loadImpactIndex(ctx, { joinCommentSymbols: false });
  const evidence = await collectSymbolEvidence(
    index,
    ctx.projectRoot,
    query,
    'review',
  );
  return { evidence, index };
}

async function reviewSymbol(
  ctx: CmdContext,
  query: string,
  includeCallers: boolean,
): Promise<CmdResult> {
  let review;
  try {
    review = await reviewEvidence(ctx, query, includeCallers);
  } catch (error) {
    if (!(error instanceof AmbiguousReviewSymbol)) throw error;
    return { output: `error: ${error.message}`, isError: true };
  }
  const { evidence } = review;
  if (!evidence) {
    return {
      output: 'error: no matching symbol found (expected <file>#<symbol>)',
      isError: true,
    };
  }

  const { specs } = evidence;
  const specIds = new Set(specs.map(({ section }) => section.id));
  const listed = new Set([
    ...specIds,
    ...evidence.direct.map(({ section }) => section.id),
  ]);
  const rules = evidence.direct
    .filter(({ section }) => !specIds.has(section.id))
    .map(({ section, sources }) => {
      const excerpt = quoteUntrusted(section.firstParagraph, 160);
      return describe(section, sources.join(', '), ` ${excerpt}`);
    });
  const tests = specs.map(({ section }) => describe(section, 'test spec'));
  const callerRows: string[] = [];
  let note = '';
  if (includeCallers) {
    const result = await lookupCallers(ctx.projectRoot, [evidence.symbol], {
      remainingMs: 2500,
    });
    if (result.status === 'unconfigured') {
      note = 'No callers provider is configured.';
    } else if (result.status === 'unavailable') {
      note = 'Caller lookup unavailable.';
    } else if (result.status === 'ok') {
      const { file, name } = evidence.symbol;
      const callers = result.callers.get(`${file}#${name}`) ?? [];
      if (callers.length === 0) {
        note = 'No callers reported (index revision unknown).';
      } else {
        note =
          'Caller evidence from a configured provider (index revision unknown).';
        const index =
          review.index ??
          (await loadImpactIndex(ctx, { joinCommentSymbols: false }));
        const linked = await Promise.all(
          callers
            .slice(0, 3)
            .map((caller) =>
              collectSymbolEvidence(
                index,
                ctx.projectRoot,
                `${caller.file}#${caller.name}`,
                'direct',
              ).catch(() => undefined),
            ),
        );
        for (const result of linked) {
          for (const { section } of result?.direct ?? []) {
            if (listed.has(section.id)) continue;
            listed.add(section.id);
            callerRows.push(describe(section, 'via caller'));
          }
        }
      }
    }
  }
  const rows = [
    ...rules.slice(0, 1),
    ...tests,
    ...rules.slice(1),
    ...callerRows,
  ];
  const target = truncateToUtf8Bytes(cleanUntrustedId(query), 300);
  return {
    output: formatReview(
      `Review ${target}`,
      rows.length === 0
        ? ['No linked project sections or test specs found.']
        : rows,
      note,
    ),
  };
}

// @lat: [[cli#CLI#review]]
export function registerReviewCommand(program: Command): void {
  program
    .command('review')
    .description(
      'Find linked project rules and test specs before editing a source symbol',
    )
    .argument('<file#symbol>', 'project-relative file and exact source symbol')
    .option(
      '--callers',
      'include sections linked to callers from a configured provider',
    )
    .action(async (query: string, opts: { callers?: boolean }) => {
      const ctx = resolveContext(program.opts());
      handleResult(await reviewSymbol(ctx, query, opts.callers === true));
    });
}
