// Cloudinary image storage: signed upload, folder scoping on delete, and that nothing real is ever contacted.
import './helpers.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

process.env.CLOUDINARY_CLOUD_NAME = 'demo-cloud'
process.env.CLOUDINARY_API_KEY = '123456'
process.env.CLOUDINARY_API_SECRET = 'shhh-test-secret'
process.env.CLOUDINARY_FOLDER = 'videms-gallery/products'
const storage = await import('../src/services/storage.js')

const realFetch = globalThis.fetch
const calls = []
const setFetch = (impl) => { globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return impl(url, init) } }
test.afterEach(() => { globalThis.fetch = realFetch; calls.length = 0 })

const NAME = '0b6f3a52-8f0a-4a7a-9d3e-2f4a1c9d7e10-480.webp'
const ID = '0b6f3a52-8f0a-4a7a-9d3e-2f4a1c9d7e10-480'
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex')

test('driver is cloudinary when all three settings exist', () => {
  assert.equal(storage.storageDriver(), 'cloudinary')
})

test('putObject sends a signed upload into the shop folder and returns the delivery URL', async () => {
  const url = `https://res.cloudinary.com/demo-cloud/image/upload/v17/videms-gallery/products/${ID}.webp`
  setFetch(() => new Response(JSON.stringify({ secure_url: url }), { status: 200 }))
  const out = await storage.putObject(Buffer.from('x'.repeat(40)), NAME, 'image/webp')
  assert.equal(out.url, url)
  assert.equal(out.key, `videms-gallery/products/${ID}`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.cloudinary.com/v1_1/demo-cloud/image/upload')
  const f = calls[0].init.body
  assert.equal(f.get('api_key'), '123456')
  assert.equal(f.get('public_id'), `videms-gallery/products/${ID}`)
  const expected = sha1(`public_id=videms-gallery/products/${ID}&timestamp=${f.get('timestamp')}shhh-test-secret`)
  assert.equal(f.get('signature'), expected)
  assert.ok(!JSON.stringify([...f.keys()]).includes('secret'), 'the secret is never sent')
})

test('a rejected upload becomes a 502 without leaking provider text', async () => {
  setFetch(() => new Response('{"error":{"message":"Invalid Signature secret-detail"}}', { status: 401 }))
  await assert.rejects(() => storage.putObject(Buffer.from('x'.repeat(40)), NAME, 'image/webp'), (e) => e.status === 502 && !/secret-detail/.test(e.message))
})

test('removeImages destroys only assets in this shop folder on this cloud', async () => {
  setFetch(() => new Response('{"result":"ok"}', { status: 200 }))
  await storage.removeImages([
    `https://res.cloudinary.com/demo-cloud/image/upload/v17/videms-gallery/products/${ID}.webp`, // ours
    `https://res.cloudinary.com/demo-cloud/image/upload/v1/redpiston/${ID}.webp`, // other project on the same account
    `https://res.cloudinary.com/other-cloud/image/upload/v1/videms-gallery/products/${ID}.webp`, // other account
    'https://example.com/pic.jpg', // added by URL
  ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.cloudinary.com/v1_1/demo-cloud/image/destroy')
  const body = calls[0].init.body
  assert.equal(body.get('public_id'), `videms-gallery/products/${ID}`)
  assert.equal(body.get('invalidate'), 'true')
  assert.equal(body.get('signature'), sha1(`invalidate=true&public_id=videms-gallery/products/${ID}&timestamp=${body.get('timestamp')}shhh-test-secret`))
})

test('a failing delete never throws', async () => {
  setFetch(() => { throw new Error('network down') })
  await storage.removeImages([`https://res.cloudinary.com/demo-cloud/image/upload/videms-gallery/products/${ID}.webp`])
})

test('names that are not server-generated are refused before any request', async () => {
  setFetch(() => new Response('{}', { status: 200 }))
  await assert.rejects(() => storage.putObject(Buffer.from('x'), '../evil.webp', 'image/webp'))
  assert.equal(calls.length, 0)
})
