# Harness review for the Qwen stack

This page applies Anthropic's "Agent Harness Design" article to pete-bot (Reflex), lab-agent
(Pulse), `llm-gateway` and the Qwen tool loop on CT 246. Each row is a rule to retest, not a
change that already shipped.

## Retest the stale assumptions

The loop in `src/lab/agent.ts` carries limits chosen for earlier behavior. Retest each one when
the Qwen model or the tool list changes. Run `src/lab/routingEval.test.ts` before and after.

| Assumption in the harness | Where | Retest by |
|---|---|---|
| `MAX_TURNS = 8` | `agent.ts` | Lower it to 5 and compare the `incomplete` rate |
| `MAX_TOKENS = 1024` | `agent.ts` | Count answers cut at `max_tokens` |
| Tool kits split by name | `toolkits.ts` | Compare routing metrics with all kits against one kit |
| Rules in `SYSTEM_PROMPT` | `agent.ts` | Remove one rule at a time and rerun the eval |

Remove a limit when the eval shows no loss without it. Keep the deadline, the error
pass-through and the `incomplete` mark: they enforce safety, not model weakness.

## Filter tool output before it reaches the model

Every tool result enters the context, and a long list costs tokens on an 8B model. The article's
largest gain came from filtering results before they entered context. `capText` and
`capEnvelope` in `petedio-mcp-kit` (`src/tool.ts`) already cap each result at a byte limit and say how
many bytes they dropped, so this step is in place. Remaining idea: a `limit` argument on
`list_queue`, `list_queue_errors` and `list_partial_files`, only if the eval shows the cap
drops rows the model needed.

## Keep the prefix cacheable

- Keep the system prompt and tool list first and unchanged. `agent.ts` already marks them with
  `cache_control`.
- Add state as new messages. Do not edit the prompt per request.
- Keep one model for a whole conversation. Use a second model as its own call, not a switch.
- Read `usage.cacheRead` in the ledger row. A value of zero for a hosted model means the prefix
  is under the model's minimum or something in it changes per call.

## Gateway cache accounting

`llm-gateway` marks the system prompt cacheable on hosted calls, records `cacheReadTokens` and
`cacheWriteTokens`, and prices them at 10% and 125% of the input rate in `costUsd`. Check the
ledger after a week: a hosted caller with a stable system prompt over the model's minimum length
should show cache reads.
