# Explanation

Why this system is shaped the way it is, and what the alternatives cost.

Each document here answers a "why", not a "how". The steps that follow from a decision belong in `how-to/`, and the facts it fixes belong in `reference/`.

<!-- lat:index:begin -->
- [Antigravity and Gemini Support](antigravity.md) — How this fork supports Google Antigravity and Gemini CLI agents alongside Claude Code, using non-intrusive lifecycle hooks and unified conventions.
- [Decision Model Rerank](decision-model-rerank.md) — \`lat search --rerank <url>\` asks a decision model whether each candidate section answers the query, and orders the results by its answer. Without the flag, search is unchanged.
- [Fork](fork.md) — How this fork of \[vercel-labs/lat.md\]\(https://github.com/vercel-labs/lat.md\) diverges from upstream, and the rules that keep those divergences cheap to carry.
- [Knowledge Federation](knowledge-federation.md) — Looks up related knowledge from external stores when a tagged section is surfaced to an agent, and folds the results into the \[\[cli#hook#UserPromptSubmit\]\] payload. Driven by the \[\[markdown#Frontmatter#tags\]\] field. Entry point: \[\[src/knowledge/index.ts#federateTags\]\].
- [Memory hook boundaries](memory-hosts.md) — A hook can deliver evidence only when the host identifies the recipient and accepts context. A shell command alone cannot establish whether a file was read or a process failed.
- [Multi-QA Search Model](multi-qa-search-model.md) — Local search embeds with \`sentence-transformers/multi-qa-MiniLM-L6-cos-v1\`, downloaded by \`lat init\` or on first use. The bundled all-MiniLM-L6-v2 stays as the fallback and as the model every older index keeps.
- [Publishing](fork-publishing.md) — The fork publishes **\`@plebeiantech/lat.md\`** to public npm and attaches the same tarball to a GitHub Release. It never publishes under the name \`lat.md\`, which is upstream's.
- [Shared project evidence](shared-memory.md) — How hooks route observations between agents and how local permission controls access to session history.
- [The upstream guard](upstream-guard.md) — A checker that compares the working tree against the sync point and fails when the diff touches an upstream file that \`fork-upstream-allowlist.tsv\` does not name. It is what turns \[\[fork#Keeping the diff small\]\] from prose into a build step.
- [Untrusted Content](untrusted-content.md) — Framing and sanitization for repository text placed in front of a model. Implementation: \[\[packages/core/src/untrusted.ts\]\].
<!-- lat:index:end -->
