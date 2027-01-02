-- hz:0e225ce4:D2. Sólo agrega: cada depósito de la bitácora de Gerentes dice con qué checada se aprobó. Los de antes quedan en NULL y el
-- SERVIDOR anterior sigue escribiendo sin nombrarla.
ALTER TABLE "CashDeposit" ADD COLUMN "timeEntryId" TEXT;
CREATE UNIQUE INDEX "CashDeposit_timeEntryId_key" ON "CashDeposit"("timeEntryId");
ALTER TABLE "CashDeposit" ADD CONSTRAINT "CashDeposit_timeEntryId_fkey" FOREIGN KEY ("timeEntryId") REFERENCES "time_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;
