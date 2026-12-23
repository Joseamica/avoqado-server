-- hz:52819893:D12: el SERVIDOR ya no recuerda rechazos de cobro por llave (hz:52819893:D10). La tabla que creó
-- `20261130180000_cobro_rechazado` quedó vacía y sin lectores ni escritores: se quita. Al borrarla se van con ella su llave
-- primaria y su índice único (`CobroRechazado_venueId_idempotencyKey_key`); esa migración no creó nada más (ni llaves foráneas,
-- ni tipos). `IF EXISTS`: una base donde alguien ya la quitó a mano no falla.
-- DropTable
DROP TABLE IF EXISTS "CobroRechazado";
