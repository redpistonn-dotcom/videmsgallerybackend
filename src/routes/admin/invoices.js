// Admin: GST invoice of an order (by id or order number). Read for every role. 409 INVOICE_NOT_AVAILABLE until confirmed.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../../db/index.js'
import { uuid, validate } from '../../lib/validate.js'
import { invoiceById, invoiceByOrderNo } from '../../services/invoices.js'
import { ORDER_NO_RE } from '../../services/orders.js'

export const invoicesAdminRouter = Router()

const idParam = z.object({ id: z.string().trim().max(40).refine((v) => ORDER_NO_RE.test(v.toUpperCase()) || uuid.safeParse(v).success, 'Expected an order id or order number') })

invoicesAdminRouter.get('/:id/invoice', validate({ params: idParam }), async (req, res) => {
  const v = req.params.id
  res.json(ORDER_NO_RE.test(v.toUpperCase()) ? await invoiceByOrderNo(query, v) : await invoiceById(query, v))
})
