-- «Lotes con importe» (hz:77bc0e80:D41, F1, T2), 3 de 5: el regreso del kardex (cantidad, importe y marca de la reversa). Todas las columnas NULL y sin DEFAULT: no reescriben filas.
-- Una tabla por archivo (hz:77bc0e80:D41): Prisma manda cada migración como un solo lote y Postgres lo envuelve en una transacción,
-- así que el ACCESS EXCLUSIVE de un ALTER TABLE queda puesto hasta el COMMIT. Si dos tablas del kardex se alteraran en el mismo lote,
-- una venta (que toma FOR UPDATE en "StockBatch" y luego inserta en "RawMaterialMovement") se cruzaría con la migración. El
-- lock_timeout evita que un lector largo deje a la migración esperando con todos los escritores formados detrás: si vence, la migración
-- falla sin dejar nada a medias y se repite (`prisma migrate resolve --rolled-back <nombre>` y otra vez `migrate deploy`).
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "RawMaterialMovement" ADD COLUMN     "cogsCredit" DECIMAL(18,2),
ADD COLUMN     "cogsCreditAfterReversal" BOOLEAN,
ADD COLUMN     "cogsCreditQuantity" DECIMAL(12,3);
