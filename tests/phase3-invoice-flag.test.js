// Order JSON carries invoiceNo (null until the order is first confirmed) for the storefront (guest and signed-in views).
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'

let t, admin, pid
before(async () => {
  t = await setup()
  admin = bearer(await login(t.request, await createAdmin(t.db)))
  pid = (await ids(t.request, 'nord-tv-unit'))['nord-tv-unit']
})

describe('invoiceNo on the order JSON', () => {
  test('null before confirmation, the number after', async () => {
    const placed = await t.request.post('/api/orders').send({ ...customer(), items: [{ type: 'product', productId: pid, qty: 1 }] })
    assert.equal(placed.status, 201)
    const no = placed.body.orderNo
    const view = () => t.request.get(`/api/orders/${no}`).query({ phone: '9876543210' })
    assert.equal((await view()).body.invoiceNo, null)
    const id = (await t.request.get(`/api/admin/orders/${no}`).set(admin)).body.id
    assert.equal((await t.request.patch(`/api/admin/orders/${id}/status`).set(admin).send({ status: 'confirmed' })).status, 200)
    const after = (await view()).body
    assert.match(after.invoiceNo, /^[A-Z0-9]{1,2}\/\d{4}-\d{2}\/\d{5}$/)
    const inv = (await t.request.get(`/api/orders/${no}/invoice`).query({ phone: '9876543210' })).body.invoice
    assert.equal(after.invoiceNo, inv.number)
  })
})
