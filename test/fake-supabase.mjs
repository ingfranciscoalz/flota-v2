// Base en memoria con lo justo del cliente de Supabase que usan las funciones.
export function fakeSupabase(tablas) {
  const db = Object.fromEntries(Object.entries(tablas).map(([k, v]) => [k, v.map(r => ({ ...r }))]))
  const subidos = []
  let seq = 1
  function q(tabla) {
    const filtros = []
    let op = 'select', valores = null, opciones = {}, limite = null, single = null
    const api = {
      select() { return api },
      eq(c, v) { filtros.push(r => r[c] === v); return api },
      neq(c, v) { filtros.push(r => r[c] !== v); return api },
      gte(c, v) { filtros.push(r => r[c] >= v); return api },
      not(c, _op, v) { filtros.push(r => r[c] !== null && r[c] !== undefined); return api },
      order() { return api },
      limit(n) { limite = n; return api },
      insert(v) { op = 'insert'; valores = v; return api },
      update(v) { op = 'update'; valores = v; return api },
      upsert(v, o) { op = 'upsert'; valores = v; opciones = o; return api },
      maybeSingle() { single = 'maybe'; return api },
      single() { single = 'one'; return api },
      then(ok, err) { return Promise.resolve(ejecutar()).then(ok, err) },
    }
    function ejecutar() {
      db[tabla] ||= []
      const filas = db[tabla]
      if (op === 'insert') {
        const lista = (Array.isArray(valores) ? valores : [valores]).map(v => ({ id: `id-${seq++}-xxxxxxxx`, ...v }))
        for (const f of lista) {
          if (f.wa_message_id && filas.some(x => x.wa_message_id === f.wa_message_id)) return { data: null, error: { code: '23505', message: 'dup' } }
        }
        filas.push(...lista)
        return { data: single ? lista[0] : lista, error: null }
      }
      if (op === 'update') {
        for (const f of filas.filter(r => filtros.every(fn => fn(r)))) Object.assign(f, valores)
        return { data: null, error: null }
      }
      if (op === 'upsert') {
        const claves = opciones.onConflict.split(',')
        for (const v of valores) {
          const ex = filas.find(r => claves.every(k => r[k] === v[k]))
          if (ex) Object.assign(ex, v); else filas.push({ id: `id-${seq++}`, ...v })
        }
        return { data: null, error: null }
      }
      let res = filas.filter(r => filtros.every(fn => fn(r)))
      if (limite) res = res.slice(0, limite)
      if (single) return { data: res[0] || null, error: null }
      return { data: res, error: null }
    }
    return api
  }
  return {
    db, subidos,
    from: q,
    storage: { from: () => ({ upload: async (path) => { subidos.push(path); return { data: { path }, error: null } } }) },
  }
}
