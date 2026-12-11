// api/_whatsapp.js — Ayudas para hablar con la API de WhatsApp Cloud (Meta).

import crypto from 'node:crypto'

const GRAPH = 'https://graph.facebook.com/v21.0'

export async function leerCuerpo(req) {
  const partes = []
  for await (const parte of req) partes.push(typeof parte === 'string' ? Buffer.from(parte) : parte)
  return Buffer.concat(partes)
}

// Meta firma cada aviso con el App Secret. Sin firma válida, se descarta.
export function firmaValida(crudo, firma, secreto) {
  if (!secreto || !firma || !firma.startsWith('sha256=')) return false
  const esperada = 'sha256=' + crypto.createHmac('sha256', secreto).update(crudo).digest('hex')
  const a = Buffer.from(esperada)
  const b = Buffer.from(firma)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// Deja sólo los 10 dígitos de un celular argentino (área + número), sin 54,
// sin el 9 de celulares ni el 0. WhatsApp manda "5493511234567". Si el
// chofer quedó cargado con el 15, la comparación por los últimos 7 dígitos lo cubre.
export function normalizarTelefono(t) {
  let d = String(t || '').replace(/\D/g, '')
  if (d.startsWith('54')) d = d.slice(2)
  if (d.startsWith('9') && d.length === 11) d = d.slice(1)
  if (d.startsWith('0')) d = d.slice(1)
  return d
}

export function mismoTelefono(a, b) {
  const x = normalizarTelefono(a)
  const y = normalizarTelefono(b)
  if (!x || !y) return false
  if (x === y) return true
  return x.length >= 7 && y.length >= 7 && x.slice(-7) === y.slice(-7)
}

async function graph(path, token, opciones = {}) {
  const r = await fetch(`${GRAPH}/${path}`, {
    ...opciones,
    headers: { Authorization: `Bearer ${token}`, ...(opciones.headers || {}) },
  })
  if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return r
}

export async function bajarArchivo(mediaId, token) {
  const info = await (await graph(mediaId, token)).json()
  // La URL del archivo vive en otro host de Meta y también pide el token.
  const r = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } })
  if (!r.ok) throw new Error(`No pude bajar el archivo (${r.status})`)
  return { buffer: Buffer.from(await r.arrayBuffer()), mime: info.mime_type, sha256: info.sha256 }
}

export async function responder(phoneNumberId, para, texto, token) {
  await graph(`${phoneNumberId}/messages`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: 'text',
      text: { body: texto.slice(0, 4000), preview_url: true },
    }),
  })
}
