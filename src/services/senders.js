// Outbound channels used by the customer accounts, behind an interface so providers can be swapped and tests can inject fakes.
//   otp.send({ phone, code, ttlMinutes })            WhatsApp via Twilio when TWILIO_* is set (Content Template when TWILIO_OTP_CONTENT_SID is set), otherwise NOT_CONFIGURED (501)
//   passwordReset.send({ email, link, ... })         e-mail: services/mailer.js registers itself at boot when SMTP_* is set, otherwise NOT_CONFIGURED
//   emailOtp.send({ email, code, ttlMinutes })       e-mail: the 6-digit code that finishes a sign-up (same registration as passwordReset)
// Codes and tokens pass through here and nowhere else: they are never logged, stored in clear or returned by the API.
import { config } from '../config.js'
import { AppError, notConfigured } from '../lib/errors.js'
import * as whatsapp from './whatsapp.js'

export const defaultSenders = {
  otp: {
    configured: () => whatsapp.isConfigured(),
    async send({ phone, code, ttlMinutes }) {
      if (!whatsapp.isConfigured()) throw notConfigured('WhatsApp (Twilio)')
      const ok = await whatsapp.sendOtp(phone, code, ttlMinutes)
      if (!ok) throw new AppError(502, 'DELIVERY_FAILED', 'We could not send the code, please try again shortly')
    },
  },
  passwordReset: {
    configured: () => false,
    async send() { throw notConfigured('E-mail delivery') },
  },
  // sign-up verification: send({ email, code, ttlMinutes }) and notice({ email }) ("you already have an account"), both by e-mail
  emailOtp: {
    configured: () => false,
    async send() { throw notConfigured('E-mail delivery') },
    async notice() { throw notConfigured('E-mail delivery') },
  },
}

let current = { ...defaultSenders }

export const getSenders = () => current
/** Replace one or both senders (tests inject fakes; services/mailer.js registers the e-mail sender at boot). */
export const setSenders = (s) => { current = { ...current, ...s } }
export const resetSenders = () => { current = { ...defaultSenders } }

export const resetLink = (token) => `${config.storefrontUrl}/reset-password?token=${encodeURIComponent(token)}`
