// Fake Twilio settings. whatsapp.test.js replaces globalThis.fetch, so no network call is ever made.
process.env.TEST_ALLOW_INTEGRATIONS = '1'
process.env.TWILIO_ACCOUNT_SID = 'ACtestfake'
process.env.TWILIO_AUTH_TOKEN = 'test-twilio-token-not-real'
process.env.TWILIO_WHATSAPP_FROM = 'whatsapp:+14155238886'
process.env.TWILIO_WEBHOOK_URL = 'https://api.example.test/api/webhooks/twilio/status'
