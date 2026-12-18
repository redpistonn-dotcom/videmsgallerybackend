// Tight limits for customer-ratelimit.test.js (imported before helpers.js, which only fills in values that are still unset).
process.env.CUSTOMER_AUTH_RATE_MAX = '4'
process.env.OTP_RATE_MAX = '6'
process.env.OTP_RESEND_SECONDS = '60'
process.env.OTP_MAX_PER_HOUR = '3'
