import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import handler, { deps } from '../api/whatsapp.js'
import { fakeSupabase } from './fake-supabase.mjs'
import { hoyAR, sumarDias } from '../src/deuda.js'

const hoy = hoyAR()
const desde = sumarDias(hoy, -3)

function armar({ leido, cfgExtra = [] }) {
  const sb = fakeSupabase({
    whatsapp_numeros: [{ phone_number_id: 'PN1', user_id: 'U1' }],
    choferes: [{ id: 'C1', user_id: 'U1', nombre: 'Juan', auto_id: 'A1', telefono: '351 1234567', deuda_desde: desde, activo: true, portal_token: 'tok_tok_tok_tok_tok_tok' }],
    autos: [{ id: 'A1', nombre: 'Corsa', patente: 'AB123CD', turno_base: 30000 }],
    // sin francos: el franco semanal se pone en un día imposible
    config: [{ user_id: 'U1', clave: 'franco_weekday', valor: '9' }, ...cfgExtra],
    turnos: [{ chofer_id: 'C1', user_id: 'U1', fecha: desde, monto: 10000, comprobante_url: null }],
    francos: [], pagos: [], push_subscriptions: [],
  })
  const respuestas = []
  deps.createClient = () => sb
  deps.bajarArchivo = async () => ({ buffer: Buffer.from('img'), mime: 'image/jpeg', sha256: 'sha-' + Math.random() })
  deps.responder = async (_pn, _to, texto) => { respuestas.push(texto) }
  deps.leerComprobante = async () => leido
  return { sb, respuestas }
}

async function mandar(mensaje) {
  process.env.WHATSAPP_APP_SECRET = 's'
  const cuerpo = Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: 'PN1' }, messages: [mensaje] } }] }] }))
  const req = Readable.from([cuerpo])
  req.method = 'POST'
  req.headers = { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 's').update(cuerpo).digest('hex') }
  const res = { status: c => ({ json: () => c, send: () => c, end: () => c }) }
  return handler(req, res)
}

const foto = id => ({ id, from: '5493511234567', type: 'image', image: { id: 'M' + id, mime_type: 'image/jpeg' } })

test('pago parcial completa el día viejo y sigue', async () => {
  const { sb, respuestas } = armar({ leido: { es_comprobante: true, legible: true, monto: 45000, fecha: hoy, nro_operacion: '111', destinatario_nombre: 'Francisco', medio: 'Lemon' } })
  await mandar(foto('w1'))
  const t = Object.fromEntries(sb.db.turnos.map(x => [x.fecha, x.monto]))
  assert.equal(t[desde], 30000)
  assert.equal(t[sumarDias(desde, 1)], 25000)
  assert.equal(sb.db.pagos[0].estado, 'aplicado')
  assert.match(respuestas[0], /cargué \$45\.000/)
  assert.match(respuestas[0], /parcial/)
  assert.match(respuestas[0], /portal\.html\?t=tok_/)
  // mismo mensaje otra vez (reintento de Meta): no se carga dos veces
  await mandar(foto('w1'))
  assert.equal(sb.db.pagos.length, 1)
})

test('número de operación repetido va a revisar', async () => {
  const leido = { es_comprobante: true, legible: true, monto: 30000, fecha: hoy, nro_operacion: '222' }
  const { sb, respuestas } = armar({ leido })
  await mandar(foto('a'))
  await mandar(foto('b'))
  assert.equal(sb.db.pagos[1].estado, 'revision')
  assert.match(sb.db.pagos[1].motivo_revision, /222/)
  assert.match(respuestas[1], /revisa el dueño/)
})

test('plata a otra cuenta va a revisar', async () => {
  const { sb } = armar({
    leido: { es_comprobante: true, legible: true, monto: 30000, fecha: hoy, nro_operacion: '9', destinatario_nombre: 'Otro Señor' },
    cfgExtra: [{ user_id: 'U1', clave: 'cuentas_cobro', valor: 'Francisco, fran.lemon' }],
  })
  await mandar(foto('c'))
  assert.equal(sb.db.pagos[0].estado, 'revision')
  assert.match(sb.db.pagos[0].motivo_revision, /tu cuenta/)
})

test('número desconocido y pedido de deuda por texto', async () => {
  const { sb, respuestas } = armar({ leido: {} })
  await mandar({ id: 'x', from: '5491100000000', type: 'image', image: { id: 'M', mime_type: 'image/jpeg' } })
  assert.equal(sb.db.pagos[0].estado, 'revision')
  assert.match(sb.db.pagos[0].archivo_path, /^u_U1\//)
  await mandar({ id: 'y', from: '5493511234567', type: 'text', text: { body: 'cuánto debo?' } })
  assert.match(respuestas.at(-1), /Debés \$/)
})
