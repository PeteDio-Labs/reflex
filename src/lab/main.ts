/**
 * lab-agent: the lab-map agent's own process (PET-669). It runs as the `lab-agent` Unix
 * user under its own systemd unit on 237, never inside Reflex.
 *
 * ⚠ WHY A SECOND PROCESS. Reflex holds the Discord token and the merge desk's App key,
 * which can merge. This process holds the read credentials and runs the model loop, and it
 * holds nothing that can merge, deploy or write. Reflex's /lab command reaches it over
 * 127.0.0.1 with the ask bearer and gives it none of its own credentials.
 *
 * Built as its own binary: `bun run build:lab-binary`.
 */
import { ollamaCaller } from './ollama.js';
import { searchNotes } from './cue.js';
import { installLaneAuth } from '../utils/laneAuth.js';
import { loadLabConfig, type LabConfig } from './config.js';
import { AccessVerifier } from './access.js';
import { createMcpHandler } from './mcp.js';
import { createLabHandler, type Check } from './server.js';
import { createLabMetrics, createMetricsHandler } from './metrics.js';
import { ALL_TOOLKITS, selectMediaTools } from './toolkits.js';
import { buildLabTools, callTool, GitClone, LAB_UNITS, secretsHealth, VaultMetadataClient } from './tools/index.js';
import { ProxmoxClient, readBackups } from './tools/proxmox.js';
import { HostIndex } from './tools/hosts.js';
import { BRIEF_SLOT, briefDue, runBrief } from './machine/briefSkill.js';
import { StagingClock, type GuestReading, type StagingState } from './stagingClock.js';
import { driftHealth, msUntil, notifier, readLab, runDriftCheck, singleFlight, type DriftOutcome } from './drift.js';
import { readKuma } from './tools/kuma.js';
import { httpProbeTool } from './tools/http.js';
import { previewChangeTool } from './tools/preview.js';
import { machineStateTool } from './tools/machineState.js';
import { blocklistViaTracerr, grabReleaseViaTracerr, refreshPlexViaTracerr, replaceMovieViaTracerr, searchMissingViaTracerr, seerrSyncViaTracerr, tracerrTools } from './tools/tracerr.js';
import { bazarrFindTool, bazarrStatusTool, searchMissing } from './tools/bazarr.js';
import { queryMetricsTool } from './tools/metrics.js';
import { countLogsTool, queryLogsTool, traceRequestTool } from './tools/loki.js';
import { explainIncidentTool } from './tools/incident.js';
import { whatChangedTool } from './tools/changes.js';
import { createRenderHandler, RenderQueue } from './renderQueue.js';
import { renderSceneTool } from './tools/renderScene.js';
import { alertTool, listPostsTool } from './tools/alerts.js';
import { notifyPedroTool } from './tools/notifyPedro.js';
import { runHippocampusTidy } from './hippocampusTidy.js';
import { alertLogAnswers, runHostWatchdog, watchdogStatePath } from './hostWatchdog.js';
import { runLogDigest } from './logDigest.js';
import { askQwenTool } from './tools/askQwen.js';
import { qwenQueueTool } from './tools/qwenQueue.js';
import { cortexStatusTool, renderStatusTool, embedTool, transcribeTool } from './tools/labModels.js';
import { askClaudeTool, claudeBatchReadTool, claudeBatchSubmitTool, claudeUsageTool } from './tools/askClaude.js';
import { busInboxTool } from './tools/busInbox.js';
import { runBellWatch } from './bellWatch.js';
import { accessSync, constants as fsConstants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { catchUpTool, journalAppendTool, journalReadTool, noteReadTool, noteWriteTool, notesListTool } from './tools/hippocampus.js';
import { codexReviewStatusTool, queueCodexReviewTool } from './tools/codexReview.js';
import { openPrTool } from './tools/openPr.js';
import { glanceTool } from './tools/glance.js';
import { listJobsTool } from './tools/jobs.js';
import { changeProgressTool, needsTool } from './tools/lookups.js';
import { reviewsTool } from './tools/reviews.js';
import { PlaneClient } from './tools/plane.js';
import { askDoctorTool } from './tools/doctor.js';
import { runCheckTool } from './tools/runCheck.js';
import { ProveRunner } from './prove/runner.js';
import { recallCheck } from './prove/recall.js';
import { reflexCheck } from './prove/reflex.js';
import { plannerCheck } from './prove/planner.js';
import { mediaCheck } from './prove/media.js';
import { backupsCheck } from './prove/backups.js';
import { vaultCheck } from './prove/vault.js';
import { siteCheck } from './prove/site.js';
import { memoryCheck } from './prove/memory.js';
import { modelsCheck } from './prove/models.js';
import { trackerCheck } from './prove/tracker.js';
import { telemetryCheck } from './prove/telemetry.js';
import { signinCheck } from './prove/signin.js';
import { proposeActionTool } from './tools/propose.js';
import { gitAuthFromToken, repoReadToken } from './tools/githubToken.js';

function log(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));
}

// One line naming the bad setting, then exit, so systemd's status shows why it stopped.
// Before anything calls Ollama (PET-1342). A malformed value stops the start.
installLaneAuth();

let cfg: LabConfig;
try {
  cfg = loadLabConfig(process.env);
} catch (err) {
  log('lab-agent refused to start', { error: (err as Error).message });
  process.exit(1);
}

const vault = new GitClone('petedio-vault', cfg.clones.vault).useAuth(
  gitAuthFromToken(repoReadToken({ ...cfg.github, repo: cfg.github.vaultRepo })),
);
const history = [new GitClone('petedio-iac', cfg.clones.iac), new GitClone('petedio-media-iac', cfg.clones.mediaIac)];
const tools = buildLabTools({
  vault,
  history,
  proxmox: cfg.proxmox,
  kuma: cfg.kuma,
  secrets: cfg.vault,
  deskHealthUrl: cfg.deskHealthUrl,
  plane: cfg.plane ?? undefined,
  search: cfg.search ?? undefined,
  units: LAB_UNITS,
});
// The media assistant's tools (PET-869): tracerr's fifteen reads, plus search when it is set.
// With no tracerr token the map stays undefined and /v1/media/ask answers 404, so a host
// that has not been seeded says so instead of answering without its tools.
const bazarrCfg = cfg.bazarr ?? undefined;
const mediaTools = cfg.tracerr
  ? selectMediaTools(
      [
        ...tracerrTools(cfg.tracerr),
        ...(tools.has('search_knowledge') ? [tools.get('search_knowledge')!] : []),
        ...(bazarrCfg ? [bazarrStatusTool(bazarrCfg), bazarrFindTool(bazarrCfg)] : []),
        ...(cfg.doctor ? [askDoctorTool(cfg.doctor)] : []),
        proposeActionTool(bazarrCfg, cfg.tracerr ?? undefined),
      ],
      cfg.mediaToolkits,
    )
  : undefined;
if (mediaTools && cfg.mediaToolkits.includes('doctor') && !cfg.doctor && process.env.LAB_MEDIA_TOOLKITS?.trim()) {
  log('lab-agent refused to start', { error: 'LAB_MEDIA_TOOLKITS names doctor but LAB_DOCTOR_TOKEN is not set' });
  process.exit(1);
}
if (mediaTools && !cfg.doctor) log('ask_doctor is not offered: LAB_DOCTOR_TOKEN is not set');
// A kit can be valid and still select nothing (search with no search token, subtitles with no Bazarr key).
// Refuse, so the route is not live with no tools behind it.
if (mediaTools && mediaTools.size === 0) {
  log('lab-agent refused to start', { error: `LAB_MEDIA_TOOLKITS=${cfg.mediaToolkits.join(',')} selects no tool: the kits' tools are not configured` });
  process.exit(1);
}
const pve = new ProxmoxClient(cfg.proxmox);
const secrets = new VaultMetadataClient(cfg.vault);

// Keep the periodic Vault token alive. A failure is logged and shows on /health; it is not
// fatal, because a sealed Vault refuses renewals until it opens.
let lastRenewError: string | null = null;
async function renew(): Promise<void> {
  try {
    await secrets.renewSelf();
    lastRenewError = null;
  } catch (err) {
    lastRenewError = (err as Error).message;
    log('vault token renewal failed', { error: lastRenewError });
  }
}
void renew();
setInterval(() => void renew(), 12 * 60 * 60_000);

const checks: Record<string, Check> = {
  // The model backend. /api/tags lists the pulled models and spends nothing. A missing model
  // is a fault now, not a surprise at the first question.
  async model() {
    const res = await fetch(`${cfg.ollama.url}/api/tags`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(`ollama answered HTTP ${res.status} to /api/tags`);
    const names = ((await res.json()) as { models?: Array<{ name: string }> }).models?.map((m) => m.name) ?? [];
    if (!names.some((n) => n === cfg.model || n === `${cfg.model}:latest`)) throw new Error(`ollama has not pulled ${cfg.model}`);
    return `ollama up, ${cfg.model} pulled`;
  },
  async proxmox() {
    return `${(await pve.guests()).length} guests`;
  },
  async vault() {
    await vault.refresh();
    const s = await vault.state();
    if (s.fetchError) throw new Error(`fetch failed: ${s.fetchError}`);
    return GitClone.describe('petedio-vault', s);
  },
  // Present only when the media assistant is configured (PET-869). /health is open and touches
  // nothing in the stack, so it proves tracerr answers, not that its backends do.
  ...(cfg.tracerr
    ? {
        async tracerr() {
          const res = await fetch(`${cfg.tracerr!.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
          if (!res.ok) throw new Error(`tracerr answered HTTP ${res.status} to /health`);
          return 'tracerr up';
        },
      }
    : {}),
  async kuma() {
    return `${(await readKuma(cfg.kuma)).length} monitors`;
  },
  // Down when the last run could not DM what it found, or when no run has happened for
  // about a day (a dead timer, or a restart across the schedule). See driftHealth.
  async drift() {
    return driftHealth(lastDrift, startedAt, new Date(), cfg.drift.at);
  },
  async secrets() {
    return secretsHealth(secrets, lastRenewError, async () => {
      await renew();
      return lastRenewError;
    });
  },
};

const callModel = ollamaCaller(cfg.ollama.url, cfg.ollama.numCtx, fetch, cfg.llmGateway);
console.log(cfg.llmGateway ? `lab-agent: model calls go through the llm gateway at ${cfg.llmGateway.url}` : 'lab-agent: model calls go to Ollama direct');

// The nightly drift check (PET-671). Its own HostIndex over the same clone, so a run reads
// the vault at the commit the fetch just brought in.
const hostIndex = new HostIndex(vault);
const notify = notifier(cfg.drift.notifyUrl, cfg.drift.notifyToken);
let lastDrift: DriftOutcome | null = null;
const startedAt = new Date();
const runDrift = singleFlight(async () => {
  lastDrift = await runDriftCheck({
    read: () =>
      readLab({
        guests: () => pve.guests(),
        async vault() {
          const index = await hostIndex.load();
          const { fetchError } = await vault.state();
          return { inventory: index.inventory, notes: index.notes, unparsed: index.unparsed, source: index.source, fetchError: fetchError ?? null };
        },
      }),
    notify,
    log,
  });
  return lastDrift;
});
// setTimeout, re-armed after each run, so a run that overlaps midnight or a clock change
// still lands once a day at LAB_DRIFT_AT.
function scheduleDrift(): void {
  const wait = msUntil(cfg.drift.at, new Date());
  log('drift check scheduled', { at: `${cfg.drift.at}Z`, inMinutes: Math.round(wait / 60_000) });
  setTimeout(() => {
    runDrift()
      .catch((err) => log('drift check crashed', { level: 'error', error: (err as Error).message }))
      .finally(scheduleDrift);
  }, wait);
}
scheduleDrift();

// The nightly Hippocampus tidy (CHG-0005). Needs the gateway: with no gateway there is no audited path, so it stays off and says so.
if (cfg.hippocampusTidy && cfg.llmGateway) {
  const tidyCfg = cfg.hippocampusTidy;
  const gateway = cfg.llmGateway;
  const runTidy = singleFlight(() => runHippocampusTidy({ baseUrl: tidyCfg.baseUrl, tidyToken: tidyCfg.tidyToken }, gateway));
  const scheduleTidy = (): void => {
    const wait = msUntil(tidyCfg.at, new Date());
    log('hippocampus tidy scheduled', { at: `${tidyCfg.at}Z`, inMinutes: Math.round(wait / 60_000) });
    setTimeout(() => {
      runTidy()
        .then((o) => log('hippocampus tidy', { ...o }))
        .catch((err) => log('hippocampus tidy failed', { level: 'error', error: (err as Error).message }))
        .finally(scheduleTidy);
    }, wait);
  };
  scheduleTidy();
} else if (cfg.hippocampusTidy) {
  log('hippocampus tidy off: no llm gateway is configured, and the tidy only runs where every call is audited');
}

// The host watchdog (Pedro, 2026-12-21). It reads each host's heartbeat note with the tidy token and pings through the
// hub, so it runs only where both the tidy config and the notify config exist. Every 10 minutes, one run at a time.
if (cfg.hippocampusTidy && cfg.drift.notifyUrl && cfg.drift.notifyToken) {
  const tidyCfg = cfg.hippocampusTidy;
  const wdCfg = {
    baseUrl: tidyCfg.baseUrl,
    tidyToken: tidyCfg.tidyToken,
    notifyUrl: cfg.drift.notifyUrl,
    notifyToken: cfg.drift.notifyToken,
    statePath: watchdogStatePath(process.env),
  };
  // Say at start-up, not after the first lost save, when the state cannot be written.
  try {
    accessSync(dirname(resolve(wdCfg.statePath)), fsConstants.W_OK);
  } catch (err) {
    log('host watchdog state path is not writable: it will fail on every run', { level: 'error', state: wdCfg.statePath, error: (err as Error).message });
  }
  const sentLog: number[] = [];
  const answers = alertLogAnswers(cfg.alertLogPath ?? '');
  const runWatchdog = singleFlight(() => runHostWatchdog(wdCfg, { answers, sentLog, log }));
  const tick = (): void => {
    runWatchdog()
      .then((o) => log('host watchdog', { summary: o.line }))
      .catch((err) => log('host watchdog failed', { level: 'error', error: (err as Error).message }));
  };
  setInterval(tick, 10 * 60_000);
  log('host watchdog scheduled', { everyMinutes: 10, state: wdCfg.statePath });
}

// The bell watch (CHG-0015): a bus entry for `chat-NNNN` rings that chat through Reflex. Every 3 minutes, one run at a time.
if (cfg.hippocampus && cfg.drift.notifyUrl && cfg.drift.notifyToken) {
  const bellCfg = { hippocampus: cfg.hippocampus, notifyUrl: cfg.drift.notifyUrl, notifyToken: cfg.drift.notifyToken };
  const rungKeys = new Set<string>();
  const runBell = singleFlight(() => runBellWatch(bellCfg, rungKeys));
  setInterval(() => {
    runBell()
      .then((o) => log('bell watch', { summary: o.line }))
      .catch((err) => log('bell watch failed', { level: 'error', error: (err as Error).message }));
  }, 3 * 60_000);
  log('bell watch scheduled', { everyMinutes: 3 });
}

// The overnight log digest (PET-1151). Needs Loki, the tidy token (it writes the proposals note) and the gateway.
if (cfg.logDigest.mode === 'on') {
  if (cfg.hippocampusTidy && cfg.llmGateway && cfg.loki) {
    const dCfg = { baseUrl: cfg.hippocampusTidy.baseUrl, tidyToken: cfg.hippocampusTidy.tidyToken };
    const loki = cfg.loki;
    const gw = cfg.llmGateway;
    const at = cfg.logDigest.at;
    const runDigest = singleFlight(() => runLogDigest(dCfg, loki, gw));
    const scheduleDigest = (): void => {
      const wait = msUntil(at, new Date());
      log('log digest scheduled', { at: `${at}Z`, inMinutes: Math.round(wait / 60_000) });
      setTimeout(() => {
        runDigest()
          .then((o) => log('log digest', { ...o, ...(o.wrote ? {} : { level: 'error' }) }))
          .catch((err) => log('log digest failed', { level: 'error', error: (err as Error).message }))
          .finally(scheduleDigest);
      }, wait);
    };
    scheduleDigest();
  } else {
    log('log digest off: it needs LAB_LOKI_URL, the tidy token and the llm gateway', { level: 'error' });
  }
}

// The morning brief (PET-995). Checked each minute against the Eastern clock, so a clock change needs no
// re-arm. `briefDate` is set before the run, so two runs never overlap and a sent brief is never sent twice.
if (cfg.skillBrief.mode === 'on') {
  const briefNotify = notifier(cfg.drift.notifyUrl, cfg.drift.notifyToken, fetch, 'Pulse morning brief');
  let briefDate: string | null = null;
  setInterval(() => {
    const due = briefDue(new Date(), briefDate);
    if (!due) return;
    briefDate = due;
    void runBrief(due, { tools, callModel, model: cfg.model, notify: briefNotify, ignoreVmids: cfg.skillBrief.ignoreVmids, log })
      .then((o) => {
        // A DM that Reflex refused is tried again at the next minute, while the window is open. A sent or quiet run is final.
        if (o.kind === 'failed' && briefDate === due) briefDate = null;
      })
      .catch((err) => log('skill brief crashed', { level: 'error', error: (err as Error).message }));
  }, 60_000);
  log('morning brief on', { at: `${BRIEF_SLOT.hour}:${String(BRIEF_SLOT.minute).padStart(2, '0')} Eastern`, ignoreVmids: cfg.skillBrief.ignoreVmids });
} else {
  log('morning brief off: LAB_SKILL_BRIEF is not on');
}

// The staging box's state: read the guest's uptime from Proxmox each minute and serve it to the
// dashboard feed. It sends no Discord alert. The 24-hour limit belongs to each site's own clock
// (iac staging-power), not to the box's uptime, and Discord carries only what needs Pedro.
const stagingVmid = Number(process.env.STAGING_VMID ?? '249');
const stagingClock = new StagingClock();
let stagingState: StagingState | null = null;
async function pollStaging(): Promise<void> {
  let reading: GuestReading | null = null;
  let why: string | undefined;
  try {
    const g = (await pve.guests()).find((x) => x.vmid === stagingVmid);
    if (g) reading = { status: g.status, uptimeSec: g.uptimeSec };
    else why = `guest ${stagingVmid} is not in the Proxmox answer`;
  } catch (err) {
    why = `Proxmox read failed: ${(err as Error).message}`;
  }
  stagingState = stagingClock.observe(reading, new Date(), why).state;
}
void pollStaging();
setInterval(() => void pollStaging().catch((err) => log('staging poll crashed', { level: 'error', error: (err as Error).message })), 60_000);

// Backups: one Proxmox read per 5 minutes however many dashboards ask. A failed read is not cached.
let backupsCache: { at: number; value: unknown } | null = null;
async function backupsReport(): Promise<unknown> {
  if (backupsCache && Date.now() - backupsCache.at < 300_000) return backupsCache.value;
  const value = await readBackups(pve);
  backupsCache = { at: Date.now(), value };
  return value;
}

const metrics = createLabMetrics(cfg.mediaToolkits.length === ALL_TOOLKITS.length ? 'all' : cfg.mediaToolkits.join('+'));
metrics.setToolsOffered(mediaTools?.size ?? 0);

const renderQueue = cfg.render ? new RenderQueue() : undefined;

const handler = createLabHandler({
  renderQueue,
  askToken: cfg.askToken,
  tools,
  callModel,
  model: cfg.model,
  mediaTools,
  noteSearch: cfg.search ? (query, signal) => searchNotes(cfg.search!, query, signal) : undefined,
  alertTools: cfg.alertLogPath ? { getAlert: alertTool(cfg.alertLogPath, cfg.loki ?? undefined), listPosts: listPostsTool(cfg.alertLogPath) } : undefined,
  machine: cfg.machine,
  machinePropose: cfg.machinePropose,
  skillAlert: cfg.skillAlert,
  skillScene: cfg.skillScene,
  sceneTools: cfg.loki ? new Map([['what_changed', whatChangedTool(cfg.loki)]]) : undefined,
  actDownload: cfg.tracerr ? (title, season, kind) => searchMissingViaTracerr(cfg.tracerr!, title, season, { kind }) : undefined,
  actReplace: cfg.tracerr ? (title, fileId, grabId, year) => replaceMovieViaTracerr(cfg.tracerr!, title, { fileId, grabId, ...(year !== undefined ? { year } : {}) }) : undefined,
  actBlocklist: cfg.tracerr ? (title, queueIds) => blocklistViaTracerr(cfg.tracerr!, title, queueIds) : undefined,
  actGrabRelease: cfg.tracerr ? (title, guid, indexerId) => grabReleaseViaTracerr(cfg.tracerr!, title, { guid, indexerId }) : undefined,
  actPlexRefresh: cfg.tracerr ? (section) => refreshPlexViaTracerr(cfg.tracerr!, section) : undefined,
  actSeerrSync: cfg.tracerr ? () => seerrSyncViaTracerr(cfg.tracerr!) : undefined,
  actBazarr: bazarrCfg ? (kind, id) => searchMissing(bazarrCfg, kind, id) : undefined,
  checks,
  log,
  runDrift,
  stagingState: () => stagingState,
  backups: backupsReport,
  metrics,
});

// Bun closes an idle connection after 10 s by default. An answer can take 80 s, and a drift
// run with a failing DM waits through two retries (75 s) after three 15 s tries, so the
// caller would lose the reply to a run that still sends a DM. 255 s is Bun's maximum.
const server = Bun.serve({ hostname: '127.0.0.1', port: cfg.port, idleTimeout: 255, fetch: handler });
log('lab-agent listening', { address: `127.0.0.1:${server.port}`, tools: [...tools.keys()], mediaTools: mediaTools ? [...mediaTools.keys()] : 'off: LAB_MTRACE_TOKEN is not set', toolkits: cfg.mediaToolkits, model: cfg.model });

// The scrape door: the LAN address, Prometheus on 240 only. Off while LAB_METRICS_HOST is unset.
if (cfg.metrics) {
  const metricsHandler = createMetricsHandler({ metrics, allowedPeer: cfg.metrics.peer, log });
  const metricsServer = Bun.serve({ hostname: cfg.metrics.host, port: cfg.metrics.port, fetch: (req, srv) => metricsHandler(req, srv.requestIP(req)?.address) });
  log('lab metrics listening', { address: `${cfg.metrics.host}:${metricsServer.port}`, peer: cfg.metrics.peer });
} else {
  log('lab metrics door off: LAB_METRICS_HOST is not set');
}

// The render door (PET-1174): the worker on Pete-AI pulls queued scene specs from it.
if (cfg.render && renderQueue) {
  const renderHandler = createRenderHandler({ queue: renderQueue, allowedPeer: cfg.render.peer, log });
  const renderServer = Bun.serve({ hostname: cfg.render.host, port: cfg.render.port, maxRequestBodySize: 1024, fetch: (req, srv) => renderHandler(req, srv.requestIP(req)?.address) });
  log('lab render door listening', { address: `${cfg.render.host}:${renderServer.port}`, peer: cfg.render.peer });
} else {
  log('lab render door off: LAB_RENDER_HOST is not set');
}

// The MCP door (PET-667): on the LAN address, for the tunnel host only, behind Access.
if (cfg.mcp) {
  const mcpCfg = cfg.mcp;
  const access = new AccessVerifier({ teamDomain: mcpCfg.teamDomain, aud: mcpCfg.aud, emails: mcpCfg.emails, agents: mcpCfg.agents });
  // The Codex review tools join the MCP only. `tools` also feeds the /lab model loop, which must not be able to start a review.
  const mcpTools = new Map(tools);
  if (cfg.hippocampus) for (const t of [catchUpTool(cfg.hippocampus), journalReadTool(cfg.hippocampus), journalAppendTool(cfg.hippocampus), notesListTool(cfg.hippocampus), noteReadTool(cfg.hippocampus), noteWriteTool(cfg.hippocampus), reviewsTool(cfg.hippocampus)]) mcpTools.set(t.name, t);
  if (cfg.hippocampus) mcpTools.set('bus_inbox', busInboxTool(cfg.hippocampus));
  // Qwen for a session with no LAN. Only with the gateway: with none there is no audited path, so the tool is absent.
  if (cfg.llmGateway) mcpTools.set('ask_qwen', askQwenTool(cfg.llmGateway));
  if (cfg.llmGateway) mcpTools.set('qwen_queue', qwenQueueTool(cfg.llmGateway));
  // PET-1077: the Cortex pool read, and the embedding and Whisper doors. The doors need their own bearer, so they stay out until it is set.
  if (cfg.llmGateway) mcpTools.set('cortex_status', cortexStatusTool(cfg.llmGateway));
  if (cfg.llmGateway) mcpTools.set('render_status', renderStatusTool(cfg.llmGateway));
  if (cfg.llmDoor) for (const t of [embedTool(cfg.llmDoor), transcribeTool(cfg.llmDoor)]) mcpTools.set(t.name, t);
  // The hosted Claude lanes (CHG-0012), through the same gateway: priced, audited and held to its $50 monthly cap. A gateway with the hosted lanes off answers 4xx and the tool reports it.
  if (cfg.llmGateway) for (const t of [askClaudeTool(cfg.llmGateway), claudeBatchSubmitTool(cfg.llmGateway), claudeBatchReadTool(cfg.llmGateway), claudeUsageTool(cfg.llmGateway)]) mcpTools.set(t.name, t);
  if (cfg.codexReview) for (const t of [queueCodexReviewTool(cfg.codexReview), codexReviewStatusTool(cfg.codexReview), openPrTool(cfg.codexReview)]) mcpTools.set(t.name, t);
  // PET-815: threads and the Mac gate Plex patching on who is watching. This is the one tracerr read the MCP serves; the lab loop keeps its own media tools.
  if (cfg.tracerr) {
    const nowPlaying = tracerrTools(cfg.tracerr).find((t) => t.name === 'get_now_playing');
    if (nowPlaying) mcpTools.set(nowPlaying.name, nowPlaying);
  }
  // The phone widget's one read. The MCP serves it; the /lab loop does not need a fixed summary.
  const glance = glanceTool({
    overview: tools.get('get_overview')!,
    ignoreVmids: [stagingVmid, ...cfg.skillBrief.ignoreVmids],
    tracker: { url: cfg.trackerUrl, token: cfg.askToken },
    vault,
    staging: () => stagingState,
    reviews: cfg.hippocampus ?? null,
    // Its own client, allowed that one project, so the count does not widen what get_plane_item reads.
    jobs: cfg.plane ? { plane: new PlaneClient({ ...cfg.plane, identifiers: [cfg.glanceJobsProject] }), identifier: cfg.glanceJobsProject } : null,
  });
  mcpTools.set(glance.name, glance);
  // What waits on Pedro and how far each change is (CHG-0037), with the same bearer get_glance holds.
  if (cfg.askToken) {
    for (const t of [needsTool, changeProgressTool]) {
      const tool = t({ trackerUrl: cfg.trackerUrl, token: cfg.askToken });
      mcpTools.set(tool.name, tool);
    }
  }
  // Every lab run and its state, from Reflex's job tracker, with the same bearer get_glance holds.
  if (cfg.askToken) {
    const jobs = listJobsTool({ url: new URL('/v1/jobs', cfg.trackerUrl).toString(), token: cfg.askToken });
    mcpTools.set(jobs.name, jobs);
  }
  const probe = httpProbeTool();
  mcpTools.set(probe.name, probe);
  const preview = previewChangeTool();
  mcpTools.set(preview.name, preview);
  // PET-1144. MCP only, like the other session reads.
  if (cfg.prometheus) mcpTools.set('get_machine_state', machineStateTool({ vault: cfg.vault, prometheus: cfg.prometheus }));
  if (cfg.loki) for (const t of [queryLogsTool(cfg.loki), traceRequestTool(cfg.loki), countLogsTool(cfg.loki), whatChangedTool(cfg.loki)]) mcpTools.set(t.name, t);
  if (cfg.prometheus) mcpTools.set('query_metrics', queryMetricsTool(cfg.prometheus));
  // PET-961: the incident reading needs both the logs and an audited model path.
  if (cfg.loki && cfg.llmGateway) mcpTools.set('explain_incident', explainIncidentTool(cfg.loki, cfg.llmGateway));
  if (cfg.alertLogPath) {
    mcpTools.set('get_alert', alertTool(cfg.alertLogPath, cfg.loki ?? undefined));
    mcpTools.set('list_posts', listPostsTool(cfg.alertLogPath));
  }
  // Pedro 2026-12-21: a session can ping him through the hub. Same bearer the drift check holds; it opens /v1/notify and /v1/post only.
  mcpTools.set('notify_pedro', notifyPedroTool(cfg.drift.notifyUrl, cfg.drift.notifyToken));
  if (renderQueue) mcpTools.set('render_scene', renderSceneTool(renderQueue));
  // The prove-it checks. Reflex listens on this host, at the origin the tracker is read from. The planner stays not_run until the deploy passes its token.
  const hippocampus = cfg.hippocampus;
  const proveRunner = new ProveRunner({
    checks: {
      recall: recallCheck(cfg.search),
      reflex: reflexCheck({ baseUrl: new URL(cfg.trackerUrl).origin, askToken: cfg.askToken, loki: cfg.loki }),
      planner: plannerCheck(cfg.llmGateway && cfg.proveProposalToken ? { gatewayUrl: cfg.llmGateway.url, token: cfg.proveProposalToken } : null),
      media: mediaCheck(cfg.tracerr ?? null),
      backups: backupsCheck(cfg.kuma),
      vault: vaultCheck(cfg.vault, secrets),
      site: siteCheck(),
      memory: memoryCheck(hippocampus),
      models: modelsCheck(cfg.llmGateway, cfg.ollama.numCtx),
      tracker: trackerCheck(cfg.plane ?? null),
      telemetry: telemetryCheck(cfg.prometheus ?? null, cfg.loki),
      signin: signinCheck(),
    },
    record: hippocampus
      ? async (text) => {
          const r = await callTool(journalAppendTool(hippocampus), { text, tags: ['claude', 'prove'] });
          if (!r.ok) throw new Error('the journal append failed');
        }
      : undefined,
    log,
  });
  mcpTools.set('run_check', runCheckTool(proveRunner));
  const mcpHandler = createMcpHandler({ tools: mcpTools, allowedPeer: mcpCfg.peer, verify: (jwt) => access.verify(jwt), log });
  const mcpServer = Bun.serve({
    hostname: mcpCfg.host,
    port: mcpCfg.port,
    fetch: (req, srv) => mcpHandler(req, srv.requestIP(req)?.address),
  });
  log('lab MCP listening', { address: `${mcpCfg.host}:${mcpServer.port}`, peer: mcpCfg.peer, tools: [...mcpTools.keys()] });
} else {
  log('lab MCP off: LAB_ACCESS_AUD is not set');
}
