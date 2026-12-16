-- hz:a029cb6b:D28: antes de D28 la terminal guardaba en "name" la razón interna que escribió el personal. Las filas que ya existen quedan
-- marcadas (true) y las nuevas nacen en false. Aditiva: con un default constante, PostgreSQL no reescribe la tabla.
ALTER TABLE "OrderDiscount" ADD COLUMN "nameMayBeInternal" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "OrderDiscount" ALTER COLUMN "nameMayBeInternal" SET DEFAULT false;
