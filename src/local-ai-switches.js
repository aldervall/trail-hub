import { localTargets, setTargetEnabled } from './local-llm.js';

/** Re-applies the switches an admin saved, so a restart does not turn a model back on. */
export function loadLocalAiSwitches(db, config) {
  const rows = db.prepare('SELECT target_id FROM local_ai_switches WHERE enabled = 0').all();
  const known = new Set(localTargets(config).map((t) => t.id));
  for (const row of rows) {
    if (known.has(row.target_id)) setTargetEnabled(config, row.target_id, false);
  }
  return localTargets(config);
}

/** Switches one model (or `all`) on or off, remembers it, and returns the new states. */
export function saveLocalAiSwitch(db, config, targetId, enabled, user) {
  const states = setTargetEnabled(config, targetId, enabled);
  const ids = targetId === 'all' ? states.map((t) => t.id) : [targetId];
  const upsert = db.prepare(
    `INSERT INTO local_ai_switches (target_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(target_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  );
  const now = new Date().toISOString();
  for (const id of ids) upsert.run(id, enabled ? 1 : 0, user?.id || null, now);
  return states;
}
