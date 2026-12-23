-- hz:a029cb6b:D28: antes de D28 la terminal guardaba en "name" la razón interna que escribió el personal. Quedan marcadas (true) las filas
-- que ya existen y las que escriba un SERVIDOR anterior (no conoce la columna), aunque siga vivo porque falló el arranque del nuevo.
-- 🔴 El default de la base es true A PROPÓSITO, distinto del de schema.prisma: el cliente de Prisma nuevo escribe false él mismo.
-- Aditiva: con un default constante, PostgreSQL no reescribe la tabla.
ALTER TABLE "OrderDiscount" ADD COLUMN "nameMayBeInternal" BOOLEAN NOT NULL DEFAULT true;
