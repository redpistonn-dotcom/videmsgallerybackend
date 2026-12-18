// Delivery zone resolution and charge rule (storefront: free above the zone threshold, else flat charge;
// outside the radius the charge is "to be confirmed" = null and is NOT added to the total).
import { rupees } from '../lib/money.js'

async function zoneByType(q, type) {
  const { rows } = await q(`select * from delivery_zones where zone_type = $1 and is_active order by sort_order, name limit 1`, [type])
  return rows[0] || null
}

async function strictPincodes(q) {
  const { rows } = await q(`select value from settings where key = 'delivery'`)
  return rows[0]?.value?.strictPincode === true
}

// Precedence: a pincode that is mapped to a zone always wins. Otherwise (unless settings.delivery.strictPincode is on)
// the client's explicit zone ('in' | 'out') is honoured. A pincode with no mapping and no zone is treated as "outside".
// With nothing supplied the quote assumes the nearer ("within") zone, as the cart page does today.
export async function resolveZone(q, { pincode, zone } = {}) {
  if (pincode) {
    const { rows } = await q(
      `select z.* from delivery_zone_pincodes dp join delivery_zones z on z.id = dp.zone_id where dp.pincode = $1 and z.is_active`, [pincode])
    if (rows[0]) return { zone: rows[0], source: 'pincode' }
  }
  const strict = pincode ? await strictPincodes(q) : false
  let type
  let source
  if (zone && !strict) { type = zone === 'in' ? 'within' : 'outside'; source = 'client' }
  else if (pincode) { type = 'outside'; source = 'unmapped' }
  else { type = 'within'; source = 'default' }
  return { zone: await zoneByType(q, type), source }
}

export function computeDelivery(resolved, subtotalPaise) {
  const z = resolved.zone
  if (!z) return { zone: 'outside', zoneId: null, zoneName: null, serviceable: false, chargePaise: null, free: false, toBeConfirmed: true, zoneSource: resolved.source, message: 'Delivery is not configured for this area' }
  const base = { zoneId: z.id, zoneName: z.name, zone: z.zone_type, serviceable: z.is_serviceable, zoneSource: resolved.source, estDays: z.est_days_min ? { min: z.est_days_min, max: z.est_days_max } : null }
  if (z.zone_type === 'outside') {
    return { ...base, chargePaise: null, free: false, toBeConfirmed: true, message: 'Delivery charge will be confirmed by our team' }
  }
  const free = subtotalPaise !== null && z.free_above_paise !== null && subtotalPaise >= z.free_above_paise
  const chargePaise = subtotalPaise === 0 || free ? 0 : Number(z.charge_paise) // subtotalPaise null = "base charge, no cart"
  return { ...base, chargePaise, free, toBeConfirmed: false, freeAbovePaise: z.free_above_paise, message: free ? 'Free delivery' : null }
}

export const publicDelivery = (d) => ({
  zone: d.zone,
  zoneName: d.zoneName,
  zoneSource: d.zoneSource,
  serviceable: d.serviceable,
  charge: rupees(d.chargePaise),
  free: d.free,
  toBeConfirmed: d.toBeConfirmed,
  freeAbove: rupees(d.freeAbovePaise ?? null),
  estDays: d.estDays || null,
  message: d.message,
})
