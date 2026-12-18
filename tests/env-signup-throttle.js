// Loaded before helpers.js: production-like sign-up throttle (60 s between codes, 3 per hour per address).
process.env.OTP_RESEND_SECONDS = '60'
process.env.OTP_MAX_PER_HOUR = '3'
