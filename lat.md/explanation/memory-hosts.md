# Memory hook boundaries

A hook can deliver evidence only when the host identifies the recipient and accepts context. A shell command alone cannot establish whether a file was read or a process failed.

## Observed host behavior

Local probes on macOS used Codex CLI 0.180.0 and Claude Code 2.1.339 with synthetic tools and loopback model responses. Both ran hooks in the main session and in a child.

Both supplied `cwd`, `session_id`, `hook_event_name`, `tool_name`, `tool_input` and `tool_use_id`. The child kept the parent's session ID and added `agent_id` and `agent_type`. The session and child together identify the recipient. The tool use ID identifies one execution. A child marker without a distinct agent ID makes both publication and delivery unsafe. Transcript paths differed by host and cannot establish identity.

| Host and tool | Hook observed | Fields that distinguish the result |
| --- | --- | --- |
| Claude Read | PostToolUse | `tool_input.file_path` and `tool_response.file.{filePath,startLine,numLines}` |
| Claude Edit or Write | PostToolUse | `tool_input.file_path` and matching `tool_response.filePath`. The current file supplies its own revision. |
| Claude Bash, successful cat | PostToolUse | `tool_input.command` and `tool_response.interrupted=false` with stdout and stderr strings |
| Claude Bash, failing node | PostToolUseFailure only | `error="Exit code 1\nTS1234"`, `is_interrupt=false`, no tool response |
| Claude Bash, single-file `node --test` | PostToolUse on success, PostToolUseFailure on failure | The event identifies the file-level result. Individual assertions and printed summaries are excluded. |
| Codex MCP read | PostToolUse | `tool_name="mcp__sample__read_file"`, `tool_input.path="a.js"`, `tool_response.isError=false` |
| Codex exec_command | PostToolUse for both outcomes | `tool_name="Bash"`, `tool_input.command`, plain output string without status, even with a failure hook configured |

## Delivery and limits

Both hosts placed a unique marker in the next model request from the calling agent when the hook returned `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"marker"}}`. Claude also accepted the matching failure event name.

[[src/cli/hook.ts#outputPostToolUse]] supplies that envelope. A different agent receives nothing immediately. Its next supported relevant tool result is the opportunity to deliver. An unsupported callback, missing recipient or absent context channel calls for silence.

[[src/cli/init.ts#syncLatHooks]] and the Claude plugin in [[hooks/hooks.json]] retain the edit matcher `Edit|Write|MultiEdit`. Claude has a separate `Read` matcher and needs `^Bash$` for both events. Only edits need the plugin's index fix. Codex keeps [[src/fork/read-review-advice.ts#CODEX_REVIEW_READ_MATCHER]], which covers Read, read_file and MCP read_file or read_text_file. These are adapter contracts. Only the MCP read_file variant ran in the Codex probe. The model configuration offered no native Read or usable apply_patch tool. MultiEdit and structured per-assertion test results were also unavailable. Codex Bash output alone cannot safely trigger memory.

## Reproducing the probe

The experiment used a fresh Git directory, disposable HOME and host configuration directories, a dummy credential and a local streaming server. No original transcripts or remote inference were needed.

The server answered Claude Messages and Codex Responses requests with successive tool calls. A fixture `a.js` contained `console.log("TS1234");process.exit(1)`. The sequence included `cat a.js`, `node a.js`, Claude Write, Read and Edit or a local stdio MCP read_file, then Agent or multi_agent_v1.spawn_agent with the sequence repeated in the child. The parent stayed active until the child finished. A second Claude probe ran `node --test a.js` and `node --test pass.js` with a file containing only `true` for the passing case.

Claude used `claude -p --settings` with a fixture settings file and a loopback ANTHROPIC_BASE_URL. Codex used `codex exec --subagents` with a local Responses provider, enabled hooks and trusted fixture hooks in CODEX_HOME/hooks.json. A catch-all command under each post-tool event recorded the synthetic JSON and returned the event name with a marker keyed by tool use ID. Comparing subsequent requests with hook inputs verified timing and isolation independently of model statements.
