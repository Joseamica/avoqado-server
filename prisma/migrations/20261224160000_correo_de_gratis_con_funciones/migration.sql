-- hz:e5b93316:D6: el correo de quien pasó a Gratis y conservó funciones tiene su propio tipo. No toca filas y sólo permite más que antes: el
-- SERVIDOR anterior sigue funcionando con ella.
--
-- Para regresar, con el SERVIDOR anterior ya publicado: DELETE FROM "AvisoDelPlan" WHERE tipo = 'GRATIS_CON_FUNCIONES'; y volver a crear el
-- candado como en 20261224150000.
ALTER TABLE "AvisoDelPlan" DROP CONSTRAINT "AvisoDelPlan_tipo_check";
ALTER TABLE "AvisoDelPlan" ADD CONSTRAINT "AvisoDelPlan_tipo_check" CHECK (
    "tipo" IN ('VENCE_7D', 'VENCE_1D', 'VENCE_HOY', 'PASO_A_GRATIS', 'GRATIS_7D', 'COBRO_FALLIDO', 'IMPORTE_CAMBIO', 'COBRO_FALLIDO_SUELTA', 'GRATIS_CON_FUNCIONES')
);
