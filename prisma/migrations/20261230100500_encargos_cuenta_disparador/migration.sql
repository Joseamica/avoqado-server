-- Encargos, bloque 1a-2 (hz:57ef22f9): el respaldo de la cuenta de un encargo. Los avisos («Esta cuenta es de un encargo…») ya frenan cada
-- puerta conocida; esto frena la que nadie vio, y pone la fecha de la venta. Para una venta sin encargo la función no corre (el WHEN).
-- 1. El contenido y la fecha sólo los cambia Encargos, que marca `set_config('avoqado.encargo', 'on', true)` en su transacción. NO vigila
--    ningún campo que escribe un cobro (paymentStatus, paidAmount, remainingBalance, tipAmount, total): el dinero que ya entró nunca se
--    rechaza. Primero compara y luego pone la fecha; al revés rechazaría la suya.
-- 2. La venta cuenta el día en que queda pagada completa, no el del primer abono: la fecha la pone la base porque hay varios caminos que la
--    dejan pagada. `clock_timestamp()` y no `now()`, que es el inicio de la transacción; truncada, porque la columna guarda milisegundos y
--    al redondear podría quedar en el futuro.
-- Nacer pagada se rechaza siempre, también con el permiso: se saltaría el punto 2.
-- El rechazo se traduce al 400 de las puertas en `src/utils/cuentaDeEncargoEnLaBase.ts`.
--
-- Reversión (no se ejecuta):
--   DROP TRIGGER IF EXISTS "Order_cuenta_de_encargo_cambia" ON "Order";
--   DROP TRIGGER IF EXISTS "Order_cuenta_de_encargo_nace" ON "Order";
--   DROP FUNCTION IF EXISTS "cuentaDeEncargoGuard"();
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
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "Order_cuenta_de_encargo_cambia" ON "Order";
CREATE TRIGGER "Order_cuenta_de_encargo_cambia"
  BEFORE UPDATE ON "Order"
  FOR EACH ROW WHEN (NEW."workOrderId" IS NOT NULL OR OLD."workOrderId" IS NOT NULL)
  EXECUTE FUNCTION "cuentaDeEncargoGuard"();

DROP TRIGGER IF EXISTS "Order_cuenta_de_encargo_nace" ON "Order";
CREATE TRIGGER "Order_cuenta_de_encargo_nace"
  BEFORE INSERT ON "Order"
  FOR EACH ROW WHEN (NEW."workOrderId" IS NOT NULL)
  EXECUTE FUNCTION "cuentaDeEncargoGuard"();
