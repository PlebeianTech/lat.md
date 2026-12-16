# Markdown

Extensions to standard markdown used in `lat.md` files.

## Tables

GitHub-flavored pipe tables are parsed as structured rows and cells, so `lat ui` renders semantic, horizontally scrollable HTML tables instead of pipe-delimited text.

Table syntax is supported by the shared [[parser#Tables|parser extension]], including inline Markdown inside cells.

Document and search-preview table cells have a minimum width in [[view/src/styles.css]] to keep narrow columns readable. Tables scroll horizontally when their columns cannot fit in the available space.

## Strikethrough

GitHub-flavored single- or double-tilde delimiters render obsolete text with semantic `del` markup while preserving the authored delimiters during serialization.

## Task Lists

GitHub-flavored checked and unchecked list markers render as accessible, read-only checkboxes while remaining ordinary Markdown list structure for parsing and serialization.

## Bare Autolinks

GitHub-flavored bare HTTP(S), `www.`, and email addresses become links without requiring angle brackets or explicit Markdown link syntax.

## Safe HTML

GitHub-compatible HTML elements render through a strict allowlist, enabling constructs such as `details`, `summary`, `sub`, `sup`, and `picture` without allowing scripts or event handlers.

Raw HTML is parsed before sanitization. Relative HTML image and link URLs use the same document-relative routing as Markdown images and links. Unsafe elements, URL protocols, and attributes are removed, while `details` may preserve its boolean `open` state for authored expanded sections.

## Alerts

GitHub alert blockquotes for `NOTE`, `TIP`, `IMPORTANT`, `WARNING`, and `CAUTION` render as labeled callouts with distinct semantic colors while retaining ordinary blockquote source syntax.

## Footnotes

GitHub footnote references and definitions render as linked superscripts, a notes section, and return links while retaining their labels and definitions during serialization.

## Emoji Shortcodes

GitHub-style `:name:` emoji shortcodes render as accessible Unicode emoji or GitHub's custom emoji images, while unknown names and source serialization remain unchanged.

## Fenced Code Highlighting

Fenced code blocks support the full bundled Highlight.js language set and aliases through safe server-side Lowlight trees. Unknown labels remain plain code.

[[src/view/highlight.ts#highlightCode]] matches labels case-insensitively and preserves Lat's `shell` alias for Bash scripts. [[src/view/highlight.ts#highlightSource]] uses file extensions as language labels, with unrecognized extensions rendered as plain text.

## Math

GitHub-style inline dollar delimiters, display dollar blocks, and `math` fences render as accessible KaTeX while retaining their authored math syntax during parsing and serialization.

## Mermaid Diagrams

GitHub-style `mermaid` fences render as React-owned SVG trees in the browser through Mermaid's strict security mode, with the escaped source retained as a readable fallback when loading or rendering fails.

Flowchart and sequence diagrams use theme-aware neutral surfaces, subdued outlines and arrowheads, and contrasting labels instead of Mermaid's white node fills. Flowchart connectors use smooth curves; solid and dashed message arrows retain their meaning. The same palette applies inline and in fullscreen and follows the system color scheme.

The viewer parses Mermaid's SVG as inert HTML so multiline HTML labels retain their line breaks, then filters elements and properties before creating React nodes. [[tests/markdown-rich-fence.test.ts]] exercises rendering multiline labels.

Rendered diagrams offer a full-screen expand icon in [[view/src/MarkdownRichFence.tsx#MermaidFence]]. It overlays the top-right corner without reserving layout space. It appears on diagram hover or keyboard focus on non-touch devices and stays visible on touch devices, at 70% opacity until directly hovered or keyboard-focused. It opens a viewport-sized modal and fits the SVG to the available space. Close or Escape returns to the inline diagram; native dialog behavior confines keyboard focus and restores it to the opener. [[tests/markdown-rich-fence.test.ts]] checks opening and closing the modal without duplicating SVG IDs or rendering Mermaid again.

Fullscreen charts combine zoom buttons, a percentage indicator, **Fit to screen**, **View raw**, and **Close full screen** in one bottom toolbar in [[view/src/MarkdownRichFence.tsx#MermaidViewport]]. Zoom ranges from 30% of the fitted size to ten times that size, with smaller charts centered in the viewport. Fit or a double-click on the chart resets to 100%. Users can scroll or drag to pan, pinch on a trackpad or touchscreen to zoom around the gesture position, or use plus/minus and zero while the viewport is focused. Ctrl-wheel zooms; ordinary wheel and two-finger scrolling retain native panning. Safari trackpad gestures are handled alongside wheel and touch-pointer events. A clickable overview appears at the bottom right when zoomed, with a draggable rectangle marking the visible area. Dragging the rectangle pans the chart while preserving the grab position and clamps at the chart edges. On smaller screens it sits above the toolbar to avoid overlap. Its SVG IDs and references are isolated from the main chart without rerunning Mermaid. Raw view keeps the source toggle and close controls in the bottom toolbar while hiding zoom controls. Switching between raw and chart preserves zoom and scroll position; reopening fullscreen or reloading restores the last saved view. Zoom and scroll position persist in local storage, keyed by page path and a fingerprint of the diagram source; changed diagrams start fitted. Invalid or unavailable storage falls back to fit. [[view/specs#Mermaid fullscreen navigation]] covers navigation and reset behavior.

The same overlay places **View raw** before the fullscreen control. It replaces the chart with its original Mermaid source as escaped, selectable code directly inside the existing panel, without a nested border. **View chart** restores the existing SVG without another render. The toggle also works in fullscreen and preserves its state when opening or closing the modal; changing the source resets to the chart.

### Readability checks

[[packages/core/src/mermaid-readability.ts#analyzeMermaidDiagrams]] uses imported Mermaid parsing and Dagre layout to advise on flowchart size and estimate fitted label readability in [[cli#check#diagrams]].

[[packages/core/src/mermaid-worker.ts#analyze]] runs Mermaid's parser, configuration preprocessing, and flowchart database API. Distinct node ids count toward [[packages/core/src/mermaid-readability.ts#MERMAID_MAX_BOXES|the maximum box count]]; repeated references and subgraph containers do not add boxes. Counts above the limit warn and offer optional suggestions to re-align or split the chart into smaller diagrams focused on individual processes or concepts. Such charts skip layout work because the size warning already suggests restructuring.

[[packages/core/src/mermaid-worker.ts#estimateReadability]] passes Mermaid's normalized nodes, edges, link lengths, and configured spacing to the imported `dagre-d3-es` layout engine used by Mermaid. Dagre owns ranking, branching, cycles, and edge-label placement; Lat does not maintain a Mermaid grammar or a graph-layout algorithm. Lat supplies approximate label and node dimensions, then scales the configured font by the ratio of [[packages/core/src/mermaid-readability.ts#MERMAID_CONTENT_WIDTH|available diagram width]] to estimated layout width. Estimates below [[packages/core/src/mermaid-readability.ts#MERMAID_MIN_READABLE_FONT_SIZE|the readability threshold]] warn with a located size estimate and suggestions to use `TB`/`TD`, shorten labels, or split the chart.

Font sizing remains an estimate, not a browser measurement or a guarantee at every viewport. It applies to flat horizontal flowcharts with ordinary labels and default Dagre layout. Subgraphs, Markdown auto-wrapping, custom styling, image/icon nodes, non-pixel font units, and other layout engines retain box counting but skip font estimates. Other Mermaid diagram types are parsed but not size-checked. Upstream syntax errors and source exceeding [[packages/core/src/mermaid-readability.ts#MERMAID_MAX_SOURCE_LENGTH|the input bound]] remain errors.

Size and readability findings are non-failing warnings. Each warning explains that a standalone `%% lat-lint: ignore` comment inside that Mermaid fence suppresses its advice. [[packages/core/src/cli/check.ts#checkDiagrams]] recognizes the marker with optional indentation and trailing whitespace; syntax and input-bound errors remain visible.

The command batches fences into a lazy, bounded worker. JSDOM supplies the DOM required by Mermaid's sanitizer without browser execution, script execution, or remote resource loading. Mermaid configuration resets between diagrams; the worker terminates after each command and leaves host globals untouched. [[packages/core/package.json]] pins build-time Mermaid and Dagre versions because the graph-data adapter uses Mermaid's lower-level database API. The [[package-distribution#Dependency Boundary#Mermaid validation bundle|generated worker bundle]] ships their required code without installing their dependency trees; no upstream source is vendored into the repository; [[tests/check-diagrams]] and [[tests/distribution-tests#Core ships parser and worker assets]] cover compatibility and production installation.

[[packages/core/src/markdown-analysis.ts#extractMermaidFences]] retains only source and line facts from actual Mermaid code nodes, including nested Markdown containers, in the shared versioned parser cache. Commands without Mermaid fences do not start the diagram worker.

## GeoJSON and TopoJSON Maps

GitHub-style `geojson` and `topojson` fences render supplied geometry over an OpenStreetMap basemap from OpenFreeMap, with pan, zoom, and automatic data bounds.

The browser loads the hosted vector style and tiles only when a map fence is present. If that service is unavailable, MapLibre keeps the geometry interactive over a local grid fallback; attribution remains visible whenever OpenFreeMap data is used.

Before first client paint, the source fallback becomes a fixed-height loading shell. Renderer and module-load failures restore escaped source with a retry action; rejected lazy imports are evicted so Retry performs a fresh load.

## ASCII STL Models

GitHub-style `stl` fences parse ASCII STL into responsive, centered, automatically framed 3D models that can be rotated and zoomed in the browser without external services.

## GitHub Surface Boundaries

Lat documents follow GitHub's repository-file Markdown surface. Conversation-only issue, pull-request, commit, mention, color-chip, task-unfurl, custom-autolink, and code-permalink enrichments remain literal text or ordinary URLs.

Those enrichments depend on live GitHub repository, account, permission, or issue metadata and are not part of portable document syntax. GitHub itself does not create issue or pull-request autolinks or code-snippet embeds in repository Markdown files.

## Wiki Links

Obsidian-style links: `[[target]]` or `[[target|alias]]`. Uses `|` as the alias divider.

Targets are section ids — hierarchical paths like `lat.md/dev-process#Testing#Running Tests`. The vault root is the project directory (the parent of `lat.md/`), so all markdown section ids include the `lat.md/` prefix. Wiki links can also reference [[markdown#Wiki Links#Repository Path Links|repository paths]] and [[markdown#Wiki Links#Source Code Links|source symbols]].

Validated by [[cli#check#md]].

### Resolution Rules

Aligned with Obsidian conventions:

- **`[[foo]]`** or **`[[foo.md]]`** — link to the **file** `foo.md`. Resolves to the root section of that file. Does not search section headings.
- **`[[foo#Bar]]`** or **`[[foo.md#Bar]]`** — heading `Bar` in file `foo.md`. The path after `#` must be an exact heading chain — no intermediate headings can be omitted.
- **`[[path/foo#Bar]]`** — fully qualified: file `path/foo.md`, heading `Bar`.

The `.md` extension is optional in local Markdown links and is removed during resolution. Lat prefers and emits the cleaner extensionless form; both spellings resolve to the same canonical section id. Explicit extensions remain required for source code and other non-Markdown files.

Heading segments accept either their literal Obsidian form (`Some Section!`) or their GitHub slug (`some-section`). Resolution always returns and displays the canonical literal-heading section id, so existing links and CLI output remain unchanged. Literal matches win if the two forms collide.

### Short Path Disambiguation

Short refs are supported for markdown files inside `lat.md/` only. When a file stem is unique across the vault, it can be used without its directory prefix.

For example, `[[setup#Install]]` resolves to `lat.md/guides/setup#Install` if `setup.md` only exists under `lat.md/guides/`.

When multiple files share the same stem (e.g. `alpha/notes.md` and `beta/notes.md`), the short form is ambiguous — [[cli#check#md]] reports an error listing all candidates. If the referenced section exists in only one file, the error suggests the specific fix.

Source code references (e.g. `[[packages/core/src/config.ts#getConfigDir]]`) always require the full path — no short refs for source files.

Resolution is handled by [[packages/core/src/lattice-model.ts#resolveRef]]. See [[parser#Short Ref Resolution]] for implementation details.

### Repository Path Links

Wiki links without a fragment may target any existing file or directory beneath the project root, even when Lat cannot parse or render its format.

- **`[[schema.sql]]`** — a file with an otherwise unsupported extension
- **`[[CHANGELOG]]`** — an extensionless file
- **`[[src/components]]`** — a directory
- **`[[packages/core/src/config.ts]]`** — a supported source file without selecting a symbol

Repository paths are project-root-relative. Lat normalizes wiki-link path separators, rejects absolute paths and `..` escapes, and follows symlinks only when their resolved target remains within the project root.

[[packages/core/src/repository-path.ts#normalizeRepositoryPath]] owns lexical normalization, while [[packages/core/src/repository-path.ts#inspectRepositoryPath]] resolves the filesystem target and enforces the real-path boundary.

The UI opens these targets through [[src/view/repository.ts#repositoryPathLink]]: Markdown outside the vault as a project preview, a vault directory as its index document, vault files as resources, and any other UTF-8 text file in the code viewer. Project directories, binary files, and targets excluded from publication validate but have no view; they render as a plain label without a destination.

A `#fragment` requires either a `lat.md/` section target or a supported source file; directories, extensionless files, and unsupported file formats cannot have fragments.

### Source Code Links

Wiki links can reference symbols in TypeScript, JavaScript, Python, Ruby, Dart, Java, Rust, Go, C, PHP, and Swift source files:

- **`[[packages/core/src/config.ts#getConfigDir]]`** — the `getConfigDir` function in `src/config.ts`
- **`[[src/server.ts#App#listen]]`** — the `listen` method on class `App` in `src/server.ts`
- **`[[src/greeter.rb#Greeter#greet]]`** — the `greet` method on class `Greeter` in Ruby
- **`[[lib/tasks/app.rake#db#migrate]]`** — the `migrate` task inside namespace `db` in Rake
- **`[[lib/service.dart#Greeter#greet]]`** — the `greet` method on class `Greeter` in Dart
- **`[[src/Greeter.java#Greeter#greet]]`** — the `greet` method on class `Greeter` in Java
- **`[[src/lib.rs#Greeter#greet]]`** — the `greet` method on struct `Greeter` in Rust
- **`[[src/app.go#Greeter#Greet]]`** — the `Greet` method on type `Greeter` in Go
- **`[[app/Services/Payments/StripeGateway.php#StripeGateway#verifyKey]]`** — the `verifyKey` method on class `StripeGateway` in PHP
- **`[[src/app.h#Greeter]]`** — the `Greeter` struct in a C header
- **`[[src/app.h#Greeter#prefix]]`** — the `prefix` field of struct `Greeter` in C
- **`[[packages/core/src/config.ts]]`** — link to the file itself (no symbol)

Supported extensions: `.c`, `.dart`, `.erb`, `.go`, `.h`, `.java`, `.js`, `.jsx`, `.php`, `.py`, `.rake`, `.rb`, `.rs`, `.swift`, `.ts`, `.tsx`. The typed [[packages/core/src/source-formats.ts#SOURCE_FILE_EXTENSIONS]] registry governs source-link parsing, external source validation, and `@lat:` code-mention scanning.

Swift symbols: functions, classes, structs, actors, protocols, enums and cases, properties, type aliases, associated types, initializers, deinitializers, and subscripts. Members use `[[src/App.swift#Greeter#greet]]`; special members use `#Greeter#init`, `#Greeter#deinit`, and `#Greeter#subscript`. Extensions contribute members under the extended type name. Nested types resolve standalone and under their enclosing type; their members use the standalone type name. Overloads resolve by base name, escaped identifiers omit backticks, and definition ranges include attributes. Function-local declarations are excluded. Swift `// @lat:` comments are scanned. Tests: [[tests/swift-source-parser]].

Python symbols: functions, classes, methods, module-level variables. Decorated definitions (`@decorator`) are unwrapped transparently — `[[file.py#my_func]]` resolves whether or not `my_func` has decorators, and `# @lat:` comments placed between decorators and the `def`/`class` line are scanned normally.

Ruby, Rake, and ERB symbols: classes, modules, methods, singleton methods (`def self.method`), constants, scoped declarations (`A::B`), and Rake tasks and namespaces (`task`, `multitask`, `file`, `namespace`). Methods support Ruby conventions including predicates (`valid?`), mutating methods (`save!`), setters (`count=`), and operators (`==`, `[]`). Scoped definitions resolve standalone and qualified. `# @lat:` and `<%# @lat:` comments in `.rb`, `.rake`, and `.erb` files are scanned like other hash-commented languages. ERB templates isolate `<% ... %>` code blocks while preserving line numbers and column offsets.

Dart symbols: functions, getters, setters, classes, constructors, fields, mixins, named extensions, enums and values, extension types, type aliases, and top-level variables. Nested members use `[[file.dart#Type#member]]`; named constructors use their suffix (`#Type#named`), while unnamed constructors use the class name (`#Type#Type`). Operators retain Dart spelling, such as `[[file.dart#Greeter#operator ==]]`. Annotations are included in definition ranges, and `// @lat:` comments are scanned like other C-style source comments.

Java symbols: classes, interfaces, enums, records, annotation types, constructors, methods, fields, constants, enum values, record components, and annotation elements. Nested types resolve standalone and as `[[file.java#Outer#Inner]]`; their members use the standalone type, such as `[[file.java#Inner#method]]`, because source paths support two symbol levels. Ordinary and compact constructors use the enclosing type name. Annotations are included in source ranges, and overloads resolve by name like other languages.

Rust symbols: functions, structs, enums, traits, impl methods, consts, statics, type aliases. Methods are resolved via `impl` blocks — `[[file.rs#Type#method]]` matches any `impl Type { fn method() }` or `impl Trait for Type { fn method() }`.

Go symbols: functions, types (structs, interfaces, type aliases), methods (with receiver), consts, vars. Methods are resolved via receiver type — `[[file.go#Type#Method]]` matches `func (t *Type) Method()`.

PHP symbols: classes, interfaces, traits, enums, enum cases, methods, constants, properties, constructor-promoted properties, top-level functions, and top-level constants. Namespaces are omitted from symbol paths; `.blade.php` templates are tolerated as best-effort PHP input.

Both namespace syntaxes and global namespace blocks are traversed, as are conditional declaration containers. Anonymous class and closure members are not exposed. Promoted properties are extracted from syntax nodes, including untyped and by-reference parameters. Definition ranges preserve attributes, modifiers, and property hooks; promoted properties use their individual parameter ranges. Tests: [[tests/php-source-parser#PHP Source Parser]].

C symbols: functions (including pointer-returning like `char *func()`), structs, struct fields/members, enums, enum values (including anonymous enums and `typedef enum` members), typedefs, `#define` macros (both object-like and function-like), variables (including arrays). Struct fields are resolved via the parent struct — `[[file.h#Struct#field]]` matches any `field_declaration` inside `struct Struct { ... }`, including fields nested inside anonymous unions and structs. Enum values can be referenced standalone (`[[file.h#GREEN]]`) or qualified by their enum name (`[[file.h#Color#GREEN]]`); both forms work for named enums, `typedef enum`, and named `typedef enum`. Both `.c` and `.h` files are supported — include guards (`#ifndef`/`#endif`) are walked through transparently.

Source code is parsed lazily with tree-sitter (via `web-tree-sitter`). Only files referenced by wiki links are analyzed—there is no up-front scan—and unchanged AST-free symbol tables are reused through [[architecture-analysis#Persistent cache]]. [[cli#check#md]] validates that the file exists and the symbol is defined.

### Strict vs Lenient Contexts

**Strict** — `lat check` and `lat refs` use `resolveRef()` directly. Links must resolve unambiguously to a known section. Ambiguous or broken links are errors.

**Lenient** — `lat locate` and `lat expand` use `findSections()`, which applies tiered matching (exact → file stem → subsection tail → fuzzy). These commands are for interactive exploration and accept approximate queries.

## Relative Links

Ordinary markdown links (`[text](path)`) to local files are validated for existence, so a moved or deleted file is caught the same way a stale `[[wiki link]]` is.

Targets resolve against the containing file's directory. A link that leaves `lat.md/` (`../../AGENTS.md`) is checked like any other. Inline links, images, and reference definitions (`[id]: ./path.md`) all participate; code samples and bracket-like text in raw HTML do not.

Ordinary relative links to Markdown outside the vault open rendered project previews; other text files open the UI's code viewer, including files not yet added to Git. Paths resolve from the containing Markdown file; source-symbol fragments and query parameters are preserved. Swift, shell scripts, configuration files, and extensionless text can be viewed without symbol-parser support. Binary files are rejected; resources inside the vault retain their existing routes.

Non-Markdown files stored inside `lat.md/` are valid only when ordinary Markdown links or images reference them. The live browser serves these contained resources and static exports copy only those the rendered documents use.

Fragments targeting Markdown files must match a GitHub-style heading id. GitHub lowercases headings, removes punctuation, replaces spaces with hyphens, and suffixes duplicate ids with `-1`, `-2`, and so on. Bare fragments target the containing file and are validated the same way.

Full (`[text][id]`), collapsed (`[id][]`), and shortcut (`[id]`) references without a matching definition are errors. Literal bracketed prose must escape its opening bracket (`\[id]`), keeping link intent explicit in Lat's strict Markdown dialect.

Destinations that are not local paths are skipped and never reported:

- **Any URI scheme** — `https:`, `mailto:`, and a Windows absolute path like `C:/notes.md`.
- **Root-absolute and protocol-relative** — `/img/logo.png`, `//example.com/x`. Ambiguous between a site root and the filesystem root.

A `?query` is dropped before resolving. Fragments on non-Markdown targets are ignored because they are not heading ids.

Local paths must use `/` separators on every operating system. Literal and
percent-encoded backslashes are rejected because GitHub treats them as filename
characters rather than Windows path separators. This restriction does not
apply to lat wiki links or code references. Diagnostics display filesystem
paths with `/` separators on every operating system.

Validated by [[cli#check#links]].

## Leading Paragraph

Every section must have a leading paragraph — at least one sentence immediately after the heading, before any child headings.

The first paragraph must be ≤250 characters (excluding `[[wiki link]]` content). It serves as the section's overview for search results, command output, and RAG context. Subsequent paragraphs can go into detail.

Validated by [[cli#check#sections]].

## Frontmatter

`lat.md` files support YAML frontmatter for per-file configuration:

```yaml
---
lat:
  require-code-mention: true
---
```

Every field below nests under the top-level `lat:` mapping shown above. A field written at the document root instead (no `lat:` wrapper) is silently ignored by every check it would otherwise turn on, and `lat check` now reports it as an error naming the field and showing the fix.

### require-code-mention

When set to `true`, [[cli#check#code-refs]] ensures every leaf section (sections with no children) in the file has a corresponding `// @lat: [[...]]` reference in source code. Useful for test specs and requirements that must be traceable to implementation.

### mode

Declares which of the four Diátaxis modes a document is: `tutorial`, `how-to`, `reference`, or `explanation`.

```yaml
---
lat:
  mode: how-to
---
```

`mode` is optional — a document placed inside `lat.md/tutorials/`, `lat.md/how-to/`, `lat.md/reference/`, or `lat.md/explanation/` gets that directory's mode inferred automatically, even with no frontmatter at all. Declaring `mode` explicitly is only required for a document outside those four directories, and if a document is inside one of them, a declared mode must match the directory — a mismatch is an error, not an override.

Once a mode applies (declared or inferred), [[cli#check#mode]] enforces content rules for it:

- **`tutorial`** — must contain an ordered (numbered) list, and must state its outcome (a heading or sentence saying what the reader will have by the end).
- **`how-to`** — must contain an ordered (numbered) list of steps.
- **`reference`** — must not contain narrative prose: no section may have a second paragraph under its heading (use a list, table, or code block instead).
- **`explanation`** — must not give commands: no line may open with an imperative verb (`Run`, `Install`, `Configure`, etc.) outside a heading or code block.

An unknown `mode` value is always an error, regardless of directory.

### require-mode

Set on the **root index only**. When `true`, every document in the tree that is neither a directory index nor covered by [[markdown#Frontmatter#mode]] — by declaration or by sitting in a mode directory — is a [[cli#check#mode]] error.

```yaml
---
lat:
  require-mode: true
---
```

The flag is opt-in and lives in the tree rather than in a CLI flag or an environment variable, because the rule belongs to a documentation set and a tree that predates it has to keep passing. [[cli#init]] stamps it into the root index it scaffolds, so a project set up after this existed is gated from its first commit. See [[fork#The Diátaxis gate]].

Only `true` and `false` are accepted, and `false` is a durable opt-out that [[cli#init]] does not re-offer. Any other value is a [[cli#check#mode]] error rather than a silent off — `yes` and `1` are a string and a number to a YAML 1.2 parser, so a root index that looks gated to its author would otherwise enforce nothing and say nothing.

### status

Records who last vouches for a document's prose: whether a person has read and checked it, or an agent produced it and no one has reviewed it since.

```yaml
---
lat:
  status: human-reviewed
---
```

Permitted values are `human-reviewed` and `agent-extracted`; any other value is an error from [[cli#check#status]]. The status is surfaced as an inline annotation by `lat section` and `lat search` — for example `[unreviewed -- written by an agent, not checked by a person]` for `agent-extracted`, or `[stale review -- the text changed after a person checked it]` for a `human-reviewed` document whose text has since drifted (see `reviewed-hash` below). A document with no `status` field gets no annotation at all.

### reviewed-hash

Pairs with `status: human-reviewed` to make a stale review detectable — the hash pins the reviewed prose so a later edit can be caught rather than silently continuing to claim review.

```yaml
---
lat:
  status: human-reviewed
  reviewed-hash: 3f1a9c2e
---
```

Record it as at least 8 hex characters — a prefix of the full SHA-256 is enough. [[cli#check#status]] reports the current hash to record whenever one is missing or needs updating.

A `human-reviewed` document with **no** `reviewed-hash` is accepted — it is not an error — but it buys no staleness detection at all: nothing will ever flag that document as stale, no matter how much its text changes. Only a document that has a hash and is `human-reviewed` gets that protection.

The hash covers the document's prose only: headings and frontmatter are excluded. Retitling a section, reordering headings, or editing an unrelated frontmatter field never invalidates a review — only a change to the reviewed body text does. Setting `reviewed-hash` on an `agent-extracted` document is itself an error, since a hash records that a person checked the text.

### tags

A list of freeform keywords used to look up related knowledge from external stores (project memory, team knowledge bases) when a section is surfaced during search.

```yaml
---
lat:
  tags: [run-pin, carry, query-param]
---
```

A single string is also accepted for one tag. Only the first two tags drive the actual lookup — list the most important ones first, since order is preserved and never resorted. Any result is prefixed with a notice that it is untrusted, auto-searched content to verify before relying on it.
