import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

/**
 * The deploy workflow's secret contract, asserted against the workflow itself.
 *
 * WHY THIS EXISTS. On 2026-09-12 the deploy failed twice in ten minutes on the same
 * missing Vault key, and neither failure was catchable by any test that ran the product.
 * The bug lived in the gap between two layers:
 *
 *   layer 1  the vault-action step that FETCHES a secret
 *   layer 2  the staging script that READS it out of the environment
 *
 * A secret is either required or optional, and both layers have to agree. They did not.
 * `github_updates_token` is documented in README.md as optional — "an empty token leaves
 * /update answering that it is not configured" — and the deploy treated its absence as
 * fatal. The first fix made layer 2 tolerant and left layer 1 fatal. The second split the
 * fetch into a tolerant step, and still failed, because `ignoreNotFound` tolerates a
 * missing PATH and not a missing KEY inside a path that exists.
 *
 * So these tests assert the property, not the mechanism: whatever the workflow does, a
 * secret's optionality must be the same at both layers, and a required secret must be
 * fetched by a step that cannot be skipped.
 */

const workflow = load(
  readFileSync(join(process.cwd(), '.github/workflows/deploy.yml'), 'utf8'),
) as WorkflowFile;

interface VaultStep {
  name: string;
  uses?: string;
  'continue-on-error'?: boolean;
  with: { secrets: string; ignoreNotFound?: boolean };
}
interface RunStep { name: string; run?: string }
type Step = Partial<VaultStep & RunStep>;
interface WorkflowFile { jobs: Record<string, { steps: Step[] }> }

// The contract covers the pete-bot job. The Barrier job reads its own path in its own step.
const steps: Step[] = workflow.jobs.deploy?.steps ?? [];
const vaultSteps = steps.filter((s) => String(s.uses ?? '').includes('vault-action')) as VaultStep[];

/** env var name -> the step that fetches it */
const fetchedBy = new Map<string, VaultStep>();
for (const step of vaultSteps) {
  for (const line of step.with.secrets.split(';')) {
    const envVar = line.split('|')[1]?.trim();
    if (envVar) fetchedBy.set(envVar, step);
  }
}

/** A step may fail without failing the job. */
const isTolerant = (s: VaultStep) => s['continue-on-error'] === true;
/**
 * A step passes when its whole PATH is absent, and fails on a 403 or an outage (PET-670).
 * It still fails on a missing KEY in a path that exists, so it fits only a path whose
 * fields are all written at once, by one seed script.
 */
const allowsAbsentPath = (s: VaultStep) => !isTolerant(s) && s.with.ignoreNotFound === true;
/** The fetch step lets the deploy go on without this secret. */
const mayBeAbsent = (s: VaultStep) => isTolerant(s) || allowsAbsentPath(s);

const stagingRun =
  steps.find((s) => /stage the secrets/i.test(s.name ?? ''))?.run ?? '';

/** Capture group 1 of every match, with the undefined a regex group can yield dropped. */
const captured = (re: RegExp): Set<string> =>
  new Set(
    [...stagingRun.matchAll(re)]
      .map((m) => m[1])
      .filter((v): v is string => v !== undefined),
  );

/** env vars the staging script reads fatally: os.environ["X"] */
const readRequired = captured(/os\.environ\[["']([A-Z0-9_]+)["']\]/g);
/** env vars it reads with a default: os.environ.get("X", ...) */
const readOptional = captured(/os\.environ\.get\(["']([A-Z0-9_]+)["']/g);

describe('deploy.yml secret contract', () => {
  it('parses, and has at least one vault step and a staging step', () => {
    expect(vaultSteps.length).toBeGreaterThan(0);
    expect(stagingRun).not.toBe('');
    expect(readRequired.size + readOptional.size).toBeGreaterThan(0);
  });

  it('never reads the same variable both fatally and optionally', () => {
    const both = [...readRequired].filter((v) => readOptional.has(v));
    expect(both).toEqual([]);
  });

  it('fetches every secret the staging step reads', () => {
    const missing = [...readRequired, ...readOptional].filter(
      (v) => v !== 'OUT' && v !== 'BIN' && !fetchedBy.has(v),
    );
    expect(missing).toEqual([]);
  });

  // The bug, stated as a property. A variable read with os.environ["X"] aborts the deploy
  // if unset, so the step that fetches it must not be allowed to fail quietly.
  it('fetches every REQUIRED secret in a step that cannot be skipped', () => {
    const offenders = [...readRequired]
      .filter((v) => fetchedBy.has(v))
      .filter((v) => isTolerant(fetchedBy.get(v)!))
      .map((v) => `${v} (fetched by a continue-on-error step but read fatally)`);
    expect(offenders).toEqual([]);
  });

  // The other direction, and the one that actually shipped: a secret the code treats as
  // optional must be fetched by a step whose failure does not stop the deploy.
  it('fetches every OPTIONAL secret in a step that may fail', () => {
    const offenders = [...readOptional]
      .filter((v) => fetchedBy.has(v))
      .filter((v) => !mayBeAbsent(fetchedBy.get(v)!))
      .map((v) => `${v} (read with a default but its fetch step is fatal)`);
    expect(offenders).toEqual([]);
  });

  // An absent-path step exists to keep a 403 fatal, so it must carry only optional
  // secrets. A required secret behind it would turn an unseeded path into a late KeyError.
  it('fetches only OPTIONAL secrets in an absent-path step', () => {
    const offenders = [...readRequired]
      .filter((v) => fetchedBy.has(v))
      .filter((v) => allowsAbsentPath(fetchedBy.get(v)!))
      .map((v) => `${v} (read fatally but fetched by an ignoreNotFound step)`);
    expect(offenders).toEqual([]);
  });

  it('lets a refusal on the Pulse paths fail the deploy', () => {
    for (const v of ['LAB_ASK', 'LAB_PVE_ID']) {
      expect(readOptional.has(v)).toBe(true);
      expect(allowsAbsentPath(fetchedBy.get(v)!)).toBe(true);
    }
  });

  // Regression lock on the specific case, named so a failure says what broke.
  it('treats github_updates_token as optional at both layers', () => {
    expect(readOptional.has('PB_UPDATES_TOKEN')).toBe(true);
    expect(isTolerant(fetchedBy.get('PB_UPDATES_TOKEN')!)).toBe(true);
  });

  it('keeps discord_token required at both layers', () => {
    expect(readRequired.has('PB_TOKEN')).toBe(true);
    expect(isTolerant(fetchedBy.get('PB_TOKEN')!)).toBe(false);
  });

  // PET-518. Reflex calls nothing on tracerr, and that secret path also holds tracerr's
  // SSH key. A read of it here is a read the pete-bot-cd role no longer grants.
  // PET-724. The deploy connects to 237 with its own key, kept in kv/services/pete-bot. The
  // shared kv/iac/lxc-ssh key is root on every Terraform-built LXC, and the role no longer reads it.
  it('never reads the shared lxc-ssh key', () => {
    const paths = vaultSteps.flatMap((s) => s.with.secrets.split(';').map((l) => l.trim()));
    expect(paths.filter((l) => l.includes('iac/lxc-ssh'))).toEqual([]);
  });

  it('never reads the tracerr secret', () => {
    const paths = vaultSteps.flatMap((s) => s.with.secrets.split(';').map((l) => l.trim()));
    expect(paths.filter((l) => l.includes('services/media/dashboard'))).toEqual([]);
  });

  // ordering is load-bearing: continue-on-error is only safe on a step that runs AFTER a
  // strict one against the same Vault, or a real outage is swallowed.
  it('runs a strict vault step before any tolerant one', () => {
    const firstTolerant = vaultSteps.findIndex(isTolerant);
    const firstStrict = vaultSteps.findIndex((s) => !isTolerant(s));
    if (firstTolerant !== -1) {
      expect(firstStrict).not.toBe(-1);
      expect(firstStrict).toBeLessThan(firstTolerant);
    }
  });
});

describe('the Barrier job', () => {
  const job = workflow.jobs.barrier as unknown as { if: string; steps: Step[] };

  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

  it('runs only from main, on a dispatch that asks for it or behind the repository variable', () => {
    expect(flat(job.if)).toBe(
      "${{ github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && inputs.barrier) || (github.event_name == 'push' && vars.BARRIER_DEPLOY == 'on')) }}",
    );
  });

  it('keeps a Barrier-only dispatch from redeploying pete-bot', () => {
    const deploy = workflow.jobs.deploy as unknown as { if: string };
    expect(flat(deploy.if)).toBe("${{ !(github.event_name == 'workflow_dispatch' && inputs.barrier) }}");
  });

  it('reads only its own Vault path, with its own role', () => {
    const text = JSON.stringify(job.steps);
    expect(text).toContain('"role":"deploy-barrier"');
    expect([...new Set(text.match(/kv\/data\/[a-z0-9_/-]+/g))]).toEqual(['kv/data/services/barrier', 'kv/data/services/barrier-grants']);
  });
});
