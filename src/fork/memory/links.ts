import type { ImpactIndex } from '../../cli/impact.js';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PARSER_CACHE_VERSION } from '@plebeiantech/lat.md-core/parser-cache';
import { plainStyler } from '@plebeiantech/lat.md-core/context';
import type { Section } from '@plebeiantech/lat.md-core/lattice-model';
import { normalizeRepositoryPath } from '@plebeiantech/lat.md-core/repository-path';
import { projectPath, providerKey, type MemoryScope } from './scope.js';
import type { MemoryDb } from './db.js';

type Location = Pick<Section, 'id' | 'filePath' | 'startLine'>;
export interface Links {
  generation: string;
  symbol: { file: string; name: string };
  direct: { section: Location; sources: string[] }[];
  specs: { section: Location }[];
}

// Review mode follows comments only in the selected file. Any document can
// introduce a new link, rename a heading or make a short reference ambiguous.
export function linkGeneration(
  scope: MemoryScope,
  target: string,
  deadline: number,
  size?: { entries: number; bytes: number },
): string | null {
  if (process.env.GIT_INDEX_FILE !== undefined) return null;
  try {
    const file = normalizeRepositoryPath(target.split('#')[0]);
    if (Date.now() >= deadline || !file || !projectPath(scope, file))
      return null;
    const hash = createHash('sha256')
      .update('review-v1:' + PARSER_CACHE_VERSION)
      .update(process.env._LAT_DISABLE_RG ?? '');
    function stamp(path: string) {
      if (Date.now() >= deadline) throw new Error('deadline');
      const s = lstatSync(resolve(scope.root, path), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (s?.isSymbolicLink()) throw new Error('symlink');
      hash.update(
        JSON.stringify([
          path,
          String(s?.ino),
          String(s?.size),
          String(s?.mtimeNs),
          String(s?.ctimeNs),
        ]),
      );
      return s;
    }
    function docs(dir: string) {
      for (const entry of readdirSync(join(scope.root, dir), {
        withFileTypes: true,
      }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (Date.now() >= deadline) throw new Error('deadline');
        if (size) size.entries++;
        const path = join(dir, entry.name);
        if (
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          entry.name !== 'node_modules'
        )
          docs(path);
        else if (entry.name.endsWith('.md') || entry.name === '.gitignore') {
          const stat = stamp(path);
          if (!stat?.isFile()) throw new Error('not a document');
          if (size) size.bytes += Number(stat.size);
        }
      }
    }
    stamp(file);
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      // Nested projects can hide this file's comments from the parent scan.
      if (
        dir !== '.' &&
        lstatSync(join(scope.root, dir, 'lat.md'), {
          throwIfNoEntry: false,
        })?.isDirectory()
      )
        return null;
      for (const config of [
        '.gitignore',
        '.ignore',
        '.rgignore',
        '.lat-ui-build',
      ])
        stamp(join(dir, config));
      if (dir === '.') break;
    }
    const git = join(scope.root, '.git');
    const metadata = lstatSync(git, { throwIfNoEntry: false });
    if (metadata?.isDirectory()) stamp('.git/index');
    else if (metadata?.isFile() && metadata.size < 4096) {
      const dir = readFileSync(git, 'utf8')
        .trim()
        .match(/^gitdir: (.+)$/)?.[1];
      if (!dir) return null;
      stamp(resolve(scope.root, dir, 'index'));
    }
    if (!lstatSync(join(scope.root, 'lat.md')).isDirectory()) return null;
    docs('lat.md');
    return hash.digest('hex');
  } catch {
    return null;
  }
}

async function documentIndex(projectRoot: string, deadline: number) {
  const { buildGraph, loadWorkingTreeFiles } =
    await import('../../graph-export.js');
  const { buildImpactIndex, findTestSpecFiles } =
    await import('../../cli/impact.js');
  const { parseSections } = await import('@plebeiantech/lat.md-core/lattice');
  if (Date.now() >= deadline) return;
  const files = await loadWorkingTreeFiles(
    join(projectRoot, 'lat.md'),
    projectRoot,
  );
  const sections: Section[] = [];
  for (const { relPath, content } of files) {
    if (Date.now() >= deadline) return;
    sections.push(
      ...parseSections(join(projectRoot, relPath), content, projectRoot),
    );
  }
  if (Date.now() >= deadline) return;
  const graph = await buildGraph(files, projectRoot, false);
  return buildImpactIndex(sections, graph.edges, findTestSpecFiles(files));
}

export async function buildLinks(
  scope: MemoryScope,
  target: string,
  generation: string,
  onBuild?: (index: ImpactIndex, generation: string) => void | Promise<void>,
  documentDeadline?: number,
): Promise<Links | undefined> {
  const { loadImpactIndex, collectSymbolEvidence } =
    await import('../../cli/impact.js');
  const projectRoot = scope.root;
  const index =
    documentDeadline !== undefined
      ? await documentIndex(projectRoot, documentDeadline)
      : await loadImpactIndex(
          {
            projectRoot,
            latDir: join(projectRoot, 'lat.md'),
            mode: 'cli',
            styler: plainStyler,
          },
          { joinCommentSymbols: false },
        );
  if (
    !index ||
    (documentDeadline !== undefined && Date.now() >= documentDeadline)
  )
    return;
  await onBuild?.(index, generation);
  const evidence = await collectSymbolEvidence(
    index,
    projectRoot,
    target,
    'review',
  );
  if (!evidence) return;
  const location = ({ id, filePath, startLine }: Section) => ({
    id,
    filePath,
    startLine,
  });
  return {
    generation,
    symbol: evidence.symbol,
    direct: evidence.direct.map(({ section, sources }) => ({
      section: location(section),
      sources,
    })),
    specs: evidence.specs.map(({ section }) => ({
      section: location(section),
    })),
  };
}

function indexed(db: MemoryDb) {
  return db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_links'",
    )
    .get();
}
export function readLinks(
  db: MemoryDb,
  scope: MemoryScope,
  target: string,
  generation: string,
  deadline: number,
): Links | null {
  if (!indexed(db)) return null;
  const row = db
    .prepare(
      'SELECT value FROM review_links WHERE scope=? AND target=? AND generation=? AND expires>?',
    )
    .get(scope.key, target, generation, Date.now());
  if (!row || generation !== linkGeneration(scope, target, deadline))
    return null;
  return JSON.parse(String(row.value));
}

// Called inside the lease owner's publication transaction.
export function publishLinks(
  db: MemoryDb,
  scope: MemoryScope,
  value: Links,
  deadline: number,
): boolean {
  const { file, name } = value.symbol;
  const target = file + '#' + name;
  if (
    !value.generation ||
    linkGeneration(scope, target, deadline) !== value.generation
  )
    return false;
  db.exec(`CREATE TABLE IF NOT EXISTS review_links(scope TEXT,target TEXT,generation TEXT,value TEXT,expires INTEGER,PRIMARY KEY(scope,target));
 CREATE TABLE IF NOT EXISTS review_edges(scope TEXT,target TEXT,subject TEXT,neighbor TEXT,PRIMARY KEY(scope,subject,neighbor,target));
 CREATE INDEX IF NOT EXISTS review_target ON review_edges(scope,target)`);
  db.prepare('INSERT OR REPLACE INTO review_links VALUES(?,?,?,?,?)').run(
    scope.key,
    target,
    value.generation,
    JSON.stringify(value),
    Date.now() + 3600000,
  );
  db.prepare('DELETE FROM review_edges WHERE scope=? AND target=?').run(
    scope.key,
    target,
  );
  const edge = db.prepare('INSERT OR IGNORE INTO review_edges VALUES(?,?,?,?)');
  for (const { section } of [...value.direct, ...value.specs]) {
    for (const source of [file, target]) {
      for (const dest of [section.id, section.filePath]) {
        edge.run(scope.key, target, source, dest);
        edge.run(scope.key, target, dest, source);
      }
    }
  }
  return true;
}

export function expandSubjects(
  db: MemoryDb,
  scope: MemoryScope,
  subjects: string[],
  limit: number,
  deadline: number,
): string[] {
  const result = new Set(subjects.slice(0, limit));
  if (
    !result.size ||
    result.size >= limit ||
    Date.now() >= deadline ||
    !indexed(db)
  )
    return [...result];
  const rows =
    db.prepare(`SELECT target,neighbor,generation FROM review_edges JOIN review_links USING(scope,target)
 WHERE scope IN (?,?,?) AND subject=? AND expires>? ORDER BY neighbor,target LIMIT ?`);
  const cli = providerKey(scope.projectKey, 'cli');
  const generations = new Map<string, string | null>();
  for (const subject of subjects) {
    if (Date.now() >= deadline || result.size >= limit) break;
    for (const row of rows.all(
      scope.key,
      scope.key + ':docs',
      cli,
      subject,
      Date.now(),
      limit,
    )) {
      if (Date.now() >= deadline || result.size >= limit) break;
      const target = String(row.target);
      if (!generations.has(target))
        generations.set(target, linkGeneration(scope, target, deadline));
      if (row.generation && generations.get(target) === row.generation)
        result.add(String(row.neighbor));
    }
  }
  return [...result];
}
