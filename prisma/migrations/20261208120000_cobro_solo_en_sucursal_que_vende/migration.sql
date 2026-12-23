-- hz:ddfcd1d0:D5 · CEDIS fase 0, B del cobro (8-dic): la base tampoco guarda un COBRO nuevo ("Payment") en una sucursal con las
-- ventas apagadas, venga del camino que venga (de hoy o de mañana). Hasta aquí cada camino de cobro traía su candado del código y
-- cada ronda de Codex encontraba otro que se lo saltaba (r2–r7); el candado de la orden (20261207200000) no veía el cobro de una
-- cuenta que ya existía. Los candados del código siguen dando el aviso antes; esto atrapa al que se olvide.
-- Pasan, porque no son vender aquí:
--   · lo que copió otro sistema ("Payment"."originSystem" <> 'AVOQADO'), o el cobro de un pedido que vendió otro sistema
--     ("Order"."originSystem" <> 'AVOQADO': el efectivo de Rappi con repartidor propio ya está en la mano);
--   · una devolución (tipo REFUND sin dinero que entre: venta y propina en 0 o negativas);
--   · el cobro de LA cuenta que la transacción declaró en `avoqado.orden_con_ventas_apagadas` ('<venueId>|<orderId>|dinero-capturado'):
--     dinero que un procesador o la máquina ya recibió (el aprobado manda). Es la misma declaración de la orden; la de una
--     devolución ('…|devolucion') no abre la puerta del cobro.
-- Mismo candado que la orden: apagar las ventas espera a los cobros en curso de esa sucursal, y un cobro que llega mientras se apagan
-- espera y ya las lee apagadas (READ COMMITTED: advisory compartido; REPEATABLE READ/SERIALIZABLE: FOR SHARE sobre "VenueSalesSwitch").
-- El código traduce el rechazo (P0001 con este texto) al 403 VENUE_SALES_DISABLED de siempre (`src/utils/ventasApagadas.ts`).
-- Reversión (no se ejecuta):
--   DROP TRIGGER IF EXISTS "Payment_solo_en_sucursal_que_vende" ON "Payment";
--   DROP FUNCTION IF EXISTS "cobroSoloEnSucursalQueVende"();
BEGIN;
SET LOCAL lock_timeout = '5s';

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

DROP TRIGGER IF EXISTS "Payment_solo_en_sucursal_que_vende" ON "Payment";
CREATE TRIGGER "Payment_solo_en_sucursal_que_vende"
BEFORE INSERT ON "Payment"
FOR EACH ROW EXECUTE FUNCTION "cobroSoloEnSucursalQueVende"();

COMMIT;
