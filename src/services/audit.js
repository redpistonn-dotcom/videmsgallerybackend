// Every admin write goes through here, inside the same transaction as the change itself.
export async function audit(q, req, action, entity, entityId, diff) {
  await q(
    `insert into audit_log (admin_id, action, entity, entity_id, diff, ip) values ($1, $2, $3, $4, $5::jsonb, $6)`,
    [req.admin?.id || null, action, entity, entityId === undefined || entityId === null ? null : String(entityId), diff === undefined ? null : JSON.stringify(diff), req.ip || null])
}
