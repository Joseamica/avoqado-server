-- Encargos, bloque 1a-3 (hz:57ef22f9): desde cuándo espera una cuenta en la terminal. Sólo agrega, sin default: no reescribe la tabla, las
-- ventas de hoy quedan en NULL y nadie la lee todavía.
-- `lock_timeout`: si "Order" está ocupada, falla a los 5 s en vez de formar cobros detrás. No queda nada a medias:
-- `prisma migrate resolve --rolled-back 20261231200100_encargos_dinero_columna_de_la_cuenta` y se vuelve a desplegar.
-- Reversión (no se ejecuta), después de la de 20261231200200: ALTER TABLE "Order" DROP COLUMN "terminalRequestedAt";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Order" ADD COLUMN "terminalRequestedAt" TIMESTAMP(3);
