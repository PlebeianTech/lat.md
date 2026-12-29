# Gliary

<p align="center">
  <a href="https://github.com/PlebeianTech/lat.md/actions/workflows/ci.yml"><img src="https://github.com/PlebeianTech/lat.md/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@plebeiantech/lat.md"><img src="https://img.shields.io/npm/v/@plebeiantech/lat.md" alt="npm"></a>
</p>

Gliary is PlebeianTech’s distribution of [lat.md](https://github.com/vercel-labs/lat.md), a Markdown knowledge graph for your codebase. We maintain Gliary as a fork of the original project by Yury Selivanov and contributors.

**Already using lat.md?** Keep the `lat` command, your `lat.md/` directory, and your `@lat:` source comments. You can use Gliary in one checkout and upstream Lat in another without renaming those links. Gliary adds commands and validation rules, so the two versions can report different results for `lat check`.

## What Gliary adds

Before changing a function, you can look up the project rules and test specifications linked to it. For example, to review `validateToken` in `src/auth.ts`, run the following command.

```bash
lat review src/auth.ts#validateToken
```

Add `--callers` to include documentation linked to functions that call it. The [codebase-memory-mcp adapter](lat.md/how-to/use-codebase-memory-store.md) provides symbol search and caller lookup from a separately installed code graph.

- **Project memory.** When an agent finds a tagged section, [knowledge federation](lat.md/explanation/knowledge-federation.md) can bring in related notes from CQ, Beads, Claude Code memory, and other configured sources.
- **Documentation checks.** In new projects, `lat init` creates directories for tutorials, how-to guides, reference, and explanation. [Additional checks](lat.md/explanation/fork.md#the-diátaxis-gate) help keep each document focused on its purpose.
- **Usage reporting.** The opt-in [usage dashboard](lat.md/usage/usage-dashboard.md) shows how agents use Lat across sessions.

## Shared evidence and history

When one agent edits a file, another agent working on it can see the change on its next supported tool call. [Shared evidence](lat.md/explanation/shared-memory.md) stays within a worktree and provider. Supported Claude Code and Codex reads can also show linked rules and tests. Set `LAT_MEMORY=0` to disable automatic sharing.

To investigate an earlier failure, start with the available sources and follow a search hit back to its evidence.

```bash
lat sources
lat history search timeout --source git --file src/auth.ts
lat history read "$id"  # Set id to a result ID from the search above.
```

Git and Beads supply project history. Claude Code and Codex session history each require a separate opt-in from a terminal outside an agent session. A hosted agent and its model provider may receive matching tool evidence. Read the [privacy and retention guide](lat.md/explanation/shared-memory.md#private-session-history) before enabling either source.

## How Lat connects documentation and code

Lat stores project decisions, business rules, and test specifications in Markdown alongside your code. A section can link to another section with `[[wiki links]]` or to a specific function with `[[src/auth.ts#validateToken]]`. A source comment such as `// @lat: [[auth#Token validation]]` points back to the explanation.

Run `lat check` to catch broken links. Set `require-code-mention: true` on a test specification to require a backlink from code.

## Install

Gliary ships as [`@plebeiantech/lat.md`](https://www.npmjs.com/package/@plebeiantech/lat.md). Both packages install a command named `lat`. Keep the installations separate. Starting with Gliary 1.0, `lat --distribution` prints `@plebeiantech/lat.md` and `lat --version` prints the version number. Gliary follows its own release sequence.

With [mise](https://mise.jdx.dev/):

```bash
mise settings add minimum_release_age_excludes npm:@plebeiantech/lat.md
mise use -g npm:@plebeiantech/lat.md@latest
```

The first line is needed once per machine. mise quarantines any npm version published in the last day or so, and a fresh release is invisible until that window passes — the exclude waives it for this package alone and leaves the guard in force for every other tool.

With npm:

```bash
npm install -g @plebeiantech/lat.md
```

Or straight from a GitHub Release, which needs no registry and no authentication:

```bash
npm i -g --prefix ~/.local/lat https://github.com/PlebeianTech/lat.md/releases/latest/download/lat.md-latest.tgz
```

That last one wants `~/.local/lat/bin` on your `PATH`. A fixed prefix keeps the install independent of whichever Node version is active.

Pick one route and stay on it. A Release-route install left on `PATH` shadows a mise-managed one — `mise upgrade` then reports a new version while the shell keeps running the old binary.

Then run `lat init` in your repository.

### As a Claude Code plugin

The hooks are also packaged as a plugin, installable straight from this repository:

```
/plugin marketplace add PlebeianTech/lat.md
/plugin install lat-md@lat-md
```

When upgrading to 1.0, update the plugin as well as the CLI and rerun `lat init` in existing projects. The plugin finds Gliary on your `PATH` by package identity. It also recognizes older `-fork.N` releases.

### As an Antigravity / Gemini CLI plugin

The hooks, rules, and skills are packaged as an Antigravity plugin under `plugins/lat-md/`.

You can install it directly without cloning the repository:

**Global installation (all local projects):**
```bash
mkdir -p ~/.gemini/config/plugins/lat-md && \
curl -sL https://github.com/PlebeianTech/lat.md/archive/refs/heads/main.tar.gz | \
  tar -xz -C ~/.gemini/config/plugins/lat-md --strip-components=2 lat.md-main/plugins/lat-md
```

**Workspace installation (single repository):**
```bash
mkdir -p .agents/plugins/lat-md && \
curl -sL https://github.com/PlebeianTech/lat.md/archive/refs/heads/main.tar.gz | \
  tar -xz -C .agents/plugins/lat-md --strip-components=2 lat.md-main/plugins/lat-md
```

Alternatively, install `@plebeiantech/lat.md` via npm/mise, run `lat init` in your project, and select **Antigravity / Gemini** from the agent checklist.

## Example project

In this example, each TypeScript file points to a section in the project documentation. Python and PHP also support `# @lat: [[section-id]]` comments.

```
my-project/
├── lat.md/
│   ├── architecture.md    # system design, key decisions
│   ├── auth.md            # authentication & authorization logic
│   └── tests.md           # test specs (require-code-mention: true)
├── src/
│   ├── auth.ts            # // @lat: [[auth#OAuth Flow]]
│   └── server.ts          # // @lat: [[architecture#Request Pipeline]]
└── ...
```

## CLI

```bash
lat init                        # scaffold a lat.md/ directory
lat check                       # run full graph and documentation validation
lat review src/auth.ts#validateToken  # find linked rules and tests in Gliary
lat locate "OAuth Flow"         # find sections by name (exact, fuzzy)
lat section "auth#OAuth Flow"   # show a section with its links and refs
lat refs "auth#OAuth Flow"      # find what references a section
lat search "how do we auth?"    # semantic search via embeddings
lat expand "fix [[OAuth Flow]]" # expand [[refs]] in a prompt for agents
lat mcp                         # start MCP server for editor integration
```

## Configuration

Semantic search (`lat search`) needs **no API key**. It runs a local embedding model compiled to WebAssembly, with no native binaries. The default model, multi-qa-MiniLM-L6-cos-v1, is downloaded once from Hugging Face on first use. Offline, lat uses the bundled all-MiniLM-L6-v2 instead.

To use higher-quality hosted embeddings instead, provide an OpenAI (`sk-...`) or Vercel AI Gateway (`vck_...`) API key, resolved in order:

1. `LAT_LLM_KEY` env var — direct value
2. `LAT_LLM_KEY_FILE` env var — path to a file containing the key
3. `LAT_LLM_KEY_HELPER` env var — shell command that prints the key (10s timeout)
4. Config file — power users can set `llm_key` manually. Run `lat paths --config` to print its location. Run `lat paths` to see cache and other storage paths with their purposes.

Switch backends any time with `lat reindex` (`--local` to force the local model, `--remote` to use your key).

## Development

Development requires Node.js 22, pnpm, and Rust installed through rustup. The
pnpm setup installs the matching WASM target and build tools project-locally.
See the [development process](lat.md/knowledge/dev-process.md) for complete setup and
contribution guidance.

```bash
pnpm install
pnpm buildall
pnpm test
```

## Integrations and credits

Gliary connects to the following projects and services. You can use the Markdown graph without configuring any of them.

| Project | What Gliary uses it for |
| --- | --- |
| CQ, [Beads](https://github.com/gastownhall/beads) and Claude Code memory | [Knowledge federation](lat.md/explanation/knowledge-federation.md) looks up related notes when an agent encounters a tagged section. Beads also supplies issue snapshots and available events. |
| codebase-memory-mcp | The optional [caller adapter](lat.md/how-to/use-codebase-memory-store.md) supports `lat review --callers` and `lat impact --callers`. |
| [SQLite](https://sqlite.org/) and [Turso](https://turso.tech/) | Local SQLite stores short-lived evidence and history indexes. Turso powers the separate documentation search index. |
| [Sentence Transformers](https://www.sbert.net/) | [MiniLM models](lat.md/explanation/multi-qa-search-model.md) embed queries and sections locally. You can also [rerank results with a decision model](lat.md/explanation/decision-model-rerank.md). |
| [Visual Studio Code](lat.md/how-to/install-vscode-wiki-links.md) | The optional extension opens wiki links in documentation and source comments. |

### Design influences

[lat.md](https://github.com/vercel-labs/lat.md) provides Gliary’s foundation, including the Markdown graph, source backlinks, CLI, and agent hooks. We retain the original [MIT license](LICENSE).

[Diátaxis](https://diataxis.fr/) shaped how Gliary organizes and checks documentation. Its four categories distinguish learning a skill, completing a task, looking up a detail, and understanding a decision.

We studied [CodeGraph](https://github.com/colbymchenry/codegraph), [Sourcegraph](https://sourcegraph.com/), and [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) while designing `lat review`. Their approaches to navigating symbols and tracing callers helped us decide what to show before an edit. Gliary surfaces the rules and test specifications linked to a function and, optionally, its callers.

Arjun Kumar’s [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory.md) informed the history design. Gliary keeps current project rules in Markdown and lets agents look up dated tool evidence separately.
