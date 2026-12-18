// Unpaid orders release their stock after PAYMENT_HOLD_MINUTES; paid and recent orders are never touched.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { customer, ids, setup } from './helpers.js'

let t, P, expire
const q = (sql, params) => t.db.query(sql, params)
const free = async (pid) => (await q(`select qty_on_hand - qty_reserved as n from inventory where product_id = $1`, [pid])).rows[0].n
const place = (phone, qty = 1) => t.request.post('/api/orders').send({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty }] })
const age = (no, minutes) => q(`update orders set placed_at = now() - make_interval(mins => $2) where order_no = $1`, [no, minutes])
const statusOf = async (no) => (await q(`select status, payment_status from orders where order_no = $1`, [no])).rows[0]

before(async () => {
  t = await setup()
  P = await ids(t.request, 'halo-floor-lamp')
  ;({ expireUnpaidOrders: expire } = await import('../src/services/orderExpiry.js'))
})
after(() => t.db.close())

test('an order left unpaid past the hold is cancelled and its units come back', async () => {
  const start = await free(P['halo-floor-lamp'])
  const o = await place('9876555501', 2)
  assert.equal(o.status, 201)
  assert.equal(await free(P['halo-floor-lamp']), start - 2)
  await age(o.body.orderNo, 31)
  assert.equal(await expire({ olderThanMinutes: 30 }), 1)
  assert.deepEqual(await statusOf(o.body.orderNo), { status: 'cancelled', payment_status: 'pending' })
  assert.equal(await free(P['halo-floor-lamp']), start)
  const note = (await q(`select h.note from order_status_history h join orders o on o.id = h.order_id where o.order_no = $1 and h.to_status = 'cancelled'`, [o.body.orderNo])).rows[0].note
  assert.match(note, /not completed within 30 minutes/)
  assert.equal(await expire({ olderThanMinutes: 30 }), 0, 'nothing left to expire')
})

test('recent unpaid orders and paid orders are left alone', async () => {
  const recent = await place('9876555502')
  const paid = await place('9876555503')
  await q(`update orders set payment_status = 'paid' where order_no = $1`, [paid.body.orderNo])
  await age(recent.body.orderNo, 10)
  await age(paid.body.orderNo, 90)
  assert.equal(await expire({ olderThanMinutes: 30 }), 0)
  assert.equal((await statusOf(recent.body.orderNo)).status, 'pending_payment')
  assert.equal((await statusOf(paid.body.orderNo)).status, 'pending_payment')
})
