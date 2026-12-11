import { test } from 'node:test'
import assert from 'node:assert/strict'
import { asignarPago, estadoCuenta, esFranco, pathComprobante, listaComprobantes, sumarDias } from '../src/deuda.js'

const base = { francoWeekday: 6, tarifa: 30000, francos: new Map() } // franco los domingos

test('parciales: completa primero el día más viejo y sigue llenando', () => {
  const pagados = new Map([['2026-12-01', 10000]]) // martes 1/12 parcial
  const { asignacion, sobrante } = asignarPago({ ...base, monto: 50000, desde: '2026-12-01', pagados, hoy: '2026-12-03' })
  assert.deepEqual(asignacion, [
    { fecha: '2026-12-01', agregado: 20000, total: 30000 },
    { fecha: '2026-12-02', agregado: 30000, total: 30000 },
  ])
  assert.equal(sobrante, 0)
})

test('pago chico deja el día parcial', () => {
  const { asignacion } = asignarPago({ ...base, monto: 12000, desde: '2026-12-01', pagados: new Map(), hoy: '2026-12-01' })
  assert.deepEqual(asignacion, [{ fecha: '2026-12-01', agregado: 12000, total: 12000 }])
})

test('saltea francos y adelanta días futuros', () => {
  // sábado 5/12 pagado, domingo 6/12 franco → el pago va a lunes 7/12
  const pagados = new Map([['2026-12-05', 30000]])
  const { asignacion } = asignarPago({ ...base, monto: 30000, desde: '2026-12-05', pagados, hoy: '2026-12-05' })
  assert.deepEqual(asignacion, [{ fecha: '2026-12-07', agregado: 30000, total: 30000 }])
})

test('no_franco anula el franco semanal', () => {
  assert.equal(esFranco('2026-12-06', 6, new Map()), true)
  assert.equal(esFranco('2026-12-06', 6, new Map([['2026-12-06', 'no_franco']])), false)
  assert.equal(esFranco('2026-12-02', 6, new Map([['2026-12-02', 'franco_especial']])), true)
})

test('estado de cuenta: deuda hasta ayer, parciales incluidos', () => {
  const pagados = new Map([['2026-12-01', 30000], ['2026-12-02', 10000], ['2026-12-10', 30000]])
  const r = estadoCuenta({ ...base, desde: '2026-12-01', pagados, hoy: '2026-12-05' })
  // 2/12 debe 20000, 3/12 y 4/12 deben 30000 c/u. 5/12 es hoy. 10/12 es adelanto.
  assert.equal(r.deuda, 80000)
  assert.deepEqual(r.debe.map(d => d.fecha), ['2026-12-02', '2026-12-03', '2026-12-04'])
  assert.equal(r.adelanto, 30000)
})

test('path del comprobante desde URL pública vieja', () => {
  assert.equal(pathComprobante('https://x.supabase.co/storage/v1/object/public/comprobantes/abc/2026-12-01_1.jpg'), 'abc/2026-12-01_1.jpg')
  assert.equal(pathComprobante('abc/2026-12-01_1.jpg'), 'abc/2026-12-01_1.jpg')
  assert.deepEqual(listaComprobantes('["a","b"]'), ['a', 'b'])
  assert.equal(sumarDias('2026-12-31', 1), '2027-01-01')
})
