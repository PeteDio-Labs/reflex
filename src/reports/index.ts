/**
 * Starts the scheduled reports when REPORTS_MODE asks for them (PET-701), and holds the one
 * instance /report and /health read.
 */
import { MessageFlags, type Client, type DMChannel } from 'discord.js';
import { GitHubApp } from '../desk/github.js';
import { logger } from '../utils/index.js';
import { PlaneClient } from './plane.js';
import { ReportRunner, chunk, type ReportsStatus, type Sender } from './runner.js';
import { AccessVerifier } from '../lab/access.js';
import { KeysCache } from '../keys/cache.js';
import { startKeyRefresh } from '../keys/refresh.js';
import { createDashboardApp, listenDashboard } from './dashboard.js';
import { loadReportSettings, type ReportSettings, type ReportsEnv, type ReportsState } from './settings.js';
import { loadWeeklySettings, type WeeklyEnv, type WeeklyState } from './weeklySettings.js';
import { ReportHub } from './hub.js';
import { CYCLE_KIND, cycleRecord } from './hubCycle.js';
import { CVE_KIND, cveRecord, shouldReplace } from './hubCve.js';
import { PLANE_KIND, planeRecord } from './hubPlane.js';
import { HubJobs } from './hubJobs.js';
import { getDesk } from '../desk/index.js';
import { INSIGHT_KIND, insightRecord } from './hubInsight.js';
import { collectGithub } from './collect.js';
import { readKuma } from '../lab/tools/kuma.js';
import { localTime } from './schedule.js';
import { gatewaySummarizer, ollamaSummarizer, WeekStore, WeeklyRunner } from './weekly.js';
import { loadBackupConfig, ReportBackup, s3Target, type BackupEnv } from './backup.js';
import { openReportDb } from './db.js';
import { gatewayFromEnv } from '../clients/llmGateway.js';
import { config } from '../config.js';
import { cachedStaging } from '../failover/staging.js';
import { cachedBackups } from '../failover/backups.js';
import { cachedLlmCalls } from './llmCalls.js';
import { cachedServices } from '../failover/services.js';
import { Ledger } from './ledger.js';
import { activeBatches } from '../server/alertStore.js';
import { createKeysClient } from '../keys/client.js';
import { stampPost } from '../server/alertLog.js';

let runner: ReportRunner | null = null;
let state: ReportsState = { state: 'off' };

/** DMs the owner. Nothing in a report may ping anyone: PR titles are other people's text. */
export function discordSender(client: Client, ownerUserId: string): Sender {
  return {
    async send(text) {
      const user = await client.users.fetch(ownerUserId);
      const dm = (await user.createDM()) as DMChannel;
      for (const part of chunk(text)) {
        const stamp = stampPost('report', 'reports', part);
        await dm.send({ content: `${part}\n${stamp.line}`, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds });
        stamp.record();
      }
    },
  };
}

export function startReports(client: Client, ownerUserId: string, env: ReportsEnv = process.env as ReportsEnv): void {
  state = loadReportSettings(env);
  if (state.state !== 'ready' && ((env as WeeklyEnv).WEEKLY_REPORT_DIR ?? '').trim()) {
    // The weekly report reads GitHub through these settings, so it cannot start without them.
    weekly = { state: 'misconfigured', reason: `WEEKLY_REPORT_DIR is set but the scheduled reports are ${state.state === 'off' ? 'off (REPORTS_MODE is empty)' : 'misconfigured'}` };
  }
  if (state.state === 'off') {
    logger.info('[Reports] The scheduled reports are off (REPORTS_MODE is empty)');
    return;
  }
  if (state.state === 'misconfigured') {
    logger.error(`[Reports] The scheduled reports are off because they are misconfigured: ${state.reason}`);
    return;
  }
  const s = state.settings;
  runner = new ReportRunner({
    settings: s,
    github: new GitHubApp({ appId: s.appId, installationId: s.installationId, privateKeyPem: s.privateKeyPem, org: s.org }),
    plane: s.plane ? new PlaneClient(s.plane) : null,
    sender: discordSender(client, ownerUserId),
    log: logger,
    // REPORTS_DM=on keeps the DMs. Without it a finished report goes to the dashboard hub, and a failure still DMs.
    dm: reportsDm((env as { REPORTS_DM?: string }).REPORTS_DM),
    keep: ({ name, date, at, text, ok, incomplete }) => {
      // Kept only where the dashboard that shows it is listening, so quiet never means unread.
      if (!hub || !dashboardListening) return false;
      hub.save(`report-${name}`, { id: date, generatedAt: at.toISOString(), name, text, ok, incomplete });
      return true;
    },
    onMorning: (snap, date) => {
      const rec = cycleRecord(snap, date);
      if (rec && hub) hub.save(CYCLE_KIND, rec);
    },
    onCve: (run, date, at) => {
      if (!hub) {
        logger.info('[Reports] The cve run was not kept for the dashboard because the dashboard is off');
        return;
      }
      const rec = cveRecord(run, date, at);
      if (shouldReplace(hub.get(CVE_KIND, rec.id), rec)) hub.save(CVE_KIND, rec);
    },
  });
  runner.start();
  void startWeekly(s, env as WeeklyEnv & BackupEnv & ReportsEnv);
  logger.info(`[Reports] Scheduled ${[...s.enabled].join(', ')} for ${s.repos.join(', ')}${s.plane ? '' : ' (Plane key absent: Plane will be reported as not read)'}`);
}

/** REPORTS_DM: on, true, 1 or yes keeps the DMs; off, false, 0, no or empty turns them off. Anything else keeps them and is logged. */
export function reportsDm(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no', ''].includes(v)) return false;
  if (!['on', 'true', '1', 'yes'].includes(v)) logger.error(`[Reports] REPORTS_DM is "${v.slice(0, 20)}", which is not on or off, so the DMs stay on`);
  return true;
}

export function getReports(): ReportRunner | null {
  return runner;
}

/** For /health. A running state names each report's last result, so "quiet" and "never ran" differ. */
export function reportsHealth(): { state: string; reason?: string } & Partial<ReportsStatus> {
  if (state.state === 'misconfigured') return { state: 'misconfigured', reason: state.reason };
  if (!runner) return { state: state.state === 'ready' ? 'starting' : 'off' };
  return { state: 'running', ...runner.status() };
}

let weekly: WeeklyState = { state: 'off' };
let weeklyRunner: WeeklyRunner | null = null;
let hub: ReportHub | null = null;
let dashboardListening = false;
let hubJobs: HubJobs | null = null;
let backup: ReportBackup | null = null;
let backupConfig: ReturnType<typeof loadBackupConfig> = { state: 'off' };

/** Where the other report kinds save a record for the dashboard. Null until the dashboard is on. */
export function getHub(): ReportHub | null {
  return hub;
}

/**
 * A routine report that arrived over /v1/notify (the drift check). Kept as hub kind `report-drift`
 * only where the dashboard is listening, so quiet never means unread. One record per run. Returns false when it kept nothing, and the caller DMs.
 */
/** `YYYY-MM-DD-hhmmxxxx`: the UTC minute plus four random characters, so two runs in one minute keep both records. */
export function driftRecordId(at: Date, rand: () => number = Math.random): string {
  const suffix = Math.floor(rand() * 36 ** 4).toString(36).padStart(4, '0');
  return `${at.toISOString().slice(0, 10)}-${at.toISOString().slice(11, 16).replace(':', '')}${suffix}`;
}

export function keepNotifyReport(from: string, text: string, at: Date): boolean {
  if (!hub || !dashboardListening) return false;
  const name = /drift/i.test(from) ? 'drift' : null;
  if (!name) return false;
  // One record per run (date, UTC minute and a random suffix), so a retry or manual run never replaces the first night's findings.
  hub.save(`report-${name}`, { id: driftRecordId(at), generatedAt: at.toISOString(), name, text, ok: true, incomplete: false });
  return true;
}

/** The Secrets screen's API, or none. A token and an admin list must both be set. */
function keysDeps(cache: KeysCache) {
  const k = config.keys;
  if (!k.token || k.admins.length === 0) return undefined;
  return { client: createKeysClient(k), admins: k.admins, cache, log: (m: string) => logger.info(`[Keys] ${m}`) };
}

/** The Sunday PR report and its Access-gated dashboard (PET-868). Reads GitHub as the reports do. */
async function startWeekly(s: ReportSettings, env: WeeklyEnv & BackupEnv & ReportsEnv): Promise<void> {
  weekly = loadWeeklySettings(env);
  if (weekly.state !== 'ready' && loadBackupConfig(env).state !== 'off') logger.warn('[Backup] REPORT_BACKUP_* is set but the weekly report is not running, so no reports are stored and nothing is copied.');
  if (weekly.state === 'off') return;
  if (weekly.state === 'misconfigured') {
    logger.error(`[Weekly] The weekly report is off because it is misconfigured: ${weekly.reason}`);
    return;
  }
  const w = weekly.settings;
  try {
    const store = new WeekStore(w.dir);
    hub = new ReportHub(w.dir);
    const gh = new GitHubApp({ appId: s.appId, installationId: s.installationId, privateKeyPem: s.privateKeyPem, org: s.org });
    const direct = ollamaSummarizer(w.ollamaUrl);
    const gateway = gatewayFromEnv(env.LLM_GATEWAY_URL, env.LLM_GATEWAY_TOKEN, env.LLM_GATEWAY_JOBS);
    const summarize = gateway ? gatewaySummarizer(gateway, direct) : direct;
    weeklyRunner = new WeeklyRunner({ gh, org: s.org, repos: s.repos, store, summarize, log: logger });
    const ledger = new Ledger(w.dir, (m) => logger.warn(`[Ledger] ${m}`));
    const sample = async (): Promise<void> => {
      const now = new Date();
      const r = ledger.observe(now, activeBatches(), await cachedServices(now));
      if (r.incidents || r.cells) logger.info(`[Ledger] recorded ${r.incidents} new incidents and ${r.cells} uptime cells`);
    };
    void sample().catch((e) => logger.warn(`[Ledger] first sample failed: ${(e as Error).message}`));
    setInterval(() => void sample().catch((e) => logger.warn(`[Ledger] sample failed: ${(e as Error).message}`)), 5 * 60_000).unref();
    const keysCache = new KeysCache(w.dir);
    const keys = keysDeps(keysCache);
    const verifier = new AccessVerifier({ teamDomain: w.teamDomain, aud: w.aud, emails: w.emails, agents: w.agents });
    await listenDashboard(
      createDashboardApp({ store, hub, summarize, verify: (jwt) => verifier.verify(jwt), runner: weeklyRunner, keys, keysCache, staging: cachedStaging(config.lab.url, config.lab.token), backups: cachedBackups(config.lab.url, config.lab.token, (m) => logger.warn(`[Backups] ${m}`)), llm: cachedLlmCalls(config.lokiUrl, (m) => logger.warn(`[Llm] ${m}`)), ledger, log: (m) => logger.warn(`[Weekly] ${m}`) }),
      w.host,
      w.port,
    );
    dashboardListening = true;
    // With a token placed, read the key list every 6 hours so the feed has one without anyone opening Secrets.
    if (keys) startKeyRefresh({ client: keys.client, cache: keysCache, log: (m) => logger.info(`[Keys] ${m}`) });
    weeklyRunner.start();
    const petClient = s.plane ? new PlaneClient(s.plane) : null;
    const medId = (env.PLANE_MED_PROJECT_ID ?? '').trim();
    const medClient = s.plane && medId ? new PlaneClient({ ...s.plane, projectId: medId }) : null;
    const jobs = [];
    if (s.plane && petClient) {
      jobs.push({
        kind: PLANE_KIND,
        hour: 6,
        collect: async (at: Date) => {
          const pet = await petClient.read();
          // A PET board that cannot be read stores nothing, so the job retries instead of keeping an empty day.
          if (!pet.ok) throw new Error(`PET board not read: ${pet.error}`);
          const med = medClient ? await medClient.read() : null;
          // A MED id that is set but unreadable retries too; only "no id set" is stored as unread.
          if (med && !med.ok) throw new Error(`MED board not read: ${med.error}`);
          return planeRecord(pet, med, localTime(at).date, at);
        },
      });
    } else logger.warn('[Hub] PLANE_API_KEY is empty, so the Plane report is not collected');
    // The insight record (what the numbers mean) rebuilds every 3 hours.
    const kumaCfg = { baseUrl: process.env.LAB_KUMA_URL?.trim() || 'http://192.168.50.4:3001', slug: process.env.LAB_KUMA_SLUG?.trim() || 'fault-study' };
    jobs.push({
      kind: INSIGHT_KIND,
      hour: 0,
      everyMinutes: 180,
      collect: async (at: Date) => {
        const reads = await collectGithub(gh, s.org, s.repos, at);
        const pet = petClient ? await petClient.read() : { ok: false as const, error: 'PLANE_API_KEY is empty on this host' };
        const med = medClient ? await medClient.read() : null;
        const kuma = await readKuma(kumaCfg).then(
          (monitors) => ({ ok: true as const, monitors }),
          (err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        );
        return insightRecord({
          at,
          reads,
          pet,
          kuma,
          weeks: store.all().weeks,
          cve: hub!.list(CVE_KIND).records,
          planeHistory: hub!.list(PLANE_KIND).records,
          qwen: getDesk()?.qwenLedger() ?? null,
          med: med ? (med.ok ? { ok: true } : { ok: false, reason: med.error.slice(0, 120) }) : { ok: false, reason: 'no MED project id is set on this host (PLANE_MED_PROJECT_ID)' },
        });
      },
    });
    hubJobs = new HubJobs(hub, jobs, logger);
    hubJobs.start();
    backupConfig = loadBackupConfig(env);
    if (backupConfig.state === 'misconfigured') logger.error(`[Backup] The report backup is off because it is misconfigured: ${backupConfig.reason}`);
    else if (backupConfig.state === 'off') logger.warn('[Backup] No report backup is set (REPORT_BACKUP_*): the reports live only on this host.');
    else {
      backup = new ReportBackup(openReportDb(w.dir), s3Target(backupConfig.settings), logger);
      backup.start();
    }
    logger.info(`[Weekly] Dashboard on ${w.host}:${w.port}, reports in ${w.dir}`);
  } catch (err) {
    weekly = { state: 'misconfigured', reason: String(err).slice(0, 200) };
    logger.error(`[Weekly] The weekly report did not start: ${String(err)}`);
  }
}

/** For /health. Running names the last attempt, so "never ran" and "ran and failed" differ. */
export function weeklyHealth(): { state: string; reason?: string; last?: unknown; lastFailure?: unknown; backup?: unknown; hubJobs?: unknown } {
  if (weekly.state === 'misconfigured') return { state: 'misconfigured', reason: weekly.reason };
  if (weekly.state === 'off') return { state: 'off' };
  const b = backupConfig.state === 'ready' ? backup?.state() ?? { state: 'never' } : backupConfig.state === 'misconfigured' ? { state: 'misconfigured', reason: backupConfig.reason } : { state: 'off' };
  return { state: weeklyRunner ? 'running' : 'starting', last: weeklyRunner?.last ?? null, lastFailure: weeklyRunner?.lastFailure ?? null, backup: b, hubJobs: Object.fromEntries(hubJobs?.last ?? []) };
}
