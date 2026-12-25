/**
 * The bell (CHG-0015, Pedro 2026-12-25: "how do we get a journal to wake the chat?").
 *
 * A journal entry does not wake a chat. A comment from a bot on a pull request the chat is subscribed to does
 * (proven on petedio-iac#1186). So when the journal holds an entry for `chat-NNNN`, this posts one short
 * comment on the PR that chat registered, as the merge-desk App.
 *
 * ⚠ THE COMMENT HOLDS NO JOURNAL TEXT. Some PRs are in public repos. It says only that something waits and
 *   names the bus id, which the validator holds to a short word.
 * ⚠ ONCE PER BUS ID. A hidden marker in the comment is the memory: the ring reads the PR's comments first, so a
 *   restart or a second caller never rings twice. The marker is not trusted for anything else.
 * ⚠ THE REGISTRY IS DATA. `chats/NNNN.json` in the registry repo is written by threads. The PR it names must be
 *   in a repo on BELL_REPOS, and the number must be a positive integer.
 */
import { type PullComment } from '../desk/claude-review.js';

/** A bus id is a short word, the same rule the bus inbox applies to a header field. */
export const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
export const BUS_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const CHAT_NUMBER = /^\d{4}$/;
/** Repos whose PRs a chat may register. Threads write the registry, so a bare name from it is never enough. */
export const BELL_REPOS = [
  'petedio-iac',
  'petedio-workspace',
  'petedio-vault',
  'petedio-pm',
  'callosum',
  'petedio-media-iac',
  'petedio-media-control',
  'petedio-search',
  'reflex',
  'pdlabs-portfolio',
  'toonish-ui',
];

export interface BellGithub {
  readFile(repo: string, path: string): Promise<string | null>;
  listComments(repo: string, n: number): Promise<PullComment[]>;
  comment(repo: string, n: number, body: string): Promise<void>;
}

export type RingOutcome =
  | { outcome: 'rung'; repo: string; pr: number }
  | { outcome: 'repeat'; repo: string; pr: number }
  | { outcome: 'no-pr'; reason: string }
  | { outcome: 'refused'; reason: string };

export interface RingDeps {
  github: BellGithub;
  registryRepo?: string;
  repos?: string[];
}

export const marker = (id: string): string => `<!-- bell:${id} -->`;

/** The comment text. It names a chat number and a bus id and nothing else. */
export function bellText(chat: string, id: string): string {
  return `Inbox: something waits for chat ${chat} on the journal bus. Bus id: \`${id}\`.\n\n${marker(id)}`;
}

/** Read the `bell` field of a registry entry, or say why there is none. */
export function parseBellTarget(raw: string, repos: string[]): { repo: string; pr: number } | { reason: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { reason: 'the registry entry is not JSON' };
  }
  const bell = (doc as { bell?: { repo?: unknown; pr?: unknown } } | null)?.bell;
  if (!bell || typeof bell.repo !== 'string' || typeof bell.pr !== 'number') return { reason: 'the chat registered no PR' };
  if (!repos.includes(bell.repo)) return { reason: `${bell.repo.slice(0, 40)} is not a bell repo` };
  if (!Number.isInteger(bell.pr) || bell.pr < 1) return { reason: 'the registered PR number is not valid' };
  return { repo: bell.repo, pr: bell.pr };
}

const inFlight = new Set<string>();

/** One ring at a time per chat and id in this process. Two processes can still both post: GitHub has no compare-and-post. */
export async function ring(chat: string, id: string, deps: RingDeps): Promise<RingOutcome> {
  const key = `${chat}:${id}`;
  if (inFlight.has(key)) return { outcome: 'refused', reason: 'a ring for this id is already running' };
  inFlight.add(key);
  try {
    return await ringOnce(chat, id, deps);
  } finally {
    inFlight.delete(key);
  }
}

async function ringOnce(chat: string, id: string, deps: RingDeps): Promise<RingOutcome> {
  if (!CHAT_NUMBER.test(chat)) return { outcome: 'refused', reason: 'a chat number is four digits' };
  if (!BUS_ID.test(id)) return { outcome: 'refused', reason: 'a bus id is a short word' };
  const registry = deps.registryRepo ?? 'callosum';
  if (!REPO_NAME.test(registry)) return { outcome: 'refused', reason: 'the registry repo name is not valid' };
  const raw = await deps.github.readFile(registry, `chats/${chat}.json`);
  if (raw === null) return { outcome: 'no-pr', reason: `chat ${chat} is not in the registry` };
  const target = parseBellTarget(raw, deps.repos ?? BELL_REPOS);
  if ('reason' in target) return { outcome: 'no-pr', reason: target.reason };
  const seen = await deps.github.listComments(target.repo, target.pr);
  // Only a bot's own exact text counts: on a public repo anyone can type the marker to silence a ring.
  const text = bellText(chat, id);
  if (seen.some((c) => c.author.endsWith('[bot]') && c.body === text)) return { outcome: 'repeat', ...target };
  await deps.github.comment(target.repo, target.pr, text);
  return { outcome: 'rung', ...target };
}
