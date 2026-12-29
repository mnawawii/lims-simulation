'use strict';

async function recordAudit(client, entry) {
  const {
    actorId,
    actorRole,
    action,
    entityType,
    entityId,
    before = null,
    after = null,
    metadata = {}
  } = entry;

  const { rows } = await client.query(
    `INSERT INTO audit_events
      (actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING event_id, occurred_at_utc`,
    [
      String(actorId || 'system'),
      String(actorRole || 'system'),
      String(action),
      String(entityType),
      String(entityId),
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
      JSON.stringify(metadata || {})
    ]
  );
  return rows[0];
}

module.exports = {
  recordAudit
};
