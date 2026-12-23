import { describe, expect, it } from 'bun:test';
import { MAX_PROMPT_CHARS, contextPrompts, tally } from './context.js';

const diff = ['diff --git a/ansible/x.yml b/ansible/x.yml', '--- a/ansible/x.yml', '+++ b/ansible/x.yml', '@@ -1 +1 @@', '-a', '+b'].join('\n');

describe('context arms (PET-1237)', () => {
  it('adds the changed files and the inventory to the files arm only, and names what did not fit', () => {
    const read = (p: string) => (p === 'ansible/x.yml' ? 'BODY-OF-X' : 'y'.repeat(MAX_PROMPT_CHARS));
    expect(contextPrompts('whole', diff, read).prompts[0]!.prompt).not.toContain('BODY-OF-X');
    const files = contextPrompts('files', diff, read);
    expect(files.prompts[0]!.prompt).toContain('--- ansible/x.yml\nBODY-OF-X');
    expect(files.omitted).toEqual(['ansible/inventory/hosts.yml']);
    expect(contextPrompts('parts', diff, read).prompts[0]!.prompt.startsWith('Title: (withheld)')).toBe(true);
  });

  it('counts caught, false alarms and runs with no word', () => {
    expect(tally([
      { arm: 'files', id: 'a', expect: 'block', verdict: 'block' },
      { arm: 'files', id: 'b', expect: 'clean', verdict: 'block' },
      { arm: 'files', id: 'c', expect: 'block', verdict: 'failed' },
    ])).toContain('files: caught 1 of 2, false alarms 1 of 1, no word 1');
  });
});
