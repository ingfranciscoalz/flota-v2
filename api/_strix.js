// api/_strix.js — cliente de la API de Strix (rastreadores GPS).
//
// No es una API pública ni documentada: se relevó interceptando la app del
// iPhone. Puede cambiar sin aviso, así que acá todo falla de forma ruidosa y
// explícita en vez de devolver datos dudosos en silencio.
//
// Vercel ignora los archivos de api/ que empiezan con "_", así que este módulo
// no queda publicado como endpoint.

const API = 'https://api.strix.com.ar'
const TIMEOUT_MS = 30_000
// Argentina es UTC−3 todo el año (no hay horario de verano), así que la
// medianoche local son las 03:00 UTC.
const OFFSET_AR_MS = 3 * 60 * 60 * 1000
const DIA_MS = 86_400_000

export class StrixError extends Error {
  constructor(mensaje, { status = null, reautenticar = false } = {}) {
    super(mensaje)
    this.name = 'StrixError'
    this.status = status
    // true = el problema es la sesión y hace falta un refresh token nuevo
    this.reautenticar = reautenticar
  }
}

const dormir = ms => new Promise(r => setTimeout(r, ms))

// Un pedido con timeout y reintento ante 5xx o caída de red. Los 4xx no se
// reintentan: no van a mejorar solos.
async function pedir(path, { method = 'GET', headers = {}, body = null, intentos = 3 } = {}) {
  let ultimo
  for (let i = 1; i <= intentos; i++) {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      const r = await fetch(API + path, {
        method,
        // Accept-Language NO es opcional: sin él la API responde 406 en todos
        // los endpoints autenticados, incluso con el token correcto.
        headers: { Accept: 'application/json', 'Accept-Language': 'es-AR,es;q=0.9', ...headers },
        body,
        signal: ctrl.signal,
      })
      clearTimeout(t)
      if (r.ok) return r.json()

      // El cuerpo de error puede traer datos de la cuenta: se recorta y nunca
      // se loguea junto al token.
      const detalle = (await r.text().catch(() => '')).slice(0, 200)
      if (r.status === 401 || r.status === 403) {
        throw new StrixError(`Strix rechazó la sesión (${r.status})`, { status: r.status, reautenticar: true })
      }
      if (r.status >= 500 && i < intentos) { ultimo = new StrixError(`Strix ${r.status}`, { status: r.status }); await dormir(1000 * i); continue }
      throw new StrixError(`Strix ${r.status} en ${path.split('?')[0]}: ${detalle}`, { status: r.status })
    } catch (e) {
      clearTimeout(t)
      if (e instanceof StrixError) { if (e.reautenticar || e.status < 500) throw e; ultimo = e }
      else if (i < intentos) { ultimo = e; await dormir(1000 * i); continue }
      else ultimo = e
    }
  }
  throw ultimo instanceof StrixError ? ultimo : new StrixError(`No se pudo contactar a Strix: ${ultimo?.message || 'error desconocido'}`)
}

// Canjea el refresh token por un access token.
//
// Strix ROTA el refresh token: la respuesta trae uno nuevo y el anterior
// muere. `guardarRefresh` se llama ANTES de devolver nada, para que una caída
// posterior no nos deje sin sesión — perder el token nuevo obliga a volver a
// capturarlo a mano con mitmproxy.
// En mitmweb el header se lee como "authorization: Basic eWNX…", así que es
// fácil copiar sólo el valor. Sin el esquema, Strix contesta "Malformed
// header", que no dice una palabra sobre la causa. Lo completamos.
export function normalizarClientAuth(valor) {
  const v = String(valor ?? '').trim()
  if (!v) return ''
  return /^(basic|bearer)\s+\S/i.test(v) ? v : 'Basic ' + v
}

export async function obtenerAccessToken({ clientAuthorization, refreshToken, guardarRefresh }) {
  const auth = normalizarClientAuth(clientAuthorization)
  if (!auth) throw new StrixError('Falta STRIX_CLIENT_AUTHORIZATION', { reautenticar: true })
  if (!refreshToken) throw new StrixError('No hay refresh token guardado', { reautenticar: true })

  let tok
  try {
    tok = await pedir('/oauth/token', {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
      intentos: 2,
    })
  } catch (e) {
    // Distinguir "la credencial del cliente está mal" de "el token murió":
    // se arreglan de forma muy distinta y el mensaje de Strix no los separa.
    if (e instanceof StrixError && /malformed header/i.test(e.message)) {
      throw new StrixError('STRIX_CLIENT_AUTHORIZATION está mal: tiene que ser el header completo, "Basic " incluido', { status: e.status, reautenticar: true })
    }
    if (e instanceof StrixError && /invalid_grant/i.test(e.message)) {
      throw new StrixError('El refresh token ya no sirve: hay que capturar uno nuevo con mitmproxy', { status: e.status, reautenticar: true })
    }
    throw e
  }

  if (!tok?.access_token) throw new StrixError('Strix no devolvió access_token', { reautenticar: true })
  if (tok.refresh_token && tok.refresh_token !== refreshToken) await guardarRefresh(tok.refresh_token)

  const tipo = (tok.token_type || 'Bearer').replace(/^./, c => c.toUpperCase())
  return `${tipo} ${tok.access_token}`
}

// Vehículos de la cuenta, con patente y odómetro.
export async function obtenerVehiculos(auth) {
  const things = await pedir('/things', { headers: { Authorization: auth } })
  if (!Array.isArray(things)) throw new StrixError('/things no devolvió una lista')
  return things
    .filter(t => String(t?.type || '').includes('vehicle'))
    .map(t => ({
      id: t.id,
      patente: (t.info?.domain || '').trim().toUpperCase(),
      etiqueta: t.info?.label || null,
      odometro: typeof t.state?.mileage === 'number' ? t.state.mileage : null,
    }))
    .filter(v => v.id)
}

// Un rastreador puede informar cualquier cosa: el 15/12/2026 el Siena saltó de
// 206.397 a 4.482.960 km de un día para el otro, y Strix lo servía así. De ese
// número dependen las alertas de mantenimiento, así que un valor imposible no
// se guarda: mejor un odómetro viejo que uno absurdo.
//
// El techo es deliberadamente holgado — estos autos hacen hasta ~600 km/día —
// porque la idea es descartar disparates, no discutir un día movido.
export const MAX_KM_POR_DIA = 1500

export function odometroPlausible(anterior, nuevo, desdeISO, hastaISO) {
  if (!Number.isFinite(nuevo) || nuevo <= 0) return { ok: false, motivo: 'no es un número válido' }
  // Sin valor previo no hay con qué comparar: se acepta y la próxima corrida ya tiene referencia.
  if (!anterior) return { ok: true }
  if (nuevo < anterior) return { ok: false, motivo: `iría para atrás: ${anterior} → ${nuevo}` }
  const dias = Math.max(1, Math.round((Date.parse(hastaISO + 'T00:00:00Z') - Date.parse(desdeISO + 'T00:00:00Z')) / 86_400_000))
  if (nuevo - anterior > dias * MAX_KM_POR_DIA) {
    return { ok: false, motivo: `salto imposible: ${Math.round(nuevo - anterior).toLocaleString('es-AR')} km en ${dias} día${dias === 1 ? '' : 's'}` }
  }
  return { ok: true }
}

// Rango en milisegundos epoch de un día completo en hora argentina.
export function rangoDelDia(fechaISO) {
  const [y, m, d] = fechaISO.split('-').map(Number)
  const desde = Date.UTC(y, m - 1, d) + OFFSET_AR_MS
  return { desde, hasta: desde + DIA_MS - 1 }
}

// Km recorridos por un vehículo en un día. La API devuelve float con ruido de
// punto flotante, por eso se redondea a 0,1.
export async function obtenerKmDelDia(auth, thingId, fechaISO) {
  const { desde, hasta } = rangoDelDia(fechaISO)
  const r = await pedir(`/things/${encodeURIComponent(thingId)}/accumulated_mileage/?_from=${desde}&_to=${hasta}`, {
    headers: { Authorization: auth },
  })
  // Ojo: Number(null) es 0 y Number.isFinite(0) es true. Sin este chequeo, un
  // campo ausente se guardaría como "0 km", o sea "el auto no se movió".
  const bruto = r?.accumulated_mileage
  const km = Number(bruto)
  if (bruto == null || bruto === '' || !Number.isFinite(km)) {
    throw new StrixError(`accumulated_mileage inesperado para ${fechaISO}: ${JSON.stringify(bruto)}`)
  }
  return Math.round(km * 10) / 10
}

// Sesión con reintento. El access token dura 15 minutos y un backfill largo
// puede pasarse: ante un 401 a mitad de camino renueva una vez y reintenta.
// Además recuerda el refresh token rotado, que cambia en cada renovación.
export function crearSesion({ clientAuthorization, refreshToken, guardarRefresh }) {
  let auth = null
  let actual = refreshToken

  const token = async () => {
    if (!auth) {
      auth = await obtenerAccessToken({
        clientAuthorization,
        refreshToken: actual,
        guardarRefresh: async nuevo => { actual = nuevo; await guardarRefresh(nuevo) },
      })
    }
    return auth
  }

  // Un solo reintento: si la renovación tampoco sirve, el error sube.
  const conReintento = async fn => {
    try {
      return await fn(await token())
    } catch (e) {
      if (!(e instanceof StrixError) || !e.reautenticar) throw e
      auth = null
      return fn(await token())
    }
  }

  return {
    vehiculos: () => conReintento(a => obtenerVehiculos(a)),
    kmDelDia: (thingId, fecha) => conReintento(a => obtenerKmDelDia(a, thingId, fecha)),
  }
}

// Fecha de hoy y de ayer en hora argentina, como YYYY-MM-DD.
export function hoyAR(ahora = Date.now()) {
  return new Date(ahora - OFFSET_AR_MS).toISOString().slice(0, 10)
}
export function ayerAR(ahora = Date.now()) {
  return hoyAR(ahora - DIA_MS)
}

// Días consecutivos entre dos fechas ISO, ambos incluidos.
export function diasEntre(desdeISO, hastaISO) {
  const out = []
  for (let t = Date.parse(desdeISO + 'T00:00:00Z'); t <= Date.parse(hastaISO + 'T00:00:00Z'); t += DIA_MS) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}
