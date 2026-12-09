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

-- 5. Todo escritor, de hoy y de mañana, deja su caso con negocio sin tener que mandarlo (un solo lugar).
CREATE OR REPLACE FUNCTION money_anomaly_fill_venue() RETURNS trigger AS $$
BEGIN
  IF NEW."venueId" IS NULL THEN
    NEW."venueId" := COALESCE(
      NULLIF(NEW."expectedState"->>'venueId', ''),
      NULLIF(NEW."observedState"->>'venueId', ''),
      (SELECT r."venueId" FROM "Reservation" r WHERE r.id = NEW."reservationId")
    );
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
