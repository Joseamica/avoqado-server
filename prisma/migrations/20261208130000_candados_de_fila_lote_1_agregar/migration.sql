-- Candados de la base, lote 1 (hz:46220f3c:D1): diez CHECK de fila que respaldan reglas absolutas de dinero e inventario que
-- sólo vivía el código. Cada uno revisa la fila que ya se está escribiendo: no toma candados de otras filas. No reemplazan el
-- aviso del código (la validación de entrada sigue contestando en llano); frenan lo que un error nuevo intentara guardar.
--
--   Payment_signo_por_tipo               un pago negativo siempre es devolución y una devolución nunca es positiva (importe y propina)
--   Payment_saldo_reabierto_acotado      lo que un reembolso vuelve a poner por cobrar está entre 0 y lo devuelto
--   StockBatch_restante_dentro_del_lote  el restante de un lote está entre 0 y su entrada
--   CreditItemBalance_saldo_no_negativo  el saldo de un paquete no baja de 0
--   CashDrawerSession_importes_fisicos   el fondo y el conteo físico de la caja son 0 o más
--   Customer_puntos_no_negativos         un cliente nunca debe puntos
--   StampEvent_signo_por_tipo            un sello ganado suma; una reversa resta o es 0 (el ajuste va en los dos sentidos)
--   RawMaterialMovement_traslado_signo   un traslado sale en negativo del origen y entra en 0 o más al destino
--   JournalLine_cargo_o_abono            cada renglón de póliza es cargo o abono, nunca los dos ni ninguno
--   JournalEntry_totales_cuadrados       la cabecera de la póliza cuadra y no va en ceros
--
-- A propósito NO entran: existencias en negativo (se permite vender sin existencia), el total de la cuenta (el reembolso sin
-- venta crea una cuenta con total negativo) ni «importe > 0» (una cortesía completa es un pago de $0).
--
-- 🔴 Este archivo es UNA sola sentencia y debe seguir siéndolo: así no corre dentro de una transacción y puede confirmar
-- (COMMIT) después de cada tabla. El ACCESS EXCLUSIVE de un ADD CONSTRAINT … NOT VALID dura un instante y se suelta ahí
-- mismo: la migración nunca retiene una tabla mientras espera otra. Con una segunda sentencia Postgres lo rechaza entero
-- («invalid transaction termination») sin cambiar nada.
--
-- Por tabla: (1) si el candado ya existe, sigue (idempotente: repetir tras un despliegue cortado no choca); (2) si una fila ya
-- lo viola, falla ANTES de ponerlo, diciendo cuál, y esa tabla queda intacta (un CHECK sin validar también revisa cada UPDATE:
-- una fila vieja que lo viola ya no se podría editar); (3) lo pone en 20 intentos de 200 ms con medio segundo entre uno y otro
-- (como `with_lock_retries` de GitLab): lo que llega mientras espera aguarda a lo más 200 ms, y un intento fallido revierte su
-- subtransacción y no retiene nada. La validación de lo que ya existe va en la migración siguiente.
-- En cualquier fallo: `prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar`, corregir y repetir
-- el despliegue (las tablas que ya quedaron se saltan).
--
-- Reversión (no se ejecuta): ALTER TABLE "<tabla>" DROP CONSTRAINT "<nombre>";
DO $$
DECLARE
  reglas text[][] := ARRAY[
    ['Payment', 'Payment_signo_por_tipo',
     $r$("type" IS NOT DISTINCT FROM 'REFUND' AND "amount" <= 0 AND "tipAmount" <= 0)
        OR ("type" IS DISTINCT FROM 'REFUND' AND "amount" >= 0 AND "tipAmount" >= 0
            AND "amount" <> 'NaN'::numeric AND "tipAmount" <> 'NaN'::numeric)$r$],
    ['Payment', 'Payment_saldo_reabierto_acotado',
     $r$("reopenedAmount" IS NULL OR ("type" IS NOT DISTINCT FROM 'REFUND' AND "reopenedAmount" <> 'NaN'::numeric
            AND "reopenedAmount" BETWEEN 0 AND abs("amount")))
        AND ("reopenedTipAmount" IS NULL OR ("type" IS NOT DISTINCT FROM 'REFUND' AND "reopenedTipAmount" <> 'NaN'::numeric
            AND "reopenedTipAmount" BETWEEN 0 AND abs("tipAmount")))$r$],
    ['StockBatch', 'StockBatch_restante_dentro_del_lote',
     $r$"initialQuantity" <> 'NaN'::numeric AND "remainingQuantity" BETWEEN 0 AND "initialQuantity"$r$],
    ['CreditItemBalance', 'CreditItemBalance_saldo_no_negativo', $r$"remainingQuantity" >= 0$r$],
    ['CashDrawerSession', 'CashDrawerSession_importes_fisicos',
     $r$"startingAmount" >= 0 AND "startingAmount" <> 'NaN'::numeric
        AND ("actualAmount" IS NULL OR ("actualAmount" >= 0 AND "actualAmount" <> 'NaN'::numeric))$r$],
    ['Customer', 'Customer_puntos_no_negativos', $r$"loyaltyPoints" >= 0$r$],
    ['StampEvent', 'StampEvent_signo_por_tipo',
     $r$("type" <> 'EARN' OR "quantity" > 0) AND ("type" <> 'REVERSAL' OR "quantity" <= 0)$r$],
    ['RawMaterialMovement', 'RawMaterialMovement_traslado_signo',
     $r$("type" <> 'TRANSFER_OUT' OR "quantity" < 0)
        AND ("type" <> 'TRANSFER_IN' OR ("quantity" >= 0 AND "quantity" <> 'NaN'::numeric))$r$],
    ['JournalLine', 'JournalLine_cargo_o_abono',
     $r$("debitCents" > 0 AND "creditCents" = 0) OR ("creditCents" > 0 AND "debitCents" = 0)$r$],
    ['JournalEntry', 'JournalEntry_totales_cuadrados', $r$"totalDebitCents" = "totalCreditCents" AND "totalDebitCents" > 0$r$]
  ];
  i integer;
  intento integer;
  tabla text;
  nombre text;
  regla text;
  hay boolean;
BEGIN
  FOR i IN 1..array_length(reglas, 1) LOOP
    tabla := reglas[i][1];
    nombre := reglas[i][2];
    regla := reglas[i][3];
    CONTINUE WHEN EXISTS (SELECT 1 FROM pg_constraint WHERE conname = nombre AND conrelid = format('%I', tabla)::regclass);
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE NOT (%s))', tabla, regla) INTO hay;
    IF hay THEN
      RAISE EXCEPTION 'Hay filas en "%" que violan %. Esa tabla no se cambió: corrígelas y repite el despliegue tras prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar.', tabla, nombre
        USING ERRCODE = 'check_violation';
    END IF;
    FOR intento IN 1..20 LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '200ms', true);
        EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID', tabla, nombre, regla);
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF intento = 20 THEN
          RAISE EXCEPTION 'No se pudo apartar "%" en 20 intentos (una transacción larga la tiene). Esa tabla no se cambió: repite el despliegue tras prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar.', tabla
            USING ERRCODE = 'lock_not_available';
        END IF;
        PERFORM pg_sleep(0.5);
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END $$;
