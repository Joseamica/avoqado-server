-- hz:23ae0a89:D1: la última vez que alguien entró aquí con este aparato o se cambió a esta sucursal en él. Aditiva.
ALTER TABLE "Terminal" ADD COLUMN "lastPosEntryAt" TIMESTAMP(3);

-- Valor inicial, para que ninguna caja que ya trabaja empiece de cero: su última actividad en cada sucursal.
UPDATE "Terminal" SET "lastPosEntryAt" = "lastHeartbeat" WHERE "deviceUid" IS NOT NULL AND "lastHeartbeat" IS NOT NULL;
