-- ============================================================
-- FLOTA — ADDENDUM 6: kilómetros desde el rastreador Strix
-- Ejecutar en: Supabase → SQL Editor
-- NO borra datos. Se puede correr más de una vez.
-- ============================================================


-- ── 1. Patente ───────────────────────────────────────────────
-- Strix identifica los vehículos por patente (info.domain), así que hace
-- falta guardarla para poder cruzarlos con los autos de la app.
ALTER TABLE autos ADD COLUMN IF NOT EXISTS patente TEXT;
CREATE INDEX IF NOT EXISTS idx_autos_patente ON autos(user_id, patente);

-- Cruce deducido de los odómetros (app vs Strix al 2026-12-02):
--   Siena Gris    202.000 km  ↔  AA200HE  ~203.900  Fiat Grand Siena
--   Prisma Negro  270.000 km  ↔  AD559RJ  ~271.276  Chevrolet Prisma
--   Prisma Blanco 203.000 km  ↔  AE004DM       —    Chevrolet blanco
-- Los modelos y los kilometrajes cierran; los colores que informa Strix no
-- coinciden con los nombres de la app. VERIFICAR con el paso 5.
UPDATE autos SET patente = 'AA200HE' WHERE nombre = 'Siena Gris'    AND patente IS NULL;
UPDATE autos SET patente = 'AD559RJ' WHERE nombre = 'Prisma Negro'  AND patente IS NULL;
UPDATE autos SET patente = 'AE004DM' WHERE nombre = 'Prisma Blanco' AND patente IS NULL;


-- ── 2. Kilómetros recorridos por día ─────────────────────────
-- Se guarda auto_id y no la patente: la patente sirve sólo para cruzar al
-- momento de traer los datos, y así un cambio de chapa no parte el historial.
CREATE TABLE IF NOT EXISTS km_diarios (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  auto_id        UUID REFERENCES autos(id)      ON DELETE CASCADE NOT NULL,
  fecha          DATE    NOT NULL,
  km             NUMERIC NOT NULL,
  fuente         TEXT    NOT NULL DEFAULT 'strix',
  -- El día en curso se puede guardar marcado como parcial; el job diario
  -- sólo escribe días cerrados.
  parcial        BOOLEAN NOT NULL DEFAULT FALSE,
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (auto_id, fecha)
);

ALTER TABLE km_diarios ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "own" ON km_diarios;
CREATE POLICY "own" ON km_diarios FOR ALL TO authenticated
  USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE INDEX IF NOT EXISTS idx_km_diarios_fecha ON km_diarios(user_id, fecha);


-- ── 3. Sesión de Strix ───────────────────────────────────────
-- El refresh_token ROTA en cada llamada: cada respuesta de /oauth/token trae
-- uno nuevo y el anterior muere. Por eso no puede vivir en una variable de
-- entorno — tiene que estar donde el job pueda escribirlo.
--
-- Sin políticas RLS: queda accesible sólo con la service role key, que vive
-- en Vercel y nunca llega al navegador. Mismo criterio que la tabla backups.
CREATE TABLE IF NOT EXISTS strix_sesion (
  user_id        UUID REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  refresh_token  TEXT NOT NULL,
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Para que la app pueda avisar "hay que renovar la sesión" sin exponer nada
  ultimo_ok      TIMESTAMPTZ,
  ultimo_error   TEXT
);
ALTER TABLE strix_sesion ENABLE ROW LEVEL SECURITY;


-- ── 4. Aviso de sesión vencida, legible desde la app ─────────
-- La app (cliente, con RLS) no puede leer strix_sesion. Esta función expone
-- sólo si la sesión está sana, sin revelar el token.
CREATE OR REPLACE FUNCTION strix_estado()
RETURNS TABLE (ultimo_ok TIMESTAMPTZ, hay_error BOOLEAN)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT s.ultimo_ok, s.ultimo_error IS NOT NULL
  FROM strix_sesion s
  WHERE s.user_id = auth.uid();
$$;


-- ── 5. Verificar ─────────────────────────────────────────────
-- Las patentes tienen que corresponderse con los autos correctos.
SELECT a.nombre, a.patente, k.kms_actuales AS odometro_app
FROM autos a
LEFT JOIN kms k ON k.auto_id = a.id
ORDER BY a.patente NULLS LAST, a.nombre;
