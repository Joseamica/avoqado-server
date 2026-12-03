-- hz:e9a77248:D5 (3-dic-2026): una cuenta UNIDA a otra («Fusionar cuentas») queda CANCELLED en $0 con el texto «Fusionada en …»,
-- pero no es una cancelación: sus productos se cobran en la cuenta destino. `mergedIntoOrderId` es la marca estructurada que leen el
-- listado de pedidos del panel, su resumen, sus exportes y el MCP para dejarla fuera de «Cancelados». Sólo agrega.
-- Columna anulable sin default: en Postgres es un cambio de catálogo, no reescribe "Order".
ALTER TABLE "Order" ADD COLUMN "mergedIntoOrderId" TEXT;

-- NOT VALID: no recorre "Order" con el candado de la tabla tomado (la columna nace vacía). Las filas nuevas sí se revisan desde ya;
-- la validación de las existentes va en 20261203120002, con un candado que no frena cobros.
ALTER TABLE "Order" ADD CONSTRAINT "Order_mergedIntoOrderId_fkey" FOREIGN KEY ("mergedIntoOrderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
