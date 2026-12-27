/**
 * Opens a petedio-iac or petedio-media-iac PR as the desk App (PET-1384). Pedro approves those
 * two on GitHub, and GitHub does not let an author approve their own PR, so a thread must not be
 * the author. It takes over thread-pr's change check, and it opens a PR and does nothing else.
 */
import { DESK_APP_LOGIN, HUMAN_APPROVAL_REPOS } from './decide.js';
import type { GitHubApp } from './github.js';

export const BRANCH_RE = /^(?:pet-|pdl-|claude\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,120}$/;
export const OPEN_PR_REPOS = HUMAN_APPROVAL_REPOS;
const REGISTRY_REPO = 'petedio-pm';

export interface OpenPrInput {
  repo: string;
  branch: string;
  title: string;
  body: string;
}
export type OpenPrResult = { kind: 'opened' | 'already-open'; number: number; url: string; author: string } | { kind: 'refused'; reason: string };

interface Change {
  status?: string;
  pets?: string[];
}

/** petedio-pm's `change.py check`, for the PET keys the PR names. Returns why it fails, or null. */
export async function changeProblem(github: GitHubApp, input: OpenPrInput): Promise<string | null> {
  const pets = [...new Set(`${input.title} ${input.branch} ${input.body}`.match(/\bPET-\d+\b/g) ?? [])].slice(0, 12);
  const change = /^Change:[ \t]*(CHG-\d{4,})[ \t]*$/m.exec(input.body)?.[1];
  const adds = new Set([...input.body.matchAll(/^Adds:[ \t]*(PET-\d+(?:,[ \t]*PET-\d+)*)[ \t]*$/gm)].flatMap((m) => m[1]!.match(/PET-\d+/g) ?? []));
  if (!pets.length) return change ? `${change} is named but no PET key is` : null;
  const branch = await github.defaultBranch(REGISTRY_REPO);
  const read = async (name: string): Promise<Change> => {
    const text = await github.fileText(REGISTRY_REPO, `changes/${name}`, branch);
    if (text === null) throw new Error(`changes/${name} is not in the registry`);
    return JSON.parse(text) as Change;
  };
  const names = (await github.listDir(REGISTRY_REPO, 'changes', branch)).map((p) => p.split('/').at(-1)!).filter((n) => /^CHG-\d+\.json$/.test(n));
  if (!names.length) throw new Error('read 0 changes from the registry');
  if (change) {
    if (!names.includes(`${change}.json`)) return `${change} is not in the registry`;
    const c = await read(`${change}.json`);
    if (c.status !== 'open') return `${change} is closed`;
    const stray = pets.find((p) => !c.pets?.includes(p) && !adds.has(p));
    if (stray) return `${stray} is not on ${change}; add 'Adds: ${stray}' to the body`;
    // An added key must not already sit on another open change.
    for (const name of names.filter((n) => n !== `${change}.json` && adds.size)) {
      const other = await read(name);
      const taken = other.status === 'open' ? [...adds].find((p) => other.pets?.includes(p)) : undefined;
      if (taken) return `${taken} is already on open change ${name.slice(0, -5)}`;
    }
    return null;
  }
  for (const name of names) {
    const c = await read(name);
    const hit = c.status === 'open' ? pets.find((p) => c.pets?.includes(p)) : undefined;
    if (hit) return `${hit} is on open change ${name.slice(0, -5)}; add 'Change: ${name.slice(0, -5)}' to the body`;
  }
  return null;
}

export async function openPr(github: GitHubApp, input: OpenPrInput): Promise<OpenPrResult> {
  const { repo, branch, title, body } = input;
  const refused = (reason: string): OpenPrResult => ({ kind: 'refused', reason });
  if (!OPEN_PR_REPOS.has(repo)) return refused(`only ${[...OPEN_PR_REPOS].join(' and ')} open this way`);
  if (!BRANCH_RE.test(branch)) return refused('the branch must be pet-*, pdl-* or claude/*');
  const open = await github.openPullFor(repo, branch);
  if (open) {
    if (open.author === DESK_APP_LOGIN) return { kind: 'already-open', ...open };
    return refused(`#${open.number} is open by ${open.author}; close it, then call this again, so the App is its author`);
  }
  const base = await github.defaultBranch(repo);
  if ((await github.aheadBy(repo, base, branch)) === 0) return refused(`${branch} is 0 commits ahead of ${base}`);
  const problem = await changeProblem(github, input);
  if (problem) return refused(problem);
  // No PET key here: petedio-iac stamps a run with the first key it finds in the title, then the body.
  const footer = `\n\n---\n_Opened by Reflex for a thread, from \`${branch}\`._`;
  return { kind: 'opened', ...(await github.createPull(repo, branch, base, title, body + footer)) };
}
