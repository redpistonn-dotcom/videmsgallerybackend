import 'dotenv/config'
import pg from 'pg'

export function connect() {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env and paste your Supabase connection string.')
    process.exit(1)
  }
  // Supabase requires TLS. Set DATABASE_SSL=disable only for a local Postgres.
  const ssl = process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false }
  return new pg.Client({ connectionString: url, ssl })
}
