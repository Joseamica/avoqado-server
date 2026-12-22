-- Encender «abre la caja antes de cobrar» (hz:fb02e3e1:D2). SÓLO DATOS: no cambia el esquema.
-- Un POS que nació en «Ninguna» cuando su sucursal aún no usaba caja pasa a la «Caja principal» si la sucursal ya la usa. Desde esta
-- versión lo hace cada apertura (`fichasALaPrincipalAlAbrir`); esto cubre la caja que ya estaba abierta, o que se usó en los últimos
-- 30 días, al publicar. «Usó caja» es la MISMA regla que `cajaPorDefectoDelNegocio` y que `…_varias_cajas_arranque`.
-- No toca la «Ninguna» que eligió el dueño: la del último `TERMINAL_CASH_REGISTER_CHANGED` con motivo ELEGIDA. Idempotente.
-- Rollback (no se corre): poner `sinCaja = true` en los aparatos que se quieran regresar; no hay uno exacto.
UPDATE "Terminal" AS t
SET "sinCaja" = false
WHERE t."type" IN ('POS_ANDROID', 'POS_IOS', 'POS_DESKTOP')
  AND t."cashRegisterId" IS NULL
  AND t."sinCaja" = true
  AND 'ELEGIDA' IS DISTINCT FROM (
    SELECT a."data"->>'motivo'
    FROM "ActivityLog" AS a
    WHERE a."entity" = 'Terminal'
      AND a."entityId" = t."id"
      AND a."action" = 'TERMINAL_CASH_REGISTER_CHANGED'
    ORDER BY a."createdAt" DESC, a."id" DESC
    LIMIT 1
  )
  AND EXISTS (
    SELECT 1
    FROM "CashDrawerSession" AS s
    WHERE s."venueId" = t."venueId"
      AND (
        s."status" = 'OPEN'
        OR s."openedAt" >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days'
        OR s."closedAt" >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days'
      )
  );
