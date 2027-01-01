-- Encargos, bloque 1a-3 (hz:57ef22f9): al quedar pagada, la cuenta de un encargo deja de esperar en la terminal. La quita la base porque
-- hay varios caminos que la dejan pagada y ninguno conoce la señal.
-- Es la función de 20261230100500 COMPLETA más esa línea. Sólo cambia la función: no toca los disparadores ni toma candado en "Order".
-- Si falla: `prisma migrate resolve --rolled-back 20261231200200_encargos_dinero_disparador` y se vuelve a desplegar.
-- Reversión (no se ejecuta): volver a correr el CREATE OR REPLACE FUNCTION de 20261230100500.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "cuentaDeEncargoGuard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."paymentStatus" = 'PAID' THEN
      RAISE EXCEPTION 'WORK_ORDER_ACCOUNT' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF current_setting('avoqado.encargo', true) IS DISTINCT FROM 'on'
     AND (NEW."subtotal" IS DISTINCT FROM OLD."subtotal"
          OR NEW."discountAmount" IS DISTINCT FROM OLD."discountAmount"
          OR NEW."serviceChargeAmount" IS DISTINCT FROM OLD."serviceChargeAmount"
          OR NEW."taxAmount" IS DISTINCT FROM OLD."taxAmount"
          OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
          OR NEW."workOrderId" IS DISTINCT FROM OLD."workOrderId"
          OR (NEW."status" IN ('CANCELLED', 'DELETED') AND NEW."status" IS DISTINCT FROM OLD."status")) THEN
    RAISE EXCEPTION 'WORK_ORDER_ACCOUNT' USING ERRCODE = 'P0001';
  END IF;

  IF OLD."paymentStatus" IS DISTINCT FROM 'PAID' AND NEW."paymentStatus" = 'PAID' THEN
    NEW."createdAt" := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
    NEW."clientCreatedAt" := NULL;
    NEW."terminalRequestedAt" := NULL;
  END IF;
  RETURN NEW;
END;
$$;
