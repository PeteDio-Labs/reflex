/**
 * The bearer for the Ollama door on CT 246 (PET-1342, the Reflex piece of PET-965). `LLM_LANE_AUTH` is
 * `origin=token,...`, the format thalamus reads. The token goes only to the two door origins below, so a
 * mistyped or hostile value can never send it anywhere else, and anything malformed stops the process.
 *
 * It wraps the global fetch, so every Ollama caller sends it: they differ only in which URL they are given.
 */
export const DOOR_ORIGINS = ['http://192.168.50.246:11444', 'http://192.168.50.246:11445'];
const MIN_TOKEN = 24;

export function parseLaneAuth(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const text = raw?.trim();
  if (!text) return out;
  // No value is ever echoed: any part of one may be the token.
  for (const [n, part] of text.split(',').entries()) {
    const bad = (why: string) => new Error(`LLM_LANE_AUTH: entry ${n + 1} ${why}`);
    const i = part.indexOf('=');
    if (i < 1) throw bad('is not in origin=token form');
    const origin = part.slice(0, i).trim();
    const token = part.slice(i + 1).trim();
    if (!DOOR_ORIGINS.includes(origin)) throw bad(`names an origin other than ${DOOR_ORIGINS.join(' or ')}`);
    // Printable ASCII only: a header can't carry anything else, and every call would throw.
    if (token.length < MIN_TOKEN || !/^[\x21-\x7e]+$/.test(token)) throw bad(`needs a token of ${MIN_TOKEN} or more printable ASCII characters`);
    if (out.has(origin)) throw bad('repeats an origin');
    out.set(origin, token);
  }
  return out;
}

/** `base`, with the bearer added to a request for a listed origin. A request that has its own keeps it. */
export function laneFetch(tokens: Map<string, string>, base: typeof fetch): typeof fetch {
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const token = URL.canParse(url) ? tokens.get(new URL(url).origin) : undefined;
    if (!token) return base(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
    // A redirect could carry the request off the door, so it fails instead.
    return base(input, { ...init, headers, redirect: 'error' });
  };
  return Object.assign(send, { preconnect: base.preconnect }) as typeof fetch;
}

/** Installs the wrapper on the global fetch. Call it once, before anything calls Ollama. Returns the origins covered. */
export function installLaneAuth(raw: string | undefined = process.env.LLM_LANE_AUTH): string[] {
  const tokens = parseLaneAuth(raw);
  if (tokens.size) globalThis.fetch = laneFetch(tokens, globalThis.fetch);
  return [...tokens.keys()];
}
