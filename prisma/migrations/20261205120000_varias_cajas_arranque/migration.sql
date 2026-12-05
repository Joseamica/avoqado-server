-- Varias cajas por sucursal, arranque (spec 2026-12-03, D-M18; hz:de3ca3e4:D1). SÓLO DATOS: no cambia el esquema.
-- Cada POS de una sucursal que NO usó caja en 30 días pasa a «Ninguna» (`sinCaja = true`); los demás aparatos se quedan en la
-- «Caja principal» (`cashRegisterId = NULL`, `sinCaja = false`), que es como están hoy. Es la MISMA regla que
-- `cajaPorDefectoDelNegocio` (src/services/shared/cajaPorDefecto.ts), por SUCURSAL y no por aparato (vc-r1 #11: la columna
-- `Payment.createdByDeviceUid` nació el 30-nov sin relleno). «Usó caja» = una `CashDrawerSession` de cualquier caja que siga
-- abierta, o que se abrió o se cerró en los últimos 30 días.
-- El corte va en UTC explícito (`NOW() AT TIME ZONE 'UTC'`): las columnas guardan UTC y la sesión local está en
-- America/Mexico_City (Codex r1 #10).
-- Idempotente y sin tocar lo ya elegido: sólo cambia un POS que sigue en la principal (`cashRegisterId IS NULL AND NOT sinCaja`) y
-- que nadie dejó ahí a propósito: si la bitácora tiene un cambio de caja de ese aparato (elegido en su ficha o al abrir la
-- principal), se respeta aunque se vuelva a correr (Codex vc-codigo-r1 #7).
-- No mueve `updatedAt`. Rollback (no se corre): no hay uno exacto; `sinCaja` nació en false en la migración anterior.
UPDATE "Terminal" AS t
SET "sinCaja" = true
WHERE t."type" IN ('POS_ANDROID', 'POS_IOS', 'POS_DESKTOP')
  AND t."cashRegisterId" IS NULL
  AND t."sinCaja" = false
  AND NOT EXISTS (
    SELECT 1
    FROM "ActivityLog" AS a
    WHERE a."entity" = 'Terminal'
      AND a."entityId" = t."id"
      AND a."action" = 'TERMINAL_CASH_REGISTER_CHANGED'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "CashDrawerSession" AS s
    WHERE s."venueId" = t."venueId"
      AND (
        s."status" = 'OPEN'
        OR s."openedAt" >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days'
        OR s."closedAt" >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days'
      )
  );
