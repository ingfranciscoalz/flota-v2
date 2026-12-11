// api/whatsapp.js — Recibe los comprobantes que los choferes mandan por
// WhatsApp, los lee con Claude y los carga en el calendario.
//
// Cómo funciona un pago:
//   1. El chofer manda la foto o el PDF al número de WhatsApp Business.
//   2. Se reconoce al chofer por su teléfono (cargado en Autos y choferes).
//   3. Claude lee monto, fecha y número de operación.
//   4. Si todo cierra, el monto se aplica al día más viejo que debe; si no
//      alcanza, el día queda parcial, y si sobra, sigue con los siguientes.
//   5. Se le contesta al chofer con lo que quedó cargado, su deuda y el link
//      a su cuenta. Si algo no cierra, va a "Comprobantes a revisar".
//
// Variables de entorno:
//   VITE_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (ya existen)
//   WHATSAPP_VERIFY_TOKEN   una palabra secreta inventada, la misma que en Meta
//   WHATSAPP_APP_SECRET     App Secret de la app de Meta (firma de los avisos)
//   WHATSAPP_TOKEN          token permanente del usuario de sistema de Meta
//   ANTHROPIC_API_KEY       para leer los comprobantes
//   APP_URL                 opcional, por defecto https://flota-v2.vercel.app
//   VAPID_*                 opcional, para el aviso al dueño

import webpush from 'web-push'
import { createClient } from '@supabase/supabase-js'
import { leerCuerpo, firmaValida, mismoTelefono, bajarArchivo, responder } from './_whatsapp.js'
import { leerComprobante } from './_comprobante.js'
import { cargarCuenta, asegurarPortalToken, linkPortal, pesos, fechaCorta } from './_cuenta.js'
import { asignarPago, hoyAR, sumarDias, guardarComprobantes } from '../src/deuda.js'

export const config = { maxDuration: 60 }

// Se pueden reemplazar en las pruebas
export const deps = { createClient, bajarArchivo, responder, leerComprobante }

const MAX_DIAS_VIEJO = 7
const MAX_VECES_TARIFA = 10

export default async function handler(req, res) {
  if (req.method === 'GET') {
    const q = req.query || {}
    if (q['hub.mode'] === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN && q['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN) {
      return res.status(200).send(q['hub.challenge'])
    }
    return res.status(403).send('forbidden')
  }
  if (req.method !== 'POST') return res.status(405).end()

  const crudo = await leerCuerpo(req)
  if (!firmaValida(crudo, req.headers['x-hub-signature-256'], process.env.WHATSAPP_APP_SECRET)) {
    return res.status(401).send('firma inválida')
  }

  let aviso
  try { aviso = JSON.parse(crudo.toString('utf8')) } catch { return res.status(400).end() }

  const supabase = deps.createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  for (const entry of aviso.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {}
      const phoneNumberId = v.metadata?.phone_number_id
      for (const msg of v.messages || []) {
        try {
          await procesarMensaje(supabase, phoneNumberId, msg)
        } catch (e) {
          console.error('whatsapp: mensaje', msg.id, e)
        }
      }
    }
  }
  // Siempre 200: si no, Meta reintenta el mismo aviso una y otra vez.
  return res.status(200).json({ ok: true })
}

async function procesarMensaje(supabase, phoneNumberId, msg) {
  const token = process.env.WHATSAPP_TOKEN
  const { data: numero } = await supabase.from('whatsapp_numeros').select('user_id').eq('phone_number_id', phoneNumberId).maybeSingle()
  if (!numero) return // número que no es de ninguna flota
  const userId = numero.user_id
  const contestar = texto => deps.responder(phoneNumberId, msg.from, texto, token).catch(e => console.error('whatsapp: respuesta', e))

  const chofer = await buscarChofer(supabase, userId, msg.from)

  if (msg.type === 'text') {
    if (!chofer) return contestar('Hola. No tengo este número cargado como chofer. Pedile al dueño de la flota que lo agregue.')
    const t = (msg.text?.body || '').toLowerCase()
    if (/deud|saldo|debo|cuenta|link|estado/.test(t)) return contestar(await resumenChofer(supabase, chofer))
    return contestar('Mandame la foto o el PDF del comprobante y lo cargo. Para ver tu cuenta escribí "deuda".')
  }

  const media = msg.type === 'image' ? msg.image : msg.type === 'document' ? msg.document : null
  if (!media) return contestar('Mandame el comprobante como foto o PDF.')
  const esPdf = media.mime_type === 'application/pdf'
  if (!esPdf && !String(media.mime_type || '').startsWith('image/')) return contestar('Ese archivo no lo puedo leer. Mandalo como foto o PDF.')

  // Primero se anota el mensaje, así un reintento de Meta no lo carga dos veces.
  const { data: pago, error: errIns } = await supabase.from('pagos').insert({
    user_id: userId, chofer_id: chofer?.id || null, telefono: msg.from,
    wa_message_id: msg.id, estado: 'revision', motivo_revision: 'procesando',
  }).select('id').single()
  if (errIns) {
    if (errIns.code === '23505') return // ya procesado
    throw errIns
  }

  const marcarRevision = async (motivo, extra = {}) => {
    await supabase.from('pagos').update({ estado: 'revision', motivo_revision: motivo, ...extra }).eq('id', pago.id)
    await avisarDueno(supabase, userId, chofer, motivo)
    await contestar('Recibí tu comprobante. Lo revisa el dueño de la flota y queda cargado cuando lo apruebe.')
  }

  // Bajar y guardar el archivo
  const archivo = await deps.bajarArchivo(media.id, token)
  const sha = archivo.sha256 || media.sha256 || null
  const ext = esPdf ? 'pdf' : (archivo.mime || '').includes('png') ? 'png' : 'jpg'
  const carpeta = chofer ? chofer.id : `u_${userId}`
  const path = `${carpeta}/${hoyAR()}_wa_${pago.id.slice(0, 8)}.${ext}`
  const { error: errUp } = await supabase.storage.from('comprobantes').upload(path, archivo.buffer, { contentType: archivo.mime || media.mime_type, upsert: false })
  if (errUp) throw new Error('storage: ' + errUp.message)
  await supabase.from('pagos').update({ archivo_path: path, media_sha256: sha }).eq('id', pago.id)

  if (!chofer) return marcarRevision('Número que no está cargado en ningún chofer')

  // Leer el comprobante
  let leido
  try {
    leido = await deps.leerComprobante(archivo.buffer, esPdf ? 'application/pdf' : archivo.mime)
  } catch (e) {
    console.error('whatsapp: lectura', e)
    return marcarRevision('No se pudo leer el comprobante')
  }
  const datos = {
    fecha_pago: /^\d{4}-\d{2}-\d{2}$/.test(leido.fecha || '') ? leido.fecha : null,
    monto: Number(leido.monto) > 0 ? Math.round(Number(leido.monto)) : null,
    nro_operacion: leido.nro_operacion ? String(leido.nro_operacion).trim().slice(0, 80) : null,
    destino: [leido.destinatario_nombre, leido.destinatario_cuenta].filter(Boolean).join(' · ').slice(0, 200) || null,
    medio: leido.medio ? String(leido.medio).slice(0, 60) : null,
  }
  await supabase.from('pagos').update(datos).eq('id', pago.id)

  const cuenta = await cargarCuenta(supabase, chofer)
  const motivo = await motivoRevision(supabase, userId, pago.id, sha, leido, datos, cuenta)
  if (motivo) return marcarRevision(motivo)

  const resultado = await aplicarPago(supabase, chofer, cuenta, datos.monto, path)
  await supabase.from('pagos').update({ estado: 'aplicado', motivo_revision: null, asignacion: resultado.asignacion }).eq('id', pago.id)
  return contestar(await textoAplicado(supabase, chofer, datos.monto, resultado))
}

async function buscarChofer(supabase, userId, telefono) {
  const { data } = await supabase.from('choferes')
    .select('id, user_id, nombre, auto_id, telefono, portal_token, deuda_desde, activo, desactivado_en')
    .eq('user_id', userId).not('telefono', 'is', null)
  const candidatos = (data || []).filter(c => c.activo !== false && mismoTelefono(c.telefono, telefono))
  return candidatos.length === 1 ? candidatos[0] : null
}

function normalizar(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim()
}

async function motivoRevision(supabase, userId, pagoId, sha, leido, datos, cuenta) {
  if (!leido.es_comprobante) return 'No parece un comprobante de pago'
  if (!leido.legible || !datos.monto) return 'No se lee bien el monto o la fecha'
  if (!cuenta.auto) return 'El chofer no tiene auto asignado'

  if (sha) {
    const { data } = await supabase.from('pagos').select('id').eq('user_id', userId).eq('media_sha256', sha).neq('id', pagoId).neq('estado', 'descartado').limit(1)
    if (data?.length) return 'Este archivo ya se había mandado antes'
  }
  if (datos.nro_operacion) {
    const { data } = await supabase.from('pagos').select('id').eq('user_id', userId).eq('nro_operacion', datos.nro_operacion).neq('id', pagoId).neq('estado', 'descartado').limit(1)
    if (data?.length) return `El número de operación ${datos.nro_operacion} ya se había cargado`
  }
  const hoy = hoyAR()
  if (!datos.fecha_pago) return 'No se lee la fecha del comprobante'
  if (datos.fecha_pago > sumarDias(hoy, 1)) return `La fecha del comprobante (${datos.fecha_pago}) es futura`
  if (datos.fecha_pago < sumarDias(hoy, -MAX_DIAS_VIEJO)) return `El comprobante es viejo (${datos.fecha_pago})`
  if (datos.monto > cuenta.tarifa * MAX_VECES_TARIFA) return `Monto muy alto (${pesos(datos.monto)})`

  // Cuentas donde cobrás: config "cuentas_cobro", palabras separadas por coma
  // (nombre, alias, CVU). Si está cargada, el destinatario tiene que coincidir.
  const cuentas = String(cuenta.cfg.cuentas_cobro || '').split(',').map(normalizar).filter(Boolean)
  if (cuentas.length) {
    const destino = normalizar(datos.destino).replace(/\s/g, '')
    const coincide = cuentas.some(c => destino.includes(c.replace(/\s/g, '')))
    if (!coincide) return `La plata no parece ir a tu cuenta (${datos.destino || 'sin destinatario'})`
  }
  return null
}

// Aplica el monto desde el día más viejo que se debe. Lo usa también la app
// cuando aprobás un comprobante que estaba en revisión (misma lógica en el navegador).
async function aplicarPago(supabase, chofer, cuenta, monto, path) {
  const { asignacion, sobrante } = asignarPago({
    monto, desde: cuenta.desde, pagados: cuenta.pagados, francos: cuenta.francos,
    francoWeekday: cuenta.francoWeekday, tarifa: cuenta.tarifa,
  })
  if (asignacion.length) {
    const filas = asignacion.map(a => ({
      user_id: chofer.user_id, chofer_id: chofer.id, fecha: a.fecha, monto: a.total,
      comprobante_url: guardarComprobantes([...(cuenta.comprobantes.get(a.fecha) || []), path]),
      marcado_por: 'whatsapp',
    }))
    const { error } = await supabase.from('turnos').upsert(filas, { onConflict: 'chofer_id,fecha' })
    if (error) throw new Error('turnos: ' + error.message)
  }
  return { asignacion, sobrante }
}

async function textoAplicado(supabase, chofer, monto, { asignacion, sobrante }) {
  const cuenta = await cargarCuenta(supabase, chofer)
  const lineas = [`Listo, cargué ${pesos(monto)}.`]
  for (const a of asignacion) {
    lineas.push(`- ${fechaCorta(a.fecha)}: ${a.total >= cuenta.tarifa ? 'completo' : `parcial, ${pesos(a.total)} de ${pesos(cuenta.tarifa)}`}`)
  }
  if (sobrante > 0) lineas.push(`Sobraron ${pesos(sobrante)} que no pude asignar. Lo ve el dueño.`)
  lineas.push(cuenta.estado.deuda > 0 ? `Deuda hasta ayer: ${pesos(cuenta.estado.deuda)}.` : 'Estás al día.')
  const token = await asegurarPortalToken(supabase, chofer)
  lineas.push(`Tu cuenta: ${linkPortal(token)}`)
  return lineas.join('\n')
}

async function resumenChofer(supabase, chofer) {
  const cuenta = await cargarCuenta(supabase, chofer)
  const token = await asegurarPortalToken(supabase, chofer)
  const { deuda, debe } = cuenta.estado
  const texto = deuda > 0
    ? `Debés ${pesos(deuda)} (${debe.length} ${debe.length === 1 ? 'día' : 'días'}, el más viejo ${fechaCorta(debe[0].fecha)}).`
    : 'Estás al día.'
  return `${texto}\nTu cuenta con los comprobantes: ${linkPortal(token)}`
}

async function avisarDueno(supabase, userId, chofer, motivo) {
  try {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return
    webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY)
    const { data: subs } = await supabase.from('push_subscriptions').select('subscription').eq('user_id', userId)
    for (const s of subs || []) {
      try {
        await webpush.sendNotification(JSON.parse(s.subscription), JSON.stringify({
          title: `Comprobante a revisar${chofer ? ': ' + chofer.nombre : ''}`,
          body: motivo.slice(0, 160),
          tag: 'comprobante-revision',
        }))
      } catch { /* suscripción vencida */ }
    }
  } catch { /* el aviso es best-effort */ }
}

