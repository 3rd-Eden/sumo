# Cursor ACP capture

`cursor-grok-discovery.jsonl` was recorded on 2026-12-07 by acp-evals through Cursor ACP using acpx
0.23.0. The discovery arm used `grok-4.7[context=256k,reasoning_effort=high,fast=true]`.

The fixture preserves all 97 JSON-RPC envelopes in order, including tool call ids, source lines,
statuses, the native session id, workspace-relative tool paths, and the reported model choice. The
workspace prefix was replaced with `/workspace`. Prompt and agent text, tool outputs, and alternate
model choices were scrubbed. The capture contains one skill read, two searches, one CSV read, and one
summary edit.
