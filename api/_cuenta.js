// api/_cuenta.js — Arma la cuenta de un chofer desde la base (con la clave
// de servicio). Lo usan el webhook de WhatsApp y la web del chofer.

import crypto from 'node:crypto'
import { estadoCuenta, hoyAR, listaComprobantes } from '../src/deuda.js'

export async function cargarCuenta(supabase, chofer) {
  const desde = chofer.deuda_desde || hoyAR()
  const [autoRes, cfgRes, turnosRes, francosRes] = await Promise.all([
    chofer.auto_id
      ? supabase.from('autos').select('id, nombre, patente, turno_base').eq('id', chofer.auto_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase.from('config').select('clave, valor').eq('user_id', chofer.user_id),
    supabase.from('turnos').select('fecha, monto, comprobante_url').eq('chofer_id', chofer.id).gte('fecha', desde).order('fecha'),
    supabase.from('francos').select('fecha, motivo').eq('chofer_id', chofer.id).gte('fecha', desde),
  ])
  if (turnosRes.error) throw new Error('turnos: ' + turnosRes.error.message)

  const cfg = Object.fromEntries((cfgRes.data || []).map(r => [r.clave, r.valor]))
  const auto = autoRes.data
  const tarifa = Number(auto?.turno_base || cfg.turno_base || 50000)
  const francoWeekday = parseInt(cfg.franco_weekday || '1')
  const pagados = new Map()
  const comprobantes = new Map()
  for (const t of turnosRes.data || []) {
    pagados.set(t.fecha, Number(t.monto || 0))
    comprobantes.set(t.fecha, listaComprobantes(t.comprobante_url))
  }
  const francos = new Map((francosRes.data || []).map(f => [f.fecha, f.motivo || 'franco']))

  // Si el chofer está dado de baja, la deuda se corta ese día.
  const hasta = chofer.desactivado_en ? String(chofer.desactivado_en).slice(0, 10) : hoyAR()
  const estado = estadoCuenta({ desde, hasta, pagados, francos, francoWeekday, tarifa })
  return { desde, auto, cfg, tarifa, francoWeekday, pagados, francos, comprobantes, estado }
}

export async function asegurarPortalToken(supabase, chofer) {
  if (chofer.portal_token) return chofer.portal_token
  const token = crypto.randomBytes(18).toString('base64url')
  const { error } = await supabase.from('choferes').update({ portal_token: token }).eq('id', chofer.id)
  if (error) throw new Error('portal_token: ' + error.message)
  return token
}

export function linkPortal(token) {
  const base = (process.env.APP_URL || 'https://flota-v2.vercel.app').replace(/\/$/, '')
  return `${base}/portal.html?t=${token}`
}

export const pesos = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR')

export function fechaCorta(iso) {
  const d = new Date(iso + 'T12:00:00Z')
  const dias = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb']
  return `${dias[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`
}
