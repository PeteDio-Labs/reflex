/**
 * Writes what linters and dry runs say about each case, for the `tools` arm of the context test (CHG-0027, PET-1237):
 *
 *   bun src/review-replay/tool-output.ts <petedio-iac clone> <out.json>
 *
 * Needs `shellcheck`, `ruff`, `actionlint`, `ansible-lint` and `ansible-playbook` on PATH. A missing tool stops the run,
 * so no case reads as clean because nothing looked. Lint findings are kept only on lines the change adds.
 * Dry runs come first, so the length limit cuts lint lines and never a result.
 * ⚠ It runs the change's own test scripts, so point it only at heads you trust.
 * A dry run here is `--syntax-check` and those tests: `--check` needs live hosts and `terraform plan` needs state.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cases from './context-cases.json' with { type: 'json' };

const [repo, out] = process.argv.slice(2);
if (!repo || !out) {
  console.error('usage: tool-output.ts <petedio-iac clone> <out.json>');
  process.exit(2);
}
const MAX_CHARS = 4_000;
const TIMEOUT_MS = 240_000;

function run(cmd: string[], cwd: string) {
  const r = Bun.spawnSync(cmd, { cwd, timeout: TIMEOUT_MS });
  const stdout = r.stdout.toString();
  return { code: r.exitCode, stdout, text: `${stdout}\n${r.stderr.toString()}` };
}
const git = (...args: string[]) => {
  const r = run(['git', ...args], repo);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.text.trim().slice(0, 200)}`);
  return r.text.trim();
};

/** The line numbers each file gains in this change. */
function addedLines(diff: string): Map<string, Set<number>> {
  const added = new Map<string, Set<number>>();
  let path = '';
  let line = 0;
  for (const l of diff.split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/.exec(l);
    const hunk = /^@@ -\S+ \+(\d+)/.exec(l);
    if (file) path = file[1]!;
    else if (hunk) line = Number(hunk[1]);
    else if (l.startsWith('+')) {
      if (!added.has(path)) added.set(path, new Set());
      added.get(path)!.add(line++);
    } else if (l.startsWith(' ')) line++;
  }
  return added;
}

const output: Record<string, string> = {};
const scratch = mkdtempSync(join(tmpdir(), 'tool-output-'));
for (const c of cases) {
  git('fetch', '-q', 'origin', `pull/${c.pr}/head`);
  const base = git('merge-base', 'origin/main', c.head);
  const added = addedLines(git('diff', '-U0', base, c.head));
  const files = git('diff', '--name-only', '--diff-filter=d', base, c.head).split('\n').filter(Boolean);
  const dir = join(scratch, c.id);
  git('worktree', 'add', '-q', '--detach', dir, c.head);
  const blocks: string[] = [];
  const checked = new Set<string>();
  // `found1` is the exit code the tool uses for findings. Any exit but that and 0 means it did not look.
  const lint = (name: string, targets: string[], cmd: string[], found1: number, sub = '') => {
    if (!targets.length) return;
    const r = run([...cmd, ...targets.map((t) => t.slice(sub.length))], join(dir, sub));
    if (r.code !== 0 && r.code !== found1) throw new Error(`${c.id}: ${name} exited ${r.code}: ${r.text.trim().slice(-300)}`);
    targets.forEach((t) => checked.add(t));
    const all = r.stdout.split('\n').filter((l) => /^(?:\.\/)?[^:\s]+:\d+[: ]/.test(l.replaceAll(`${dir}/`, '')));
    if (r.code === found1 && !all.length) throw new Error(`${c.id}: ${name} reported findings that did not parse: ${r.text.trim().slice(-300)}`);
    const found = all.filter((l) => {
      const m = /^(?:\.\/)?([^:\s]+):(\d+)[: ]/.exec(l.replaceAll(`${dir}/`, ''));
      return m !== null && (added.get(m[1]!.startsWith(sub) ? m[1]! : `${sub}${m[1]}`)?.has(Number(m[2])) ?? false);
    });
    blocks.push(`${name} on ${targets.length} files: ${found.length} findings on changed lines, ${all.length - found.length} on other lines${found.map((l) => `\n${l.replaceAll(`${dir}/`, '')}`).join('')}`);
  };
  const dryRun = (name: string, targets: string[], cmd: string[], sub = '') => {
    if (!targets.length) return;
    const r = run([...cmd, ...targets.map((t) => t.slice(sub.length))], join(dir, sub));
    if (r.code === null || r.code === 126 || r.code === 127) throw new Error(`${c.id}: ${name} did not run`);
    // A pass keeps its last line, which holds a test's counts.
    // A pass reads stdout only: stderr holds this machine's own deprecation warnings.
    targets.forEach((t) => checked.add(t));
    const tail = (r.code === 0 ? r.stdout : r.text).replaceAll(`${dir}/`, '').trim().split('\n').slice(r.code === 0 ? -1 : -8).join('\n');
    blocks.push(`${name}: exit ${r.code}${tail ? `\n${tail}` : ''}`);
  };
  const ansible = files.filter((f) => f.startsWith('ansible/') && f.endsWith('.yml'));
  dryRun('ansible-playbook --syntax-check', ansible.filter((f) => f.startsWith('ansible/playbooks/') && !f.includes('/files/')), ['ansible-playbook', '--syntax-check'], 'ansible/');
  for (const t of files.filter((f) => /^scripts\/test-.*\.(py|sh)$/.test(f))) dryRun(`the change's own test ${t}`, [t], [t.endsWith('.py') ? 'python3' : 'bash']);
  lint('shellcheck', files.filter((f) => f.endsWith('.sh')), ['shellcheck', '-f', 'gcc'], 1);
  lint('ruff check', files.filter((f) => f.endsWith('.py')), ['ruff', 'check', '--isolated', '--no-cache', '--select=E4,E7,E9,F,B', '--output-format=concise'], 1);
  lint('actionlint', files.filter((f) => f.startsWith('.github/workflows/')), ['actionlint', '-no-color', '-oneline'], 1);
  lint('ansible-lint', ansible, ['ansible-lint', '--offline', '--nocolor', '-q', '-f', 'pep8'], 2, 'ansible/');
  const unchecked = files.filter((f) => !checked.has(f));
  if (unchecked.length) blocks.push(`not checked by any tool: ${unchecked.join(', ')}`);
  if (!blocks.length) blocks.push('no linter or dry run applies to the changed files');
  const joined = blocks.join('\n');
  output[c.id] = joined.length > MAX_CHARS ? `${joined.slice(0, MAX_CHARS)}\n(cut here)` : joined;
  git('worktree', 'remove', '--force', dir);
  console.log(`## ${c.id} (${c.expect})\n${output[c.id]}`);
}
rmSync(scratch, { recursive: true, force: true });
writeFileSync(out, `${JSON.stringify(output, null, 2)}\n`);
console.log(`read ${Object.keys(output).length} of ${cases.length} cases`);
