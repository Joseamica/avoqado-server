-- Bandeja de casos de dinero (hz:38974bf4:D2): cada alerta de dinero es un caso con negocio, responsable y plazo.
-- Sin columnas para la llave: «regla + objeto» ya es el único (stripeEventId, category).

-- 1. Columnas. `dueAt` nace SIN default para que los casos ya cerrados no reciban un plazo.
ALTER TABLE "MoneyAnomaly"
  ADD COLUMN "resolutionKind" TEXT,
  ADD COLUMN "venueId" TEXT,
  ADD COLUMN "amount" DECIMAL(12,2),
  ADD COLUMN "owner" TEXT NOT NULL DEFAULT 'Avoqado',
  ADD COLUMN "dueAt" TIMESTAMP(3),
  ADD COLUMN "escalatedAt" TIMESTAMP(3);

-- 2. El negocio de lo que ya existe: del estado esperado, del observado o de la reserva.
UPDATE "MoneyAnomaly" m
SET "venueId" = COALESCE(
  NULLIF(m."expectedState"->>'venueId', ''),
  NULLIF(m."observedState"->>'venueId', ''),
  (SELECT r."venueId" FROM "Reservation" r WHERE r.id = m."reservationId")
)
WHERE m."venueId" IS NULL;

-- 2b. El monto de las alertas que ya lo guardan exacto en pesos (texto con 2 decimales). Sólo si es un monto válido: un texto
--     que no lo es (o no cabe en DECIMAL(12,2)) deja el monto vacío y la persona ve el detalle. La misma regla está en el disparador.
CREATE OR REPLACE FUNCTION money_anomaly_pesos(t text) RETURNS numeric AS $$
  SELECT CASE WHEN t ~ '^\d{1,10}(\.\d{1,2})?$' THEN t::numeric END
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION money_anomaly_amount(category text, expected jsonb, observed jsonb) RETURNS numeric AS $$
  SELECT CASE category
    WHEN 'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE'
      THEN COALESCE(money_anomaly_pesos(observed->>'amountReceived'), money_anomaly_pesos(expected->>'amount'))
    WHEN 'RESERVATION_CHECKOUT_STUCK' THEN money_anomaly_pesos(observed->>'depositAmount')
    WHEN 'ONLINE_ORDER_CARD_REFUND_REVERSED' THEN money_anomaly_pesos(observed->>'amount')
    WHEN 'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO' THEN money_anomaly_pesos(observed->>'amount')
    WHEN 'GIFT_CARD_REFUND_WITHOUT_CANCEL' THEN money_anomaly_pesos(observed->>'monto')
  END
$$ LANGUAGE sql IMMUTABLE;

UPDATE "MoneyAnomaly" m
SET amount = money_anomaly_amount(m.category, m."expectedState", m."observedState")
WHERE m.amount IS NULL
  AND m.category IN ('ONLINE_ORDER_CARD_CAPTURED_OUTSIDE', 'RESERVATION_CHECKOUT_STUCK', 'ONLINE_ORDER_CARD_REFUND_REVERSED',
                     'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO', 'GIFT_CARD_REFUND_WITHOUT_CANCEL');

-- 2c. El código viejo CERRABA «la devolución del depósito está tardando» cuando Stripe la rechazaba («No se pudo devolver: …»),
--     aunque el depósito siguiera sin devolverse. Se reabren los que siguen así (devolución FALLIDA y depósito PAGADO), con el
--     motivo en lo observado. Va antes del paso 3, que les pone el plazo de lo abierto. Si la reserva ya tiene ABIERTO el caso del
--     depósito cobrado sobre una reserva cancelada, ése ya lleva el dinero que se debe y éste no se reabre (no van dos veces).
UPDATE "MoneyAnomaly" m
SET "observedState" = m."observedState" || jsonb_build_object(
      'refundStatus', 'FAILED', 'motivo', regexp_replace(m.resolution, '^No se pudo devolver: ?', '')),
    "resolvedAt" = NULL, "resolvedBy" = NULL, resolution = NULL, "resolutionKind" = NULL
FROM "Reservation" r
WHERE r.id = m."reservationId"
  AND m.category = 'DEPOSIT_REFUND_TAKING_LONG' AND m."resolvedBy" = 'SYSTEM' AND m.resolution LIKE 'No se pudo devolver:%'
  AND r."refundStatus" = 'FAILED' AND r."depositStatus" = 'PAID'
  AND NOT EXISTS (
    SELECT 1 FROM "MoneyAnomaly" c
    WHERE c."reservationId" = m."reservationId" AND c.category = 'DEPOSIT_PAID_ON_CANCELLED_RESERVATION' AND c."resolvedAt" IS NULL
  );

-- 3. El plazo de lo abierto empieza hoy (no vencen todos de golpe). Después, el default para lo nuevo. Hora UTC: la columna
--    es `timestamp without time zone` en UTC y la base local corre en America/Mexico_City.
UPDATE "MoneyAnomaly" SET "dueAt" = timezone('utc'::text, now()) + '3 days'::interval WHERE "resolvedAt" IS NULL;
ALTER TABLE "MoneyAnomaly" ALTER COLUMN "dueAt" SET DEFAULT (timezone('utc'::text, now()) + '3 days'::interval);

-- 4. Los cierres automáticos que sí eran una devolución confirmada.
UPDATE "MoneyAnomaly"
SET "resolutionKind" = 'DEVUELTO'
WHERE "resolvedBy" = 'SYSTEM'
  AND "resolutionKind" IS NULL
  AND ("resolution" LIKE 'Depósito devuelto%' OR "resolution" LIKE 'Devuelto solo%');

-- 5. Todo escritor, de hoy y de mañana, deja su caso con negocio (y el monto, donde ya lo guarda) sin tener que mandarlo.
CREATE OR REPLACE FUNCTION money_anomaly_fill_venue() RETURNS trigger AS $$
BEGIN
  IF NEW."venueId" IS NULL THEN
    NEW."venueId" := COALESCE(
      NULLIF(NEW."expectedState"->>'venueId', ''),
      NULLIF(NEW."observedState"->>'venueId', ''),
      (SELECT r."venueId" FROM "Reservation" r WHERE r.id = NEW."reservationId")
    );
  END IF;
  IF NEW.amount IS NULL THEN
    NEW.amount := money_anomaly_amount(NEW.category, NEW."expectedState", NEW."observedState");
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER money_anomaly_fill_venue
BEFORE INSERT ON "MoneyAnomaly"
FOR EACH ROW EXECUTE FUNCTION money_anomaly_fill_venue();

-- 6. La lista del SUPERADMIN: abiertos por plazo, y por negocio.
CREATE INDEX "MoneyAnomaly_resolvedAt_dueAt_idx" ON "MoneyAnomaly"("resolvedAt", "dueAt");
CREATE INDEX "MoneyAnomaly_venueId_idx" ON "MoneyAnomaly"("venueId");
