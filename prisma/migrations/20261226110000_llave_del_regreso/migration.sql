-- Reloj checador del POS sin internet (hz:45c542ef:D4): las llaves con que la caja mandó el inicio y el regreso de cada descanso, y si la hora
-- del regreso la dijo el reloj del aparato. Aditiva: los descansos de hoy quedan sin llaves y con la hora confirmada.
ALTER TABLE "time_entry_breaks" ADD COLUMN "llaveInicio" TEXT, ADD COLUMN "llaveFin" TEXT, ADD COLUMN "horaDelAparato" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "time_entry_breaks_llaveInicio_key" ON "time_entry_breaks"("llaveInicio");
CREATE UNIQUE INDEX "time_entry_breaks_llaveFin_key" ON "time_entry_breaks"("llaveFin");
