import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { normalizarTelefono, mismoTelefono, firmaValida } from '../api/_whatsapp.js'
import handler from '../api/whatsapp.js'

test('teléfonos argentinos', () => {
  assert.equal(normalizarTelefono('5493511234567'), '3511234567')
  assert.equal(normalizarTelefono('+54 9 351 123-4567'), '3511234567')
  assert.equal(normalizarTelefono('0351 1234567'), '3511234567')
  assert.ok(mismoTelefono('5493511234567', '351 15 1234567'))
  assert.ok(!mismoTelefono('5493511234567', '3517654321'))
})

test('firma de Meta', () => {
  const cuerpo = Buffer.from('{"a":1}')
  const firma = 'sha256=' + crypto.createHmac('sha256', 'secreto').update(cuerpo).digest('hex')
  assert.ok(firmaValida(cuerpo, firma, 'secreto'))
  assert.ok(!firmaValida(cuerpo, firma, 'otro'))
  assert.ok(!firmaValida(cuerpo, undefined, 'secreto'))
})

function resFalsa() {
  const r = { code: 0, body: null }
  r.status = c => { r.code = c; return r }
  r.send = b => { r.body = b; return r }
  r.json = b => { r.body = b; return r }
  r.end = () => r
  return r
}

test('verificación del webhook y aviso sin firma', async () => {
  process.env.WHATSAPP_VERIFY_TOKEN = 'palabra'
  const ok = resFalsa()
  await handler({ method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'palabra', 'hub.challenge': '123' } }, ok)
  assert.equal(ok.code, 200); assert.equal(ok.body, '123')
  const mal = resFalsa()
  await handler({ method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '1' } }, mal)
  assert.equal(mal.code, 403)

  process.env.WHATSAPP_APP_SECRET = 'secreto'
  const req = Readable.from([Buffer.from('{}')])
  req.method = 'POST'; req.headers = { 'x-hub-signature-256': 'sha256=00' }
  const r = resFalsa()
  await handler(req, r)
  assert.equal(r.code, 401)
})
