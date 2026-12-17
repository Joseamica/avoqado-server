-- hz:a0119304:D1: el producto «Envío» que crea la ingesta de apps de reparto (marca AVOQADO:ENVIO_DE_REPARTO) nacía con la clave
-- SAT 78102203, que en el catálogo del SAT es envío de correo. Pasa a 90101800 «Servicios de comida para llevar y a domicilio».
-- Idempotente: sólo toca los que siguen con la clave vieja (si el dueño puso otra a mano, se respeta). Si el dueño lo metió en una
-- familia de productos, la clave es de la familia (el disparador de variantes rechazaría el cambio) y no se toca; si lo ligó al
-- catálogo maestro, la clave la publica el catálogo y tampoco se toca. Las facturas ya
-- timbradas no cambian; las siguientes leen la clave del producto. Lo que el SERVIDOR anterior cree durante la publicación lo
-- corrige la ingesta al volver a usarlo (corregirClaveDeCorreo).
UPDATE "Product"
SET "satProductKey" = '90101800'
WHERE "externalId" = 'AVOQADO:ENVIO_DE_REPARTO'
  AND "satProductKey" = '78102203'
  AND "productGroupId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "CatalogVenueBinding" b WHERE b."productId" = "Product".id);
