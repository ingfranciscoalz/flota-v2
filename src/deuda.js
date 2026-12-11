// ── CUENTA DEL CHOFER ─────────────────────────────────────────────────────────
// Lógica pura (sin Supabase) que comparten el webhook de WhatsApp, la web del
// chofer y la app. Fechas siempre como 'YYYY-MM-DD' y horario de Argentina.
//
// Regla de cobro: cada día de trabajo vale la tarifa del auto. Un pago se
// aplica primero al día más viejo que esté incompleto (desde `deuda_desde`),
// y lo que sobra sigue llenando los días siguientes, aunque sean futuros
// (adelanto). Un pago menor a la tarifa deja el día como parcial y el próximo
// pago lo termina de completar.

const MS_DIA = 86400000

export function hoyAR(ahora = Date.now()) {
  return new Date(ahora - 3 * 3600000).toISOString().slice(0, 10)
}

export function sumarDias(iso, n) {
  return new Date(Date.parse(iso + 'T12:00:00Z') + n * MS_DIA).toISOString().slice(0, 10)
}

function diaSemanaLunes0(iso) {
  // 0 = lunes … 6 = domingo (mismo criterio que franco_weekday en config)
  return (new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7
}

// francos: Map fecha → motivo. 'no_franco' anula el franco semanal.
export function esFranco(iso, francoWeekday, francos) {
  const motivo = francos?.get?.(iso)
  if (motivo === 'no_franco') return false
  if (motivo) return true
  return diaSemanaLunes0(iso) === Number(francoWeekday)
}

// pagados: Map fecha → monto ya registrado ese día.
// Devuelve [{ fecha, agregado, total }] y el sobrante que no se pudo aplicar.
export function asignarPago({ monto, desde, pagados, francos, francoWeekday, tarifa, maxDiasAdelante = 60, hoy = hoyAR() }) {
  let resto = Math.round(Number(monto) || 0)
  const asignacion = []
  if (!(tarifa > 0) || resto <= 0) return { asignacion, sobrante: resto }
  const limite = sumarDias(hoy, maxDiasAdelante)
  for (let d = desde; d <= limite && resto > 0; d = sumarDias(d, 1)) {
    if (esFranco(d, francoWeekday, francos)) continue
    const ya = Number(pagados.get(d) || 0)
    const falta = tarifa - ya
    if (falta <= 0) continue
    const agregado = Math.min(falta, resto)
    resto -= agregado
    asignacion.push({ fecha: d, agregado, total: ya + agregado })
  }
  return { asignacion, sobrante: resto }
}

// Estado de cuenta desde `desde` hasta `hasta` (inclusive). Los días hasta
// ayer cuentan como deuda; hoy y lo que venga, no (el día no terminó).
export function estadoCuenta({ desde, hasta = hoyAR(), pagados, francos, francoWeekday, tarifa, hoy = hoyAR() }) {
  const ayer = sumarDias(hoy, -1)
  const debe = []
  const pagos = []
  let deuda = 0
  let adelanto = 0
  const fin = [...pagados.keys()].reduce((m, f) => (f > m ? f : m), hasta)
  for (let d = desde; d <= fin; d = sumarDias(d, 1)) {
    const franco = esFranco(d, francoWeekday, francos)
    const pagado = Number(pagados.get(d) || 0)
    if (pagado > 0) pagos.push({ fecha: d, monto: pagado, completo: pagado >= tarifa, franco })
    if (franco) continue
    if (d <= ayer && d <= hasta) {
      const falta = Math.max(0, tarifa - pagado)
      if (falta > 0) { deuda += falta; debe.push({ fecha: d, pagado, falta }) }
    } else if (d > hoy && pagado > 0) {
      adelanto += pagado
    }
  }
  return { deuda, debe, pagos: pagos.reverse(), adelanto }
}

// comprobante_url puede ser una URL, un path del bucket o un JSON array de
// cualquiera de los dos. Siempre devuelve un array.
export function listaComprobantes(raw) {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  const s = String(raw).trim()
  if (s.startsWith('[')) {
    try { const a = JSON.parse(s); return Array.isArray(a) ? a : [s] } catch { return [s] }
  }
  return [s]
}

export function guardarComprobantes(lista) {
  const unica = [...new Set(lista.filter(Boolean))]
  if (unica.length === 0) return null
  return unica.length === 1 ? unica[0] : JSON.stringify(unica)
}

// De una URL pública o firmada de Supabase (o de un path suelto) saca el path
// dentro del bucket `comprobantes`. Las filas viejas guardan la URL pública.
export function pathComprobante(valor) {
  if (!valor) return null
  const s = String(valor)
  const m = s.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/comprobantes\/([^?#]+)/)
  if (m) return decodeURIComponent(m[1])
  if (/^https?:\/\//i.test(s)) return null // URL ajena: se muestra tal cual
  return s.replace(/^comprobantes\//, '')
}

export function esPdf(valor) {
  return /\.pdf($|\?)/i.test(String(valor || ''))
}
