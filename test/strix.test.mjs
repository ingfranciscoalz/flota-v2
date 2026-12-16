// Tests del cliente de Strix, con la API simulada.
//   npm test
//
// Usan node:test, que viene con Node: no agregan dependencias al proyecto.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  rangoDelDia, diasEntre, hoyAR, ayerAR,
  obtenerAccessToken, obtenerVehiculos, obtenerKmDelDia, crearSesion, normalizarClientAuth, odometroPlausible, StrixError,
} from '../api/_strix.js'

const fetchReal = globalThis.fetch
let llamadas = []

// Cola de respuestas: cada fetch consume la primera.
function simular(respuestas) {
  llamadas = []
  const cola = [...respuestas]
  globalThis.fetch = async (url, opciones = {}) => {
    llamadas.push({ url: String(url), ...opciones })
    const r = cola.shift()
    if (!r) throw new Error('fetch inesperado: ' + url)
    if (r.red) throw Object.assign(new Error('falla de red'), { name: 'TypeError' })
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? '')),
    }
  }
}

const TOKEN_OK = { status: 200, body: { access_token: 'AT1', token_type: 'bearer', refresh_token: 'RT2', expires_in: 900 } }
const cfg = guardarRefresh => ({ clientAuthorization: 'Basic XYZ', refreshToken: 'RT1', guardarRefresh })

beforeEach(() => { llamadas = [] })
afterEach(() => { globalThis.fetch = fetchReal })

test('odometroPlausible frena el salto que rompió el Siena', () => {
  // 15/12/2026: Strix informó 4.482.960 km para un auto que venía en 206.397.
  const r = odometroPlausible(206397, 4482960, '2026-12-07', '2026-12-15')
  assert.equal(r.ok, false)
  assert.match(r.motivo, /salto imposible/)
})

test('odometroPlausible deja pasar el movimiento normal', () => {
  assert.equal(odometroPlausible(206397, 206997, '2026-12-14', '2026-12-15').ok, true)   // 600 km en un día
  assert.equal(odometroPlausible(206397, 208032, '2026-12-07', '2026-12-15').ok, true)   // 1.635 km en ocho
  assert.equal(odometroPlausible(206397, 207897, '2026-12-14', '2026-12-15').ok, true)   // justo en el techo
  assert.equal(odometroPlausible(206397, 207898, '2026-12-14', '2026-12-15').ok, false)  // un metro más
})

test('odometroPlausible rechaza que vaya para atrás o valga cualquier cosa', () => {
  assert.equal(odometroPlausible(206397, 200000, '2026-12-14', '2026-12-15').ok, false)
  assert.equal(odometroPlausible(206397, 0, '2026-12-14', '2026-12-15').ok, false)
  assert.equal(odometroPlausible(206397, NaN, '2026-12-14', '2026-12-15').ok, false)
})

test('sin valor previo acepta: no hay con qué comparar', () => {
  assert.equal(odometroPlausible(0, 206397, '2026-12-14', '2026-12-15').ok, true)
  assert.equal(odometroPlausible(null, 206397, '2026-12-14', '2026-12-15').ok, true)
})

test('normalizarClientAuth completa el esquema que falta', () => {
  // Copiar sólo el valor del header en mitmweb es el error fácil de cometer,
  // y Strix contesta "Malformed header" sin decir por qué.
  assert.equal(normalizarClientAuth('eWNX...'), 'Basic eWNX...')
  assert.equal(normalizarClientAuth('Basic eWNX...'), 'Basic eWNX...')
  assert.equal(normalizarClientAuth('  Basic eWNX...  '), 'Basic eWNX...')
  assert.equal(normalizarClientAuth('basic eWNX...'), 'basic eWNX...')  // ya trae esquema
  assert.equal(normalizarClientAuth(''), '')
  assert.equal(normalizarClientAuth(null), '')
})

test('una credencial de cliente sin esquema igual funciona', async () => {
  simular([TOKEN_OK])
  await obtenerAccessToken({ clientAuthorization: 'XYZ', refreshToken: 'RT1', guardarRefresh: async () => {} })
  assert.equal(llamadas[0].headers.Authorization, 'Basic XYZ')
})

test('un "Malformed header" se explica como problema de la credencial, no del token', async () => {
  simular([{ status: 400, body: { code: 'invalid_argument', description: 'Malformed header. Please consult the relevant specification.' } }])
  await assert.rejects(
    () => obtenerAccessToken(cfg(async () => {})),
    e => e instanceof StrixError && /STRIX_CLIENT_AUTHORIZATION/.test(e.message),
  )
})

test('un "invalid_grant" se explica como token muerto', async () => {
  simular([{ status: 400, body: { code: 'invalid_grant', description: 'refresh token is invalid' } }])
  await assert.rejects(
    () => obtenerAccessToken(cfg(async () => {})),
    e => e instanceof StrixError && /mitmproxy/.test(e.message),
  )
})

test('rangoDelDia da los milisegundos del día completo en hora argentina', () => {
  // Valor verificado contra la app real: 2026-12-01 arranca en 1796094000000
  const { desde, hasta } = rangoDelDia('2026-12-01')
  assert.equal(desde, 1796094000000)
  assert.equal(hasta - desde, 86_400_000 - 1)
})

test('diasEntre incluye los dos extremos', () => {
  assert.deepEqual(diasEntre('2026-11-28', '2026-12-01'), ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01'])
  assert.deepEqual(diasEntre('2026-12-01', '2026-12-01'), ['2026-12-01'])
})

test('hoyAR y ayerAR usan UTC−3, no la zona del servidor', () => {
  // 2026-12-02 a las 02:00 UTC todavía es 1 de diciembre en Argentina
  const t = Date.parse('2026-12-02T02:00:00Z')
  assert.equal(hoyAR(t), '2026-12-01')
  assert.equal(ayerAR(t), '2026-11-30')
})

test('obtenerAccessToken manda el header del cliente y el grant correcto', async () => {
  simular([TOKEN_OK])
  const auth = await obtenerAccessToken(cfg(async () => {}))
  assert.equal(auth, 'Bearer AT1')
  const l = llamadas[0]
  assert.match(l.url, /\/oauth\/token$/)
  assert.equal(l.method, 'POST')
  assert.equal(l.headers.Authorization, 'Basic XYZ')
  assert.equal(l.headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(l.body, 'grant_type=refresh_token&refresh_token=RT1')
})

test('el refresh token rotado se guarda antes de devolver nada', async () => {
  simular([TOKEN_OK])
  const guardados = []
  await obtenerAccessToken(cfg(async n => guardados.push(n)))
  assert.deepEqual(guardados, ['RT2'])
})

test('si Strix devuelve el mismo refresh token no se reescribe', async () => {
  simular([{ status: 200, body: { access_token: 'AT1', token_type: 'bearer', refresh_token: 'RT1' } }])
  const guardados = []
  await obtenerAccessToken(cfg(async n => guardados.push(n)))
  assert.deepEqual(guardados, [])
})

test('un 401 se marca como "hay que reautenticar"', async () => {
  simular([{ status: 401, body: { code: 'invalid_token' } }])
  await assert.rejects(
    () => obtenerAccessToken(cfg(async () => {})),
    e => e instanceof StrixError && e.reautenticar === true && e.status === 401,
  )
})

test('sin client_authorization falla antes de salir a la red', async () => {
  simular([])
  await assert.rejects(
    () => obtenerAccessToken({ clientAuthorization: '', refreshToken: 'RT1', guardarRefresh: async () => {} }),
    e => e instanceof StrixError && e.reautenticar === true,
  )
  assert.equal(llamadas.length, 0)
})

test('TODAS las llamadas mandan Accept-Language: sin él la API responde 406', async () => {
  simular([TOKEN_OK, { status: 200, body: [] }])
  await obtenerAccessToken(cfg(async () => {}))
  await obtenerVehiculos('Bearer AT1')
  for (const l of llamadas) assert.ok(l.headers['Accept-Language'], 'falta Accept-Language en ' + l.url)
})

test('obtenerVehiculos deja solo vehículos y normaliza la patente', async () => {
  simular([{ status: 200, body: [
    { id: 'mrn:thing:vehicle:1', type: 'mrn:things:vehicle', info: { domain: ' aa200he ' }, state: { mileage: 203900 } },
    { id: 'mrn:thing:tracker:9', type: 'mrn:things:tracker', info: { domain: 'XXX' } },
    { id: 'mrn:thing:vehicle:2', type: 'mrn:things:vehicle', info: { domain: 'AD559RJ' }, state: {} },
  ] }])
  const v = await obtenerVehiculos('Bearer AT1')
  assert.equal(v.length, 2)
  assert.equal(v[0].patente, 'AA200HE')
  assert.equal(v[0].odometro, 203900)
  assert.equal(v[1].odometro, null)
})

test('obtenerKmDelDia redondea a 0,1 y pide el rango del día', async () => {
  simular([{ status: 200, body: { accumulated_mileage: 307.43999999 } }])
  const km = await obtenerKmDelDia('Bearer AT1', 'mrn:thing:vehicle:1', '2026-12-01')
  assert.equal(km, 307.4)
  assert.match(llamadas[0].url, /_from=1796094000000&_to=1796180399999/)
})

test('un accumulated_mileage no numérico es un error, no un cero', async () => {
  simular([{ status: 200, body: { accumulated_mileage: null } }])
  await assert.rejects(() => obtenerKmDelDia('Bearer AT1', 'x', '2026-12-01'), e => e instanceof StrixError)
})

test('reintenta ante 5xx y termina bien', async () => {
  simular([{ status: 503, body: 'upstream' }, { status: 200, body: { accumulated_mileage: 10 } }])
  assert.equal(await obtenerKmDelDia('Bearer AT1', 'x', '2026-12-01'), 10)
  assert.equal(llamadas.length, 2)
})

test('un 4xx no se reintenta: no va a mejorar solo', async () => {
  simular([{ status: 400, body: 'mal' }])
  await assert.rejects(() => obtenerKmDelDia('Bearer AT1', 'x', '2026-12-01'))
  assert.equal(llamadas.length, 1)
})

test('crearSesion: ante un 401 a mitad de camino renueva y reintenta una vez', async () => {
  simular([
    TOKEN_OK,                                                   // token inicial
    { status: 401, body: { code: 'invalid_token' } },           // el access token venció
    { status: 200, body: { access_token: 'AT2', token_type: 'bearer', refresh_token: 'RT3' } },
    { status: 200, body: { accumulated_mileage: 42.0 } },       // el reintento funciona
  ])
  const guardados = []
  const s = crearSesion(cfg(async n => guardados.push(n)))
  assert.equal(await s.kmDelDia('x', '2026-12-01'), 42)
  // Rotó dos veces y guardó las dos
  assert.deepEqual(guardados, ['RT2', 'RT3'])
  // El reintento usó el token nuevo
  assert.equal(llamadas.at(-1).headers.Authorization, 'Bearer AT2')
})

test('crearSesion pide el token una sola vez para varias llamadas', async () => {
  simular([TOKEN_OK, { status: 200, body: [] }, { status: 200, body: { accumulated_mileage: 1 } }])
  const s = crearSesion(cfg(async () => {}))
  await s.vehiculos()
  await s.kmDelDia('x', '2026-12-01')
  assert.equal(llamadas.filter(l => l.url.endsWith('/oauth/token')).length, 1)
})

test('si la renovación tampoco sirve, el error sube y no hay bucle', async () => {
  simular([
    TOKEN_OK,
    { status: 401, body: {} },
    { status: 401, body: {} },   // el refresh token también murió
  ])
  const s = crearSesion(cfg(async () => {}))
  await assert.rejects(() => s.kmDelDia('x', '2026-12-01'), e => e instanceof StrixError && e.reautenticar)
})
