-- hz:4e87da3e:D13 · sucursales a las que una sesión ya recibió llave (aditiva; sin reescribir la tabla en Postgres 11+).
ALTER TABLE "Session" ADD COLUMN "venuesConLlave" TEXT[] DEFAULT ARRAY[]::TEXT[];
