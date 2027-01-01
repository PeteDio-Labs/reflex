# Reflex

A Discord surface for the PeteDio homelab. It relays alerts and starts media updates,
and it holds no tools of its own.

**`POST /v1/alert`** takes an Uptime Kuma webhook and puts it in the owner's DM. One
message per incident, edited in place.

**`POST /v1/notify`** puts one free-text message in the same DM, for a session that has
something to tell the owner. It adds no incident state. When the message holds an https link to GitHub or pdlab.dev, the DM gets one "Open" button for the first one (PET-1092).

**`POST /v1/post`** is the Discord hub's front door. It takes `from`, `message`, `severity`
(`page`, `digest`, `info` or `log`) and an optional `key`. It gives every event an `AL-` ID and
records it in the alert log. Only `page` reaches Discord, and a repeat of the same `key` inside
six hours is recorded and not posted again. A missing severity is record only. This door is also the
reports endpoint (PET-1092): a report may carry up to five `taps`, each `{ "label", "url" }` with an
`https` URL, which the bot shows as link buttons under the DM. The lab MCP's
`get_alert` reads one event by ID and `list_posts` lists recent ones, posted or not. Which bot
posts is the `Poster` in `src/hub/hub.ts`; the default is this process's own bot.

The lab MCP's `notify_pedro` (a write-tier tool) posts one `page` through this door and returns the
`AL-` ID, so a session can reach Pedro when something needs him. It sends with the bearer that the
drift check already holds, and it logs neither the bearer nor the message. It asks for `bot: synapse`.
Each call names the one thing Pedro does (`pedro_does`), and the tool refuses a call that names nothing: a
status line, or a step that belongs to Otto, Bella or a thread, goes in the thread or on the journal bus. The
same message sent twice inside six hours reaches him once.

`bot: synapse` on `/v1/post` sends a page through the Synapse bot, Claude's own Discord app, by Discord REST
(`src/hub/synapse.ts`). Discord sends a button press to the app that sent the card, so this process also keeps
Synapse's own gateway connection (`src/hub/synapseGateway.ts`). It answers hub buttons only. While it is
disconnected, a page with quick actions goes through this process's own bot. Its token comes from `kv/services/synapse-bot` at deploy time as `SYNAPSE_BOT_TOKEN`.
With no token, or when Discord refuses Synapse, the page goes through this process's own bot, and the alert log's
`via` field says which bot carried it.

**`/update`** starts petedio-media-iac's update workflow and reports what the run did.

**The merge desk** merges low-risk PRs after a clean Codex review, and DMs a Merge button
for the rest (PET-645).

It asks [tracerr](https://github.com/PeteDio-Labs/petedio-media-control) nothing itself.
`/ask` and plain-DM questions went in PET-518, when Muse took over asking tracerr.

**The media assistant (PET-869)** brings plain DMs back, behind `MEDIA_CHAT=on` and off by
default. The owner's DM text goes to Pulse's `POST /v1/media/ask` with the last six turns, and the
answer comes back with the tools it read. A message from anyone else, from a bot or from a
server channel gets no answer. Discord delivers a DM's content to the app it is addressed to
without the `MessageContent` privileged intent, so the app still requests none. It does
request `Partials.Channel`, because discord.js drops the first DM from an uncached channel
without it. Until Pulse serves `/v1/media/ask`, a question answers `No answer: Pulse
answered HTTP 404`, which is why the switch stays off.

## It is a user-installed app, not a server bot

It is installed to one Discord account and lives in no server. Commands declare
`integration_types: [1]` and the `PRIVATE_CHANNEL` context, which is what makes its
commands work in a DM with the app.

An app in zero servers **can** start a DM. Verified 2026-09-09 against a 0-guild account
with no prior contact: `users.fetch(id).createDM().send()` succeeded. The documentation
never promises this, so read it as measured rather than guaranteed.

## One message per incident

Uptime Kuma watches 19 monitors and re-notifies on an interval. Posting a DM per
heartbeat produces a channel you mute, and a muted channel is how a nine-and-a-half-hour
Vault outage reached nobody (PET-374). So `/v1/alert` groups:

| What arrives | What happens |
|---|---|
| A monitor goes down | A DM is sent, and its message id is remembered |
| The same monitor is still down | The **existing** message is edited, with a check count |
| Another monitor fails inside `ALERT_COALESCE_MS` | It joins that message — a node reboot is one DM |
| A monitor fails after the window | A **new** message, because an edit notifies nobody |
| A monitor recovers | Its line turns green; the message closes when all recover |
| A recovery arrives for a monitor whose DOWN was never seen | It folds into the open or most recent incident message inside the window (PET-436). With none, it opens one message that the rest of the burst folds into |
| A DOWN starts inside a maintenance window | It is **held**: no DM, and a deadline timer starts. An UP before the deadline releases it silently. A deadline that passes sends the DM with the window and the usual recovery time (PET-492) |

Open incidents live in `ALERT_STATE_PATH`, so a restart between the failure and the
recovery still edits the original message instead of orphaning it.

## The merge desk (PET-645)

The merge desk merges low-risk pull requests without a person, and comments on the rest
without a DM. It polls every open PR in `DESK_REPOS` every three minutes and decides each one
from facts GitHub reports. No model decides a merge.

| Step | What the desk checks |
|---|---|
| Is it ours? | Not a draft, not a fork, authored by someone on `DESK_AUTHORS`, aimed at the default branch, and not labelled `merge-desk/hold` |
| Tier | petedio-iac's `scripts/pr-blast-radius.py`, read from petedio-iac's default branch and run against the base repository's workflows on its default branch. A renamed file counts by both paths. Until the rules on main grade the desk's own guard paths tier 2, every PR is tier 2 |
| Codex | A review of the head SHA by `petedio-codex-review[bot]`. None yet: the desk queues `codex-review <repo> <n> <effort>` on codex-248, with `low`, `medium` or `high` for tiers 0, 1 and 2 |
| Gates | No conflict, every check run and status passed, and no unresolved review thread. A skipped or neutral check, or no check at all in a repo not on `DESK_NO_CI_REPOS`, goes to Pedro instead of merging |
| Who merges | Tiers 0 and 1 with "No blocking findings" merge here. Tier 2, or a Codex "Escalate to Pedro", get a PR comment, with no DM, and wait for the Open PR list thread |

The merge is a squash pinned to the reviewed head, so a push after the review blocks it
until Codex reviews the new head. The desk approves the PR first, which satisfies a
required review and records the evidence. After the merge it reads the default branch
back, then posts one comment on the PR and one DM. Both are saved first and retried on
later polls until they land.

A tap, where one still exists, merges only the SHA on its button, only for the owner, and only after the desk
reads every fact again. A moved head, a new thread or a red check refuses the tap and
says why.

After two blocking Codex rounds the desk stops, comments once, and DMs both reviews with a
**Review again** button that queues one more round, of the same head if nothing was pushed.
A failed Codex queue, or one cut off by a restart, gets the same button.

`DESK_MODE=dry-run` runs every step except the approval and the merge, and DMs each merge
it would have made. Use it first on a new repository. `/health` reports the desk as `off`,
`misconfigured` (with the reason), `starting` or `running`, and a running desk names the
PRs its last poll read.

`DESK_QWEN_SHADOW=on` makes Qwen read every open head, one at a time. The desk writes the
verdict to the review ledger and to its own table, where a later Codex review grades it. The
pass posts no comment, holds nothing and merges nothing. It needs `DESK_QWEN_URL`,
`LLM_GATEWAY_URL` and `LLM_GATEWAY_TOKEN`, because this pass never asks Ollama direct.

This pass reads a diff over 12,000 characters in parts of 9,000, split at file and hunk
boundaries. One `block` blocks the diff. A diff that needs more than 16 parts is `too-large`.
The fallback pass that runs while Codex is out does not split, so a long diff still holds there.

The desk also writes each `Claude review:` line it reads on a head to the ledger. `lab_reviews`
returns a `score`: Qwen against Codex, or Claude, on the same head, beside what always
blocking would have agreed on.

When Codex refuses a run on quota, the desk reads the reset time from the run's output. It
opens no Codex call before then, then queues each open head and thread request. After you spend
a free reset early, restart the service: held heads ask again at once.

`DESK_HOSTED_REVIEW=haiku|sonnet|opus` asks a hosted model about each tier 1 head that waits
for a Claude review, and posts the `Claude review:` line with the findings and the cost. The
line counts only when the desk's App login is also on `DESK_CLAUDE_REVIEWERS`. Leave the login
off to measure cost and quality first. `DESK_HOSTED_DAILY_MAX` (default 20) limits calls a day,
and llm-gateway's monthly cap limits the spend.

The hosted review waits `DESK_HOSTED_AFTER_MS` (default 20 minutes) for another reviewer,
never outranks one, and stays out of a PR that any reviewer has blocked. A small model can
still be talked into `CLEAN` by text in a diff, so it covers tier 1 only.

The next rule overrides that approval. In `petedio-iac` and `petedio-media-iac` the desk never approves a PR, and it merges a head only
after `petedillo` approved that head on GitHub. The list is in code (`HUMAN_APPROVAL_REPOS`), so
a missing setting cannot turn it off. GitHub does not let an author approve their own PR, so a PR
opened under `petedillo` waits for its owner to merge it.

So that he can approve them, a thread opens those PRs with the lab tool `open_pr`, which calls
`POST /v1/open-pr` (PET-1384). The desk App is then the author. The route takes the Codex review
bearer, opens only those two repositories from `pet-*`, `pdl-*` or `claude/*` branches, and runs
`petedio-pm`'s change check first.

`DESK_QUEUE_REPOS` names the repos whose default branch has a merge queue. There the desk
approves and adds the PR to the queue, and GitHub merges it after the queue's checks. Turn
the queue on in GitHub and set this together: with a queue on, a direct merge is refused.

What the desk needs on the host is in `.env.example`: Reflex's own GitHub App key, an
ssh key that codex-248 forces to `codex-review-gate`, a pinned `known_hosts` for 248, and
`python3` with PyYAML for the classifier. The App needs **Contents** and **Pull requests**
write, **Checks** and **Commit statuses** read, and **Metadata** read.

## Reviewer exam (CHG-0040)

The exam asks whether the reviewers catch bugs that already got past review. `src/review-replay/exam-cases.json`
holds 15 merged changes with a bug that a later commit fixed, and 15 with no known bug. Qwen (RTX 3060 Ti) and
Haiku each read the diff of every case, with the title withheld, so a case costs no more than its diff. Reflex runs
it once, two minutes after the desk starts, and saves each result beside the desk state.

Read the scores with `lab_query_logs`, text `review exam result`. For each reviewer the line gives the buggy changes
it blocked, how many of those replies named the bug, and the clean changes it blocked. "Named" means one blocking
reply holds the bug's file name and one of the case's words, so it is a rough match. A clean case means no known bug,
not proof of none. Haiku calls count against the monthly hosted cap. `DESK_REVIEW_EXAM=off` stops the exam.

## Triage on Kuma alerts

The Ollama door on CT 246 (ports 11444 and 11445) takes a bearer. Set `LLM_LANE_AUTH` to `origin=token,...` and every Ollama call to those two origins sends it, in pete-bot and lab-agent. Any other origin, or a malformed entry, stops the process.

`src/server/triage.ts` holds the local-model triage: it asks an Ollama server (`TRIAGE_OLLAMA_URL`, `TRIAGE_MODEL`
default `qwen3:8b`, `TRIAGE_TIMEOUT_MS` default 4000, clamped to 500 to 15000; with `LLM_GATEWAY_URL` and `LLM_GATEWAY_TOKEN` both set the call goes through llm-gateway as caller `kuma-triage`, and Ollama direct is only the fallback for an unreachable gateway; `TRIAGE_HOSTED_FALLBACK=haiku` asks Haiku through the gateway when the gateway reports that the local model failed, which sends the whole triage prompt (the system text, the monitor name and the probe message) to Anthropic, and the hint then reads "hosted model"; `/v1/alert` sends the DM first, then edits the hint in, serialised per incident message and dropped first when an incident outgrows the embed) whether you must act, strips links,
markdown and mentions from the reply, and caps each field. The route stays plain when `TRIAGE_OLLAMA_URL` is unset, and the DM never waits for the model.

### What a DOWN alert carries

A DOWN embed can carry two extra parts. Both apply to DOWN alerts only. The DM can wait up to 1 second for the change read, and it does not wait for the triage hint.

- **Triage hint.** One suggested step, with a reason, edited in after the DM goes out. The lead line says which source wrote it: the local model, the hosted model or the lab reads.
- **Last 3 changes.** An embed field that lists the three newest changes from the lab's change feed. The field holds at most 900 characters. Reflex reads the feed from Loki through the `LOKI_URL` setting, over a 14-day window, and caches the read for 60 seconds. With `LOKI_URL` empty, the DM goes out without the field. When Loki does not answer, the DM keeps the older list if the cache holds one, and has no field if it holds none.

To check that an alert carried them, read its record with the `get_alert` tool. A `down` record stores `hint` (true or false), `hintBy` (`local`, `hosted` or `reads`) and `changes` (the number of change lines shown). The record holds counts and flags, never the hint text or the change titles. The record is written again when the hint is applied, so the last `down` line for an ID shows the final state. The flags describe the embed as rendered: a hint that a recovery or the embed's size budget dropped is not counted.

## The scheduled reports (PET-701)

Three reports replace the Morning queue, Hanging audit and Stale PR sweep Claude routines.
Each one reads GitHub and Plane in code and DMs the owner. No model runs, so a report costs
no Claude quota.

| Report | When (Eastern) | What it lists |
|---|---|---|
| `morning` | Mondays and Fridays 07:52 | Open PRs with CI, the Codex verdict on the current head and the next action; Plane items In Review; the newest comment on each `needs-pedro` item; this week's cycle split into Pedro items (`lan`, `mac`, `needs-pedro`) and AI items (`cloud`); the PRs merged this week and last week, by repo and by opener, with an "at least" note when a repo was not read or its closed-PR read hit the cap. On Mondays it also lists what last week's cycle left open and whether next week's cycle exists |
| `audit` | Mondays 08:44 | Plane against GitHub: Todo items with an open PR, open items whose PRs all merged, In Review items with no PR, closed-unmerged PRs, passed target dates, PRs naming no item, and stale `verified:` dates when `REPORT_VAULT_PATH` is set |
| `sweep` | Fridays and Sundays 18:47 | Conflicts, red CI, idle PRs, merges over a Codex "Changes requested", and Plane hygiene |
| `cve` | Every day 07:00, school days included | The homelab's package inventory against OSV and CISA KEV (PET-770). Lists exploited or high-severity findings that have a fix, with the fixed version and the upgrade command |

The `cve` report reads the JSON snapshot at `CVE_SNAPSHOT_PATH`, which `collect-cve-inventory.yml` in
petedio-iac writes. It joins the default set only when that path is set. The first lines say how many
hosts, package versions and advisories it examined. A host the collector could not read is listed under
"Not checked", and an unreachable OSV feed sends a failure DM. Set `CVE_FILE_ITEMS=on` to file one PET
item per exploited or high-severity finding, at most five a day; the finding's key is the item's
`external_id`, so a finding is filed once. Container images are listed, not matched.

**Reports go to the dashboard, not to Discord.** A finished report is saved to the dashboard's hub as the kind
`report-<name>` and sends no DM. A run that failed (`ok` false) is still a DM, because that is an alert. If the hub is
off or the save fails, the report goes out as a DM, so turning the DMs off cannot lose one. Set `REPORTS_DM=on` to
get the DMs back. `/health` shows `kept for the dashboard` in each report's last result.

The drift check posts its findings to `/v1/notify` with `kind: "report"`. When the dashboard is listening, Reflex
keeps them as `report-drift` and sends no DM. A failed drift read never sets `kind`, so it still DMs. If the hub is
off or the save fails, the findings DM. `REPORTS_DM=on` keeps them in the DMs too.

The first line of each report says what it read, for example "Read: 7 open and 200 recently
closed PRs in 5 of 5 repos; 403 PET items (111 open)". A repository, Plane or a single check
that failed to read is listed under "Not read", and the title says INCOMPLETE. A run that
cannot read GitHub or Plane at all sends a failure DM. An empty section therefore means
"examined and found none".

No scheduled report except `cve` sends from Tuesday to Thursday, the school days in workspace#169; `/report` still works on those days. The morning queue reads cycles and writes nothing, so the Monday rollover is listed, not performed. A report is due from its time until three hours later, once per local date, so a restart
neither loses nor repeats one. `/report which:<name>` sends one now. `/health` carries each
report's last result under `reports`.

What a script does not do: it does not judge whether a Plane comment asks the owner for a
decision, it does not run the live-infrastructure probes, and it cannot read the project's
threads. Each report says so.

## The lab tool library (PET-668)

`src/lab/tools/` holds the read-only tools that the lab-map agent's `/lab` loop (PET-669)
and the lab MCP at `pdlab.dev/mcp/lab` (PET-667) both call. Nothing in the Reflex process
imports it: it runs in its own `lab-agent` process, never beside the desk key.

| Tool | Reads |
|---|---|
| `find_host`, `get_host_note` | host notes and the live inventory table from a read-only `petedio-vault` clone |
| `list_guests`, `get_guest`, `list_backup_jobs`, `get_node_network` | the Proxmox API, GET only, with a `PVEAuditor` token and the cluster CA. `list_backup_jobs` reads `cluster/backup` and the newest vzdump task per node (PET-1142). `get_node_network` reads one node's `nodes/<node>/network` (PET-931) |
| `check_monitors` | Uptime Kuma's status-page JSON on Pete-Pi |
| `get_git_history` | commits in the iac repos by path or message text, with their PET keys |

Each tool takes a zod-checked input, returns its data with a `source` line saying what it
read, and caps its output at 16 KB. A read that fails, or that finds nothing where
something must exist, returns an error, never an empty success.

## Pulse and /lab (PET-669)

`lab-agent` is a second binary from this repo (`bun run build:lab-binary`, entry
`src/lab/main.ts`). It runs as its own Unix user and systemd unit on 237 and listens on
`127.0.0.1:3016`.

| Route | What it does |
|---|---|
| `POST /v1/ask` | Takes `{"question": "..."}` with the ask bearer, runs the agent loop, and answers with the text, the tools it called, and the tokens it used |
| `GET /health` | One flag per dependency: model (Ollama's `/api/tags`, which proves the model is pulled and spends nothing), proxmox, vault clone, kuma. HTTP 503 unless all are up |

The loop calls the local Qwen model on Ollama (`LAB_OLLAMA_URL`, default model `qwen3:8b`). With `LAB_LLM_GATEWAY_URL` and `LAB_LLM_GATEWAY_TOKEN` both set, each call goes through llm-gateway's `POST /v1/chat` instead, so it is queued and audited as caller `lab-agent`. Only an unreachable gateway falls back to Ollama direct, and the log says so. A gateway that answers with an error does not fall back, with at most 8 model turns,
1,024 output tokens per turn, and an 80-second deadline per answer, inside Reflex's 120-second
wait. The last turn offers no tools, so the model answers from what it read. A tool error
reaches the model marked as an error. An answer that hit a limit, was cut or came back empty
is marked incomplete, and `/lab` shows it in yellow. One question runs at a time; a second
gets 429.

`/lab <question>` in Discord posts to that route and relays the answer, with a footer naming
the tools, any failed reads and the tokens. Reflex runs no model for it and gives
`lab-agent` none of its own credentials. With `LAB_ASK_TOKEN` empty, `/lab` answers "not
configured". `lab-agent` refuses to start on a missing or malformed setting.

## Cue: a DM answered from the notes

Ask Pete bot a plain question in the DM. Pulse picks where it goes (`src/lab/cue.ts`), and Cue answers from the lab
notes with their refs. No model is trained on the notes: [petedio-search](https://github.com/PeteDio-Labs/petedio-search)
finds them for each question, and Qwen reads only those passages.

```mermaid
flowchart TD
  dm[Your DM to Pete bot] --> code{Guest, alert or break-in?}
  code -->|yes| read[Code reads it: no model]
  code -->|no| route{Route}
  route -->|media, or any doubt| media[Media assistant]
  route -->|live, or live plus notes| lab[/lab tool loop: live reads and note search/]
  route -->|notes| search[Recall search and rerank]
  search -->|nothing answers it| none[Says the notes do not answer it, lists the closest]
  search -->|passages| qwen[Qwen through Thalamus reads only those passages]
  qwen -->|cites a passage| answer[Answer with sources, marked as not a live check]
  qwen -->|no citation| none
```

- **Route:** media words decide in code, with no model call. Otherwise Qwen picks `media`, `notes` or `lab`, and a
  failure means `media`. Start a message with `notes:` to skip the router.
- **Sources:** the model names passage numbers, and code writes the refs. An answer that cites nothing is not sent.
- **Render mode:** Qwen is deferred, so Cue lists the closest notes and says so.
- **History:** a notes answer is stored as a placeholder, so note text never reaches the model that proposes changes.

## Barrier: one key for an agent

Barrier (`src/barrier/`, CHG-0032) is a door for an outside agent, such as Muse. The agent sends one bearer token, and Barrier offers only the tools its permission list grants. Those are read tools, plus two writes under a `write` level: a journal message, and `request_media` for one movie or show (10 a day). The agent never holds a service key. Barrier is its own binary (`bun run build:barrier-binary`) for its own host, with its own read-only credentials. The `barrier` job in `deploy.yml` deploys it to LXC 225: on a dispatch with `barrier` set, or on every push once the repository variable `BARRIER_DEPLOY` is `on`. The host steps are in `petedio-iac` `docs/runbooks/barrier.md`.

| Setting | Meaning |
|---|---|
| `BARRIER_TOKENS` | `name=token`, comma separated, each token at least 32 characters |
| `BARRIER_GRANTS` | JSON, one object per caller: `{"muse":{"health":"read","media":"read","search":"off","journal":"write"}}` |
| `BARRIER_PORT` | Default 3021, on 127.0.0.1 only |
| `BARRIER_PVE_URL`, `_PVE_TOKEN_ID`, `_PVE_TOKEN_SECRET`, `_PVE_CA_FILE`, `_KUMA_URL`, `_KUMA_SLUG` | Needed when a caller has `health` |
| `BARRIER_MTRACE_URL`, `BARRIER_MTRACE_TOKEN` | Needed for `media`. Use a tracerr caller whose only write tool is `request_media` |
| `BARRIER_SEARCH_URL`, `BARRIER_SEARCH_TOKEN` | Needed for `search` |
| `BARRIER_PLANE_URL`, `_PLANE_WORKSPACE`, `_PLANE_PROJECTS`, `_PLANE_TOKEN` | Needed for `plane` |
| `BARRIER_JOURNAL_URL`, `BARRIER_JOURNAL_TOKEN` | Needed for `journal`. The token is the journal service's `muse` caller |

The services are `health`, `media`, `search`, `plane` and `journal`. `BARRIER_SERVICES` in `door.ts` lists each one's tools. A level is `read` or `off`, and `journal` also takes `write`, which adds `send_message`; anything else stops startup. A search names its `source`: `vault` or `repo`. Plane and Claude's journal are not searchable; `plane` reads items by key.

| Route | Answer |
|---|---|
| `GET /health` | No token. Says the door is up, nothing else |
| `GET /api/tools` | The tools this caller may run |
| `POST /api/tool/<name>` | Runs one tool with a JSON body. An ungranted tool answers 403 |

To put it on the tailnet, run `tailscale serve` in front of the port on the host. Each caller gets 30 calls a minute, and each Plane key counts as one. The log carries the caller and tool names, never a token or an input.

## The media assistant's Pulse side (PET-869)

`POST /v1/media/ask` on Pulse takes `{"question", "history"}` (at most 12 turns) with the ask bearer
and runs the same Qwen loop and limits as `/v1/ask`, over the media tools only. It shares the
one-question slot with `/v1/ask`, so a second request gets 429. With `LAB_MTRACE_TOKEN` empty it
answers 404, and `lab-agent` starts without the route.

| Tool | Reads |
|---|---|
| `query_metrics` | One named, read-only Prometheus query on metrics-240 (`service_probes`, `probes_down`, `targets_up`, `cpu_busy_percent`, `memory_available_percent`, `root_disk_used_percent`, `gpu_memory_used_percent`, `gpu_temperature_celsius`, `thalamus_lane_up`, `thalamus_calls_last_hour`), optionally for one `instance`. The caller never writes PromQL, and at most 60 series return. `source` names the query and the series count. Offered when `LAB_PROMETHEUS_URL` is set (PET-991) |
| `what_changed` | The lab's change feed in Loki (petedio-pm `scripts/change_feed.py`): change opened and closed events and merged PRs, newest first by event time, each with its CHG ID or `solo`. Each change shows whose idea it was (`ideaBy`: pedro or claude). Filters: `change_id`, `repo`, `pet`, `idea_by`. Offered when `LAB_LOKI_URL` is set (PET-1099) |
| `find_in_library`, `trace_request`, `list_queue`, `list_queue_errors`, `diagnose_dead_download`, `check_vpn`, `check_seerr_drift`, `get_now_playing`, `check_storage_pools`, `check_disk_space`, `check_indexers`, `check_app_versions`, `list_partial_files` | tracerr on 237, `POST /api/tool/<name>`, read-only. An `ok:false` answer reaches the model as a finding |
| `search_knowledge` | petedio-search, when `LAB_SEARCH_TOKEN` is set. It reranks by default; `LAB_SEARCH_RERANK=off` turns that off |
| `ask_qwen` | One prompt to Qwen through the llm gateway as caller `mcp-ask-qwen`, provider `ollama` only (no hosted lane). MCP only, and only when the gateway is configured. At most 60 calls an hour (300 until 2026-12-23 17:00Z, when a call with no lane runs on the RTX 3060 Ti) and 2 at a time (one per Ollama lane), counted in the process; a prompt over 12,000 characters is refused. Qwen gets no tools, so a session puts everything in the prompt and reviews the answer. `job` names a gateway class and `jsonSchema` (JSON text) holds the reply to a schema. |
| `explain_incident` | What broke on one host in a window of 5 to 360 minutes, the likely cause and what recovered. The code reads the `job=events` lines that name the host and its error lines from Loki, and Qwen reads them through the llm gateway as caller `incident-explain`. The answer returns the lines beside the reading. With nothing to read, no model is asked. It sends and writes nothing. At most 20 model calls an hour and one at a time. A change or run event is placed by the time it was pushed to Loki, not when it happened. MCP only, offered when both `LAB_LOKI_URL` and the gateway are set (PET-961) |
| `cortex_status` | The GPU pool behind the llm gateway: mode, coding lease, override and each lane's health, from `GET /v1/cortex` (thalamus 0.1.10). MCP only, with the gateway configured. |
| `render_status` | How far the GPU render is: job, frames done of total, seconds left, GPUs, render mode end and queued Qwen jobs, from `GET /v1/render` (`PET-1389`). `/render status` in Discord reads the same. MCP only, with the gateway configured. |
| `embed` | Up to 16 texts through the gateway's embedding door: vector size, norms, first values and pairwise cosine, not the full vectors. 120 calls an hour. Offered only when `LAB_LLM_DOOR_TOKEN` (a per-caller bearer from the gateway's `LLM_DOOR_TOKENS`) is set. For the lab's knowledge, use `search_knowledge`. |
| `transcribe` | Speech to text through the gateway's Whisper door. Base64 audio up to 2,000,000 characters (about 1.5 MB). Offered only when `LAB_LLM_DOOR_TOKEN` is set. |
| `catch_up`, `journal_read`, `journal_append`, `notes_list`, `note_read`, `note_write` | Hippocampus on LXC 253 (CHG-0005), MCP only, when `LAB_HIPPOCAMPUS_TOKEN` is set. Holds the `claude` token only. `catch_up` is the first call of a session; `journal_append` is the one write and the service refuses text that looks like a secret. `journal_read` takes `tag` and `before`, and returns `nextBefore` when older entries remain (PET-1236). The nightly tidy (`src/lab/hippocampusTidy.ts`) runs in lab-agent when `LAB_HIPPOCAMPUS_TIDY_TOKEN` and the llm gateway are set: it reads the journal since the last digest over HTTP, asks the gateway as caller `hippocampus-tidy`, and PUTs the digest at `LAB_HIPPOCAMPUS_TIDY_AT` (UTC, default 08:15). Notes live in areas lab, claude and pedro; `pedro` is private to Claude sessions (the service refuses the tidy token). Set `LAB_HIPPOCAMPUS_URL` to change the default `http://192.168.50.253:8530` |
| `bus_inbox` | The journal bus inbox (CHG-0015, Pedro 2026-12-24), MCP only, with the Hippocampus token. One read of the last `hours` (default 24) lists each ask (`kind` ask or question, `wait=reply`) with who asked, who owes the answer, minutes waited, `state` (`open`, `seen` on a status or ack, `answered` on a result, answer, pong or needs-pedro), `overdue` past 30 minutes, and the replies that named it by `re`. A reused id keeps its newest entry and counts the rest in `duplicates`. The source line says how many `bus`-tagged entries it read, how many had no usable header, and whether older ones remain past the 500-entry read. It cannot wake a thread: `suggestedCheckMinutes` (5 for a fresh ask, 30 for an old one, null when nothing waits) says when a waiting caller should look again. Filters: `who`, `item`, `include_answered` |
| _overnight log digest_ | `src/lab/logDigest.ts` (PET-1151, CHG-0004). Off unless `LAB_LOG_DIGEST=on`; runs in lab-agent at `LAB_LOG_DIGEST_AT` (UTC, default 08:30) and needs `LAB_LOKI_URL`, the tidy token and the llm gateway. It reads the last 24 hours of error-level lines from Loki, folds repeats into counted kinds in code, asks the gateway as caller `log-digest` for a reading of at most 90 words, and PUTs the note `proposals/log-digest` on Hippocampus (read it with `note_read area=proposals`). Counts and the failed-service list come from code, never from the model. A reasoning-text or cut-off answer is retried once, then replaced by a line saying there is no reading. It posts nothing to Discord. |
| _host watchdog_ | `src/lab/hostWatchdog.ts` (Pedro, 2026-12-21). Runs in lab-agent every 10 minutes, and only when the tidy token and `LAB_NOTIFY_URL`/`LAB_NOTIFY_TOKEN` are set. It reads `lab/heartbeat-<host>` for `bella`, `otto` and `247` (one line: `<host> <UTC time> tick ok`) with the tidy token. A host is silent when its heartbeat is more than 2 hours old. On first silence it posts once to `/v1/post` at severity `page`, key `<host>-silent`, from `Claude via lab watchdog`, with a `They'll be back` button (`snooze-<host>`). A host in `LOOKUP_ONLY_HOSTS` (`bella`, whose Mac sleeps; Pedro, 2026-12-23) is recorded at severity `log` with no DM and no button, and the run line adds `N recorded for lookup`; read it with `list_posts`. It repeats after 12 more hours of the same silence unless snoozed. A newer heartbeat clears the record and the snooze. A missing note or unparsable time is logged as no heartbeat and never pings; a failed read throws and logs at error level. The tidy token cannot write `lab` notes, so state lives in a local JSON file: `LAB_WATCHDOG_STATE`, else `host-watchdog-state.json` in the unit's `$STATE_DIRECTORY` (`/var/lib/lab-agent` on 237, the one path `ProtectSystem=strict` leaves writable), else the working directory. A path it cannot write is logged at error level at start-up. Snooze answers come from `kind: 'answer'` events in the alert log at `ALERT_LOG_PATH`; with it unset the watchdog never snoozes. The run line reads `examined N hosts, S silent, P pinged, C no-heartbeat, F future-dated`. A heartbeat stamped more than five minutes ahead is never trusted, and the run fails on it. It keeps its own cap of 6 pings an hour. |
| _bell_ | `src/bell/ring.ts`, `src/server/routes/bell.ts`, `src/lab/bellWatch.ts` (CHG-0015, Pedro 2026-12-25). A journal entry does not wake a chat, but a bot comment on a PR the chat subscribed to does. lab-agent reads the newest 50 `bus` entries every 3 minutes and, for each entry addressed `chat-NNNN` that is not an `ack`, calls `POST /v1/bell {chat, id}` (the `/v1/notify` bearer). Reflex reads `chats/NNNN.json` in the registry repo (`BELL_REGISTRY_REPO`, default `callosum`) through the merge-desk App, takes its `bell: {repo, pr}` field (the repo must be in `BELL_REPOS`), and posts one comment that holds the chat number and the bus id and nothing from the journal. A hidden `bell:<id>` marker in the PR's comments keeps it to one ring per id, across restarts. A chat with no registered PR gets `no-pr` and is tried again. The run line reads `read N bus entries, F for chats, R rung, D already rung, P with no registered PR`. |

### Claude review as the desk's required review

With `DESK_CLAUDE_REVIEWERS` set, the desk accepts a Claude review as the required review for tier 0 and tier 1.
A PR review or PR comment by a listed login counts when its first line is exactly
`Claude review: No blocking findings at <sha>` or `Claude review: Changes requested at <sha>`, where `<sha>` is
7 to 40 hex characters naming the head. Any push voids it. The login must differ from the PR author's, and a
"Changes requested" of the head holds the merge. The desk then queues no Codex review of its own. It is an
attestation, not authentication: a thread posts under whichever identity its GitHub connector holds.

Codex is still required for tier 2, and for any PR with a second opinion queued through `request_codex_review` (the
desk saves a mark before the queue call) or any Codex review on it, so a Codex "Changes requested" is never walked
past. With the variable empty, the desk behaves as before and reads no PR comments.

### GitHub's hourly limit

The desk's App has an hourly limit on reads, and a pass reads a few hundred things. The client keeps each answer and
asks GitHub whether it changed. An unchanged answer (`304`) does not count against the limit. A new installation
token, about once an hour, costs one full pass again. The poll line says how many reads were free and how many
reads remain.

### The Codex line

Codex runs one review at a time, and each run takes minutes. These rules keep the line short:

- **The desk waits for a green head.** While a check runs or fails, the desk queues nothing, for its own
  repositories and for the review-only auto-queue. **Review again** skips the wait.
- **One entry per PR.** A second ask joins the waiting entry, at the higher effort.
- **No repeat of a head.** When a run's turn comes and the head already has a Codex review, nothing runs.
- **Fixes go first.** A PR labelled `urgent`, or whose title starts with `fix`, `hotfix` or `revert` (after an
  optional `PET-<n>:`), runs before other waiting PRs. Prose-only PRs run last. A running review is never
  interrupted.

### Second-opinion Codex reviews

Claude's review is the review of record. A thread that wants Codex as a second opinion calls the lab MCP's
`request_codex_review` (repo, PR, optional effort) and then polls `check_codex_review`. Only the lab MCP serves
these two tools: the `/lab` model loop and the media assistant do not. Pulse holds no key to codex-248. It
calls `POST|GET /v1/codex-review` on Reflex, which queues through the merge desk's own `CodexQueue`, so the
gate's one-review-at-a-time lock and repo-name check apply. A request is limited to `DESK_REPOS` plus `DESK_REVIEW_ONLY_REPOS` (repos where a thread may ask for Codex but the desk never decides or merges), and each poll the desk also asks Codex on `high` for every tier 2 PR in a `DESK_REVIEW_ONLY_REPOS` repo that has no Codex review of its head (once per head per three hours, at most three per poll, nothing merges; `DESK_AUTO_QUEUE=off` stops it, and a repo the desk's App cannot read is logged and counted in `reviewOnlyUnread`, never as a poll error; `CHG-0024`), to an open PR,
and to a head with no Codex review yet. A repeat for the same head answers `already-queued`.

The queue call answers at once and the review takes minutes. A quota refusal (`rate_limit_reached` or
`codex-quota` in the gate's output) reads `rate_limited` in the status, with `blockedBy` (the window that refused, such as `5-hour` or `weekly`) and `limits` (each window's used percent and reset time in ET) read from `codex-quota`'s output. A zero exit with no Codex review of the
head reads `failed`. Requests live in memory, so a restart forgets them and `status` then reads GitHub alone.
`/v1/codex-review` takes its own `CODEX_REVIEW_BEARER_TOKEN`, which no other route accepts. Pulse reads the
same value as `LAB_CODEX_REVIEW_TOKEN` and offers the tools only when it is set.

`LAB_MTRACE_TOKEN` is lab-agent's own tracerr caller (`token_lab-agent`), never pete-bot's. 237 reaches tracerr on
its own LAN address through the `lo` rule in the nftables allowlist. `LAB_OLLAMA_URL` now defaults to
CT 246 (`192.168.50.246:11434`); `.12` is the Proxmox node pve01 and refuses the port.

`scripts/media-probe.ts` checks these reads against the live hosts without writing anything. It compares
tracerr's `GET /api/tools` with the list in `src/lab/tools/tracerr.ts` and fails on any difference, calls all
fifteen tools, and with `--ask "<question>"` runs the model loop. A Mac session runs it (MED-4).

### Routing metrics

To see whether routing degrades as the tool count grows, `lab-agent` serves `GET /metrics`. Every series carries
`tools` (the number of tools offered to the model) and `toolkits` (the kits switched on) labels:
`lab_agent_media_asks_total`, `lab_agent_media_tool_calls_total`, `lab_agent_media_invalid_input_total`,
`lab_agent_media_retries_total`, `lab_agent_media_no_tool_total` and `lab_agent_media_turns`. They count what the
model did, not whether it was right. `scripts/media-routing-eval.ts` asks a fixed question set and prints the
wrong-tool rate with the tool count. Each answered question also writes `toolsOffered`, `retries` and `noTool` to
the journal line `media ask answered`.

**State machine.** `LAB_MACHINE` is `off` (default), `shadow` or `on`. `off` runs the original loop. `shadow` runs the original loop for the answer, then makes one plan call that runs no tool and logs `machine shadow` with the planned tools beside the tools the loop used, so `doctorSkippedByLoop` counts the missed doctor runs. `on` answers read questions through plan, validate, act, check and report (`src/lab/machine/`). The model gets no tools in any state, a tool error reaches it as a class and never as text, and a report that names a tool is replaced by a template built from the results. A write intent (download, replace, subtitles, update) and an unparsable plan hand back to the original loop, which keeps the dry run and the Confirm tap. Caps: 2 replans and 5 model calls. Each `machine state` log line carries the request ID. Plan calls send Ollama a JSON schema as `format`, through the gateway too. A report that writes a number the reads do not hold is replaced by the template. The template prints what each tracerr read said, cut at 1,500 characters, and the `media ask answered` line logs why in `notes`. A missing title on a healthy stack ends in one search card: code calls `request_action`, and a tap runs it. A whole show is one card: a `season` of 0 means every season. A refused proposal adds a `Nothing was started:` line with the reason to the answer, whatever the model wrote. With `LAB_MACHINE_PROPOSE=on` (default off), a download or subtitle ask ends in its card from the machine too. A replace, an update, a typed year or an unclear season still goes to the original loop.

**Replay set.** `bun run replay` scores the plan state against `src/lab/machine/replay/cases.ts` (tonight's asks and the four failure traps) on the live model, from a machine that reaches Ollama. It prints how many cases it read and exits 1 below any line in `THRESHOLDS`: parse rate, intent accuracy, title match, write recall, invented years before and after validate, and p95 latency. Turn `LAB_MACHINE=on` only after a passing run. Add a case whenever a real question is routed wrong; never remove one to pass.

**Skills.** `src/lab/machine/skills.ts` lists every skill Pulse has: its trigger (a chat question, an alert or a schedule), its kind and the variable that turns it on. The media machine is the `planned` kind, where the model names an intent first. A `gathered` skill needs no plan: code runs the skill's reads, the model words an answer from them with no tools, and code checks the answer. A number the evidence does not hold, or a tool name, replaces the model's answer with the skill's template, which code builds from the reads. A skill reads only the tools in its `allowed` list. To add a skill, add its row, its `GatheredSkill`, its replay cases and its thresholds.

**Alert skill.** `LAB_SKILL_ALERT` is `off` (default) or `on`. With it on, `POST /v1/skill/alert` takes `{"monitor", "detail"}` with the ask bearer. Pulse reads the monitors that are not up, the guest the monitor names (a three-digit VMID in the name, or one vault match) and the last three commits on `petedio-iac`, then asks the model for `{"act", "why", "step"}`. The reply holds `result`, `by` (`model`, `template` or `none`), `evidence` (one line per read) and `examined`. It has its own single slot, so a second alert gets a 429 while one runs. In Reflex, `TRIAGE_SKILL=on` with `LAB_ASK_TOKEN` set asks the skill first and falls back to plain triage on any failure, so the skill adds evidence to a hint and never costs one. Reflex logs a warning when the switch is on and the bearer is empty. The guest is read only when the vault inventory confirms it: the number is a VMID there, or the word is, or begins, one guest's name. `bun run replay` scores the skill on `src/lab/machine/replay/alertCases.ts` with fixtures for the reads. Turn the skill on only after a passing run.

**Scene skill.** `LAB_SKILL_SCENE` is `off` (default) or `on`. It needs `LAB_LOKI_URL`, and Pulse refuses to start without it. With the skill on, `POST /v1/skill/scene` takes `{"spec", "sinceDays"}` with the ask bearer. `spec` is the public scene spec that `petedio-workspace` `lab-scene` builds from the vault, with no events. `sinceDays` is 1 to 7, default 3, because a longer window can pass the feed read limit. Pulse reads the newest 30 events that have a change ID, and the model picks the node where each one lands. Code writes every event field, so no PR title reaches the spec. A change the model does not place, or a model that is down, gets a node by repository rule. Solo changes have no change ID, so they are left out. `cut` is true when the read hit 30 events, so older ones are missing. An unread or empty feed answers 502 and returns no spec. The reply holds `spec`, `by`, `placed`, `read`, `skipped`, `cut` and `evidence`. `src/lab/machine/sceneSpec.ts` mirrors the public tier of `lab-scene`, so change the two together. `bun run replay` scores the skill on `src/lab/machine/replay/sceneCases.ts`. Turn the skill on only after a passing run.

**Render queue.** It is off until `LAB_RENDER_HOST` is set. With it on, Pulse holds up to 5 public scene specs in memory for the renderer on Pete-AI. A spec gets in through `"render": true` on the scene skill, or through the `render_scene` tool on the lab MCP. `LAB_RENDER_PORT` (default 3020) serves `GET /v1/render/next` and `POST /v1/render/taken/<id>` to `LAB_RENDER_PEER` alone, with no bearer, because a public spec holds no private field. `petedio-workspace` `lab-scene/render/worker.py --pull http://192.168.50.237:3020` collects the jobs. A restart empties the queue, and the rendered files stay on Pete-AI.

**Brief skill.** `LAB_SKILL_BRIEF` is `off` (default) or `on`. With it on, Pulse reads the lab overview at 07:00 Eastern each day. Code builds the list of what needs Pedro: a monitor that is not up, a guest that is not running, a stalled merge desk, a unit that is not active, or a section that could not be read. An empty list sends nothing and asks no model, and the journal line `skill brief quiet` says what was read. Otherwise the model words the list as a few sentences made for text to speech, code checks them, and Pulse sends one DM through Reflex's `/v1/notify`. `LAB_BRIEF_IGNORE_VMIDS` is a comma list of guests whose stop is their normal state, such as the staging box. `bun run replay` scores the skill on `src/lab/machine/replay/briefCases.ts`. A DM that Reflex refuses is tried again each minute until 07:10. A restart inside the ten-minute window can send a second brief, because the sent date is held in memory.

**Toolkits.** `LAB_MEDIA_TOOLKITS` is a comma list of kits: `core` (find_in_library, trace_request, list_queue,
list_queue_errors), `health` (check_vpn, diagnose_dead_download, check_storage_pools, check_disk_space, check_indexers), `audit` (check_seerr_drift,
check_app_versions, list_partial_files, get_now_playing), `subtitles` (check_subtitles, find_subtitles, request_action) and `search`
(search_knowledge). Unset offers every kit. An unknown name stops startup, so a typo cannot silently shrink the tool set.
To compare tool counts, restart with a different list and read the `tools` and `toolkits` labels.

**Scrape door.** `/metrics` answers on `127.0.0.1:LAB_PORT` for local probes. To let Prometheus read it, set
`LAB_METRICS_HOST` to the LAN address. A second listener then serves only `GET /metrics` on `LAB_METRICS_PORT`
(3019), and answers 403 to any peer other than `LAB_METRICS_PEER` (192.168.50.240, Prometheus). It is off while
`LAB_METRICS_HOST` is unset.

### Changes need your tap (PET-869)

The model cannot change anything. Its `request_action` tool validates a request and returns a
proposal, and Pulse hands the proposals to Reflex with the answer. Three actions exist:

| Action | Runs | Confirm |
|---|---|---|
| `subtitles` for one title that resolved to one Bazarr item | `POST /v1/media/act` on Pulse: Bazarr `PATCH /api/series` or `/api/movies` with `action=search-missing` | yes |
| `replace` for one movie that downloaded as the wrong film | `POST /v1/media/act` on Pulse: tracerr `request_replace_movie`, which deletes the movie's one file, blocklists the grabbed release and searches again. The card quotes the dry run, which names the file and the release | yes |
| `blocklist` for one title with a stalled, failed or import-blocked download | `POST /v1/media/act` on Pulse: tracerr `request_blocklist`, which removes that title's failing queue items from qBittorrent, blocklists the releases and lets the app search again. The card names the items; tracerr refuses if the failing set changed since the dry run | yes |
| `grab_release` for one movie whose releases are all held back by the seeder minimum | `POST /v1/media/act` on Pulse: tracerr `request_grab_release`, which grabs the one release Radarr rejected only for too few seeders. The card names the release and its seeders; tracerr refuses if the release changed since the dry run, if any other rejection applies, or if the movie has a file | yes |
| `plex_refresh` for one title that Radarr or Sonarr has and Plex does not show | `POST /v1/media/act` on Pulse: tracerr `request_plex_refresh`, which scans the title's whole library section (`Movies` or `TV Shows`) on both Plex servers. It deletes nothing, and a scan that one server refuses counts as failed. The card quotes the dry run | yes |
| `seerr_sync` when a title is in Plex but seerr shows it missing or partially available | `POST /v1/media/act` on Pulse: tracerr `request_seerr_sync`, which starts seerr's `availability-sync` job and no other. It takes no title, refuses while the job runs, and reports that the sync started, not that it finished. The card quotes the dry run | yes |
| `update_check` for one target | the `/update check` workflow run, followed in the DM | no, it reads and changes nothing |
| `update_apply` for one target | the `/update apply` workflow run, with force off | yes |

A button names a random id. The action and its arguments stay in Reflex's memory, so a forged
`customId` cannot name a different title or target. A tap works once, within ten minutes, for the
owner only, and removes the buttons first. A restart empties the store, and old buttons then say
they expired. The Bazarr key (`LAB_BAZARR_KEY`) lives in Pulse's env and never reaches
Reflex or the model. Without it there are no subtitle tools and `/v1/media/act` answers 404.
Refreshing Plex is not offered yet: it needs a Plex token and its own proposal.

## media-doctor: the read-only "why is this missing" check

`src/doctor/` is its own process (`bun run build:doctor-binary`), bound to 127.0.0.1. It holds six tracerr reads and no write tool: `check_storage_pools`, `check_disk_space`, `check_vpn`, `check_indexers`, `list_queue_errors` and, when you name a title, `trace_request`. The code runs them together and returns them in that order, with tracerr's text for each with a count of what it read. A check that fails is `unreadable`, never a pass. A keyword match on tracerr's text flags a check, and no match never reads as healthy: the summary says to read each note. Reading nothing returns 502. No model picks a check or writes the verdict.

`POST /v1/diagnose` takes `{ title?, season?, episode? }` and a bearer token. An empty `DOCTOR_TOKEN` stops startup. Pulse offers one more tool, `ask_doctor`, when `LAB_DOCTOR_TOKEN` is set. It sits beside the existing tracerr reads and replaces none of them; removing the single reads from Pulse is a separate decision. The `doctor` kit holds it, so `LAB_MEDIA_TOOLKITS` must name `doctor` (or be unset) to offer it. Any fix still goes through the existing Confirm card.

| Variable | Process | Effect |
|---|---|---|
| `DOCTOR_TOKEN`, `DOCTOR_TRACERR_TOKEN` | doctor | Required. Bearer for callers, and the doctor's own tracerr read token. |
| `DOCTOR_PORT`, `DOCTOR_TRACERR_URL` | doctor | Default 8241 and `http://192.168.50.237:8237`. |
| `LAB_DOCTOR_URL`, `LAB_DOCTOR_TOKEN` | Pulse | Default `http://127.0.0.1:8241`. The token turns `ask_doctor` on. |

The systemd unit and the secrets for 237 are not part of this change.

## The nightly drift check (PET-671)

`lab-agent` compares live Proxmox guests with the vault's `Hosts/hosts-inventory.md` and the
host notes' frontmatter, once a day at `LAB_DRIFT_AT` (11:15 UTC by default). Code finds the
drift: a guest with no row or no note, a row or a note naming a guest Proxmox lacks, and a
node, state or name that disagrees. The check calls no model: the DM is the header below
plus one plain line per finding.

- Every DM leads with what the run read, such as `21 guests from Proxmox, 21 inventory rows,
  27 guest notes (petedio-vault @ 1a2b3c4)`.
- A clean run logs those counts and sends nothing.
- A failed read sends a failure DM. It never reports "no drift".
- A vault file or table row the check cannot read is a finding, listed first as `vault:`. A
  `Hosts/` file with no `type: host`, an inventory row that does not parse (including one above
  the first `###` node heading or with no leading pipe), and a guest note
  with no numeric `vmid` or an unknown `kind` are all reported, never skipped.
- A DM that Reflex refuses is tried three times, with waits of 15 s and 60 s, so a restart at
  11:15 UTC does not lose the night. `/health` reports `drift` down if all three fail.
- The DM holds about 1,700 characters. Past that it drops whole lines and says how many. Every
  finding is in the run's `drift check` log line (`journalctl -u lab-agent`) and in the
  `lines` field of the `POST /v1/drift/run` answer.

The DM goes through Reflex's `/v1/notify` with `LAB_NOTIFY_TOKEN`. To run the check
without waiting for the schedule, `POST /v1/drift/run` with the ask bearer; it DMs exactly
as the nightly run does, and returns the outcome with every finding.

## The lab MCP (PET-667)

`lab-agent` also serves the lab tools to claude.ai project threads as an MCP server, at
`https://pdlab.dev/mcp/lab` through the Cloudflare tunnel. It stays off until
`LAB_ACCESS_AUD` is set, and then every setting below must be valid.

| Setting | What it is |
|---|---|
| `LAB_MCP_HOST`, `LAB_MCP_PORT` | The LAN address and port it listens on, `192.168.50.237:3017` |
| `LAB_MCP_PEER` | The only source it accepts, the tunnel host `192.168.50.112` |
| `LAB_ACCESS_TEAM_DOMAIN`, `LAB_ACCESS_AUD` | The Access team and the lab app's AUD tag, for the JWT check |
| `LAB_ACCESS_EMAILS` | The emails it admits, comma-separated |

- **Transport:** Streamable HTTP, stateless. Each POST carries one JSON-RPC request:
  `initialize`, `ping`, `tools/list` or `tools/call`. There is no stream, no session and no
  `ask` tool, because a thread is already a model.
- **Output envelope (PET-1089):** every tool lists the same `outputSchema`, `{ source, data, truncated?, note? }`, and a
  successful call returns that envelope as `structuredContent` beside the text. `data` is untyped because each tool shapes
  its own. Every tool, not only `get_host_note`, is cut to 16 KB: a cut answer keeps a valid envelope, sets `truncated`
  and turns `data` into a string prefix.
- **Two checks on every request:** the source address must be the tunnel host, and the
  `Cf-Access-Jwt-Assertion` JWT must verify against the team's keys, the app's AUD tag, the
  issuer, its expiry and the email list. Either failure gets 403 and runs nothing.
- **Audit:** every call logs the caller's email, the tool, its input, its outcome, its size
  and its duration to the journal.

Phase 1 adds three tools to the library for both doors:

| Tool | Reads |
|---|---|
| `check_merge_desk` | Reflex's `/health`: the merge desk's mode and last poll |
| `check_services` | `systemctl show` for `pete-bot.service` and `lab-agent.service` only |
| `check_secrets` | KV v2 metadata under `kv/metadata/services/`: names, versions and times, never a value or a field name |

`check_secrets` uses a periodic token with read and list on that metadata path only.
`lab-agent` renews it twice a day. While Vault is sealed, the tool says so.
`LAB_VAULT_TOKEN` and `LAB_VAULT_CA_FILE` are required even while the MCP door is off, so
`lab-agent` starts only after `PET-670`'s seed script has minted that token.

The lab MCP serves three more reads that the `/lab` loop does not:

| Tool | Reads |
|---|---|
| `check_http` | One GET or HEAD request to `pdlab.dev`, a subdomain or `192.168.50.x`: status, timing and a few headers. It returns no body and follows no redirect |
| `get_now_playing` | tracerr's Plex read: who is watching. It gates Plex patching (`PET-815`). It needs the tracerr token |
| `preview_change` | The `pr-touch` and plan comments CI posts on a `petedio-iac` or `petedio-media-iac` PR: what it touches, with flags. It reads comments from `github-actions[bot]` only and reports a missing comment as missing |
| `get_machine_state` | Scrape targets and failed units on guests 223, 233 and 247 from Prometheus, and Vault's seal state and version from `sys/health`. MCP only (PET-1144) |
| `get_glance` | One small summary for a phone widget: a headline with the worst thing first, what is down, the `lab-write` taps and PRs that wait on Pedro, the PRs merged today, open and closed threads, the staging box, and how many items the job board gained today. Each section says whether it was read |
| `list_lab_jobs` | Every `petedio-iac` lab run of the last day and its state (queued, waiting at a tap, running, stale, succeeded, failed, cancelled), with its change, PET key, apply-queue id and, for a failed run, the failed job and step. Reads Reflex's `GET /v1/jobs`. MCP only |

### The job tracker

Reflex reads `petedio-iac`'s lab runs from GitHub once a minute with the lab-action App, and serves them at
`GET /v1/jobs` with `LAB_ASK_TOKEN` as the bearer. GitHub is the source, so a cancelled run or a dead runner
still shows: a run GitHub calls unfinished 45 minutes past its last update is `stale`. When a run ends, Reflex
writes one Hippocampus journal entry tagged `job-ended`, `job-<state>`, the PET key and the change, through
`DESK_LEDGER_URL`. The state file `job-tracker.json` sits beside the apply
queue's, and `JOB_TRACKER=off` stops it. The route answers 503 while the tracker is off or has not read.

When a deploy fails, Reflex DMs Pedro once through the hub, with the failed step and a button to the run. A
deploy is a `deploy-*`, apply or rotate workflow, or a `lab-action` `playbook_apply` or `guest_restart`. Reads,
pull request CI and a rejected tap stay quiet, and `lab-window.yml` posts its own failure.

The other deploying repositories are read every five minutes with the merge desk's App, as check runs on their
last three `main` commits (`src/jobs/repoDeploys.ts`). The message names the job, not the step. A repository
that App cannot read is named in the log. `hippocampus` and `medulla` are outside it: their `deploy.yml` posts
to `POST /v1/deploy-stopped` on failure, with the run's GitHub OIDC token (audience `reflex-deploy-stopped`)
as the bearer. No secret is stored. When `galaxy.ansible.com` does not answer, every stopped Ansible
deploy shares one message.

`get_glance` reads what waits on Pedro from Reflex's `GET /v1/tracker`, at `LAB_TRACKER_URL`. That
route reads `tracker/open.json` in `petedio-pm` with the merge desk's GitHub client, at most once a
minute, and takes `LAB_ASK_TOKEN` as its bearer. It answers 503 while the desk is off and 502 when
the file is missing or not the tracker's shape. The tool reports that as an unread section, and its
headline says "All clear" only when the lab and the tracker were both read in full.

The job count reads `LAB_GLANCE_JOBS_PROJECT` (default `JOBS`) with `LAB_PLANE_TOKEN`, at most once in
ten minutes, and returns a count only. `get_plane_item` still reads `LAB_PLANE_PROJECTS` alone. The
Plane user behind the token must be a member of that project, or the section reports unread.

## Status lookups (`list_needs`, `change_progress`)

Both are pull only and MCP only (`CHG-0037`). `list_needs` returns what waits on Pedro in order, and
`change_progress` returns each open change, or one change with its tickets. `petedio-pm`'s tracker job
writes `tracker/needs.json` and `tracker/changes.json` each ten minutes. Reflex serves them on
`GET /v1/needs` and `GET /v1/changes`, with `LAB_ASK_TOKEN` as the bearer. The tools lay the waiting runs
from `GET /v1/jobs` over the file. When that read fails, they keep every tap and say it was not read live.

## Prove-it checks (`run_check`)

`run_check` on the lab MCP proves that a service does its job, by doing what a person would do with it
(`src/lab/prove/`). A pass returns a `proof` line for the ticket's `close`, and every run that happened writes
that line to the Claude journal with the tag `prove`.

| Service | What it does | What it does not prove |
|---|---|---|
| `recall` | Reads `/freshz`, asks four known questions, needs each known note in the top five, and needs each answer reranked | Answer quality beyond those four |
| `reflex` | Reads the merge desk's last poll, runs a silent alert drill (`POST /v1/prove/alert`), and finds its request ID in Loki from Reflex, Pulse and Thalamus | That Discord delivers a DM: it reads only that the bot is logged in |
| `planner` | Runs one goal through `POST /v1/proposals` | Nothing yet: it is not wired and answers `not_run` |
| `media` | Reads tracerr's `/health/stack`, and needs the film and TV libraries from both Plex servers | That a film plays |
| `backups` | Needs the pve01, pve02 and pve03 backup-health monitors up, with a report from the last 26 hours | That a copy restores |
| `vault` | Needs Vault unsealed and a service token that lists secret names | That any one secret is right |
| `site` | Loads pdlab.dev and every page in its sitemap | How a page looks |
| `memory` | Reads the journal back, with an entry from the last 24 hours | That a write lands. The receipt's own journal write shows that |
| `models` | Asks one question through the Thalamus gateway | How good an answer is |
| `tracker` | Reads one known work item from Plane | That a write lands |
| `telemetry` | Needs every Prometheus target up except the laptop, and both hub services' logs from the last 30 minutes in Loki | That a dashboard shows them |
| `signin` | Needs Authentik ready, its login flow's first stage and the Cloudflare Access keys | That a person can sign in |

A call waits 80 seconds, then answers `running`. Call it again with `last: true`. No check sends a Discord message.

## Quick start

```bash
bun install
cp .env.example .env  # configure DISCORD_TOKEN, DISCORD_CLIENT_ID, OWNER_USER_ID
bun dev
```

## Scripts

```bash
bun dev            # dev server (hot reload)
bun test           # run tests (Bun is the only runtime; see bunfig.toml)
bun run typecheck
bun run lint
bun run build:binary   # standalone linux-x64 executable, what the deploy ships
scripts/smoke-binary.sh   # start that binary and check it loads, as CI does
```

Bun 1.4.2 or later is required.

## Commands

| Command | What it does |
|---------|--------------|
| `/status` | Reports how many incidents are open, whether `/update` is configured, and uptime |
| `/lab <question>` | Asks Pulse where something runs, whether it is up, or what changed (PET-669) |
| `/update check [target]` | Shows current and available versions through GitHub Actions; changes nothing |
| `/update apply <target> [force]` | Applies available updates through the same workflow. Plex skips itself while anyone is watching, unless `force` |

### `/update` (PET-395)

`/update` holds no access to the media hosts. It starts petedio-media-iac's
`media-updates.yml` with a token that can run workflows in that one repo, follows the run,
and shows the report the run printed. The run mints its own narrow Vault role and runs
Ansible from a homelab runner.

Targets are `plex`, `sonarr`, `radarr`, `prowlarr`, `bazarr`, `arr` (all three), and `plex-and-arr`,
the default for `check`. Each result says how the run ended: green when nothing is left to
do, yellow for an available update or a service that skipped itself, and red for a failure.
A run that never appears, or is still going after 30 minutes, says so. Past Discord's
15-minute interaction token, the result arrives as a DM.

To enable it:

1. Create a fine-grained token limited to `PeteDio-Labs/petedio-media-iac`, with
   **Actions** read and write.
2. Store it in Vault without it reaching your shell history:

   ```bash
   read -rs T; printf '%s' "$T" | vault kv patch kv/services/pete-bot github_updates_token=-; unset T
   ```

3. Deploy. An empty token leaves `/update` answering that it is not configured.

## HTTP surface

Port 3015, separate from the metrics port so app traffic cannot affect a scrape.

| Route | Auth | What it does |
|-------|------|--------------|
| `GET /health` | none | Liveness. Carries uptime, the number of open incidents, the merge desk and the reports |
| `POST /v1/alert` | alert bearer | Uptime Kuma webhook → the owner's DM |
| `POST /v1/notify` | notify bearer | `{from, message}` → one DM to the owner. Records nothing |

`/v1/alert` takes a **bearer token, not HMAC**, and that is forced rather than chosen:
Kuma's generic webhook cannot sign a body. Do not "fix" this by adding HMAC and
wondering why Kuma 401s.

`/v1/notify` takes its own `NOTIFY_BEARER_TOKEN` (PET-584), and neither token opens the
other route. The notify token sits on the session hosts, so a session that can DM the owner
cannot post a fake alert. The body is `{"from": "<1–100 characters>",
"message": "<1–1800 characters>"}`, and unknown keys are ignored. The DM leads with the
sender in bold so a phone's notification preview says who is talking, and it pings no one,
whatever the text mentions. A success returns `{ok, action: "sent", channelId, messageId}`.
A bad body returns 400, and a Discord failure returns 502. The log holds the sender and the
message id, never the text.

The Anthropic API gateway (PET-617) is retired (PET-744). `lab-agent` runs on Ollama, and no route in this process
holds an Anthropic key. `LAB_PROVIDER=gateway` is refused at Pulse's startup.

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DISCORD_TOKEN` | Yes | — | Discord bot token |
| `DISCORD_CLIENT_ID` | Yes | — | Discord application client id |
| `OWNER_USER_ID` | Yes | — | The only account this app answers, and the only one it DMs |
| `HTTP_SERVER_ENABLED` | No | `true` | Serve `/health`, `/v1/alert` and `/v1/notify` |
| `HTTP_SERVER_PORT` | No | `3015` | Port for the above |
| `ALERT_MAINTENANCE_WINDOWS` | No | — | Comma-separated `<IANA zone> <HH:MM> <minutes>`, for example `America/New_York 02:45 30`. A DOWN inside one is held. Empty turns the hold off. A malformed value stops the process at start |
| `ALERT_MAINTENANCE_DEADLINE_MS` | No | `300000` | Whole milliseconds, 1 to 24 days; empty uses the default. The deadline for a held DOWN until a monitor has 5 recoveries on record. After that: mean plus one SD, rounded up to a 20 s heartbeat, plus one heartbeat |
| `ALERT_BASELINE_PATH` | No | — | Where recovery times persist. Empty keeps them in memory |
| `ALERT_RECONCILE_KUMA_URL` | No | — | Kuma base URL, for example `http://192.168.50.4:3001`. When set, a sweep replays a DOWN that arrived while pete-bot was down (`PET-1068`), because Kuma never resends one. Empty turns it off |
| `ALERT_RECONCILE_KUMA_SLUG` | No | `fault-study` | The status page the sweep reads. It sees only the monitors on that page |
| `ALERT_RECONCILE_MS` | No | `300000` | Sweep interval in milliseconds; the first sweep runs 15 s after start |
| `ALERT_BEARER_TOKEN` | No | — | Bearer token for `/v1/alert`, which Uptime Kuma sends. Empty refuses every alert |
| `NOTIFY_BEARER_TOKEN` | No | — | Bearer token for `/v1/notify`, which sessions send. Empty refuses every notify |
| `DESK_CLAUDE_REVIEWERS` | No | — | Comma-separated GitHub logins whose `Claude review:` line is the required review for tier 0 and 1. Empty keeps the Codex-only gate |
| `CODEX_REVIEW_BEARER_TOKEN` | No | — | Bearer token for `/v1/codex-review`, which Pulse calls. Empty refuses every request |
| `ALERT_COALESCE_MS` | No | `60000` | Grouping window; `0` disables grouping |
| `ALERT_STATE_PATH` | No | — | Open incidents on disk; empty means memory only |
| `GITHUB_UPDATES_TOKEN` | No | — | Token `/update` dispatches with; empty leaves `/update` saying it is not configured |
| `UPDATES_REPO` | No | `PeteDio-Labs/petedio-media-iac` | Repo that holds the update workflow |
| `UPDATES_WORKFLOW` | No | `media-updates.yml` | The workflow `/update` dispatches |
| `GITHUB_KEYS_TOKEN` | No | — | Token the dashboard's Secrets API dispatches `keys.yml` with. Fine-grained, limited to `PeteDio-Labs/petedio-iac`, Actions read and write. With `KEYS_ADMIN_EMAILS`, it turns `/api/keys` on; either one empty leaves it answering 404 |
| `WINDOWS_DISPATCH`, `WINDOWS_TOKEN`, `WINDOWS_REPO`, `WINDOWS_WORKFLOW`, `WINDOWS_STATE_PATH` | No | token falls back to `GITHUB_KEYS_TOKEN` | The patch window dispatcher (PET-1032). At 4:30 and 5:00 AM ET Saturday and 4:30 AM ET Monday it dispatches `lab-window.yml` in `petedio-iac` with the slot name, because GitHub starts that workflow's schedule hours late. It runs when a token is present; `WINDOWS_DISPATCH=off` stops it. `WINDOWS_STATE_PATH` is required and keeps which slots fired, so a restart never repeats one; without it the dispatcher refuses to run. The host env file sets it to `/var/lib/pete-bot/windows.json`. The token is `windows_token` in `kv/services/pete-bot`. A failed dispatch is retried for 10 minutes, then it DMs the owner once |
| `APPLY_QUEUE`, `APPLY_QUEUE_STATE_PATH` | No | on; `apply-queue.json` beside `WINDOWS_STATE_PATH` | The apply queue (PET-1248, see [Apply queue](#apply-queue)). `APPLY_QUEUE=off` stops it. It needs the `LAB_ACTION_APP_*` values the restart card uses |
| `LAB_ACTION_APP_ID`, `LAB_ACTION_INSTALLATION_ID`, `LAB_ACTION_APP_KEY_PATH` | No | — | The GitHub App the DOWN alert's restart card dispatches `lab-action.yml` with (PET-1069). The App holds Actions write on `PeteDio-Labs/petedio-iac` only, and Reflex mints a one-hour installation token from its key for each tap. All three must be set, or the card is off. The restart still waits on your tap on the `lab-write` environment |
| `LAB_RESTART_VMIDS` | No | `222` | Guests the restart card may name, comma-separated three-digit VMIDs. The workflow's own table (`scripts/lab-guest-restart.py`) must also hold the guest |
| `KEYS_ADMIN_EMAILS` | No | — | Comma-separated emails allowed to use `/api/keys`. They must also pass the dashboard's Access check |
| `LOKI_URL` | No | — | Loki base URL. With it, the dashboard feed carries an `llm` section read from `{job="llm-gateway"}` (the last 24 hours, cached for a minute), and the Health tab lists the newest model calls. Empty leaves the table out. The records hold lengths and hashes, never text |
| `KEYS_REPO`, `KEYS_WORKFLOW` | No | `PeteDio-Labs/petedio-iac`, `keys.yml` | The workflow the Secrets API dispatches |
| `UPDATES_FIND_TIMEOUT_MS` | No | `90000` | How long a dispatched run may take to appear |
| `UPDATES_RUN_TIMEOUT_MS` | No | `1800000` | How long `/update` follows a run |
| `UPDATES_POLL_MS` | No | `10000` | How often it asks GitHub about the run |
| `METRICS_ENABLED` | No | `true` | Serve `/metrics` |
| `METRICS_PORT` | No | `9090` | Port for `/metrics` |
| `LOG_LEVEL` | No | `info` | Pino log level |

## Metrics

Every series below has a write site, and a test asserts the registry holds these and
only these — five metrics once shipped for months describing an event stream that had
been deleted, so a working command and a broken one scraped identically.

| Metric | Type | Labels | Description |
|--------|------|--------|-------------|
| `discord_bot_up` | Gauge | — | 1 connected, 0 disconnected |
| `discord_bot_websocket_latency_seconds` | Gauge | — | Websocket ping |
| `pete_bot_ask_total` | Counter | `surface`, `status` | Commands by surface (`update`, or the refused command) and outcome |
| `pete_bot_ask_duration_seconds` | Histogram | `surface` | Command to rendered result |
| `pete_bot_alert_dms_total` | Counter | `action`, `status` | Alerts delivered, sent vs edited |
| `pete_bot_alert_batches_open` | Gauge | — | Incidents currently open |
| `pete_bot_alert_decisions_total` | Counter | `decision`, `outcome` | Maintenance-window decisions: `decision` held, released or deadline; `outcome` pending, recovered, alerted, recovered_late (the deadline passed and the monitor had recovered: one "recovered after N" message) or error |

## Project structure

```
src/
├── clients/      # githubActions — starts and follows the /update run
├── lab/          # Pulse (PET-669): settings, the agent loop and its HTTP surface
│   └── tools/    # the read-only lab tool library (PET-668)
├── commands/     # /status, /update and /lab definitions, and registration
├── events/       # interactionCreate (slash commands)
├── metrics/      # Prometheus registry and the metrics server
├── server/       # HTTP app, /v1/alert, /v1/notify, and the incident store
└── utils/        # logger
```

## What this used to be

An Ollama tool-calling bot for Mission Control, ArgoCD and Kubernetes. All three are torn
down, so the tool layer, the SSE event stream, the plan-expiry sweep and the HMAC-gated
Mission Control routes are gone with them. It then forwarded `/ask` and plain DMs to tracerr
until PET-518 handed that job to Muse.

## Deployment

On merge to `main`, `deploy.yml` compiles the standalone binary on a homelab x64 runner
and installs it to media-dash-237 by running `configure-pete-bot.yml` from
`petedio-iac`. Secrets come from Vault over GitHub OIDC. The play proves the process
reached Discord by grepping the journal for `logged in as`, because a bad token leaves
`/health` perfectly green.

When a deploy succeeds, `mcp-portal-sync.yml` asks Cloudflare to read the lab MCP server's tool
list again, so a tool added to `lab-agent` reaches the connector at `mcp.pdlab.dev` (PET-1055).
It runs `scripts/mcp-portal-sync.py` from `petedio-iac` and signs in to Vault as
`deploy-mcp-portal-sync-reflex`. A failed sync fails its own run, not the deploy. A deploy that
leaves `lab-agent` uninstalled syncs the tools the server had before. To check without a sync,
dispatch it with `mode=check`. To prove one tool arrived, add `expect=lab:<tool>`.

## Weekly PR report and dashboard (PET-868)

Every Sunday after 22:30 Eastern, Reflex stores one record per Monday-to-Sunday week: the PRs merged across `REPORT_REPOS`, counts by repo and author, and a two-sentence focus summary from `qwen3:8b` on the Ollama LXC (246). A past week that has no record is built at the next check. Weeks before 2026-11-02 are not back-filled.

To turn it on, set `REPORTS_MODE=on` and these variables:

| Variable | Meaning |
|---|---|
| `WEEKLY_REPORT_DIR` | Directory for the `<monday>.json` files. Empty turns the feature off. |
| `WEEKLY_ACCESS_TEAM_DOMAIN`, `WEEKLY_ACCESS_AUD`, `WEEKLY_ACCESS_EMAILS` | The Cloudflare Access application that fronts the dashboard. All three are required: the dashboard never starts without them. |
| `WEEKLY_ACCESS_AGENTS` | Optional. `<32 hex>.access=<name>` pairs for Access service tokens, such as the staging site's proxy. An agent can send GET requests only; the summary route refuses it. |
| `WEEKLY_DASH_HOST`, `WEEKLY_DASH_PORT` | Listener address. Default `127.0.0.1:3018`. |
| `WEEKLY_OLLAMA_URL` | Default `http://192.168.50.246:11434`. |
| `LLM_GATEWAY_URL`, `LLM_GATEWAY_TOKEN` | Both set sends every pete-bot model call through llm-gateway's `POST /v1/chat`: Kuma triage as caller `kuma-triage` (priority 0), the merge desk's Qwen review as `desk-review` (priority 7) and the weekly summary as `weekly-report` (priority 9). Only an unreachable gateway falls back to Ollama direct, and the log says so. The deploy reads the bearer from `kv/callers/internal/llm-gateway-shared` first and from `kv/services/llm-gateway` (`ask_token`) as the fallback (`PET-986`). The merge desk also reports each Codex run to Thalamus as a `POST /v1/record` audit record (model, effort, seconds and result, no text), so monitoring sees runs on 248 (`PET-1214`). A failed report is logged and never changes the review. |
| `LLM_GATEWAY_JOBS`, `LAB_LLM_GATEWAY_JOBS` | Comma-separated caller names (`kuma-triage`, `desk-review`, `weekly-report`, `lab-agent`), or `all`. A named caller sends its thalamus job class (`cortex/fast`, `cortex/think`, `cortex/tools`) and, for `kuma-triage` and `weekly-report`, `idempotent: true` so a timeout retries once. Unset sends none, so merging changes nothing. An older gateway that answers 400 `unknown field: job` gets the call again without the job fields, but deploy thalamus 0.1.7 first. Move one caller at a time and watch its `job` in the audit records (PET-1074). |

If Qwen cannot answer, the week keeps its count and shows "Summary not generated" with the reason. `/health` on the bot reports `weekly`, and `/health` on port 3018 reports the stored weeks and the last attempt.

## Secrets API (dashboard)

The feed's `backups`, `history` and `triage` sections come from three places. `backups` is the newest backup copy per guest, read by Pulse from Proxmox (`GET /v1/backups`, the ask bearer, cached 5 minutes) and left out of the feed when the read fails. `history` and `triage` come from `dashboard-ledger.json` beside the report store (`src/reports/ledger.ts`), which a sampler fills every 5 minutes: alerts per day, one uptime cell per service per half hour, and the incident counts since the ledger began. CVE days come from the hub's daily records. Triage is not wired into the alert path, so every incident counts as sent plain unless a held DOWN carried a card. No failover drill is recorded anywhere, so the drill list is empty.

`/api/keys` serves the dashboard's Secrets screen, on the same listener and behind the same Access check as the rest of the dashboard.

With the token and admin list set, pete-bot also starts `keys.yml` `list` 90 seconds after start and every 6 hours, and keeps the parsed result in `keys-list.json` beside the report store (`src/keys/cache.ts`, `src/keys/refresh.ts`). A finished `list` read through `/api/keys` refreshes it too. `/api/dashboard` carries it as the `keys` section, so the read-only staging screen can show it. The section holds names, owners and dates; no key value is read here. A run that fails leaves the last good list in place and logs why.

| Route | Does |
|---|---|
| `POST /api/keys/runs` with `{ action, name? }` | Starts `keys.yml` in `petedio-iac`. `action` is `list`, `sync`, `rotate`, `renew` or `reissue`. The last three need an agent name. |
| `GET /api/keys/runs/:id` | The run's state by request id: `queued`, `running`, `waiting_tap`, `done`, `failed` or `not_found`. A finished `list` adds the parsed rows. |

- **pete-bot never sees a key.** `keys.yml` runs on the lab runner, writes to Vault and Cloudflare after the `lab-write` tap, and prints names, owners and dates only. The owner copies a key from Vault.
- **Every write waits on the tap.** A request here only asks. Six writes an hour at most, five seconds apart.
- **Same origin only.** The CORS rule covers `GET /api/dashboard` alone, a request with another `Origin` is refused, and the body must be `application/json`. A dashboard on staging or on AWS cannot call it.
- **Off until configured.** Without `GITHUB_KEYS_TOKEN` and `KEYS_ADMIN_EMAILS`, every `/api/keys` route answers 404. A signed-in email outside `KEYS_ADMIN_EMAILS` gets 403.

## Quick-action buttons on a hub DM

`POST /v1/post` and the lab MCP's `notify_pedro` accept an optional `actions` array of up to four
`{ id, label }` buttons. `id` matches `^[a-z0-9-]{1,24}$` and must be unique; `label` is 1 to 30
characters. Only the owner can tap one. The first tap records an `answer` event in the alert log,
edits the DM to add `Answered: <label>` and removes the buttons. To read the answer, call `get_alert`
with the returned `AL-` ID: it shows the action and time, or `no answer yet`. Code can call
`readAnswers(alertId?)` from `src/server/alertLog.ts`.

## Apply queue

When one lab apply finishes, Reflex starts the next (CHG-0028, PET-1248). To queue applies, add `apply-queue.json` to the root of `petedio-iac` in a pull request:

```json
{ "queues": [ { "id": "ddd-1", "change": "CHG-0028",
    "steps": [ { "target": "services/configure-warehouse.yml", "pet": "PET-1246" } ] } ] }
```

- `target` is a playbook from `scripts/lab-playbooks.txt`. `args` is optional: `batch=apps`, `batch=platform`, `batch=plex` or `batch=rest`; `base/patch-guests.yml` needs one. An `id` starts with a letter.
- Reflex dispatches `playbook_apply` of `lab-action.yml` with the restart card's GitHub App. Every run still waits for Pedro's tap on `lab-write`.
- Pedro gets a message only when he has to act: a run waits at that tap, or the queue has waited 30 minutes behind another run.
- A halted or stuck queue goes to the Hippocampus journal (tag `apply-queue`, through `DESK_LEDGER_URL`) and the log.
- Queues start in file order, one step at a time. Reflex starts nothing while any apply is queued or in progress, and sends one message after 30 minutes.
- A run that waits at its tap holds only its own queue and its own target. Other queues keep going, so several taps can wait at once, and you choose their order. `lab-action.yml` groups its apply job by target, so those runs cannot cancel each other. Targets that can restart a node, guest or shared service keep the `lab-write` group, and Reflex holds them while anything in that group is unfinished. One `iac` runner runs one apply at a time. A second run for one target, started by hand just after that check, can still cancel one, and a cancelled step halts its queue. A pass that keeps failing for 10 minutes is reported once. A run that does not succeed, a rejected tap included, halts its queue. The next queue still runs.
- To retry, add the remaining steps under a new `id`. Remove finished queues: a lost state file would start them again.
- Reflex reads the file every minute. GitHub can serve the previous copy for a few minutes after a merge.
