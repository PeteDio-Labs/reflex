/**
 * The Barrier process (CHG-0032). It builds only the read tools a caller can be granted, each with
 * Barrier's own credential, and refuses to start when a granted service has no settings.
 */
import { readFileSync } from 'node:fs';
import { createBarrierHandler, loadBarrierConfig } from './door.js';
import { buildBarrierTools } from './tools.js';

const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...fields }));

const config = loadBarrierConfig(process.env);
const granted = new Set(config.callers.flatMap((c) => c.services));
const tools = buildBarrierTools(process.env, granted, (path) => readFileSync(path, 'utf8'));
const server = Bun.serve({ hostname: '127.0.0.1', port: config.port, idleTimeout: 60, fetch: createBarrierHandler({ config, tools, log }) });
log('barrier listening', { address: `127.0.0.1:${server.port}`, callers: config.callers.map((c) => ({ name: c.name, services: c.services })), tools: [...tools.keys()] });
