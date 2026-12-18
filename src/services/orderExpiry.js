// Unpaid orders reserve stock when they are placed. Without a time limit anyone could place orders and never pay,
// keeping products "out of stock" for everybody. Orders still waiting for payment after PAYMENT_HOLD_MINUTES are
// cancelled and their units released. A payment that still arrives later is recorded on the cancelled order and the
// shop refunds it (services/juspay.js: paid_without_status_change); the order is never revived automatically.
import { config } from '../config.js'
import { query, tx } from '../db/index.js'
import { logger } from '../lib/logger.js'
import { changeStatus } from './orderStatus.js'

export async function expireUnpaidOrders({ olderThanMinutes = config.paymentHoldMinutes, limit = 100 } = {}) {
  const { rows } = await query(
    `select id from orders where status = 'pending_payment' and placed_at < now() - make_interval(mins => $1)
     order by placed_at limit $2`, [olderThanMinutes, limit])
  let expired = 0
  for (const { id } of rows) {
    try {
      const done = await tx(async (q) => {
        const o = (await q(`select status, payment_status from orders where id = $1 for update`, [id])).rows[0]
        if (!o || o.status !== 'pending_payment' || o.payment_status === 'paid') return false // paid or changed meanwhile
        await changeStatus(q, id, 'cancelled', { note: `Payment not completed within ${olderThanMinutes} minutes; items released` })
        return true
      })
      if (done) expired++
    } catch (e) {
      logger.warn({ code: e?.code, msg: String(e?.message).slice(0, 120) }, 'unpaid order expiry failed')
    }
  }
  if (expired) logger.info({ expired }, 'expired unpaid orders')
  return expired
}

/** Runs the sweep shortly after start and then every 5 minutes (timers never keep the process alive). */
export function startOrderExpiry() {
  const run = () => { expireUnpaidOrders().catch((e) => logger.warn({ code: e?.code }, 'unpaid order sweep failed')) }
  setTimeout(run, 15_000).unref()
  setInterval(run, 5 * 60_000).unref()
}
