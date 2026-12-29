import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Command } from 'commander';
import type { CmdContext, CmdResult } from '@plebeiantech/lat.md-core/context';
import { toPosix } from '@plebeiantech/lat.md-core/path';
import { normalizeRepositoryPath } from '@plebeiantech/lat.md-core/repository-path';
import { handleResult } from '@plebeiantech/lat.md-core/cli';
import { resolveContext } from '@plebeiantech/lat.md-core/cli/context';
import { commandProjectAnalysis } from '@plebeiantech/lat.md-core/project-analysis';
import {
  findSections,
  flattenSections,
  type Section,
} from '@plebeiantech/lat.md-core/lattice-model';
import { parseFrontmatter } from '@plebeiantech/lat.md-core/lattice';
import {
  parseSourceSymbols,
  resolveSourceSymbol,
} from '@plebeiantech/lat.md-core/source-parser';
import { findCallers, type CodeSymbol } from '../knowledge/callers.js';
import { findSectionsLinkedToSymbols } from '../knowledge/caller-sections.js';
import { readExternalStoreConfigs } from '../knowledge/external.js';
import {
  buildGraph,
  loadWorkingTreeFiles,
  type GraphEdge,
  type GraphSourceFile,
} from '../graph-export.js';

const DEFAULT_DEPTH = 2;
const SECTION_NODE_PREFIX = 'section:';
const CODE_NODE_PREFIX = 'code:';
const SUGGESTION_LIMIT = 5;
// The bytes `lat section` costs for cli#search#Backend selection; the default
// unreferenced listing stays under it.
const OUTPUT_BUDGET_BYTES = 4119;

export type ImpactOptions = {
  depth?: string;
  specs?: boolean;
  unreferenced?: boolean;
  all?: boolean;
  callers?: boolean;
};

// @lat: [[cli#impact]]
export type ImpactIndex = {
  sections: Section[];
  sectionsById: Map<string, Section>;
  edges: GraphEdge[];
  referrersByNode: Map<string, string[]>;
  /** For each `code:<file>:<line>` comment node, the linked `code:<file>#<symbol>` nodes whose range holds that line. */
  symbolsByComment: Map<string, string[]>;
  /** Project-relative paths of the documents buildGraph treats as test specs. */
  testSpecFiles: Set<string>;
};

export function deriveReferrers(edges: GraphEdge[]): Map<string, string[]> {
  const referrersByNode = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.type !== 'wikilink' && edge.type !== 'code-ref') continue;
    if (edge.from === edge.to) continue;
    const referrers = referrersByNode.get(edge.to) ?? [];
    referrers.push(edge.from);
    referrersByNode.set(edge.to, referrers);
  }
  return referrersByNode;
}

export function buildImpactIndex(
  sections: Section[],
  edges: GraphEdge[],
  testSpecFiles: Set<string>,
  symbolsByComment: Map<string, string[]> = new Map(),
): ImpactIndex {
  return {
    sections,
    sectionsById: new Map(
      flattenSections(sections).map((s) => [s.id.toLowerCase(), s]),
    ),
    edges,
    referrersByNode: deriveReferrers(edges),
    testSpecFiles,
    symbolsByComment,
  };
}

// Mirrors buildGraph's private test-spec rule, which graph-export.ts does not export.
export function findTestSpecFiles(files: GraphSourceFile[]): Set<string> {
  const specs = new Set<string>();
  for (const file of files) {
    const posixPath = toPosix(file.relPath);
    const { raw, requireCodeMention } = parseFrontmatter(file.content);
    if (
      requireCodeMention === true ||
      raw['require-code-mention'] === true ||
      posixPath.startsWith('lat.md/tests/') ||
      posixPath.startsWith('lat.md/knowledge/tests/')
    ) {
      specs.add(file.relPath);
    }
  }
  return specs;
}

export async function loadImpactIndex(
  ctx: CmdContext,
  { joinCommentSymbols = true }: { joinCommentSymbols?: boolean } = {},
): Promise<ImpactIndex> {
  const { allSections } = await commandProjectAnalysis(ctx);
  const files = await loadWorkingTreeFiles(ctx.latDir, ctx.projectRoot);
  const graph = await buildGraph(files, ctx.projectRoot, true);
  return buildImpactIndex(
    allSections,
    graph.edges,
    findTestSpecFiles(files),
    joinCommentSymbols
      ? await joinCommentsToSymbols(graph.edges, ctx.projectRoot)
      : undefined,
  );
}

// graph-export keys an @lat comment as code:<file>:<line> but a symbol link as
// code:<file>#<symbol>, so the two never meet. Join them by the symbol's line
// range, the same rule --specs uses, so the walk can pass through code.
async function joinCommentsToSymbols(
  edges: GraphEdge[],
  projectRoot: string,
): Promise<Map<string, string[]>> {
  const commentLines = new Map<string, number[]>();
  const symbolNodes = new Set<string>();
  for (const edge of edges) {
    const comment = /^code:(.+):(\d+)$/.exec(edge.from);
    if (edge.type === 'code-ref' && comment) {
      const lines = commentLines.get(comment[1]) ?? [];
      lines.push(Number(comment[2]));
      commentLines.set(comment[1], lines);
    }
    if (edge.to.startsWith(CODE_NODE_PREFIX) && edge.to.includes('#')) {
      symbolNodes.add(edge.to);
    }
  }
  const joined = new Map<string, string[]>();
  for (const symbolNode of symbolNodes) {
    const [file, ...symbolParts] = symbolNode
      .slice(CODE_NODE_PREFIX.length)
      .split('#');
    const lines = commentLines.get(file);
    if (lines === undefined) continue;
    const range = await symbolRange(projectRoot, file, symbolParts);
    if (range === undefined) continue;
    for (const line of lines) {
      if (line < range.startLine || line > range.endLine) continue;
      const commentNode = `${CODE_NODE_PREFIX}${file}:${line}`;
      joined.set(commentNode, [...(joined.get(commentNode) ?? []), symbolNode]);
    }
  }
  return joined;
}

export function resolveSection(
  index: ImpactIndex,
  query: string,
): { section: Section } | { suggestions: Section[] } {
  const matches = findSections(
    index.sections,
    query.replace(/^\[\[|\]\]$/g, ''),
  );
  const top = matches[0];
  const isConfident =
    top !== undefined &&
    (top.reason === 'exact match' ||
      top.reason.startsWith('file stem expanded') ||
      top.reason === 'section name match');
  if (isConfident) return { section: top.section };
  return { suggestions: matches.map((m) => m.section) };
}

type Reached = { section: Section; distance: number };

// Breadth-first, backwards. `frontier` nodes sit at `firstDistance - 1`, so
// their referrers are reported at `firstDistance`. Code nodes are walked
// through but never reported.
function walkBackwards(
  index: ImpactIndex,
  seen: Set<string>,
  frontier: string[],
  firstDistance: number,
  maxDistance = Infinity,
): Reached[] {
  const reached: Reached[] = [];
  for (
    let distance = firstDistance;
    frontier.length > 0 && distance <= maxDistance;
    distance++
  ) {
    const next: string[] = [];
    for (const node of frontier) {
      const symbols = index.symbolsByComment.get(node) ?? [];
      const referrers = [node, ...symbols].flatMap(
        (n) => index.referrersByNode.get(n) ?? [],
      );
      for (const referrer of referrers) {
        if (seen.has(referrer)) continue;
        seen.add(referrer);
        next.push(referrer);
        const section = sectionOfNode(index, referrer);
        if (section !== undefined) reached.push({ section, distance });
      }
    }
    frontier = next;
  }
  return reached;
}

function sectionOfNode(index: ImpactIndex, node: string): Section | undefined {
  if (!node.startsWith(SECTION_NODE_PREFIX)) return undefined;
  return index.sectionsById.get(
    node.slice(SECTION_NODE_PREFIX.length).toLowerCase(),
  );
}

export function walkReferrers(
  index: ImpactIndex,
  start: Section,
  seen: Set<string> = new Set(),
): Reached[] {
  const startNode = `${SECTION_NODE_PREFIX}${start.id}`;
  seen.add(startNode);
  return walkBackwards(index, seen, [startNode], 1);
}

function formatResult(section: Section): string {
  return `  ${section.id}  ${section.filePath}:${section.startLine}`;
}

function formatTail(distances: number[], depth: number): string {
  const first = depth + 1;
  const last = Math.max(...distances);
  const range = first === last ? `${first}` : `${first}-${last}`;
  return `${distances.length} more at depth ${range} (--depth ${last} lists them)`;
}

export function reportImpact(
  index: ImpactIndex,
  query: string,
  opts: { depth: number; all?: boolean; viaCallers?: Section[] },
): CmdResult {
  const resolved = resolveSection(index, query);
  if (!('section' in resolved)) {
    const hints = resolved.suggestions
      .slice(0, SUGGESTION_LIMIT)
      .map((s) => `  ${s.id}`);
    const didYouMean = hints.length > 0 ? ['Did you mean:', ...hints] : [];
    return {
      output: [`error: no section matches "${query}"`, ...didYouMean].join(
        '\n',
      ),
      isError: true,
    };
  }

  const target = resolved.section;
  const reached = walkReferrers(index, target);
  const viaCallers = opts.viaCallers ?? [];
  if (reached.length === 0 && viaCallers.length === 0) {
    return { output: `No section depends on ${target.id}.` };
  }
  const header =
    reached.length === 0
      ? `No section depends on ${target.id}.`
      : `${reached.length} section${reached.length === 1 ? '' : 's'} affected by ${target.id}`;

  return {
    output: formatReached(
      reached,
      header,
      opts.depth,
      opts.all === true,
      viaCallers,
    ),
  };
}

// Without `all` the output stays under OUTPUT_BUDGET_BYTES: result lines that
// do not fit are dropped and counted in one closing line. Bytes are summed as
// lines are added, so the cost is linear in the number of results.
function formatReached(
  reached: Reached[],
  header: string,
  depth: number,
  all: boolean,
  viaCallers: Section[] = [],
): string {
  const hidden = reached.filter((r) => r.distance > depth);
  const byDistance = new Map<number, Section[]>();
  for (const r of reached) {
    const sections = byDistance.get(r.distance);
    if (sections) sections.push(r.section);
    else byDistance.set(r.distance, [r.section]);
  }
  // Each entry is one result line, preceded by its depth heading if first.
  const entries: string[][] = [];
  const deepest = Math.max(...byDistance.keys());
  for (let distance = 1; distance <= Math.min(depth, deepest); distance++) {
    const atDistance = byDistance.get(distance) ?? [];
    atDistance.forEach((section, i) =>
      entries.push([
        ...(i === 0 ? ['', `depth ${distance} (${atDistance.length}):`] : []),
        formatResult(section),
      ]),
    );
  }
  viaCallers.forEach((section, i) =>
    entries.push([
      ...(i === 0 ? ['', `via callers (${viaCallers.length}):`] : []),
      formatResult(section),
    ]),
  );
  const depthTail =
    hidden.length > 0
      ? [
          '',
          formatTail(
            hidden.map((r) => r.distance),
            depth,
          ),
        ]
      : [];
  const tail = (dropped: number) => [
    ...depthTail,
    ...(dropped > 0
      ? ['', `${dropped} more not shown (--all lists them)`]
      : []),
  ];
  const size = (lines: string[]) =>
    lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);

  const full = [header, ...entries.flat(), ...tail(0)];
  if (all || size(full) < OUTPUT_BUDGET_BYTES) return full.join('\n');

  let bytes = size([header, ...tail(entries.length)]);
  const kept = [header];
  let shown = 0;
  for (const entry of entries) {
    bytes += size(entry);
    if (bytes >= OUTPUT_BUDGET_BYTES) break;
    kept.push(...entry);
    shown++;
  }
  return [...kept, ...tail(entries.length - shown)].join('\n');
}

// Which `#` lines continue a comment block depends on the language. In
// Python, Ruby and PHP `#` starts a comment. In Rust only an attribute such as
// `#[derive(Debug)]` sits between a doc comment and its item. Everywhere
// else `#` is code: a C or Swift directive, or a JS private field.
const HASH_COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#)/;
const RUST_COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#!?\[)/;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;
const HASH_COMMENT_FILE = /\.(py|rb|rake|erb|php)$/;

function commentLineFor(file: string): RegExp {
  if (HASH_COMMENT_FILE.test(file)) return HASH_COMMENT_LINE;
  if (file.endsWith('.rs')) return RUST_COMMENT_LINE;
  return COMMENT_LINE;
}

// The comment block directly above a declaration documents it: consecutive
// comment lines with no blank or code line between them and the declaration.
async function firstLineOfSymbolBlock(
  projectRoot: string,
  file: string,
  startLine: number,
): Promise<number> {
  const lines = (await readFile(join(projectRoot, file), 'utf-8')).split('\n');
  const commentLine = commentLineFor(file);
  let first = startLine;
  while (first > 1 && commentLine.test(lines[first - 2])) first--;
  return first;
}

export class AmbiguousReviewSymbol extends Error {}

// The symbol's line range, widened to the comment block directly above it.
export async function symbolRange(
  projectRoot: string,
  file: string,
  symbolParts: string[],
  mode: 'impact' | 'review' | 'direct' = 'impact',
): Promise<{ startLine: number; endLine: number } | undefined> {
  const symbolPath = symbolParts.join('#');
  const { found, symbols } =
    symbolPath === ''
      ? { found: false, symbols: [] }
      : await resolveSourceSymbol(file, symbolPath, projectRoot);
  const [parent, name] =
    symbolParts.length === 2 ? symbolParts : [undefined, symbolPath];
  if (!found) return undefined;
  const matches = symbols.filter((s) => s.name === name && s.parent === parent);
  if (matches.length > 1) {
    if (mode === 'review')
      throw new AmbiguousReviewSymbol(
        'ambiguous symbol: multiple declarations match this path',
      );
    if (mode === 'direct') return undefined;
  }
  const [symbol] = matches;
  if (symbol === undefined) return undefined;
  return {
    startLine: await firstLineOfSymbolBlock(
      projectRoot,
      file,
      symbol.startLine,
    ),
    endLine: symbol.endLine,
  };
}

// A symbol is covered at distance 1 by the sections that link to it and by the
// sections that `@lat` comments inside its line range, or in the comment
// block directly above it, point at. graph-export
// keys a comment as code:<file>:<line> but a symbol link as code:<file>#<symbol>,
// so the two never coincide and the join is the file and line range.
export async function collectSymbolEvidence(
  index: ImpactIndex,
  projectRoot: string,
  query: string,
  mode: 'impact' | 'review' | 'direct' = 'impact',
) {
  const [rawFile, ...symbolParts] = query.split('#');
  const file = normalizeRepositoryPath(rawFile);
  if (!file || symbolParts.length === 0) return undefined;

  const range = await symbolRange(projectRoot, file, symbolParts, mode);
  if (!range) return undefined;

  const name = symbolParts.join('#');
  const symbolNode = `${CODE_NODE_PREFIX}${file}#${name}`;
  const wikiNodes = new Set([symbolNode]);
  for (const node of index.referrersByNode.keys()) {
    if (!node.startsWith(CODE_NODE_PREFIX)) continue;
    const [rawPath, ...parts] = node.slice(CODE_NODE_PREFIX.length).split('#');
    if (parts.join('#') === name && normalizeRepositoryPath(rawPath) === file) {
      wikiNodes.add(node);
    }
  }

  const evidence = new Map<string, Set<string>>();
  const add = (node: string, source: string) => {
    const sources = evidence.get(node) ?? new Set();
    sources.add(source);
    evidence.set(node, sources);
  };
  for (const node of wikiNodes) {
    for (const referrer of index.referrersByNode.get(node) ?? []) {
      add(referrer, 'wiki link');
    }
  }
  const commentPrefix = `${CODE_NODE_PREFIX}${file}:`;
  for (const edge of index.edges) {
    if (edge.type !== 'code-ref' || !edge.from.startsWith(commentPrefix))
      continue;
    const line = Number(edge.from.slice(commentPrefix.length));
    if (line >= range.startLine && line <= range.endLine) add(edge.to, '@lat');
  }

  const direct = [...evidence].flatMap(([node, sources]) => {
    const section = sectionOfNode(index, node);
    return section ? [{ section, sources: [...sources], distance: 1 }] : [];
  });
  const symbol = { file, name };
  if (mode === 'direct') return { symbol, direct, specs: [] };
  const targets = [...evidence.keys()];
  const seen = new Set([...wikiNodes, ...targets]);
  const specs = [
    ...direct,
    ...walkBackwards(index, seen, targets, 2, mode === 'review' ? 2 : Infinity),
  ].filter(({ section }) => index.testSpecFiles.has(section.filePath));
  if (mode === 'review') {
    const rules = new Set(
      direct
        .filter(({ section }) => !index.testSpecFiles.has(section.filePath))
        .map(({ section }) => SECTION_NODE_PREFIX + section.id),
    );
    for (const edge of index.edges) {
      if (
        edge.type !== 'wikilink' ||
        !rules.has(edge.from) ||
        seen.has(edge.to)
      )
        continue;
      const section = sectionOfNode(index, edge.to);
      if (section && index.testSpecFiles.has(section.filePath)) {
        specs.push({ section, distance: 2 });
        seen.add(edge.to);
      }
    }
  }
  return { symbol, direct, specs };
}

export async function reportSpecCoverage(
  index: ImpactIndex,
  projectRoot: string,
  query: string,
  opts: { depth: number; all?: boolean },
): Promise<CmdResult> {
  const evidence = await collectSymbolEvidence(index, projectRoot, query);
  if (!evidence) {
    return {
      output: `error: no symbol matches "${query}" (expected <file>#<symbol>)`,
      isError: true,
    };
  }
  const reached = evidence.specs;

  if (reached.length === 0) {
    return { output: `No test spec covers ${query}.` };
  }
  const header = `${reached.length} test spec${reached.length === 1 ? '' : 's'} covering ${query}`;
  return {
    output: formatReached(reached, header, opts.depth, opts.all === true),
  };
}

export function reportUnreferenced(
  index: ImpactIndex,
  opts: { all: boolean },
): CmdResult {
  const unreferenced = flattenSections(index.sections).filter(
    (s) => !index.referrersByNode.has(`${SECTION_NODE_PREFIX}${s.id}`),
  );
  if (unreferenced.length === 0) {
    return { output: 'Every section is referenced.' };
  }
  const header = `${unreferenced.length} unreferenced section${unreferenced.length === 1 ? '' : 's'}`;
  const lines = unreferenced.map(formatResult);
  if (opts.all) return { output: [header, '', ...lines].join('\n') };

  const tail = (hidden: number) =>
    `${hidden} more unreferenced (--all lists them)`;
  let shown = lines.length;
  const render = () =>
    [
      header,
      '',
      ...lines.slice(0, shown),
      ...(shown < lines.length ? ['', tail(lines.length - shown)] : []),
    ].join('\n');
  while (shown > 0 && Buffer.byteLength(render()) >= OUTPUT_BUDGET_BYTES) {
    shown--;
  }
  return { output: render() };
}

function parseDepth(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_DEPTH;
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
}

// The code symbols the walk passed through: for each `@lat` comment node, the
// innermost symbol whose range holds the comment's line. The walk only adds
// referrers, and a symbol node is never one, so comment nodes are all it sees.
async function collectWalkedSymbols(
  projectRoot: string,
  seen: Set<string>,
): Promise<CodeSymbol[]> {
  const symbols = new Map<string, CodeSymbol>();
  for (const node of seen) {
    if (!node.startsWith(CODE_NODE_PREFIX)) continue;
    const comment = /^(.+):(\d+)$/.exec(node.slice(CODE_NODE_PREFIX.length));
    if (comment === null) continue;
    const symbol = await enclosingSymbol(
      projectRoot,
      comment[1],
      Number(comment[2]),
    );
    if (symbol !== undefined)
      symbols.set(`${symbol.file}#${symbol.name}`, symbol);
  }
  return [...symbols.values()];
}

async function enclosingSymbol(
  projectRoot: string,
  file: string,
  line: number,
): Promise<CodeSymbol | undefined> {
  let innermost: { symbol: CodeSymbol; size: number } | undefined;
  try {
    const content = await readFile(join(projectRoot, file), 'utf-8');
    for (const { name, parent } of await parseSourceSymbols(file, content)) {
      const nameParts = parent ? [parent, name] : [name];
      const range = await symbolRange(projectRoot, file, nameParts);
      if (range === undefined) continue;
      if (line < range.startLine || line > range.endLine) continue;
      const size = range.endLine - range.startLine;
      if (innermost === undefined || size < innermost.size) {
        innermost = { symbol: { file, name: nameParts.join('#') }, size };
      }
    }
  } catch {
    // An unreadable or unparseable file has no enclosing symbol.
  }
  return innermost?.symbol;
}

// The sections linked to callers of the code the walk passed through, minus
// the target and the sections the walk listed.
async function findViaCallerSections(
  index: ImpactIndex,
  projectRoot: string,
  query: string,
): Promise<Section[]> {
  const resolved = resolveSection(index, query);
  if (!('section' in resolved)) return [];
  const target = resolved.section;
  const seen = new Set<string>();
  const reached = walkReferrers(index, target, seen);
  const symbols = await collectWalkedSymbols(projectRoot, seen);
  if (symbols.length === 0) return [];
  const callersBySymbol = await findCallers(projectRoot, symbols, { depth: 1 });
  const callers = [...callersBySymbol.values()].flat();
  if (callers.length === 0) return [];
  const listed = new Set([target.id, ...reached.map((r) => r.section.id)]);
  return (await findSectionsLinkedToSymbols(projectRoot, callers))
    .filter((id) => !listed.has(id))
    .flatMap((id) => index.sectionsById.get(id.toLowerCase()) ?? []);
}

export async function impactCommand(
  ctx: CmdContext,
  query: string | undefined,
  opts: ImpactOptions,
): Promise<CmdResult> {
  const depth = parseDepth(opts.depth);
  if (depth === null) {
    return {
      output: `error: --depth must be a positive integer, got "${opts.depth}"`,
      isError: true,
    };
  }
  if (opts.unreferenced !== true && query === undefined) {
    return {
      output:
        'error: a section argument is required unless --unreferenced is given',
      isError: true,
    };
  }
  const index = await loadImpactIndex(ctx);
  if (opts.unreferenced === true) {
    return reportUnreferenced(index, { all: opts.all === true });
  }
  if (query === undefined) throw new Error('unreachable: query checked above');
  if (opts.specs === true) {
    return reportSpecCoverage(index, ctx.projectRoot, query, {
      depth,
      all: opts.all === true,
    });
  }
  if (opts.callers !== true) {
    return reportImpact(index, query, { depth, all: opts.all === true });
  }
  const hasCallersProvider = readExternalStoreConfigs().some((config) =>
    config.operations.includes('callers'),
  );
  const viaCallers = hasCallersProvider
    ? await findViaCallerSections(index, ctx.projectRoot, query)
    : [];
  const report = reportImpact(index, query, {
    depth,
    all: opts.all === true,
    viaCallers,
  });
  if (hasCallersProvider || report.isError) return report;
  return {
    ...report,
    output: `${report.output}\n\nNo callers provider is configured.`,
  };
}

export function registerImpactCommand(program: Command): void {
  program
    .command('impact')
    .description(
      'List the sections affected if a section changes (ids and file:line only)',
    )
    .argument(
      '[section]',
      'section id to analyse (with --specs: <file>#<symbol>; not used with --unreferenced)',
    )
    .option(
      '--depth <n>',
      `how many hops of referrers to list (default ${DEFAULT_DEPTH})`,
    )
    .option(
      '--specs',
      'list the test specs that cover a code symbol (<file>#<symbol>) through the @lat chain; same output budget and depth',
    )
    .option(
      '--unreferenced',
      'list the sections nothing refers to, as ids and file:line; default output is bounded',
    )
    .option(
      '--callers',
      'also list the sections linked to callers of the code the walk reaches, under "via callers"; needs a callers provider',
    )
    .option(
      '--all',
      'print every result instead of output bounded to the cost of lat section',
    )
    .action(async (query: string | undefined, opts: ImpactOptions) => {
      const ctx = resolveContext(program.opts());
      handleResult(await impactCommand(ctx, query, opts));
    });
}
