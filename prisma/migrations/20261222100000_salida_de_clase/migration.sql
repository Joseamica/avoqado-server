-- Shake al salir de clase (hz:a5bfc2b4:D1): la reserva de la que sale un pedido (sin FK: la reserva puede purgarse) y el tope de
-- bebidas por salida. Sólo columnas nuevas, nulas o con default: las apps y filas viejas siguen igual.
ALTER TABLE "OnlineOrderGuardado" ADD COLUMN "salidaDeReservaId" TEXT;
ALTER TABLE "OnlineOrder" ADD COLUMN "salidaDeReservaId" TEXT;
ALTER TABLE "OnlineOrderingSettings" ADD COLUMN "bebidasPorSalida" INTEGER NOT NULL DEFAULT 6;
