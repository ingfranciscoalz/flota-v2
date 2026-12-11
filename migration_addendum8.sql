-- ============================================================
-- FLOTA — ADDENDUM 8: comprobantes por WhatsApp + web del chofer
-- Ejecutar en: Supabase → SQL Editor
-- NO borra datos. Se puede correr más de una vez.
--
-- IMPORTANTE: correr esto DESPUÉS de que la versión nueva de la app
-- esté publicada en Vercel. El último bloque pasa la carpeta de
-- comprobantes a privada, y la versión vieja de la app usa links
-- públicos que dejan de andar.
-- ============================================================

-- 1) Datos nuevos del chofer
ALTER TABLE choferes ADD COLUMN IF NOT EXISTS telefono     TEXT;
ALTER TABLE choferes ADD COLUMN IF NOT EXISTS portal_token TEXT;
ALTER TABLE choferes ADD COLUMN IF NOT EXISTS deuda_desde  DATE;
CREATE UNIQUE INDEX IF NOT EXISTS choferes_portal_token_idx ON choferes(portal_token) WHERE portal_token IS NOT NULL;

-- Desde qué día se le cuenta la deuda. A los choferes que ya existen se
-- les pone el 1° de este mes (lo mismo que mira el Resumen); después se
-- puede cambiar a mano en Autos y choferes.
UPDATE choferes SET deuda_desde = date_trunc('month', now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
WHERE deuda_desde IS NULL;
ALTER TABLE choferes ALTER COLUMN deuda_desde SET DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date;

-- 2) Un día puede quedar cargado por WhatsApp
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'turnos'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) ILIKE '%marcado_por%'
  LOOP
    EXECUTE format('ALTER TABLE turnos DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE turnos ADD CONSTRAINT turnos_marcado_por_check
  CHECK (marcado_por IN ('dueno', 'chofer', 'whatsapp'));

-- 3) Cada comprobante que llega por WhatsApp
CREATE TABLE IF NOT EXISTS pagos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  chofer_id       UUID REFERENCES choferes(id) ON DELETE SET NULL,
  telefono        TEXT,
  fecha_pago      DATE,
  monto           NUMERIC,
  nro_operacion   TEXT,
  destino         TEXT,
  medio           TEXT,
  archivo_path    TEXT,
  media_sha256    TEXT,
  wa_message_id   TEXT UNIQUE,
  estado          TEXT NOT NULL DEFAULT 'revision' CHECK (estado IN ('aplicado', 'revision', 'descartado')),
  motivo_revision TEXT,
  asignacion      JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pagos_user_estado_idx ON pagos(user_id, estado);
CREATE INDEX IF NOT EXISTS pagos_sha_idx ON pagos(user_id, media_sha256);
CREATE INDEX IF NOT EXISTS pagos_nro_idx ON pagos(user_id, nro_operacion);
ALTER TABLE pagos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own ON pagos;
CREATE POLICY own ON pagos FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- 4) Qué número de WhatsApp Business es de qué cuenta de FLOTA
CREATE TABLE IF NOT EXISTS whatsapp_numeros (
  phone_number_id TEXT PRIMARY KEY,
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE whatsapp_numeros ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own ON whatsapp_numeros;
CREATE POLICY own ON whatsapp_numeros FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
-- Para registrar tu número (reemplazá los dos valores):
-- INSERT INTO whatsapp_numeros (phone_number_id, user_id)
-- VALUES ('<Phone number ID de Meta>', (SELECT id FROM auth.users WHERE email = '<tu mail>'));

-- Opcional: cuentas donde cobrás. Si un comprobante va a otro destinatario,
-- queda para revisar. Nombres, alias o CVU separados por coma:
-- INSERT INTO config (user_id, clave, valor)
-- VALUES ((SELECT id FROM auth.users WHERE email = '<tu mail>'), 'cuentas_cobro', '<tu nombre>, <alias lemon>, <alias naranja x>, <alias icbc>');

-- 5) Carpeta de comprobantes privada
-- Saca los permisos de lectura que dejaban ver los archivos a cualquiera
-- y deja leer sólo al dueño de la flota y al chofer de esa carpeta.
UPDATE storage.buckets SET public = false WHERE id = 'comprobantes';

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies
           WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
             AND coalesce(qual, '') ILIKE '%comprobantes%'
  LOOP
    EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
  END LOOP;
END $$;

CREATE POLICY comprobantes_leer ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'comprobantes' AND EXISTS (
    SELECT 1 FROM choferes c
    WHERE c.id::text = (storage.foldername(name))[1]
      AND (c.user_id = auth.uid() OR c.chofer_user_id = auth.uid())
  )
);

-- Verificar: la carpeta tiene que decir public = false, y abajo no tiene
-- que quedar ninguna regla de lectura con "true" a secas.
SELECT id, public FROM storage.buckets WHERE id = 'comprobantes';
SELECT policyname, cmd, roles, qual FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects';
