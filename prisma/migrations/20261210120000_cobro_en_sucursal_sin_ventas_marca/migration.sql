-- hz:cf0cb7d8:D4 · Bandeja de casos de dinero: el cobro en una sucursal con las ventas apagadas abre su caso.
-- El disparador `cobroSoloEnSucursalQueVende` (20261208120000) deja pasar, en una sucursal con las ventas apagadas, el cobro de LA
-- cuenta que la transacción declaró «dinero-capturado» (un procesador ya cobró). Hasta aquí sólo quedaba un aviso en la bitácora
-- DESPUÉS del commit (`avisarDineroEnSucursalSinVentas`): si el proceso moría en medio, o el dueño prendía las ventas antes de
-- revisarlo, no quedaba nada que lo recordara (Codex r2 #5 de la bandeja). Ahora, en esa misma rama, el disparador lee la sucursal
-- y, si tiene las ventas apagadas y la cuenta no es de otro sistema, deja una marca en "CapturedPaymentInSalesDisabledVenue" en la
-- MISMA sentencia que guarda el cobro: si el cobro no se guarda, tampoco la marca. La marca nunca tumba el cobro: si no se puede
-- escribir, el cobro se guarda igual con su aviso (Codex r1 #2). La corrida de 6 h abre el caso desde la marca.
-- La lectura va SIN candado: la rama declarada nunca esperó a un apagado en curso y no debe empezar a esperar (en REPEATABLE READ un
-- FOR SHARE podría dar 40001 y tumbar un cobro que el banco ya hizo). Es «lo que se vio al registrarlo».
-- Todo lo demás del disparador queda igual (mismas salidas, mismo rechazo, mismo candado para lo no declarado).
-- Reversión (no se ejecuta): volver a aplicar la función de 20261208120000 y
--   DROP TABLE IF EXISTS "CapturedPaymentInSalesDisabledVenue";
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "CapturedPaymentInSalesDisabledVenue" (
    "paymentId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CapturedPaymentInSalesDisabledVenue_pkey" PRIMARY KEY ("paymentId")
);

CREATE OR REPLACE FUNCTION "cobroSoloEnSucursalQueVende"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  declarada text := coalesce(current_setting('avoqado.orden_con_ventas_apagadas', true), '');
  vende boolean;
BEGIN
  -- Devolución = tipo REFUND sin dinero que entre (venta y propina en 0 o negativas; la de sólo propina lleva la venta en 0).
  IF NEW."originSystem" <> 'AVOQADO'
     OR (NEW.type = 'REFUND' AND NEW.amount <= 0 AND coalesce(NEW."tipAmount", 0) <= 0) THEN
    RETURN NEW;
  END IF;
  -- Sólo el dinero ya recibido: la declaración de una devolución no deja pasar un cobro (las devoluciones ya pasan arriba).
  IF declarada <> '' AND split_part(declarada, '|', 1) = NEW."venueId" AND split_part(declarada, '|', 2) = NEW."orderId"
     AND split_part(declarada, '|', 3) = 'dinero-capturado' THEN
    -- hz:cf0cb7d8:D4: pasa siempre (el aprobado manda); si la sucursal tiene las ventas apagadas, queda marcado para su caso. Sólo
    -- el dinero que entró: un cobro COMPLETED que no es un saldo de Avoqado (tarjeta de regalo, crédito de cambio, saldo a favor) y
    -- de una cuenta de Avoqado (la de otro sistema ya pasa sin aviso). La evidencia de una posible segunda captura (PENDING) tiene
    -- su propia conciliación.
    IF NEW.status = 'COMPLETED'
       AND (SELECT "salesEnabled" FROM "Venue" WHERE id = NEW."venueId") = false
       AND NOT EXISTS (SELECT 1 FROM "Order" WHERE id = NEW."orderId" AND "originSystem" <> 'AVOQADO')
       AND NOT EXISTS (SELECT 1 FROM "VenueTenderType" t
                       WHERE t."venueId" = NEW."venueId" AND t.id = NEW."tenderTypeId" AND t."systemKind" IS NOT NULL) THEN
      -- Codex r1 #2: la marca nunca tumba el cobro (el banco ya cobró). Si no se puede escribir, queda el aviso de la bitácora.
      BEGIN
        INSERT INTO "CapturedPaymentInSalesDisabledVenue" ("paymentId", "venueId", "createdAt")
        VALUES (NEW.id, NEW."venueId", (now() AT TIME ZONE 'utc'))
        ON CONFLICT ("paymentId") DO NOTHING;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'cobroSoloEnSucursalQueVende: no se pudo marcar el cobro % (%)', NEW.id, SQLERRM;
      END;
    END IF;
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('ventas-de-la-sucursal:' || NEW."venueId", 0));
    SELECT "salesEnabled" INTO vende FROM "Venue" WHERE id = NEW."venueId";
  ELSE
    SELECT "salesEnabled" INTO vende FROM "VenueSalesSwitch" WHERE "venueId" = NEW."venueId" FOR SHARE;
    IF NOT FOUND THEN
      SELECT "salesEnabled" INTO vende FROM "Venue" WHERE id = NEW."venueId" FOR SHARE;
    END IF;
  END IF;
  IF vende = false
     AND NOT EXISTS (SELECT 1 FROM "Order" WHERE id = NEW."orderId" AND "originSystem" <> 'AVOQADO') THEN
    RAISE EXCEPTION 'VENUE_SALES_DISABLED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
