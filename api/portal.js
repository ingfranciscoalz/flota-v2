// api/portal.js — Datos de la web del chofer (public/portal.html).
// GET /api/portal?t=<portal_token>. Sin login: el link es secreto y personal.
// Los comprobantes van con links firmados que vencen en una hora.

import { createClient } from '@supabase/supabase-js'
import { cargarCuenta } from './_cuenta.js'
import { pathComprobante, esPdf } from '../src/deuda.js'

const VENCE_SEG = 3600

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Robots-Tag', 'noindex')
  const t = String(req.query?.t || '')
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return res.status(404).json({ error: 'Link no válido' })

  const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  const { data: chofer } = await supabase.from('choferes')
    .select('id, user_id, nombre, auto_id, deuda_desde, activo, desactivado_en, portal_token')
    .eq('portal_token', t).maybeSingle()
  if (!chofer) return res.status(404).json({ error: 'Link no válido' })

  const cuenta = await cargarCuenta(supabase, chofer)

  // Firmar todos los comprobantes de una vez
  const paths = new Set()
  for (const lista of cuenta.comprobantes.values()) for (const v of lista) { const p = pathComprobante(v); if (p) paths.add(p) }
  const firmados = new Map()
  if (paths.size) {
    const { data } = await supabase.storage.from('comprobantes').createSignedUrls([...paths], VENCE_SEG)
    for (const f of data || []) if (f.signedUrl) firmados.set(f.path, f.signedUrl)
  }
  const links = fecha => (cuenta.comprobantes.get(fecha) || []).map(v => {
    const p = pathComprobante(v)
    const url = p ? firmados.get(p) : v
    return url ? { url, pdf: esPdf(p || v) } : null
  }).filter(Boolean)

  const { deuda, debe, pagos, adelanto } = cuenta.estado
  return res.status(200).json({
    nombre: chofer.nombre,
    auto: cuenta.auto ? [cuenta.auto.nombre, cuenta.auto.patente].filter(Boolean).join(' · ') : null,
    tarifa: cuenta.tarifa,
    desde: cuenta.desde,
    deuda,
    adelanto,
    debe,
    pagos: pagos.map(p => ({ ...p, comprobantes: links(p.fecha) })),
  })
}
