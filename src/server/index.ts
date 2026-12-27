/**
 * Pete Bot HTTP server (PB.6).
 *
 * Express app on port 3015 (configurable). Routes:
 *   GET  /health           — liveness + readiness probe (no auth)
 *   POST /v1/alert         — Uptime Kuma webhook → the owner's DM (bearer token)
 *   POST /v1/notify        — free-text message → the owner's DM (bearer token)
 *   POST|GET /v1/codex-review — queue / read a second-opinion Codex review (own bearer)
 *   GET  /v1/tracker       — the taps and PRs that wait on Pedro, for Pulse (the ask bearer)
 *   GET  /v1/jobs          — every lab run of the last day and its state, for Pulse (the ask bearer)
 *   POST /v1/prove/alert   — a silent alert drill, for Pulse's run_check (the ask bearer)
 *
 * Kept separate from the metrics server (port 9090) so Prometheus scrapes a port that
 * app traffic cannot affect, and so a NetworkPolicy can scope inbound alerts to 3015.
 *
 * Auth: /v1/alert checks a bearer token. HMAC is gone with the Mission Control
 * routes it protected — Kuma cannot sign a body, so it could never have used it.
 *
 * ⚠ createApp IS SEPARATE FROM startHttpServer ON PURPOSE. Binding a port inside the
 * only constructor makes every route test race every other test file for it, which is
 * part of why this server shipped with no tests at all (PET-384).
 */

import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { Server } from 'node:http';
import type { Client } from 'discord.js';
import { config } from '../config.js';
import { logger, requestIdMiddleware } from '../utils/index.js';
import { createAlertHandler } from './routes/alert.js';
import { startReconcile } from './reconcile.js';
import { recentChanges } from '../changes/recent.js';
import { triagerFromEnv } from './triage.js';
import { createNotifyHandler } from './routes/notify.js';
import { createBellHandler } from './routes/bell.js';
import { synapsePoster } from '../hub/synapse.js';
import type { SynapseGateway } from '../hub/synapseGateway.js';
import { createPostHandler, discordPoster } from './routes/post.js';
import { keepNotifyReport, reportsDm } from '../reports/index.js';
import { codexReviewHandler } from './routes/codexReview.js';
import { trackerHandler } from './routes/tracker.js';
import { jobsHandler } from './routes/jobs.js';
import { createDeployStoppedHandler } from './routes/deployStopped.js';
import { alertSender } from '../jobs/index.js';
import { ChangesFile, lookupHandler, NeedsFile } from './routes/lookups.js';
import { createProveAlertHandler } from './routes/prove.js';
import { size as openIncidents, heldCount } from './alertStore.js';
import { deskHealth, getDeskGithub } from '../desk/index.js';
import { reportsHealth, weeklyHealth } from '../reports/index.js';
import { asyncHandler } from './asyncHandler.js';
import { openPrHandler } from './routes/openPr.js';

let server: Server | null = null;
let stopReconcile: (() => void) | null = null;

/** REPORTS_DM=on keeps every report in the DMs, drift included. */
function reportsDmOn(): boolean {
  return reportsDm(process.env.REPORTS_DM);
}

export function createApp(client: Client, synapseGateway: SynapseGateway | null = null): Express {
  const app = express();

  // Accept or make an X-Request-ID before anything logs.
  app.use(requestIdMiddleware);

  app.use(
    express.json({
      limit: '512kb',
      verify: (req: Request, _res: Response, buf: Buffer) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );

  // ── Health (public, no auth, carries nothing sensitive) ──────────
  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'pete-bot-http',
      uptimeSeconds: process.uptime(),
      alertBatches: openIncidents(),
      // DOWNs held inside a maintenance window, waiting for their UP or their deadline (PET-492).
      held: heldCount(),
      // off, misconfigured, starting or running (PET-645). Running carries what the last
      // poll read, so "nothing to merge" and "read nothing" look different.
      desk: deskHealth(),
      // off, misconfigured, starting or running (PET-701). Running names each report's last result.
      reports: reportsHealth(),
      // off, misconfigured, starting or running (PET-868).
      weekly: weeklyHealth(),
      timestamp: new Date().toISOString(),
    });
  });

  // ── Alert intake, bearer-gated rather than HMAC ──────────────────
  // Uptime Kuma's generic webhook cannot sign a body, so hmacVerify cannot gate the
  // route it posts to. The handler checks a bearer token itself. Keep it off the
  // `hmac` chain deliberately; do not "fix" this by adding hmac and wondering why
  // Kuma 401s.
  const triager = triagerFromEnv();
  app.post('/v1/alert', asyncHandler(createAlertHandler(client, undefined, undefined, triager, config.lokiUrl ? recentChanges(config.lokiUrl, 3, (m) => logger.warn(m)) : null)));

  // ── Free-text notify, same bearer as /v1/alert (PET-579) ─────────
  app.post('/v1/notify', asyncHandler(createNotifyHandler(client, reportsDmOn() ? undefined : keepNotifyReport)));

  // ── The bell: one id-only comment on the PR a chat registered (CHG-0015) ─
  app.post('/v1/bell', asyncHandler(createBellHandler(() => getDeskGithub())));

  // ── The hub: severity in, ID and record out, a DM only for a page ─
  app.post('/v1/post', asyncHandler(createPostHandler(discordPoster(client, config.discord.ownerUserId), undefined, config.discord.synapseBotToken ? synapsePoster(config.discord.synapseBotToken, config.discord.ownerUserId, fetch, () => synapseGateway?.ready() ?? false) : null)));

  // ── A deploy no App here can read reports its own failure, signed by GitHub's OIDC token ─
  app.post('/v1/deploy-stopped', asyncHandler(createDeployStoppedHandler(alertSender())));

  // ── Second-opinion Codex review for a thread, via Pulse ──────
  app.post('/v1/codex-review', asyncHandler(codexReviewHandler()));
  app.get('/v1/codex-review', asyncHandler(codexReviewHandler()));

  // ── An iac or media-iac PR opened as the desk App, so Pedro can approve it (PET-1384) ─
  app.post('/v1/open-pr', asyncHandler(openPrHandler()));

  // ── What waits on Pedro, read from petedio-pm's tracker, for Pulse's get_glance ─
  app.get('/v1/tracker', asyncHandler(trackerHandler()));

  // ── Needs-me list and change progress, for Pulse's list_needs and change_progress ─
  app.get('/v1/needs', asyncHandler(lookupHandler('tracker/needs.json', NeedsFile)));
  app.get('/v1/changes', asyncHandler(lookupHandler('tracker/changes.json', ChangesFile)));

  // ── Every lab run and its state, from the job tracker, for Pulse's list_lab_jobs ─
  app.get('/v1/jobs', asyncHandler(jobsHandler()));

  // ── A silent alert drill for Pulse's run_check: no DM, fixed input ─
  app.post('/v1/prove/alert', asyncHandler(createProveAlertHandler(client, triagerFromEnv())));

  app.use((req, res) => {
    res.status(404).json({ error: 'not_found', path: req.path });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error('Pete Bot HTTP unhandled error', { error: err.message });
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

export async function startHttpServer(client: Client, synapseGateway: SynapseGateway | null = null): Promise<Server> {
  if (server) {
    throw new Error('HTTP server is already running');
  }

  const app = createApp(client, synapseGateway);

  return new Promise((resolve, reject) => {
    const httpServer = app.listen(config.httpServer.port, () => {
      server = httpServer;
      // PET-1068: Kuma never resends a DOWN, so replay the ones that arrived while this process was down.
      if (config.alerts.reconcileKumaUrl && config.httpServer.alertToken) {
        const url = `http://127.0.0.1:${config.httpServer.port}/v1/alert`;
        stopReconcile = startReconcile(
          { baseUrl: config.alerts.reconcileKumaUrl, slug: config.alerts.reconcileKumaSlug },
          {
            intervalMs: config.alerts.reconcileMs,
            ready: () => client.isReady?.() !== false,
            post: async (body) => {
              const res = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${config.httpServer.alertToken}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15_000),
              });
              if (!res.ok) throw new Error(`/v1/alert answered HTTP ${res.status}`);
            },
          },
        );
      }
      resolve(httpServer);
    });
    httpServer.on('error', reject);
  });
}

export async function stopHttpServer(): Promise<void> {
  stopReconcile?.();
  stopReconcile = null;
  if (!server) return;
  return new Promise((resolve, reject) => {
    server!.close((err) => {
      if (err) {
        reject(err);
      } else {
        server = null;
        resolve();
      }
    });
  });
}
