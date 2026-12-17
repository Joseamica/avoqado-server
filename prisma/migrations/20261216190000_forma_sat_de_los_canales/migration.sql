-- hz:e1c9f36f:D4 (founder, 16-dic-2026): lo pagado dentro de una app de pedidos se factura con la 31 «Intermediario pagos» (RMF 2.7.1.37).
-- El tipo de pago que el CANAL crea solo nacía sin forma del SAT y su venta no se podía facturar. Desde esta versión nace con la 31
-- (`ensureDeliveryTenderType`); esto se la pone a los que ya existían.
--
-- Sólo los que nadie decidió: los creó el canal (la revisión 1 no tiene autor; la de uno hecho a mano sí) y nunca tuvieron forma en
-- ninguna revisión. Si el dueño le puso otra, o se la quitó, no se toca. Deliverect tampoco: todavía no revierte un pedido cancelado afuera.
-- Medido en producción el 16-dic: 1 tipo así.
--
-- El historial no se reescribe: se agrega una revisión, como al editarla en el panel. Estos tipos no salen en el punto de venta
-- (`showOnPos = false`), así que ninguna caja cobra con la revisión anterior. Los cobros ya hechos conservan su copia vacía y la factura
-- lee la forma de hoy (`formaDeclarada`). Correrla dos veces no cambia nada.
WITH del_canal AS (
  UPDATE "VenueTenderType" t
  SET "satFormaPago" = '31',
      "revision" = t."revision" + 1,
      "updatedAt" = (NOW() AT TIME ZONE 'UTC')
  WHERE t."satFormaPago" IS NULL
    AND t."systemKind" IS NULL
    AND t."showOnPos" = false
    AND t."normalizedName" IN ('rappi', 'uber eats', 'didi food')
    AND EXISTS (
      SELECT 1 FROM "VenueTenderTypeRevision" r WHERE r."tenderTypeId" = t."id" AND r."revision" = 1 AND r."createdBy" IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM "VenueTenderTypeRevision" r WHERE r."tenderTypeId" = t."id" AND r."satFormaPago" IS NOT NULL
    )
  RETURNING t.*
)
INSERT INTO "VenueTenderTypeRevision" (
  "id", "venueId", "tenderTypeId", "revision", "name", "countsAsPhysicalCash", "captureTip", "commissionPercent", "satFormaPago"
)
SELECT
  'c' || substr(md5(gen_random_uuid()::text), 1, 24),
  c."venueId", c."id", c."revision", c."name", c."countsAsPhysicalCash", c."captureTip", c."commissionPercent", c."satFormaPago"
FROM del_canal c;
