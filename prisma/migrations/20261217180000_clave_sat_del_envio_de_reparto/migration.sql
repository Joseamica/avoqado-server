-- hz:a0119304:D1: el producto «Envío» que crea la ingesta de apps de reparto (marca AVOQADO:ENVIO_DE_REPARTO) nacía con la clave
-- SAT 78102203, que en el catálogo del SAT es envío de correo. Pasa a 90101800 «Servicios de comida para llevar y a domicilio».
-- Idempotente: sólo toca los que siguen con la clave vieja (si el dueño puso otra a mano, se respeta). Las facturas ya timbradas
-- no cambian; las siguientes leen la clave del producto.
UPDATE "Product"
SET "satProductKey" = '90101800'
WHERE "externalId" = 'AVOQADO:ENVIO_DE_REPARTO'
  AND "satProductKey" = '78102203';
