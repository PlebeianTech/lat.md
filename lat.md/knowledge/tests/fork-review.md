---
lat:
  require-code-mention: true
---

# Review CLI

Tests in [[tests/fork-review.test.ts]] cover the pre-edit lookup described in [[cli#CLI#review]].

## Reports distinct authored evidence and linked specs

A rule tied to the symbol by both a wiki link and an adjacent `@lat:` comment appears once with both sources. A spec that links to the rule appears with its location.

## Looks up callers only on request

The configured provider receives a request only with `--callers`. Its callers' linked sections carry a caller label, and the command reports the unknown index revision.

## Keeps authored evidence if caller lookup fails

An empty provider response reports no callers. An invalid response reports that lookup is unavailable and leaves the authored results visible.

## Distinguishes invalid symbols from unlinked symbols

An unknown symbol returns an error. A source symbol with no links returns a successful result with a message describing the gap.

## Bounds the output in UTF-8 bytes

A project with enough multibyte excerpts to exceed the output budget still returns a complete spec location and an omitted-result count within the budget.
