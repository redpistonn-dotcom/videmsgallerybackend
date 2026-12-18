import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { config } from '../config.js'
import { query, tx } from '../db/index.js'
import { conflict, notFound, unauthorized } from '../lib/errors.js'
import { notifyOrderStatus } from './mailer.js'
import { changeStatus } from './orderStatus.js'

const AUDIENCE = 'videm-test-payment'
const TOKEN_TTL = '15m'

function verifyToken(token) {
  try {
    const claims = jwt.verify(token, config.jwt.secret, { audience: AUDIENCE })
    if (claims.purpose !== 'test-payment' || typeof claims.orderNo !== 'string' || typeof claims.phone !== 'string' || typeof claims.jti !== 'string') {
      throw unauthorized('Invalid test payment session', 'INVALID_TEST_PAYMENT_SESSION')
    }
    return claims
  } catch (e) {
    if (e?.name === 'JsonWebTokenError' || e?.name === 'TokenExpiredError') {
      throw unauthorized('Invalid or expired test payment session', 'INVALID_TEST_PAYMENT_SESSION')
    }
    throw e
  }
}

export function createSession(order, storefrontUrl) {
  if (order.status !== 'pending_payment' || order.payment_status === 'paid') {
    throw conflict('This order does not need a payment', { status: order.status, paymentStatus: order.payment_status }, 'ORDER_NOT_PAYABLE')
  }
  const token = jwt.sign(
    { orderNo: order.order_no, phone: order.phone, purpose: 'test-payment', jti: crypto.randomUUID() },
    config.jwt.secret,
    { audience: AUDIENCE, expiresIn: TOKEN_TTL },
  )
  return { mode: 'mock', paymentUrl: `${storefrontUrl}/test-payment?token=${encodeURIComponent(token)}` }
}

export async function getSession(token) {
  const claims = verifyToken(token)
  const { rows } = await query(
    `select order_no, status, payment_status, total_paise from orders where order_no = $1 and phone = $2`,
    [claims.orderNo, claims.phone],
  )
  const order = rows[0]
  if (!order) throw notFound('Order not found')
  return {
    orderNo: order.order_no,
    status: order.status,
    paymentStatus: order.payment_status,
    total: Number(order.total_paise) / 100,
  }
}

export async function complete(token, outcome) {
  const claims = verifyToken(token)
  let statusMail = null
  const result = await tx(async (q) => {
    const order = (await q(
      `select * from orders where order_no = $1 and phone = $2 for update`,
      [claims.orderNo, claims.phone],
    )).rows[0]
    if (!order) throw notFound('Order not found')
    if (order.payment_status === 'paid') return { orderNo: order.order_no, outcome: 'already_paid', paymentStatus: 'paid' }
    if (order.status !== 'pending_payment') {
      throw conflict('This order cannot be paid', { status: order.status }, 'ORDER_NOT_PAYABLE')
    }
    const providerTxnId = `mock-${claims.jti}`
    const existing = (await q(
      `select status from payments where provider = 'mock' and provider_txn_id = $1`,
      [providerTxnId],
    )).rows[0]
    if (existing) return { orderNo: order.order_no, outcome: existing.status === 'success' ? 'success' : 'failed', paymentStatus: existing.status === 'success' ? 'paid' : 'failed' }

    await q(
      `insert into payments (order_id, provider, provider_order_id, provider_txn_id, amount_paise, status, method, raw)
       values ($1, 'mock', $2, $3, $4, $5, 'TEST SIMULATOR', $6::jsonb)`,
      [order.id, order.order_no, providerTxnId, order.total_paise, outcome === 'success' ? 'success' : 'failed', JSON.stringify({ simulated: true, outcome })],
    )

    if (outcome === 'failed') {
      await q(`update orders set payment_status = 'failed' where id = $1`, [order.id])
      return { orderNo: order.order_no, outcome: 'failed', paymentStatus: 'failed' }
    }

    const changed = await changeStatus(q, order.id, 'confirmed', {
      paymentStatus: 'paid',
      note: 'Simulated test payment (no money charged)',
    })
    statusMail = changed.statusMail
    return { orderNo: order.order_no, outcome: 'success', paymentStatus: 'paid' }
  })
  notifyOrderStatus(statusMail) // after commit; fire-and-forget
  return result
}
