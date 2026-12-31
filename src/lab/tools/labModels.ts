/**
 * cortex_status, embed and transcribe (PET-1077, CHG-0002): the model gateway's pool status and its embedding and
 * Whisper doors, for a session that has no route to the GPUs. Every call goes through Thalamus, so it is audited
 * under a caller name (CHG-0002: no direct-Ollama path).
 *
 * ⚠ THE DOOR TOKEN IS SEPARATE. embed and transcribe need `LAB_LLM_DOOR_TOKEN`, a per-caller bearer from the
 * gateway's `LLM_DOOR_TOKENS`. With none set the two tools are not registered. cortex_status uses the gateway's
 * ordinary bearer and is absent when the gateway has no Cortex pool (the route answers 404).
 *
 * ⚠ LIMITS LIVE HERE. embed returns shape and similarity, never the full vectors, because a result is capped at 16 KiB.
 * transcribe takes at most MAX_AUDIO_B64_CHARS of base64 (about 1.5 MB of audio). Neither logs the text or the audio.
 */
import { z } from 'zod';
import type { GatewaySettings } from '../../clients/llmGateway.js';
import { readRender } from '../../clients/renderMode.js';
import { fetchWithTimeout, LabToolError, type LabTool } from './types.js';

export const MAX_EMBED_INPUTS = 16;
export const MAX_EMBED_CHARS = 8_000;
export const MAX_AUDIO_B64_CHARS = 2_000_000;
export const RATE_MAX = 120;
export const RATE_WINDOW_MS = 60 * 60 * 1000;

export interface ModelToolOptions {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface DoorSettings {
  url: string;
  token: string;
}

/** Off unless both values are set, as for the gateway. */
export function doorFromEnv(url: string | undefined, token: string | undefined): DoorSettings | null {
  const u = (url ?? '').trim().replace(/\/+$/, '');
  const t = (token ?? '').trim();
  return /^https?:\/\//.test(u) && t ? { url: u, token: t } : null;
}

function limiter(now: () => number, name: string) {
  const calls: number[] = [];
  return () => {
    const t = now();
    while (calls.length && calls[0]! <= t - RATE_WINDOW_MS) calls.shift();
    if (calls.length >= RATE_MAX) throw new LabToolError(`${name} is at its limit of ${RATE_MAX} calls an hour; try again in about ${Math.ceil((calls[0]! + RATE_WINDOW_MS - t) / 60_000)} minutes`);
    calls.push(t);
  };
}

export function cortexStatusTool(gw: GatewaySettings, opts: ModelToolOptions = {}): LabTool {
  const input = z.object({}).strict();
  return {
    name: 'cortex_status',
    description: 'Read the GPU pool (Cortex) behind the model gateway: its mode (normal or coding), the coding lease, any forced override, and each lane with its role, models and health. Use it before you send a heavy job, to see which GPUs are up.',
    input,
    async run() {
      const res = await fetchWithTimeout(opts.fetch ?? fetch, `${gw.url}/v1/cortex`, { headers: { authorization: `Bearer ${gw.token}` }, redirect: 'error' }, opts.timeoutMs ?? 10_000, 'llm gateway');
      if (res.status === 404) throw new LabToolError('the gateway has no Cortex pool (LLM_CORTEX_LANES is unset)');
      if (res.status === 401) throw new LabToolError('the gateway refused the bearer (HTTP 401)');
      if (!res.ok) throw new LabToolError(`the gateway answered HTTP ${res.status}`);
      let body: { lanes?: unknown[] };
      try {
        body = (await res.json()) as { lanes?: unknown[] };
      } catch {
        throw new LabToolError('the gateway answered with a body that is not JSON');
      }
      if (!Array.isArray(body.lanes)) throw new LabToolError('the gateway answered with no lanes field');
      return { source: `${body.lanes.length} lanes from llm gateway /v1/cortex`, data: body };
    },
  };
}

export function renderStatusTool(gw: GatewaySettings, opts: ModelToolOptions = {}): LabTool {
  return {
    name: 'render_status',
    description: 'Read how far the GPU render is: the job id, frames done and total, seconds left, the GPUs held for rendering, whether render mode is on and until when, and how many queued Qwen jobs wait. Use it when someone asks about a render.',
    input: z.object({}).strict(),
    async run() {
      try {
        return { source: 'llm gateway /v1/render', data: await readRender(gw, opts.fetch ?? fetch) };
      } catch (err) {
        throw new LabToolError((err as Error).message);
      }
    },
  };
}

function cosine(a: number[], b: number[]): number {
  let d = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i]! * b[i]!;
    na += a[i]! ** 2;
    nb += b[i]! ** 2;
  }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

export function embedTool(door: DoorSettings, opts: ModelToolOptions = {}): LabTool {
  const take = limiter(opts.now ?? Date.now, 'embed');
  const input = z.object({ inputs: z.array(z.string().min(1).max(MAX_EMBED_CHARS).regex(/\S/, 'an input is empty')).min(1).max(MAX_EMBED_INPUTS) }).strict();
  return {
    name: 'embed',
    // It queues an audited job on a lab GPU, so it is the kit's write tier, as ask_qwen is.
    readOnly: false,
    description:
      `Embed up to ${MAX_EMBED_INPUTS} texts (each up to ${MAX_EMBED_CHARS} characters) on the lab GPUs through the gateway's embedding door. ` +
      'It returns the vector size, each vector\'s norm and first values, and the cosine similarity of every pair, not the full vectors. ' +
      'Use it to compare texts by meaning. To search the lab\'s knowledge, use search_knowledge. Never send a secret.',
    input,
    async run({ inputs }: z.infer<typeof input>) {
      take();
      const res = await fetchWithTimeout(
        opts.fetch ?? fetch,
        `${door.url}/v1/embeddings`,
        { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${door.token}` }, body: JSON.stringify({ input: inputs, encoding_format: 'float' }), redirect: 'error' },
        opts.timeoutMs ?? 60_000,
        'llm gateway embeddings',
      );
      if (res.status === 401 || res.status === 403) throw new LabToolError(`embed failed: the gateway refused the door token (HTTP ${res.status})`);
      if (res.status === 404) throw new LabToolError('embed failed: the gateway has no embeddings door (LLM_EMBED_LANES is unset)');
      if (!res.ok) throw new LabToolError(`embed failed: the gateway answered HTTP ${res.status}`);
      let body: { data?: Array<{ embedding?: unknown }> };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError('embed failed: the gateway answered with a body that is not JSON');
      }
      const vecs = (body.data ?? []).map((d) => d.embedding);
      if (vecs.length !== inputs.length || !vecs.every((v): v is number[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number'))) {
        throw new LabToolError(`embed failed: the gateway returned ${vecs.length} usable vectors for ${inputs.length} inputs`);
      }
      const dims = vecs[0]!.length;
      if (vecs.some((v) => v.length !== dims)) throw new LabToolError('embed failed: the vectors differ in size');
      const round = (x: number) => Math.round(x * 1e4) / 1e4;
      const similarity: Array<{ a: number; b: number; cosine: number }> = [];
      for (let i = 0; i < vecs.length; i++) for (let j = i + 1; j < vecs.length; j++) similarity.push({ a: i, b: j, cosine: round(cosine(vecs[i]!, vecs[j]!)) });
      return {
        source: `${vecs.length} embeddings of ${dims} dimensions from llm gateway /v1/embeddings`,
        data: { dims, vectors: vecs.map((v) => ({ norm: round(Math.sqrt(v.reduce((s, x) => s + x * x, 0))), head: v.slice(0, 8).map(round) })), similarity },
      };
    },
  };
}

export function transcribeTool(door: DoorSettings, opts: ModelToolOptions = {}): LabTool {
  const take = limiter(opts.now ?? Date.now, 'transcribe');
  const input = z
    .object({
      audioBase64: z.string().min(16).max(MAX_AUDIO_B64_CHARS).regex(/^[A-Za-z0-9+/=\s]+$/, 'audioBase64 must be base64'),
      filename: z.string().regex(/^[\w.-]{1,60}\.(wav|mp3|m4a|ogg|flac|webm)$/i).optional(),
      language: z.string().regex(/^[a-z]{2,3}$/).optional(),
    })
    .strict();
  return {
    name: 'transcribe',
    readOnly: false,
    description:
      `Transcribe speech to text on the lab GPUs through the gateway's Whisper door. Send the audio as base64 (up to ${MAX_AUDIO_B64_CHARS} characters, about 1.5 MB) ` +
      'with a filename that ends in wav, mp3, m4a, ogg, flac or webm. Optionally name a two-letter language. Two calls run at a time. Review the text before you act on it.',
    input,
    async run({ audioBase64, filename, language }: z.infer<typeof input>) {
      take();
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(Buffer.from(audioBase64.replace(/\s+/g, ''), 'base64'));
      } catch {
        throw new LabToolError('transcribe failed: audioBase64 did not decode');
      }
      if (!bytes.length) throw new LabToolError('transcribe failed: audioBase64 decoded to no bytes');
      const form = new FormData();
      form.set('file', new File([bytes], filename ?? 'audio.wav'));
      form.set('response_format', 'json');
      if (language) form.set('language', language);
      const res = await fetchWithTimeout(opts.fetch ?? fetch, `${door.url}/v1/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${door.token}` }, body: form, redirect: 'error' }, opts.timeoutMs ?? 180_000, 'llm gateway whisper');
      if (res.status === 401 || res.status === 403) throw new LabToolError(`transcribe failed: the gateway refused the door token (HTTP ${res.status})`);
      if (res.status === 404) throw new LabToolError('transcribe failed: the gateway has no Whisper door (LLM_WHISPER_URL is unset)');
      if (res.status === 429) throw new LabToolError('transcribe failed: the Whisper lane is busy; try again shortly');
      if (!res.ok) throw new LabToolError(`transcribe failed: the gateway answered HTTP ${res.status}`);
      let body: { text?: unknown };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new LabToolError('transcribe failed: the gateway answered with a body that is not JSON');
      }
      if (typeof body.text !== 'string') throw new LabToolError('transcribe failed: the gateway answered with no text field');
      return { source: `llm gateway /v1/audio/transcriptions, ${bytes.length} bytes of audio, ${body.text.length} characters back`, data: { text: body.text.trim() } };
    },
  };
}
