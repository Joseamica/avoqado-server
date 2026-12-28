-- Shake al salir de clase (hz:a5bfc2b4:D1): qué cajas saben mostrar lo ya pagado que espera su hora (`x-online-orders-salida: 1`). Mientras
-- ninguna lo diga, la tienda no ofrece pedir para la salida. Una columna nueva y nula: las filas y las apps viejas siguen igual.
ALTER TABLE "OnlineOrderingCajaSignal" ADD COLUMN "ultimaCapazSalidaAt" TIMESTAMP(3);
