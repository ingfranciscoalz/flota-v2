import { supabase } from './supabase'
import { pathComprobante, listaComprobantes, esPdf, asignarPago, guardarComprobantes, hoyAR } from './deuda'

async function uid() {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.user?.id) throw new Error('Sesión expirada. Volvé a iniciar sesión.')
  return session.user.id
}

// PostgREST devuelve 1000 filas como máximo por request y no avisa cuando
// recorta. La tabla de turnos ya pasó ese tope, así que las consultas de varios
// meses venían sumando de menos en silencio. Todo lo que crezca sin límite con
// el tiempo tiene que pasar por acá.
async function traerTodo(tabla, columnas, filtrar = q => q) {
  const filas = []
  for (let desde = 0; ; desde += 1000) {
    // El order por id es lo que hace determinista la paginación: sin un orden
    // estable, entre página y página una fila puede repetirse y otra perderse.
    const { data, error } = await filtrar(supabase.from(tabla).select(columnas)).order('id').range(desde, desde + 999)
    if (error) throw error
    filas.push(...(data || []))
    if (!data || data.length < 1000) return filas
  }
}

// ── AUTH ──────────────────────────────────────────────────────────────────────
export async function signUp(email, password) {
  return supabase.auth.signUp({ email, password })
}
export async function signIn(email, password) {
  return supabase.auth.signInWithPassword({ email, password })
}
export async function signOut() {
  return supabase.auth.signOut()
}
export async function signInWithGoogle() {
  return supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
      queryParams: { prompt: 'select_account' },
    },
  })
}
export async function getProfile() {
  const { data } = await supabase.from('profiles').select('*').maybeSingle()
  return data
}
export async function checkFleet() {
  const { data } = await supabase.from('autos').select('id').limit(1)
  return (data?.length || 0) > 0
}

// ── ADMIN ─────────────────────────────────────────────────────────────────────
export async function getAdminUsers() {
  return supabase.rpc('get_all_profiles')
}
export async function setUserActivo(id, activo) {
  return supabase.rpc('admin_set_activo', { target_id: id, new_activo: activo })
}
export async function addPayment(id) {
  return supabase.rpc('admin_add_payment', { target_id: id })
}

// ── ONBOARDING ────────────────────────────────────────────────────────────────
export async function createFleet({ turnoBase, francoWeekday, autos }) {
  let user_id
  try {
    user_id = await uid()
  } catch {
    return { error: { message: 'No autenticado' } }
  }

  const { error: cfgErr } = await supabase.from('config').upsert([
    { user_id, clave: 'turno_base', valor: String(turnoBase) },
    { user_id, clave: 'franco_weekday', valor: String(francoWeekday) },
  ], { onConflict: 'user_id,clave' })
  if (cfgErr) return { error: cfgErr }

  const createdAutoIds = []
  try {
    for (const auto of autos) {
      const nombre = auto.nombre.trim()
      if (!nombre) continue
      const { data: autoData, error: autoErr } = await supabase
        .from('autos').insert({ user_id, nombre, turno_base: turnoBase }).select('id').single()
      if (autoErr) throw autoErr
      createdAutoIds.push(autoData.id)

      for (const choferNombre of auto.choferes) {
        const cn = choferNombre.trim()
        if (!cn) continue
        const { error: chErr } = await supabase.from('choferes').insert({ user_id, auto_id: autoData.id, nombre: cn })
        if (chErr) throw chErr
      }
      await supabase.from('kms').insert({
        user_id,
        auto_id: autoData.id,
        kms_actuales: 0,
        actualizado_en: new Date().toISOString().split('T')[0],
      })
    }

    await supabase.from('user_mant_items').insert([
      { user_id, nombre: 'Aceite y filtros', frecuencia_kms: 10000 },
      { user_id, nombre: 'Distribución', frecuencia_kms: 60000 },
    ])

    return { error: null }
  } catch (err) {
    // Intentar limpiar autos creados parcialmente
    if (createdAutoIds.length > 0) {
      await supabase.from('autos').delete().in('id', createdAutoIds)
    }
    return { error: err }
  }
}

// ── FLOTA (autos, choferes, mantenimiento items) ───────────────────────────────
export async function createAuto(nombre, turnoBase) {
  const user_id = await uid()
  return supabase.from('autos').insert({ user_id, nombre, turno_base: turnoBase }).select('id').single()
}

export async function createChofer(autoId, nombre) {
  const user_id = await uid()
  return supabase.from('choferes').insert({ user_id, auto_id: autoId, nombre })
}

export async function updateAutoTurnoBase(autoId, turnoBase) {
  return supabase.from('autos').update({ turno_base: turnoBase }).eq('id', autoId)
}

export async function deleteAuto(autoId) {
  // Obtener choferes del auto para borrar turnos y francos
  const { data: choferesData } = await supabase.from('choferes').select('id').eq('auto_id', autoId)
  const choferIds = (choferesData || []).map(c => c.id)

  if (choferIds.length > 0) {
    await supabase.from('turnos').delete().in('chofer_id', choferIds)
    await supabase.from('francos').delete().in('chofer_id', choferIds)
    await supabase.from('choferes').delete().in('id', choferIds)
  }

  await supabase.from('gastos').delete().eq('auto_id', autoId)
  await supabase.from('mantenimiento').delete().eq('auto_id', autoId)
  await supabase.from('kms').delete().eq('auto_id', autoId)

  return supabase.from('autos').delete().eq('id', autoId)
}

export async function updateAutoVencimientos(autoId, vtv_vence, seguro_vence) {
  return supabase.from('autos').update({
    vtv_vence: vtv_vence || null,
    seguro_vence: seguro_vence || null,
  }).eq('id', autoId)
}

export async function updateChofer(id, nombre) {
  return supabase.from('choferes').update({ nombre }).eq('id', id)
}
// Baja lógica. Un DELETE real dispara el ON DELETE CASCADE de turnos y
// francos y se lleva todo el historial del chofer, y con él las
// estadísticas del auto.
export async function deleteChofer(id) {
  return supabase.from('choferes').update({
    activo: false,
    desactivado_en: new Date().toISOString(),
    chofer_user_id: null,
    link_token: null,
    link_token_expires_at: null,
  }).eq('id', id)
}

export async function getUserMantItems() {
  return supabase.from('user_mant_items').select('*').order('nombre')
}

export async function createMantItem(nombre, frecuenciaKms, autoId = null) {
  const user_id = await uid()
  return supabase.from('user_mant_items').insert({ user_id, nombre, frecuencia_kms: frecuenciaKms, auto_id: autoId || null })
}

export async function updateMantItem(id, nombre, frecuenciaKms, autoId = null) {
  return supabase.from('user_mant_items').update({ nombre, frecuencia_kms: frecuenciaKms, auto_id: autoId || null }).eq('id', id)
}

export async function deleteMantItem(id) {
  return supabase.from('user_mant_items').delete().eq('id', id)
}

// Una base sin la columna `activo` todavía devuelve undefined, que cuenta como activo.
const esActivo = c => c.activo !== false

// ── CONFIG ────────────────────────────────────────────────────────────────────
export async function getConfig() {
  const [configRes, autosRes, choferesRes, mantItemsRes] = await Promise.all([
    supabase.from('config').select('*'),
    supabase.from('autos').select('*'),
    supabase.from('choferes').select('*'),
    supabase.from('user_mant_items').select('*'),
  ])

  if (configRes.error) throw configRes.error
  if (autosRes.error) throw autosRes.error
  if (choferesRes.error) throw choferesRes.error
  if (mantItemsRes.error) throw mantItemsRes.error

  const cfg = {}
  for (const row of configRes.data || []) cfg[row.clave] = row.valor
  return {
    turno_base: parseInt(cfg.turno_base || '50000'),
    franco_weekday: parseInt(cfg.franco_weekday || '1'),
    autos: autosRes.data || [],
    // `choferes` incluye los dados de baja: sus turnos siguen contando en los
    // totales de plata. `choferes_activos` es la lista para mostrar en pantalla.
    choferes: choferesRes.data || [],
    choferes_activos: (choferesRes.data || []).filter(esActivo),
    mant_items: mantItemsRes.data || [],
  }
}

export async function updateConfig(clave, valor) {
  const user_id = await uid()
  return supabase.from('config').upsert({ user_id, clave, valor: String(valor) }, { onConflict: 'user_id,clave' })
}

// ── RESUMEN ───────────────────────────────────────────────────────────────────
export async function getResumen(cfg = null) {
  const hoy = new Date()
  const inicioMes = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-01`
  const ayer = new Date(hoy); ayer.setDate(hoy.getDate() - 1)
  const ayerStr = ayer.toISOString().split('T')[0]
  const lunesStr = getLunes(hoy)

  const [cfgData, turnosRes, gastosRes, gastosHistRes, mantRes, kmsRes, francosRes] = await Promise.all([
    cfg ? Promise.resolve(cfg) : getConfig(),
    supabase.from('turnos').select('*, choferes(auto_id)').gte('fecha', inicioMes),
    supabase.from('gastos').select('*').gte('fecha', inicioMes),
    traerTodo('gastos', 'auto_id, monto'),   // todos los gastos históricos
    supabase.from('mantenimiento').select('*'),
    supabase.from('kms').select('*'),
    supabase.from('francos').select('*').gte('fecha', inicioMes),
  ])

  const resolvedCfg = cfg ? cfgData : cfgData
  const turnos = turnosRes.data || []
  const gastos = gastosRes.data || []
  const gastosHist = gastosHistRes
  const mantRealizados = mantRes.data || []

  // Total histórico de gastos por auto
  const gastosTotalMap = {}
  for (const g of gastosHist) {
    gastosTotalMap[g.auto_id] = (gastosTotalMap[g.auto_id] || 0) + parseFloat(g.monto)
  }
  const kmsData = kmsRes.data || []
  const francosManuales = francosRes.data || []

  const kmsMap = {}
  for (const k of kmsData) kmsMap[k.auto_id] = { actuales: k.kms_actuales, iniciales: k.kms_iniciales || 0 }

  // Usar Map para unificar con getCalendario
  const francosMap = {}
  for (const f of francosManuales) {
    if (!francosMap[f.chofer_id]) francosMap[f.chofer_id] = new Map()
    francosMap[f.chofer_id].set(f.fecha, f.motivo || 'franco_especial')
  }

  const resultado = {}
  let totalSemana = 0, totalMes = 0

  for (const auto of resolvedCfg.autos) {
    const autoTurnoBase = auto.turno_base || resolvedCfg.turno_base
    const choferesAuto = resolvedCfg.choferes.filter(c => c.auto_id === auto.id)
    const gastosAuto = gastos.filter(g => g.auto_id === auto.id)
    const gastosMes    = gastosAuto.reduce((s, g) => s + parseFloat(g.monto), 0)
    const gastosSemana = gastosAuto.filter(g => g.fecha >= lunesStr).reduce((s, g) => s + parseFloat(g.monto), 0)

    let ganSemana = 0, ganMes = 0
    const deudasPorChofer = {}

    for (const chofer of choferesAuto) {
      const turnosChofer = turnos.filter(t => t.chofer_id === chofer.id)
      const turnosMap = {}
      for (const t of turnosChofer) turnosMap[t.fecha] = parseFloat(t.monto)

      let gSem = 0, gMes = 0
      const diasDebe = []

      const d = new Date(inicioMes)
      while (d <= hoy) {
        const ds = d.toISOString().split('T')[0]
        const monto = turnosMap[ds] || 0
        const esFranco = isFranco(d, chofer.id, resolvedCfg.franco_weekday, francosMap)
        if (monto > 0) {
          gMes += monto
          if (ds >= lunesStr) gSem += monto
        } else if (!esFranco && ds <= ayerStr) {
          diasDebe.push(ds)
        }
        d.setDate(d.getDate() + 1)
      }

      ganSemana += gSem
      ganMes += gMes
      // El chofer de baja sigue sumando lo que cobró, pero ya no acumula deuda
      // ni aparece en el listado.
      if (esActivo(chofer)) {
        deudasPorChofer[chofer.id] = { nombre: chofer.nombre, dias: diasDebe, gan_semana: gSem, gan_mes: gMes }
      }
    }

    totalSemana += ganSemana
    totalMes += ganMes

    const kmsEntry = kmsMap[auto.id] || { actuales: 0, iniciales: 0 }
    const kmsAct = kmsEntry.actuales
    const kmsIni = kmsEntry.iniciales
    const autoItems = resolvedCfg.mant_items.filter(item => !item.auto_id || item.auto_id === auto.id)
    const mantStatus = calcMantStatus(autoItems, mantRealizados.filter(m => m.auto_id === auto.id), kmsAct)

    resultado[auto.id] = {
      nombre: auto.nombre,
      turno_base: autoTurnoBase,
      kms_actuales: kmsAct,
      kms_iniciales: kmsIni,
      gastos_total: gastosTotalMap[auto.id] || 0,
      ganancias: {
        semana: ganSemana, mes: ganMes,
        gastos_semana: gastosSemana, gastos_mes: gastosMes,
        neto_semana: ganSemana - gastosSemana, neto_mes: ganMes - gastosMes,
      },
      deudas: deudasPorChofer,
      mantenimiento: mantStatus,
    }
  }

  const totalNetoSemana = Object.values(resultado).reduce((s, a) => s + (a.ganancias.neto_semana || 0), 0)
  const totalNetoMes    = Object.values(resultado).reduce((s, a) => s + (a.ganancias.neto_mes    || 0), 0)

  return {
    autos: resultado,
    totales: { semana: totalSemana, mes: totalMes, neto_semana: totalNetoSemana, neto_mes: totalNetoMes },
    config: resolvedCfg,
  }
}

function calcMantStatus(items, realizados, kmsAct) {
  return items.map(item => {
    const servicios = realizados.filter(r => r.tipo === item.id)
    // Usar reduce en lugar de Math.max(...spread) para evitar stack overflow con muchos registros
    const ultimoKms = servicios.reduce((max, s) => Math.max(max, s.kms_en_service || 0), 0)
    const proximo = ultimoKms + item.frecuencia_kms
    const faltan = proximo - kmsAct
    return {
      ...item,
      ultimo_kms: ultimoKms,
      proximo_kms: proximo,
      faltan_kms: faltan,
      estado: faltan <= 0 ? 'CAMBIAR' : 'OK',
    }
  })
}

// ── CALENDARIO ────────────────────────────────────────────────────────────────
export async function getCalendario(year, month, cfg = null) {
  const inicioMes = `${year}-${String(month).padStart(2, '0')}-01`
  const daysInMonth = new Date(year, month, 0).getDate()
  const finMes = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`

  const [cfgData, turnosRes, francosRes] = await Promise.all([
    cfg ? Promise.resolve(cfg) : getConfig(),
    supabase.from('turnos').select('chofer_id, fecha, monto, comprobante_url, marcado_por, choferes(auto_id)').gte('fecha', inicioMes).lte('fecha', finMes),
    supabase.from('francos').select('*').gte('fecha', inicioMes).lte('fecha', finMes),
  ])

  const resolvedCfg = cfg ? cfgData : cfgData
  const turnos = turnosRes.data || []
  const francos = francosRes.data || []
  const hoy = new Date().toISOString().split('T')[0]

  const turnosMap = {}
  for (const t of turnos) {
    if (!turnosMap[t.chofer_id]) turnosMap[t.chofer_id] = {}
    turnosMap[t.chofer_id][t.fecha] = {
      monto: parseFloat(t.monto),
      comprobante_url: t.comprobante_url || null,
      marcado_por: t.marcado_por || 'dueno',
    }
  }

  const francosMap = {}
  for (const f of francos) {
    if (!francosMap[f.chofer_id]) francosMap[f.chofer_id] = new Map()
    francosMap[f.chofer_id].set(f.fecha, f.motivo || 'franco_especial')
  }

  const resultado = {}
  for (const auto of resolvedCfg.autos) {
    const autoTurnoBase = auto.turno_base || resolvedCfg.turno_base
    // Vista operativa: el calendario solo muestra choferes en actividad.
    const choferesAuto = resolvedCfg.choferes.filter(c => c.auto_id === auto.id && esActivo(c))
    const dias = {}

    for (let day = 1; day <= daysInMonth; day++) {
      const ds = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      const d = new Date(year, month - 1, day)
      const diaInfo = {}

      for (const chofer of choferesAuto) {
        const franco = isFranco(d, chofer.id, resolvedCfg.franco_weekday, francosMap)
        const turnoData = turnosMap[chofer.id]?.[ds] ?? null
        const monto = turnoData?.monto ?? null
        let estado
        if (franco) estado = 'franco'
        else if (monto !== null && monto >= autoTurnoBase) estado = 'completo'
        else if (monto !== null && monto > 0) estado = 'parcial'
        else if (ds < hoy) estado = 'debe'
        else estado = 'futuro'
        diaInfo[chofer.id] = {
          nombre: chofer.nombre,
          estado,
          monto,
          comprobante_url: turnoData?.comprobante_url || null,
          marcado_por: turnoData?.marcado_por || null,
          franco_manual: francosMap[chofer.id]?.has(ds),
        }
      }
      dias[ds] = diaInfo
    }

    resultado[auto.id] = {
      nombre: auto.nombre,
      turno_base: autoTurnoBase,
      choferes: Object.fromEntries(choferesAuto.map(c => [c.id, c.nombre])),
      dias,
    }
  }

  return { ...resultado, franco_weekday: resolvedCfg.franco_weekday }
}

// ── TURNOS ────────────────────────────────────────────────────────────────────
export async function upsertTurno(chofer_id, fecha, monto) {
  const user_id = await uid()
  return supabase.from('turnos').upsert({ user_id, chofer_id, fecha, monto }, { onConflict: 'chofer_id,fecha' })
}
export async function deleteTurno(chofer_id, fecha) {
  return supabase.from('turnos').delete().eq('chofer_id', chofer_id).eq('fecha', fecha)
}

// ── FRANCOS ───────────────────────────────────────────────────────────────────
export async function marcarFranco(chofer_id, fecha, motivo = 'franco_especial') {
  const user_id = await uid()
  return supabase.from('francos').upsert({ user_id, chofer_id, fecha, motivo }, { onConflict: 'chofer_id,fecha' })
}
export async function quitarFranco(chofer_id, fecha) {
  const user_id = await uid()
  return supabase.from('francos').upsert({ user_id, chofer_id, fecha, motivo: 'no_franco' }, { onConflict: 'chofer_id,fecha' })
}

// ── GASTOS ────────────────────────────────────────────────────────────────────
// `extra` lleva zonas/eje/lado/repuesto/taller cuando el gasto es de
// mantenimiento; para las otras categorías viene vacío.
export async function insertGasto(auto_id, descripcion, monto, categoria, fecha, extra = {}) {
  const user_id = await uid()
  return supabase.from('gastos').insert({ user_id, auto_id, descripcion, monto, categoria, fecha, ...extra })
}
export async function deleteGasto(id) {
  return supabase.from('gastos').delete().eq('id', id)
}
export async function getGastos(auto_id = null) {
  let q = supabase.from('gastos').select('*, autos(nombre)').order('fecha', { ascending: false })
  if (auto_id) q = q.eq('auto_id', auto_id)
  return q
}

// ── KMS ───────────────────────────────────────────────────────────────────────
export async function updateKms(auto_id, kms_actuales) {
  const user_id = await uid()
  // Verificar si ya existe un registro con kms_iniciales seteado
  const { data: existing } = await supabase.from('kms')
    .select('kms_iniciales')
    .eq('user_id', user_id)
    .eq('auto_id', auto_id)
    .single()

  const row = {
    user_id, auto_id, kms_actuales,
    actualizado_en: new Date().toISOString().split('T')[0],
  }
  // Solo setear kms_iniciales si no existe aún (primera carga)
  if (!existing?.kms_iniciales) row.kms_iniciales = kms_actuales

  return supabase.from('kms').upsert(row, { onConflict: 'user_id,auto_id' })
}

// ── MANTENIMIENTO ─────────────────────────────────────────────────────────────
export async function insertMantenimiento(auto_id, tipo, kms_en_service, costo, fecha) {
  const user_id = await uid()
  return supabase.from('mantenimiento').insert({ user_id, auto_id, tipo, kms_en_service, costo, fecha })
}

// ── STATS ─────────────────────────────────────────────────────────────────────
// 13 meses: el actual (que va incompleto y no entra en los promedios) más los
// 12 cerrados que necesita el promedio del último año.
const MESES_STATS = 12

export async function getMonthlyStats() {
  const now = new Date()
  const since = new Date(now.getFullYear(), now.getMonth() - MESES_STATS, 1).toISOString().split('T')[0]

  const [turnosRows, gastosRows] = await Promise.all([
    traerTodo('turnos', 'fecha, monto', q => q.gte('fecha', since)),
    traerTodo('gastos', 'fecha, monto', q => q.gte('fecha', since)),
  ])

  const meses = {}
  for (let i = 0; i <= MESES_STATS; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - MESES_STATS + i, 1)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    meses[key] = { key, mes: d.getMonth() + 1, año: d.getFullYear(), turnos: 0, gastos: 0 }
  }

  for (const t of turnosRows) {
    const k = t.fecha.slice(0, 7)
    if (meses[k]) meses[k].turnos += parseFloat(t.monto)
  }
  for (const g of gastosRows) {
    const k = g.fecha.slice(0, 7)
    if (meses[k]) meses[k].gastos += parseFloat(g.monto)
  }

  return Object.values(meses)
}

// Totales de todo el historial, sin ventana de meses: "total" tiene que
// significar total y no moverse cuando cambia el rango del gráfico.
export async function getTotalesHistoricos() {
  const [turnos, gastos] = await Promise.all([
    traerTodo('turnos', 'monto'),
    traerTodo('gastos', 'monto'),
  ])
  const sumar = filas => filas.reduce((s, r) => s + parseFloat(r.monto), 0)
  return { ingresos: sumar(turnos), gastos: sumar(gastos) }
}

// ── KILÓMETROS (desde el rastreador Strix) ───────────────────────────────────

// Km recorridos por día. Un año de tres autos pasa las 1000 filas, así que va
// por traerTodo.
export async function getKmDiarios(desde = null) {
  return traerTodo('km_diarios', 'auto_id, fecha, km, parcial', q => (desde ? q.gte('fecha', desde) : q))
}

// Estado de la sesión de Strix, sin exponer el token: la tabla no tiene
// políticas RLS, así que el cliente la consulta por esta función.
export async function getStrixEstado() {
  const { data, error } = await supabase.rpc('strix_estado')
  if (error) return null
  return data?.[0] || null
}

export async function getMonthlyStatsByAuto() {
  const now = new Date()
  const since = new Date(now.getFullYear(), now.getMonth() - 8, 1).toISOString().split('T')[0]
  const MONTHS = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC']

  const [turnosRows, gastosRows, autosRes, choferesRes] = await Promise.all([
    traerTodo('turnos', 'fecha, monto, chofer_id', q => q.gte('fecha', since)),
    traerTodo('gastos', 'fecha, monto, auto_id', q => q.gte('fecha', since)),
    supabase.from('autos').select('id, nombre'),
    supabase.from('choferes').select('id, auto_id'),
  ])

  const choferAutoMap = {}
  for (const c of choferesRes.data || []) choferAutoMap[c.id] = c.auto_id

  const mesKeys = []
  for (let i = 0; i <= 8; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - 8 + i, 1)
    mesKeys.push({ key: `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`, label: MONTHS[d.getMonth()] })
  }

  const ingresos = {}, gastos = {}
  for (const auto of autosRes.data || []) {
    ingresos[auto.id] = {}; gastos[auto.id] = {}
    for (const m of mesKeys) { ingresos[auto.id][m.key] = 0; gastos[auto.id][m.key] = 0 }
  }

  for (const t of turnosRows) {
    const aid = choferAutoMap[t.chofer_id]; const k = t.fecha.slice(0, 7)
    if (aid && ingresos[aid]?.[k] !== undefined) ingresos[aid][k] += parseFloat(t.monto)
  }
  for (const g of gastosRows) {
    const k = g.fecha.slice(0, 7)
    if (gastos[g.auto_id]?.[k] !== undefined) gastos[g.auto_id][k] += parseFloat(g.monto)
  }

  return (autosRes.data || []).map(auto => ({
    id: auto.id,
    nombre: auto.nombre,
    monthly: mesKeys.map(m => ({
      mes: m.label,
      ingresos: ingresos[auto.id]?.[m.key] || 0,
      gastos: gastos[auto.id]?.[m.key] || 0,
      neto: (ingresos[auto.id]?.[m.key] || 0) - (gastos[auto.id]?.[m.key] || 0),
    })),
  }))
}

// ── DEUDAS MANUALES ───────────────────────────────────────────────────────────
export async function getDeudas() {
  return supabase
    .from('deudas')
    .select('*, choferes(id, nombre, auto_id, autos(nombre))')
    .order('fecha', { ascending: false })
}

export async function insertDeuda(chofer_id, descripcion, monto, fecha) {
  const user_id = await uid()
  return supabase.from('deudas').insert({ user_id, chofer_id, descripcion, monto: parseFloat(monto), fecha })
}

export async function saldarDeuda(id) {
  return supabase.from('deudas').update({ saldado: true, saldado_en: new Date().toISOString() }).eq('id', id)
}

export async function deleteDeuda(id) {
  return supabase.from('deudas').delete().eq('id', id)
}

// ── HELPERS ───────────────────────────────────────────────────────────────────
function getLunes(d) {
  const lunes = new Date(d)
  lunes.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return lunes.toISOString().split('T')[0]
}

function isFranco(d, chofer_id, franco_weekday, francosMap) {
  const ds = d.toISOString().split('T')[0]
  const francoData = francosMap[chofer_id]
  if (francoData instanceof Map) {
    if (francoData.get(ds) === 'no_franco') return false
    if (francoData.has(ds)) return true
  }
  const dowLunes = (d.getDay() + 6) % 7
  return dowLunes === parseInt(franco_weekday)
}

// ── PUSH SUBSCRIPTIONS ────────────────────────────────────────────────────────
export async function savePushSubscription(subscriptionJson) {
  const userId = await uid()
  await supabase.from('push_subscriptions').upsert(
    { user_id: userId, subscription: JSON.stringify(subscriptionJson), updated_at: new Date().toISOString() },
    { onConflict: 'user_id' }
  )
}

export async function deletePushSubscription() {
  const userId = await uid()
  await supabase.from('push_subscriptions').delete().eq('user_id', userId)
}

// ── CHOFERES — VINCULACIÓN (QR / TOKEN) ──────────────────────────────────────

// Dueño genera un link de vinculación para un chofer (expira en 48hs)
export async function generateChoferLink(chofer_id) {
  const user_id = await uid()
  const token = crypto.randomUUID()
  const expires = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()

  const { error } = await supabase
    .from('choferes')
    .update({ link_token: token, link_token_expires_at: expires })
    .eq('id', chofer_id)
    .eq('user_id', user_id) // seguridad: solo el dueño puede generar el link

  if (error) return { error }

  const url = `${window.location.origin}/?vincular=${token}&c=${chofer_id}`
  return { url, token, expires }
}

// Dueño puede "desvincular" a un chofer (borrar su chofer_user_id)
export async function desvincularChofer(chofer_id) {
  const user_id = await uid()
  return supabase
    .from('choferes')
    .update({ chofer_user_id: null, link_token: null, link_token_expires_at: null })
    .eq('id', chofer_id)
    .eq('user_id', user_id)
}

// Chofer vincula su cuenta con el token del QR
export async function vincularChofer(token, chofer_id) {
  return supabase.rpc('vincular_chofer', { p_token: token, p_chofer_id: chofer_id })
}

// ── CHOFER — VISTA PROPIA ─────────────────────────────────────────────────────

// Obtiene los datos del chofer autenticado (si existe vinculación)
export async function getMyChoferData() {
  const { data, error } = await supabase.rpc('get_mi_chofer_data')
  if (error || !data || data.length === 0) return null
  return data[0]
}

// Obtiene los turnos del mes del chofer autenticado
export async function getMisTurnos(year, month) {
  return supabase.rpc('get_mis_turnos', { p_year: year, p_month: month })
}

// Obtiene los francos del mes del chofer autenticado
export async function getMisFrancos(year, month) {
  return supabase.rpc('get_mis_francos', { p_year: year, p_month: month })
}

// Chofer sube su comprobante y marca el turno como pagado
export async function choferMarcarTurno(fecha, monto, comprobante_url) {
  return supabase.rpc('chofer_marcar_turno', {
    p_fecha: fecha,
    p_monto: monto,
    p_comprobante_url: comprobante_url,
  })
}

// Sube el comprobante al bucket "comprobantes" de Supabase Storage
export async function uploadComprobante(chofer_id, fecha, imageFile) {
  // Normalizar extensión y content type
  const rawExt = imageFile.name?.split('.').pop()?.toLowerCase() || ''
  const ext = ['jpg','jpeg','png','webp','heic','heif'].includes(rawExt) ? rawExt : 'jpg'
  const contentType = imageFile.type || (ext === 'png' ? 'image/png' : 'image/jpeg')
  const path = `${chofer_id}/${fecha}_${Date.now()}.${ext}`

  const { data, error } = await supabase.storage
    .from('comprobantes')
    .upload(path, imageFile, { cacheControl: '3600', upsert: false, contentType })

  if (error) {
    console.error('uploadComprobante error:', error)
    return { error }
  }

  // La carpeta es privada: se guarda el path y se firma al mostrarlo.
  return { url: data.path }
}

// ── COMPROBANTES PRIVADOS ─────────────────────────────────────────────────────
// Los archivos se ven con links firmados que vencen. Las filas viejas guardan
// la URL pública: de ahí se saca el path y se firma igual.
const firmas = new Map()
const VENCE_FIRMA = 3600

export function urlComprobante(valor) {
  const path = pathComprobante(valor)
  if (!path) return Promise.resolve(valor || null)
  const cache = firmas.get(path)
  if (cache && cache.vence > Date.now()) return cache.promesa
  const promesa = supabase.storage.from('comprobantes').createSignedUrl(path, VENCE_FIRMA)
    .then(({ data }) => data?.signedUrl || urlPublica(path))
    .catch(() => urlPublica(path))
  firmas.set(path, { promesa, vence: Date.now() + (VENCE_FIRMA - 300) * 1000 })
  return promesa
}

// Mientras la carpeta siga pública (antes de correr addendum8) o si la firma
// falla, se usa el link público, que es como andaba hasta ahora.
function urlPublica(path) {
  return supabase.storage.from('comprobantes').getPublicUrl(path).data?.publicUrl || null
}

async function firmarVarios(valores, segundos) {
  const paths = [...new Set(valores.map(pathComprobante).filter(Boolean))]
  const mapa = new Map()
  if (!paths.length) return mapa
  try {
    const { data } = await supabase.storage.from('comprobantes').createSignedUrls(paths, segundos)
    for (const f of data || []) if (f.signedUrl) mapa.set(f.path, f.signedUrl)
  } catch { /* se usa el link público */ }
  return mapa
}

// ── COMPROBANTES SEMANALES ────────────────────────────────────────────────────
export async function getWeeklyTurnosConComprobantes(fechaDesde, fechaHasta) {
  const id = await uid()
  const { data, error } = await supabase
    .from('turnos')
    .select(`
      id, fecha, monto, estado, comprobante_url, marcado_por, chofer_id,
      choferes ( nombre, auto_id, autos ( nombre ) )
    `)
    .eq('user_id', id)
    .gte('fecha', fechaDesde)
    .lte('fecha', fechaHasta)
    .not('comprobante_url', 'is', null)
    .order('fecha', { ascending: false })
  if (error) throw error
  // Links firmados por 7 días: el PDF del reporte los usa como enlace.
  const filas = data || []
  const firmados = await firmarVarios(filas.flatMap(t => listaComprobantes(t.comprobante_url)), 7 * 86400)
  return filas.map(t => {
    const comprobantes = listaComprobantes(t.comprobante_url).map(v => {
      const p = pathComprobante(v)
      return { url: p ? (firmados.get(p) || urlPublica(p)) : v, pdf: esPdf(v) }
    }).filter(c => c.url)
    return { ...t, comprobantes, comprobante_url: comprobantes[0]?.url || null }
  })
}

// ── PAGOS POR WHATSAPP ────────────────────────────────────────────────────────
export async function getPagosRevision() {
  const id = await uid()
  const { data, error } = await supabase.from('pagos')
    .select('id, chofer_id, telefono, fecha_pago, monto, nro_operacion, destino, medio, archivo_path, motivo_revision, created_at, choferes ( nombre )')
    .eq('user_id', id).eq('estado', 'revision')
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

export async function descartarPago(pagoId) {
  return supabase.from('pagos').update({ estado: 'descartado' }).eq('id', pagoId)
}

// Aprobar un comprobante que estaba en revisión: mismo reparto que hace el
// webhook (primero el día más viejo que se debe, después los siguientes).
export async function aprobarPago(pago, choferId, monto, cfg) {
  const user_id = await uid()
  const { data: chofer, error: errCh } = await supabase.from('choferes')
    .select('id, auto_id, deuda_desde, autos ( turno_base )').eq('id', choferId).single()
  if (errCh) throw errCh
  const desde = chofer.deuda_desde || hoyAR()
  const tarifa = Number(chofer.autos?.turno_base || cfg.turno_base)
  const [{ data: turnos, error: errT }, { data: francos }] = await Promise.all([
    supabase.from('turnos').select('fecha, monto, comprobante_url').eq('chofer_id', choferId).gte('fecha', desde),
    supabase.from('francos').select('fecha, motivo').eq('chofer_id', choferId).gte('fecha', desde),
  ])
  if (errT) throw errT
  const pagados = new Map((turnos || []).map(t => [t.fecha, Number(t.monto || 0)]))
  const comps = new Map((turnos || []).map(t => [t.fecha, listaComprobantes(t.comprobante_url)]))
  const { asignacion, sobrante } = asignarPago({
    monto, desde, pagados, francos: new Map((francos || []).map(f => [f.fecha, f.motivo || 'franco'])),
    francoWeekday: cfg.franco_weekday, tarifa,
  })
  if (asignacion.length) {
    const { error } = await supabase.from('turnos').upsert(asignacion.map(a => ({
      user_id, chofer_id: choferId, fecha: a.fecha, monto: a.total, marcado_por: 'whatsapp',
      comprobante_url: guardarComprobantes([...(comps.get(a.fecha) || []), pago.archivo_path]),
    })), { onConflict: 'chofer_id,fecha' })
    if (error) throw error
  }
  const { error } = await supabase.from('pagos').update({
    estado: 'aplicado', chofer_id: choferId, monto, motivo_revision: null, asignacion,
  }).eq('id', pago.id)
  if (error) throw error
  return { asignacion, sobrante }
}

// ── WEB DEL CHOFER ────────────────────────────────────────────────────────────
export async function updateChoferCobro(id, { telefono, deuda_desde }) {
  return supabase.from('choferes').update({ telefono: telefono || null, deuda_desde: deuda_desde || null }).eq('id', id)
}

export async function getPortalLink(choferId) {
  const { data, error } = await supabase.from('choferes').select('portal_token').eq('id', choferId).single()
  if (error) throw error
  let token = data.portal_token
  if (!token) {
    const bytes = crypto.getRandomValues(new Uint8Array(18))
    token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const { error: e2 } = await supabase.from('choferes').update({ portal_token: token }).eq('id', choferId)
    if (e2) throw e2
  }
  return `${window.location.origin}/portal.html?t=${token}`
}

// Cambia el link: el anterior deja de funcionar.
export async function renovarPortalLink(choferId) {
  await supabase.from('choferes').update({ portal_token: null }).eq('id', choferId)
  return getPortalLink(choferId)
}
