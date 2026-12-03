/** What the local AI may finish on its own, for the whole hub. A saved choice wins over the server settings. */
const CHOICES = {
  accept: ['on', 'off'], // on: apply waiting suggestions that are safe to undo
  issues: ['off', 'own', 'team'], // own: issues the AI opened. team: also issues from people with access to the repo
};

export function aiOptions(db, config) {
  const saved = new Map(db.prepare('SELECT id, value FROM local_ai_options').all().map((r) => [r.id, r.value]));
  const pick = (id, fallback) => (CHOICES[id].includes(saved.get(id)) ? saved.get(id) : fallback);
  const canAccept = config?.ai?.curation?.autoApply !== false;
  const canFix = Boolean(config?.github?.enabled) && config?.github?.autoFix !== false;
  return {
    accept: { available: canAccept, value: canAccept ? pick('accept', 'on') : 'off' },
    issues: { available: canFix, value: canFix ? pick('issues', 'own') : 'off' },
  };
}

export function saveAiOption(db, config, id, value, user) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  if (!Object.hasOwn(CHOICES, id)) throw bad('Choose "accept" or "issues"');
  if (!CHOICES[id].includes(value)) throw bad(`Choose one of: ${CHOICES[id].join(', ')}`);
  if (!aiOptions(db, config)[id].available) throw bad('This is turned off on the server');
  db.prepare(
    `INSERT INTO local_ai_options (id, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(id, value, user?.id || null, new Date().toISOString());
  return aiOptions(db, config);
}

const PROJECT_OPTIONS = ['memory', 'issues'];

/** Per-project switches. On unless turned off; they can only narrow the hub-wide choices. */
export function projectAiOptions(db, workspaceId) {
  const off = new Set(db.prepare('SELECT id FROM project_ai_options WHERE workspace_id = ? AND enabled = 0').all(workspaceId).map((r) => r.id));
  return Object.fromEntries(PROJECT_OPTIONS.map((id) => [id, !off.has(id)]));
}

export function saveProjectAiOption(db, workspaceId, id, enabled, user) {
  if (!PROJECT_OPTIONS.includes(id) || typeof enabled !== 'boolean') {
    throw Object.assign(new Error('Send { "option": "memory" | "issues", "enabled": true | false }'), { status: 400 });
  }
  db.prepare(
    `INSERT INTO project_ai_options (workspace_id, id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(workspaceId, id, enabled ? 1 : 0, user?.id || null, new Date().toISOString());
  return projectAiOptions(db, workspaceId);
}
