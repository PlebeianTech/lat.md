import { createHash } from 'node:crypto';
import { readReviewTarget } from '../read-review-advice.js';
import type { Evidence } from './delivery.js';
import type { ExtensionInput } from './pipeline.js';
import { lookupReview } from './review.js';
import { projectPath } from './scope.js';

export async function autoReview(input: ExtensionInput): Promise<Evidence[]> {
  const remaining = input.deadline - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<Evidence[]>((resolve) => {
      timer = setTimeout(() => resolve([]), remaining);
    });
    return await Promise.race([references(input), timeout]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function references({
  scope,
  event,
  deadline,
}: ExtensionInput): Promise<Evidence[]> {
  if (!event.read || !scope.recipient || Date.now() >= deadline) return [];
  const selected = await readReviewTarget(event.read);
  if (
    !selected ||
    selected.projectRoot !== scope.root ||
    Date.now() >= deadline
  )
    return [];
  const { target } = selected;
  const links = await lookupReview(scope, target, deadline);
  if (!links || Date.now() >= deadline) return [];
  const revision = links.generation;
  const tests = new Set(links.specs.map(({ section }) => section.id));
  const rules = links.direct.filter(({ section }) => !tests.has(section.id));
  const result: Evidence[] = [];
  for (const { section } of [
    ...rules.slice(0, 1),
    ...links.specs,
    ...rules.slice(1),
  ]) {
    if (Date.now() >= deadline || result.length >= 32) break;
    const { id: ref, filePath: path, startLine: line } = section;
    if (
      !path.startsWith('lat.md/') ||
      !path.endsWith('.md') ||
      projectPath(scope, path) !== path ||
      !ref.startsWith(path.slice(0, -3) + '#') ||
      !Number.isSafeInteger(line) ||
      line < 1
    )
      continue;
    const id = createHash('sha256')
      .update(JSON.stringify([target, revision, ref]))
      .digest('hex');
    result.push({
      kind: 'review',
      id,
      target,
      revision,
      section: ref,
      path,
      line,
      test: tests.has(ref),
    });
  }
  return result;
}
