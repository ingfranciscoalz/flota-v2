-- ============================================================
-- FLOTA — ADDENDUM 7: el aviso de Strix dice qué pasó
-- Ejecutar en: Supabase → SQL Editor
-- NO borra datos. Se puede correr más de una vez.
--
-- strix_estado() devolvía sólo "hay error: sí/no", y la app mostraba
-- siempre "hay que renovar la sesión". Pero la causa más común no es
-- la sesión sino la credencial del cliente mal cargada, que se
-- arregla de una forma completamente distinta. Ahora viaja el motivo.
--
-- Los mensajes de error del cliente nunca incluyen tokens, así que
-- es seguro mostrarlos.
-- ============================================================

-- CREATE OR REPLACE no alcanza: Postgres no deja cambiar el tipo de retorno
-- de una función existente (42P13). Hay que borrarla y volver a crearla.
DROP FUNCTION IF EXISTS strix_estado();

CREATE FUNCTION strix_estado()
RETURNS TABLE (ultimo_ok TIMESTAMPTZ, hay_error BOOLEAN, motivo TEXT)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT s.ultimo_ok, s.ultimo_error IS NOT NULL, s.ultimo_error
  FROM strix_sesion s
  WHERE s.user_id = auth.uid();
$$;

-- Verificar
SELECT * FROM strix_estado();
