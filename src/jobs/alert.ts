/**
 * A stopped deploy DMs Pedro (Pedro, 2026-12-26: "Something like ansible stopping a deployment should report
 * directly to me"). The job tracker finds the failed run; this file says which runs are deploys and posts one
 * message through the hub.
 *
 * A read (`lab_verify`, `playbook_check`, `lab_probe`), pull request CI and the decoy drills stay quiet.
 * `lab-window.yml` posts its own failure (petedio-iac `lab-window-notify.sh`), so it is not repeated here.
 */
import type { Job } from './tracker.js';

const CHANGING_WORKFLOWS = new Set([
  'terraform.yml',
  'aws-apply.yml',
  'vault-config-apply.yml',
  'vault-config-protected-apply.yml',
  'rotate-secret.yml',
  'keys.yml',
]);
const CHANGING_ACTIONS = /^lab-action (playbook_apply|guest_restart) /;
/** Runs of a changing workflow that only read: their apply job is skipped. */
const READ_ONLY_TITLES = /^(keys list|rotate-secret plan)\b/;

/** True for a run that changes the lab, AWS or Vault. */
export function isDeploy(j: Pick<Job, 'workflow' | 'title' | 'event'>): boolean {
  if (j.event === 'pull_request' || j.event === 'merge_group') return false;
  if (READ_ONLY_TITLES.test(j.title)) return false;
  if (j.workflow === 'lab-action.yml') return CHANGING_ACTIONS.test(j.title);
  return j.workflow.startsWith('deploy-') || CHANGING_WORKFLOWS.has(j.workflow);
}

export interface Alert {
  message: string;
  /** The same deploy stopping at the same step is one cause: the hub posts it once in six hours. */
  key: string;
  url: string;
  /** True when the deploy runs Ansible, so a Galaxy outage can be its cause. */
  ansible?: boolean;
}

const GALAXY = 'https://galaxy.ansible.com/api/';

/**
 * Ansible Galaxy being down stops every deploy that fetches collections, in several repositories at once. Then
 * they share one key, so Pedro gets one message for the outage and not one per deploy.
 */
export async function withOutage(a: Alert, fetchImpl: typeof fetch = fetch): Promise<Alert> {
  if (!a.ansible) return a;
  try {
    if ((await fetchImpl(GALAXY, { signal: AbortSignal.timeout(8_000) })).status < 500) return a;
  } catch {
    // No answer counts as down.
  }
  return {
    ...a,
    key: 'deploy-stopped:galaxy',
    message: `${a.message} galaxy.ansible.com is not answering, which is the likely cause. Re-run it when Galaxy is back. Other deploys that stop during this send no further message.`,
  };
}

export function stoppedAlert(j: Pick<Job, 'workflow' | 'title' | 'pet' | 'failed' | 'url'>): Alert {
  const what = j.title.replace(/\s*\[[^\]]*\]\s*$/, '') || j.workflow;
  const where = j.failed ? (j.failed.step ? `It failed at the step "${j.failed.step}".` : `It failed in the job "${j.failed.job}".`) : 'GitHub named no failed step.';
  const item = j.pet ? ` It belongs to ${j.pet}.` : '';
  // A `plan` job changes nothing, so a failure there leaves nothing half done.
  const left = j.failed?.job === 'plan' ? 'Nothing was changed.' : 'It may be partly applied.';
  return {
    message: `A deploy stopped: ${what}. ${where}${item} ${left} Open the run to see why.`,
    key: `deploy-stopped:${j.workflow}:${what}:${j.failed?.step ?? ''}`.slice(0, 200),
    url: j.url,
    // Terraform workflows run no Ansible in petedio-iac.
    ansible: j.workflow === 'lab-action.yml' || j.workflow.startsWith('deploy-') || j.workflow === 'rotate-secret.yml',
  };
}

/** Posts to this process's own hub. True when the hub sent the DM, or holds it as a repeat of one it sent. */
export function hubAlerter(url: string, token: string, log: { error: (m: string) => void }, fetchImpl: typeof fetch = fetch): (a: Alert) => Promise<boolean> {
  return async (alert) => {
    const a = await withOutage(alert, fetchImpl);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'deploys', message: a.message, severity: 'page', key: a.key, taps: [{ label: 'Open the run', url: a.url }] }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      const outcome = res.ok ? ((await res.json()) as { outcome?: string }).outcome : undefined;
      if (outcome === 'posted' || outcome === 'repeat') return true;
      log.error(`[Jobs] the hub did not send a stopped-deploy message: HTTP ${res.status}, outcome ${outcome ?? 'none'}`);
    } catch (e) {
      log.error(`[Jobs] the stopped-deploy message failed: ${(e as Error).message.slice(0, 160)}`);
    }
    return false;
  };
}
