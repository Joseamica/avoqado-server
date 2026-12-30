-- hz:47a60776:D2 (Codex r18 #1): desde qué aparato se marcó la salida. Columna nueva y opcional: no reescribe la tabla.
ALTER TABLE "time_entries" ADD COLUMN "clockOutAparato" TEXT;
