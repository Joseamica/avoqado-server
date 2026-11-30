-- hz:6ee38407:D1: el aparato del POS que mandó la petición que creó la venta o el cobro. Opcional, sin valor por defecto ni relleno:
-- en PostgreSQL agregar una columna así no reescribe la tabla (sólo toma el candado un instante).
ALTER TABLE "Order" ADD COLUMN "createdByDeviceUid" TEXT;
ALTER TABLE "Payment" ADD COLUMN "createdByDeviceUid" TEXT;
