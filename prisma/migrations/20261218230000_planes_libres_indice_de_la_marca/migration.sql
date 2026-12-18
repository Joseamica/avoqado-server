-- Planes libres D, ola 9: el conciliador del tier recorre cada 5 min los negocios con contratos nuevos, por páginas en orden de "id".
-- Índice parcial: sólo las filas con la marca; con cero marcados, la pasada es una consulta vacía sobre él. Prisma no expresa índices
-- parciales: vive sólo en esta migración. "Venue" es chica (no hace falta CONCURRENTLY).
CREATE INDEX "Venue_conContratosNuevos_id_idx" ON "Venue" ("id") WHERE "conContratosNuevos" = true;
