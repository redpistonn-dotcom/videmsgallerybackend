// /api/admin/*  Bearer JWT. Roles: owner > admin > staff.
//   staff : read everything, update order status/delivery, adjust inventory
//   admin / owner : everything else (catalogue, coupons, delivery, settings, import)
import { Router } from 'express'
import { ADMINS, authenticate, requireRole } from '../../middleware/auth.js'
import { limiters } from '../../middleware/rateLimit.js'
import { analyticsRouter, dashboardRouter } from './analytics.js'
import { authRouter } from './auth.js'
import { categoriesRouter, combosRouter } from './catalog.js'
import { couponsRouter, deliveryRouter, settingsRouter } from './commerce.js'
import { cartsAdminRouter } from './carts.js'
import { customersAdminRouter } from './customers.js'
import { importRouter } from './import.js'
import { inventoryRouter } from './inventory.js'
import { ordersAdminRouter } from './orders.js'
import { productsRouter } from './products.js'
import { invoicesAdminRouter } from './invoices.js'
import { newsletterAdminRouter } from './newsletter.js'
import { reviewsAdminRouter } from './reviews.js'
import { integrationsAdminRouter } from './integrations.js'
import { mediaRouter } from './media.js'

export const adminRouter = Router()

adminRouter.use('/auth', authRouter)

adminRouter.use(limiters.admin, authenticate)

const adminWrites = (req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? next() : requireRole(...ADMINS)(req, res, next))

adminRouter.use('/dashboard', dashboardRouter)
adminRouter.use('/analytics', analyticsRouter)
adminRouter.use('/orders', ordersAdminRouter)
adminRouter.use('/customers', adminWrites, customersAdminRouter)
adminRouter.use('/abandoned-carts', adminWrites, cartsAdminRouter)
adminRouter.use('/inventory', inventoryRouter)
adminRouter.use('/products', adminWrites, productsRouter)
adminRouter.use('/categories', adminWrites, categoriesRouter)
adminRouter.use('/combos', adminWrites, combosRouter)
adminRouter.use('/media', adminWrites, mediaRouter)
adminRouter.use('/coupons', adminWrites, couponsRouter)
adminRouter.use('/delivery', adminWrites, deliveryRouter)
adminRouter.use('/settings', adminWrites, settingsRouter)
adminRouter.use('/import', requireRole(...ADMINS), importRouter)
// phase 3 BE-A: GST invoice (read, every role), review moderation, newsletter (read every role; writes owner/admin)
adminRouter.use('/orders', invoicesAdminRouter)
adminRouter.use('/reviews', adminWrites, reviewsAdminRouter)
adminRouter.use('/newsletter', adminWrites, newsletterAdminRouter)
// phase 3 BE-B: which integrations are configured (booleans only, every role)
adminRouter.use('/integrations', integrationsAdminRouter)
