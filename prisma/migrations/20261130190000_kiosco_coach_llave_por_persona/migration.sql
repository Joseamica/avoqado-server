-- Kiosco (30-nov-2026): la llave del registro del Coach pasa a ser (actionId, persona). La D3 reusa un actionId pendiente en
-- el siguiente «Registrar» sin saber quién teclea: otra coach con ese actionId registra la suya (código r1 #2).
--
-- La tabla nació en esta misma tanda (20261130120000) y sólo guarda registros de reintento de minutos: se vacía antes de
-- cambiar su llave. Sin datos de clientes.
DELETE FROM "KioskCoachAction";
ALTER TABLE "KioskCoachAction" DROP CONSTRAINT "KioskCoachAction_pkey";
ALTER TABLE "KioskCoachAction" ADD COLUMN "id" TEXT NOT NULL;
ALTER TABLE "KioskCoachAction" ADD CONSTRAINT "KioskCoachAction_pkey" PRIMARY KEY ("id");
CREATE UNIQUE INDEX "KioskCoachAction_actionId_staffId_key" ON "KioskCoachAction"("actionId", "staffId");
