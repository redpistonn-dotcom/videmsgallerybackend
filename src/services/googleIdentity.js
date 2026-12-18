import { OAuth2Client } from 'google-auth-library'
import { config } from '../config.js'
import { AppError, notConfigured, unauthorized } from '../lib/errors.js'
import { normEmail } from './accounts.js'

const client = new OAuth2Client()
let verifyToken = (credential, clientId) => client.verifyIdToken({ idToken: credential, audience: clientId }).then((ticket) => ticket.getPayload())

export async function verifyGoogleCredential(credential) {
  const clientId = config.customer.googleClientId
  if (!clientId) throw notConfigured('Google sign-in')

  let payload
  try {
    payload = await verifyToken(credential, clientId)
  } catch (error) {
    if (error?.response || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(error?.code)) {
      throw new AppError(503, 'GOOGLE_VERIFICATION_UNAVAILABLE', 'Google sign-in is temporarily unavailable')
    }
    throw unauthorized('Google credential is invalid or expired', 'INVALID_GOOGLE_CREDENTIAL')
  }

  if (!payload?.sub || !payload.email || payload.email_verified !== true) {
    throw unauthorized('Google credential must include a verified e-mail address', 'INVALID_GOOGLE_CREDENTIAL')
  }

  return {
    sub: String(payload.sub),
    email: normEmail(payload.email),
    name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 100) : '',
  }
}

export function setGoogleTokenVerifierForTests(verifier) {
  verifyToken = verifier || ((credential, clientId) => client.verifyIdToken({ idToken: credential, audience: clientId }).then((ticket) => ticket.getPayload()))
}
