---
lat:
  git-pre-commit:
    exclude-projects:
      - tests/cases
---

**Gliary**

Based on [lat.md](https://github.com/vercel-labs/lat.md) ([upstream logo](logo.svg)).

[![CI](https://img.shields.io/github/actions/workflow/status/PlebeianTech/lat.md/ci.yml?branch=main&style=flat&label=CI&logo=github&logoColor=white&labelColor=111&color=555)](https://github.com/PlebeianTech/lat.md/actions/workflows/ci.yml) [![GitHub stars](https://img.shields.io/github/stars/PlebeianTech/lat.md?style=flat&logo=github&logoColor=white&labelColor=111&color=555)](https://github.com/PlebeianTech/lat.md)

Gliary is PlebeianTech’s [[fork|distribution of lat.md]], a Markdown knowledge graph for humans and coding agents. It keeps the `lat` command and `@lat:` source comments.

Lat turns architecture, product rules, test intent, and source-code relationships into a graph that lives beside the code. Agents retrieve the right context instead of rediscovering it, and `lat check` keeps the graph honest as the project changes.

## Start here

Install Gliary, initialize a project, and let the setup wizard connect your coding agents.

```bash
npm install -g @plebeiantech/lat.md
cd your-project
lat init
```

Write ordinary Markdown in `lat.md/`, connect sections with `[[wiki links]]`, and tie implementation back to the graph with `// @lat: [[section-id]]` comments. See [[quick-start]] for the complete first loop.

## Why Lat

Lat gives people and agents one reviewable source of truth for what a system does and why.

- **Give agents durable context.** Capture decisions and constraints once instead of recovering them from code and old conversations.
- **Review meaning before mechanics.** Read the knowledge diff to understand a change, then inspect its implementation.
- **Connect knowledge to code.** Link documents to source symbols and require important test specifications to have code backlinks.
- **Detect drift.** Validate wiki links, source symbols, Markdown links, section structure, and test-spec coverage in one command.
- **Explore, do not grep.** Search semantically, follow references, or browse the same graph in [[ui|Lat UI]].

## Explore

The public guide, release history, and Lat's own engineering knowledge share this graph and link to one another.

- [[quick-start]] — Set up Lat and let your agent maintain the graph
- [[changelog]] — User-visible changes by release
- [[docs]] — Concise documentation for installing, using, and integrating Lat
- [[knowledge]] — The internal knowledge graph that documents and drives Lat itself
- [[explanation]] — Why this fork is shaped the way it is, and what the alternatives cost
- [[how-to]] — Recipes for recurring tasks in this fork
- [Usage](usage/usage.md) — Field reference for the usage events lat records about its own commands and agent sessions
