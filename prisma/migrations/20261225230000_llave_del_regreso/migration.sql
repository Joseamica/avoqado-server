-- Reloj checador del POS sin internet (hz:45c542ef:D4): la llave con que la caja mandó el regreso de cada descanso, y si esa hora la dijo el
-- reloj del aparato. Aditiva: los descansos de hoy quedan sin llave y con la hora confirmada.
ALTER TABLE "time_entry_breaks" ADD COLUMN "llaveFin" TEXT, ADD COLUMN "horaDelAparato" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "time_entry_breaks_llaveFin_key" ON "time_entry_breaks"("llaveFin");
