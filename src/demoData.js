// ── DEMO DATA ─────────────────────────────────────────────────────────────────
// Datos ficticios para el modo demo. Ninguna llamada a Supabase.

const DEMO_AUTOS_LIST = [
  { id: 'da1', nombre: 'Corsa Blanco', turno_base: 50000, kms_actuales: 76500,  vtv_vence: '2026-06-15', seguro_vence: '2026-09-20' },
  { id: 'da2', nombre: 'Gol Negro',    turno_base: 48000, kms_actuales: 143200, vtv_vence: '2026-05-19', seguro_vence: '2026-08-10' },
]
const DEMO_CHOFERES_LIST = [
  { id: 'dc1', auto_id: 'da1', nombre: 'Carlos M.',  chofer_user_id: 'demo-uid-1' },
  { id: 'dc2', auto_id: 'da1', nombre: 'Roberto P.', chofer_user_id: null },
  { id: 'dc3', auto_id: 'da2', nombre: 'Miguel A.',  chofer_user_id: 'demo-uid-3' },
  { id: 'dc4', auto_id: 'da2', nombre: 'Diego F.',   chofer_user_id: null },
]
const DEMO_MANT_ITEMS = [
  { id: 'dm1', nombre: 'Aceite y filtros', frecuencia_kms: 10000 },
  { id: 'dm2', nombre: 'Distribución',     frecuencia_kms: 60000 },
]
const FRANCO_WEEKDAY = 1 // Martes (dowLunes formula)

// IDs de días con deuda por chofer (para calendario y resumen)
const DEBE_MAP = {
  dc2: ['2026-05-13', '2026-05-14', '2026-05-15'],
  dc3: ['2026-05-15'],
  dc4: ['2026-05-07', '2026-05-08', '2026-05-09', '2026-05-13', '2026-05-15'],
}

export function getDemoResumen() {
  return {
    autos: {
      da1: {
        nombre: 'Corsa Blanco',
        turno_base: 50000,
        kms_actuales: 76500,
        kms_iniciales: 0,
        gastos_total: 285000,
        ganancias: { semana: 200000, mes: 550000, gastos_semana: 8500, gastos_mes: 37000, neto_semana: 191500, neto_mes: 513000 },
        deudas: {
          dc1: { nombre: 'Carlos M.',  dias: [],                        gan_semana: 100000, gan_mes: 350000 },
          dc2: { nombre: 'Roberto P.', dias: DEBE_MAP.dc2,              gan_semana: 100000, gan_mes: 200000 },
        },
        mantenimiento: [
          { id: 'dm1', nombre: 'Aceite y filtros', frecuencia_kms: 10000, ultimo_kms: 70000,  proximo_kms: 80000,  faltan_kms: 3500,  estado: 'OK'     },
          { id: 'dm2', nombre: 'Distribución',     frecuencia_kms: 60000, ultimo_kms: 20000,  proximo_kms: 80000,  faltan_kms: 3500,  estado: 'OK'     },
        ],
      },
      da2: {
        nombre: 'Gol Negro',
        turno_base: 48000,
        kms_actuales: 143200,
        kms_iniciales: 0,
        gastos_total: 340000,
        ganancias: { semana: 192000, mes: 480000, gastos_semana: 9800, gastos_mes: 41500, neto_semana: 182200, neto_mes: 438500 },
        deudas: {
          dc3: { nombre: 'Miguel A.', dias: DEBE_MAP.dc3,              gan_semana: 96000, gan_mes: 336000 },
          dc4: { nombre: 'Diego F.',  dias: DEBE_MAP.dc4,              gan_semana: 96000, gan_mes: 144000 },
        },
        mantenimiento: [
          { id: 'dm1', nombre: 'Aceite y filtros', frecuencia_kms: 10000, ultimo_kms: 140000, proximo_kms: 150000, faltan_kms: 6800,  estado: 'OK'     },
          { id: 'dm2', nombre: 'Distribución',     frecuencia_kms: 60000, ultimo_kms: 80000,  proximo_kms: 140000, faltan_kms: -3200, estado: 'CAMBIAR' },
        ],
      },
    },
    totales: { semana: 392000, mes: 1030000, neto_semana: 373700, neto_mes: 951500 },
    config: {
      turno_base: 50000,
      franco_weekday: FRANCO_WEEKDAY,
      autos: DEMO_AUTOS_LIST,
      choferes: DEMO_CHOFERES_LIST,
      mant_items: DEMO_MANT_ITEMS,
    },
  }
}

export function getDemoCalendario(year, month) {
  const daysInMonth = new Date(year, month, 0).getDate()
  const hoyStr = new Date().toISOString().split('T')[0]

  const autoChoferes = {
    da1: [{ id: 'dc1', nombre: 'Carlos M.' }, { id: 'dc2', nombre: 'Roberto P.' }],
    da2: [{ id: 'dc3', nombre: 'Miguel A.' }, { id: 'dc4', nombre: 'Diego F.'   }],
  }

  const resultado = {}
  for (const auto of DEMO_AUTOS_LIST) {
    const dias = {}
    for (let day = 1; day <= daysInMonth; day++) {
      const ds = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      const d = new Date(year, month - 1, day)
      const dowLunes = (d.getDay() + 6) % 7
      const esFranco = dowLunes === FRANCO_WEEKDAY
      const diaInfo = {}

      for (const chofer of autoChoferes[auto.id]) {
        let estado, monto = null
        if (esFranco) {
          estado = 'franco'
        } else if (ds > hoyStr) {
          estado = 'futuro'
        } else if (DEBE_MAP[chofer.id]?.includes(ds)) {
          estado = 'debe'
        } else if (day % 20 === 0) {
          estado = 'parcial'; monto = Math.floor(auto.turno_base * 0.6)
        } else {
          estado = 'completo'; monto = auto.turno_base
        }
        diaInfo[chofer.id] = { nombre: chofer.nombre, estado, monto, franco_manual: false }
      }
      dias[ds] = diaInfo
    }

    resultado[auto.id] = {
      nombre: auto.nombre,
      turno_base: auto.turno_base,
      choferes: Object.fromEntries(autoChoferes[auto.id].map(c => [c.id, c.nombre])),
      dias,
    }
  }

  return { ...resultado, franco_weekday: FRANCO_WEEKDAY }
}

export function getDemoGastos() {
  // Fechas relativas a hoy para que el plano de zonas muestre siempre algo
  // dentro de la ventana de garantía y algo viejo.
  const hace = d => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10)
  const corsa = { nombre: 'Corsa Blanco' }, gol = { nombre: 'Gol Negro' }
  return [
    { id: 'dg1',  auto_id: 'da1', descripcion: 'Caja mano de obra',  monto: 180000, categoria: 'mantenimiento', fecha: hace(28),  zonas: ['caja'], eje: null, lado: null, repuesto: 'Kit de embrague', taller: 'Taller Pérez', autos: corsa },
    { id: 'dg2',  auto_id: 'da1', descripcion: 'Pérdida de aceite',  monto:  45000, categoria: 'mantenimiento', fecha: hace(4),   zonas: ['caja'], eje: null, lado: null, repuesto: 'Retén', taller: 'Taller Pérez', autos: corsa },
    { id: 'dg3',  auto_id: 'da1', descripcion: 'Pastillas y discos', monto:  96000, categoria: 'mantenimiento', fecha: hace(55),  zonas: ['frenos'], eje: 'del', lado: null, repuesto: 'Pastillas Ferodo', taller: 'Frenos Sur', autos: corsa },
    { id: 'dg4',  auto_id: 'da1', descripcion: 'Amortiguador',       monto:  72000, categoria: 'mantenimiento', fecha: hace(140), zonas: ['suspension'], eje: 'tras', lado: 'izq', repuesto: 'Amortiguador Monroe', taller: 'Suspensiones Luis', autos: corsa },
    { id: 'dg5',  auto_id: 'da1', descripcion: 'Aceite y filtros',   monto:  38000, categoria: 'mantenimiento', fecha: hace(210), zonas: ['motor'], eje: null, lado: null, repuesto: null, taller: null, autos: corsa },
    { id: 'dg6',  auto_id: 'da1', descripcion: 'Combustible',        monto:  12000, categoria: 'combustible',   fecha: hace(9),   zonas: null, eje: null, lado: null, repuesto: null, taller: null, autos: corsa },
    { id: 'dg7',  auto_id: 'da2', descripcion: 'Bujías y pastillas', monto: 110000, categoria: 'mantenimiento', fecha: hace(20),  zonas: ['motor', 'frenos'], eje: null, lado: null, repuesto: 'Bujías NGK', taller: 'Taller Pérez', autos: gol },
    { id: 'dg8',  auto_id: 'da2', descripcion: 'Cubierta trasera',   monto:  85000, categoria: 'mantenimiento', fecha: hace(70),  zonas: ['ruedas'], eje: 'tras', lado: 'der', repuesto: 'Cubierta 185/65', taller: 'Gomería Nico', autos: gol },
    { id: 'dg9',  auto_id: 'da2', descripcion: 'Chapa y pintura',    monto: 260000, categoria: 'mantenimiento', fecha: hace(300), zonas: ['carroceria'], eje: null, lado: 'izq', repuesto: null, taller: 'Chapista Carlos', autos: gol },
    { id: 'dg10', auto_id: 'da2', descripcion: 'Seguro mensual',     monto:  18500, categoria: 'seguro',        fecha: hace(12),  zonas: null, eje: null, lado: null, repuesto: null, taller: null, autos: gol },
  ]
}

export function getDemoKmDiarios() {
  // 70 días de km para los dos autos del demo, con algunos días sin uso.
  const filas = []
  for (let i = 70; i >= 1; i--) {
    const fecha = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)
    const finde = [0, 6].includes(new Date(fecha + 'T12:00:00Z').getUTCDay())
    // Números estables y repartidos: el mismo día siempre da el mismo km,
    // pero sin quedar en rampa lineal.
    const r = (n) => {
      let x = Math.imul(i + 1, 2654435761) ^ Math.imul(n + 7, 1597334677)
      x = Math.imul(x ^ (x >>> 15), 2246822519)
      return ((x ^ (x >>> 13)) >>> 0) / 4294967296
    }
    filas.push({ auto_id: 'da1', fecha, km: finde && r(1) < 0.3 ? 0 : Math.round((180 + r(1) * 320) * 10) / 10, parcial: false })
    filas.push({ auto_id: 'da2', fecha, km: r(2) < 0.08 ? 0 : Math.round((120 + r(2) * 260) * 10) / 10, parcial: false })
  }
  return filas
}
export function getDemoMonthlyStats() {
  const now = new Date()
  const turnos = [1090000, 1150000, 1210000, 1300000, 1280000, 1350000, 1450000, 1620000, 1380000, 1500000, 1750000, 1920000, 1030000]
  const gastos  = [ 130000,  140000,  160000,  175000,  155000,  170000,  180000,  210000,  165000,  195000,  225000,  195000,   78500]
  return Array.from({ length: 13 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 12 + i, 1)
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      mes: d.getMonth() + 1,
      año: d.getFullYear(),
      turnos: turnos[i],
      gastos: gastos[i],
    }
  })
}

export function getDemoTotalesHistoricos() {
  const meses = getDemoMonthlyStats()
  return {
    ingresos: meses.reduce((s, m) => s + m.turnos, 0),
    gastos: meses.reduce((s, m) => s + m.gastos, 0),
  }
}

export function getDemoMonthlyStatsByAuto() {
  const now = new Date()
  const MONTHS = ['ENE','FEB','MAR','ABR','MAY','JUN','JUL','AGO','SEP','OCT','NOV','DIC']
  const corsaIn  = [680000, 750000, 620000, 820000, 890000, 550000]
  const corsaGas = [ 85000,  92000,  78000, 105000,  98000,  37000]
  const golIn    = [770000, 870000, 760000, 930000, 1030000, 480000]
  const golGas   = [ 95000, 118000,  87000, 120000,  97000,  41500]
  const meses = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1)
    return MONTHS[d.getMonth()]
  })
  return [
    { id: 'da1', nombre: 'Corsa Blanco', monthly: meses.map((mes, i) => ({ mes, ingresos: corsaIn[i], gastos: corsaGas[i], neto: corsaIn[i] - corsaGas[i] })) },
    { id: 'da2', nombre: 'Gol Negro',    monthly: meses.map((mes, i) => ({ mes, ingresos: golIn[i],   gastos: golGas[i],   neto: golIn[i]   - golGas[i]   })) },
  ]
}
