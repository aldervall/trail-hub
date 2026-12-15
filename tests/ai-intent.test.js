import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTENT, TASK, intentFor, taskLabel } from '../src/ai-intent.js';

describe('AI intents for the TV log', () => {
  it('names an intent for every AI event the source publishes', () => {
    const src = readdirSync('src').filter((f) => f.endsWith('.js')).map((f) => readFileSync(join('src', f), 'utf8')).join('\n');
    const published = new Set([...src.matchAll(/publish\(\s*\w+,\s*(?:pr \? )?'(ai_[a-z_]+)'(?: : '(ai_[a-z_]+)')?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
    for (const m of src.matchAll(/AUTO_TOOL = \{([^}]*)\}/g)) for (const t of m[1].matchAll(/'(ai_[a-z_]+)'/g)) published.add(t[1]);
    assert.ok(published.size >= 12, `found ${[...published].join(', ')}`);
    for (const tool of published) assert.ok(INTENT[tool], `${tool} has no intent`);
  });

  it('labels tasks intent first and keeps an intent already given', () => {
    assert.equal(taskLabel(TASK.sweep, 'src/a.js'), 'Improving GitHub code · src/a.js');
    assert.equal(taskLabel(TASK.memory), 'Improving memory');
    assert.equal(intentFor('ai_tool', { intent: 'Solving GitHub issue #3' }), 'Solving GitHub issue #3');
    assert.equal(intentFor('ai_github_merge'), 'Merging PR');
    assert.equal(intentFor('ai_unknown'), '');
  });
});
