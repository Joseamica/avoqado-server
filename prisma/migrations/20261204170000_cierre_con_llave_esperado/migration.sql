-- hz:de3ca3e4:D1: el esperado que firmó el cierre, congelado (ver `CashDrawerSession.expectedAtClose`). Columna nueva y nullable:
-- no reescribe la tabla ni bloquea más que un instante; las cajas anteriores quedan en NULL.
ALTER TABLE "CashDrawerSession" ADD COLUMN "expectedAtClose" DECIMAL(12,2);
