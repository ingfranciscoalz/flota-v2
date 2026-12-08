// api/strix-km.js — Vercel Cron: trae de Strix los km recorridos por día.
//
// Completa, para cada auto con patente, desde el último día guardado hasta
// ayer. El día en curso nunca se escribe: va incompleto y ensuciaría los
// promedios.
//
// Variables de entorno (las tres primeras ya las usan los otros crons):
//   VITE_SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   CRON_SECRET
//   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT   (para el aviso)
//   STRIX_CLIENT_AUTHORIZATION   (credencial fija del cliente de la app)
//
// El refresh_token NO va acá: rota en cada uso y vive en la tabla strix_sesion.
//
// Backfill manual:  GET /api/strix-km?dias=30   (con el header de CRON_SECRET)

import webpush from 'web-push'
import { createClient } from '@supabase/supabase-js'
import { crearSesion, ayerAR, diasEntre, StrixError } from './_strix.js'

export const config = { maxDuration: 60 }

// Tope de llamadas por corrida, para no pasarnos de maxDuration. Lo que quede
// sin traer se completa en la corrida siguiente.
const MAX_PEDIDOS = 100
const DIAS_POR_DEFECTO = 7

export default async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  const clientAuthorization = process.env.STRIX_CLIENT_AUTHORIZATION
  const dias = Math.max(1, Math.min(365, parseInt(req.query?.dias, 10) || DIAS_POR_DEFECTO))
  const hasta = ayerAR()

  const { data: sesiones, error: errSes } = await supabase.from('strix_sesion').select('user_id, refresh_token')
  if (errSes) return res.status(500).json({ error: 'No pude leer strix_sesion: ' + errSes.message })
  if (!sesiones?.length) return res.status(200).json({ ok: true, mensaje: 'No hay ninguna sesión de Strix configurada' })

  const resumen = []
  for (const ses of sesiones) {
    resumen.push(await procesarUsuario({ supabase, ses, clientAuthorization, dias, hasta }))
  }
  const huboError = resumen.some(r => r.error)
  return res.status(huboError ? 207 : 200).json({ ok: !huboError, hasta, usuarios: resumen })
}

async function procesarUsuario({ supabase, ses, clientAuthorization, dias, hasta }) {
  const out = { user_id: ses.user_id, guardados: 0, pedidos: 0, autos: [], truncado: false }
  try {
    // El refresh token rota: se guarda el nuevo apenas Strix lo devuelve, antes
    // de seguir. Si el proceso muere después, el token guardado es el válido.
    const strix = crearSesion({
      clientAuthorization,
      refreshToken: ses.refresh_token,
      guardarRefresh: async nuevo => {
        await supabase.from('strix_sesion')
          .update({ refresh_token: nuevo, actualizado_en: new Date().toISOString() })
          .eq('user_id', ses.user_id)
      },
    })

    const vehiculos = await strix.vehiculos()
    const { data: autos } = await supabase
      .from('autos').select('id, nombre, patente').eq('user_id', ses.user_id).not('patente', 'is', null)

    const paresConocidos = (autos || [])
      .map(a => ({ auto: a, veh: vehiculos.find(v => v.patente === String(a.patente).trim().toUpperCase()) }))
      .filter(p => p.veh)

    out.sinCruzar = (autos || []).filter(a => !paresConocidos.some(p => p.auto.id === a.id)).map(a => a.patente)

    for (const { auto, veh } of paresConocidos) {
      // El odómetro llega gratis con /things y alimenta las alertas de
      // mantenimiento, que hasta ahora dependían de cargarlo a mano.
      if (veh.odometro != null) {
        await supabase.from('kms').upsert(
          { user_id: ses.user_id, auto_id: auto.id, kms_actuales: Math.round(veh.odometro), actualizado_en: hasta },
          { onConflict: 'user_id,auto_id' },
        )
      }

      const { data: ultimo } = await supabase
        .from('km_diarios').select('fecha').eq('auto_id', auto.id)
        .order('fecha', { ascending: false }).limit(1)

      const desde = ultimo?.[0]?.fecha
        ? new Date(Date.parse(ultimo[0].fecha + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10)
        : new Date(Date.parse(hasta + 'T00:00:00Z') - (dias - 1) * 86_400_000).toISOString().slice(0, 10)

      const faltantes = desde > hasta ? [] : diasEntre(desde, hasta)
      const detalle = { auto: auto.nombre, patente: auto.patente, dias: 0, desde, hasta }

      for (const fecha of faltantes) {
        if (out.pedidos >= MAX_PEDIDOS) { out.truncado = true; break }
        out.pedidos++
        const km = await strix.kmDelDia(veh.id, fecha)
        const { error } = await supabase.from('km_diarios').upsert(
          { user_id: ses.user_id, auto_id: auto.id, fecha, km, fuente: 'strix', parcial: false, actualizado_en: new Date().toISOString() },
          { onConflict: 'auto_id,fecha' },
        )
        if (error) throw new Error('No pude guardar km_diarios: ' + error.message)
        detalle.dias++
        out.guardados++
      }
      out.autos.push(detalle)
      if (out.truncado) break
    }

    await supabase.from('strix_sesion')
      .update({ ultimo_ok: new Date().toISOString(), ultimo_error: null })
      .eq('user_id', ses.user_id)
  } catch (e) {
    // Nunca se borra nada ante un error: los datos ya guardados quedan como están.
    const mensaje = e instanceof StrixError ? e.message : 'Error inesperado: ' + e.message
    out.error = mensaje
    await supabase.from('strix_sesion')
      .update({ ultimo_error: mensaje.slice(0, 300) })
      .eq('user_id', ses.user_id)
    if (e instanceof StrixError && e.reautenticar) await avisarSesionVencida(supabase, ses.user_id, mensaje)
  }
  return out
}

// Aviso visible cuando hay que volver a capturar el refresh token: sin esto el
// job queda mudo y los km se congelan sin que nadie se entere.
async function avisarSesionVencida(supabase, userId, motivo) {
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return
    webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY)
    const { data: subs } = await supabase.from('push_subscriptions').select('subscription').eq('user_id', userId)
    for (const s of subs || []) {
      try {
        await webpush.sendNotification(JSON.parse(s.subscription), JSON.stringify({
          title: 'Strix: dejaron de llegar los kilómetros',
          // El motivo concreto, porque no siempre es el token
          body: (motivo || 'Revisá la configuración de Strix.').slice(0, 160),
          tag: 'strix-sesion',
        }))
      } catch { /* una suscripción muerta no debe tumbar el job */ }
    }
  } catch { /* el aviso es best-effort */ }
}
