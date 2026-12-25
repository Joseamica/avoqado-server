-- Valida la llave que 20261224150000 creó NOT VALID (hz:a5bfc2b4:D1). VALIDATE no frena escrituras; en archivo propio porque en el mismo
-- el candado del ALTER seguiría tomado mientras recorre la tabla.
ALTER TABLE "CreditTransaction" VALIDATE CONSTRAINT "CreditTransaction_guardadoId_fkey";
