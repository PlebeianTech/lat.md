---
lat:
  require-code-mention: true
---

# Review CLI

Tests in [[tests/fork-review.test.ts]] cover the pre-edit lookup described in [[cli#CLI#review]].

## Reports distinct authored evidence and linked specs

A rule tied to the symbol by both a wiki link and an adjacent `@lat:` comment appears once with both sources. Specs linked in either direction appear once with their locations.

## Looks up callers only on request

The configured provider receives a request only with `--callers`. Its callers' linked sections carry a caller label, and the command reports the unknown index revision.

## Keeps authored evidence if caller lookup fails

An empty provider response reports no callers. An invalid response reports that lookup is unavailable and leaves the authored results visible.

## Distinguishes invalid symbols from unlinked symbols

An unknown symbol exits with status 1 and prints a fixed diagnostic with the expected `<file>#<symbol>` syntax. A source symbol with no links returns a successful result with a message describing the gap.

## Bounds the output in UTF-8 bytes

A project with enough multibyte excerpts to exceed the output budget still returns a complete spec location and an omitted-result count within the budget.

## Bounds graph traversal

Review stops expanding referrers at two hops. Caller evidence uses only direct links.

The review index skips the repository-wide comment-to-symbol join. The default impact index includes it.

## Hints after a focused source read

A narrow read of one source symbol suggests the command once per session. A read spanning multiple symbols produces no review hint.

## Translates structured reads from CLI hooks

Each CLI returns advice in its native hook envelope. Antigravity keeps the original read output. Codex recognizes MCP text reads with a head limit and skips shell calls. Gemini supports inclusive line ranges and legacy zero-based offsets.
