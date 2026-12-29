/**
 * How often the local AI works on its own: one schedule for memories, one for
 * GitHub. They cover the whole hub because one worker serves every project.
 * A saved choice wins over the server settings and survives restarts.
 */
export const MIN_MINUTES = 5;
export const MAX_MINUTES = 7 * 24 * 60;
const HOUR_MS = 3_600_000;

export function aiSchedules(db, config) {
  const saved = new Map(db.prepare('SELECT id, enabled, interval_ms FROM local_ai_schedules').all().map((r) => [r.id, r]));
  const build = (id, available, defaultMs) => {
    const row = saved.get(id);
    return {
      available,
      enabled: available && (row ? Boolean(row.enabled) : true),
      intervalMs: Math.max(60_000, Number(row?.interval_ms || defaultMs) || HOUR_MS),
    };
  };
  return {
    memory: build('memory', Boolean(config?.ai?.curation?.enabled), config?.ai?.curation?.intervalMs),
    github: build('github', Boolean(config?.github?.enabled), config?.github?.sweepIntervalMs),
  };
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** Saves one schedule. Leave `enabled` or `intervalMinutes` out to keep what it was. */
export function saveAiSchedule(db, config, id, { enabled, intervalMinutes }, user) {
  const current = ['memory', 'github'].includes(id) ? aiSchedules(db, config)[id] : null;
  if (!current) throw bad('Choose "memory" or "github"');
  if (!current.available) throw bad(id === 'github' ? 'GitHub is not set up on this server' : 'Memory checks are turned off on this server');
  if (enabled === undefined && intervalMinutes === undefined) throw bad('Send "enabled" or "interval_minutes"');
  if (enabled !== undefined && typeof enabled !== 'boolean') throw bad('"enabled" must be true or false');
  if (intervalMinutes !== undefined && (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_MINUTES || intervalMinutes > MAX_MINUTES)) {
    throw bad(`"interval_minutes" must be a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}`);
  }
  // 0 means no interval was chosen, so the schedule keeps following the server settings.
  const savedMs = db.prepare('SELECT interval_ms FROM local_ai_schedules WHERE id = ?').get(id)?.interval_ms ?? 0;
  db.prepare(
    `INSERT INTO local_ai_schedules (id, enabled, interval_ms, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, interval_ms = excluded.interval_ms, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(
    id,
    (enabled ?? current.enabled) ? 1 : 0,
    intervalMinutes === undefined ? savedMs : intervalMinutes * 60_000,
    user?.id || null,
    new Date().toISOString(),
  );
  return aiSchedules(db, config);
}
