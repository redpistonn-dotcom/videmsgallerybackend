// Tiny helpers for parameterised dynamic UPDATEs. Table and column names come from code constants, never from requests.
export function setClause(pairs, startAt = 1) {
  const cols = []
  const params = []
  for (const [col, val, cast] of pairs) {
    if (val === undefined) continue
    params.push(val)
    cols.push(`${col} = $${startAt + params.length - 1}${cast ? '::' + cast : ''}`)
  }
  return { sql: cols.join(', '), params }
}

export async function updateRow(q, table, id, pairs) {
  const { sql, params } = setClause(pairs, 2)
  if (!sql) return (await q(`select * from ${table} where id = $1`, [id])).rows[0] || null
  return (await q(`update ${table} set ${sql} where id = $1 returning *`, [id, ...params])).rows[0] || null
}

export const like = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`
export const jsonb = (v) => (v === undefined ? undefined : JSON.stringify(v))
export const nz = (v) => (v === '' ? null : v)
