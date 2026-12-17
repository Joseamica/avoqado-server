-- Paquete en el folio (hz:433063d4:D18): los renglones retenidos que ya existan (`CREDIT_PACK_LINE_HELD`) reciben su negocio en la columna y
-- su folio. En su propia migración, sin ALTER: dentro de la anterior corría con "Order", "Venue" y "CreditPackPurchase" bloqueadas por sus
-- llaves foráneas, y las ventas esperaban a que terminara. Aquí sólo bloquea esos casos. Repetirla no cambia nada.
SET LOCAL lock_timeout = '5s';

-- Los retenidos de antes: el negocio en su columna (sin él la bandeja dice «Sin negocio») y el folio de su cuenta.
UPDATE "MoneyAnomaly"
SET "venueId" = "expectedState"->>'venueId'
WHERE category = 'CREDIT_PACK_LINE_HELD' AND "venueId" IS NULL AND NULLIF("expectedState"->>'venueId', '') IS NOT NULL;

UPDATE "MoneyAnomaly" m
SET "expectedState" = m."expectedState" || jsonb_build_object('folio', o."orderNumber")
FROM "Order" o
WHERE m.category = 'CREDIT_PACK_LINE_HELD'
  AND NOT (m."expectedState" ? 'folio')
  AND o.id = m."expectedState"->>'orderId';
