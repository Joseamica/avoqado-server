-- hz:4e87da3e:D2 · relevo por PIN al primer uso: la sesión de quien entra nace pendiente y la de quien sale se cierra cuando
-- ésta se usa por primera vez. Aditiva: las filas de hoy quedan en false (sin cambio).
ALTER TABLE "Session" ADD COLUMN "pendienteDeUso" BOOLEAN NOT NULL DEFAULT false;
