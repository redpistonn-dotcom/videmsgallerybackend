// GET /api/admin/integrations/status (every admin role): which external services are ready. Booleans and public values
// only (mode, sender address, storage driver, public URL); never keys, tokens, passwords or account ids.
import { Router } from 'express'
import { config } from '../../config.js'
import * as juspay from '../../services/juspay.js'
import * as mailer from '../../services/mailer.js'
import { storageDriver } from '../../services/storage.js'
import * as whatsapp from '../../services/whatsapp.js'

export const integrationsAdminRouter = Router()

integrationsAdminRouter.get('/status', (_req, res) => {
  const payments = juspay.isConfigured()
  const email = mailer.isConfigured()
  res.json({
    payments: { provider: 'juspay', configured: payments, mode: payments ? config.juspay.mode : null },
    whatsapp: { configured: whatsapp.isConfigured(), otpTemplate: !!config.twilio.otpContentSid, orderTemplate: !!config.twilio.orderContentSid },
    email: { configured: email, from: email ? config.mail.from : null },
    storage: { driver: storageDriver() },
    publicBaseUrl: config.publicBaseUrl || null,
  })
})
