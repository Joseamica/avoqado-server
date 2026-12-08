-- Candados de la base, lote 1 (hz:46220f3c:D1): diez CHECK de fila que respaldan reglas absolutas de dinero e inventario que
-- sólo vivía el código. Cada uno revisa la fila que ya se está escribiendo: no toma candados de otras filas. No reemplazan el
-- aviso del código (la validación de entrada sigue contestando en llano); frenan lo que un error nuevo intentara guardar.
--
--   Payment_negativo_solo_en_devolucion  un importe o una propina negativos sólo existen en una devolución (`REFUND`),
--                                        y nunca son NaN (en ningún tipo: el tope del saldo reabierto se mide contra ellos)
--   Payment_saldo_reabierto_acotado      lo que un reembolso vuelve a poner por cobrar está entre 0 y lo devuelto
--   StockBatch_restante_no_negativo      el restante de un lote no baja de 0
--   CreditItemBalance_saldo_no_negativo  el saldo de un paquete no baja de 0
--   CashDrawerSession_importes_fisicos   el fondo y el conteo físico de la caja son 0 o más
--   Customer_puntos_no_negativos         un cliente nunca debe puntos
--   StampEvent_signo_por_tipo            un sello ganado suma; una reversa resta o es 0 (el ajuste va en los dos sentidos)
--   RawMaterialMovement_traslado_signo   un traslado sale en negativo del origen y entra en 0 o más al destino
--   JournalLine_cargo_o_abono            cada renglón de póliza es cargo o abono, nunca los dos ni ninguno
--   JournalEntry_totales_cuadrados       la cabecera de la póliza cuadra y no va en ceros
--
-- A propósito NO entran (Codex r1 y el reporte de hz:f32fb920:D3):
--   · «una devolución nunca es positiva»: hay pruebas e informes que contemplan devoluciones viejas guardadas en positivo;
--   · «el restante de un lote no pasa de su entrada»: regresar al lote una salida anotada con el redondeo viejo lo pasa por
--     milésimas, y el candado tumbaría la devolución de inventario de una cancelación;
--   · existencias en negativo (se permite vender sin existencia), el total de la cuenta (el reembolso sin venta crea una cuenta
--     con total negativo) e «importe > 0» (una cortesía completa es un pago de $0).
--
-- 🔴 Este archivo es UNA sola sentencia y debe seguir siéndolo: así no corre dentro de una transacción y puede confirmar
-- (COMMIT) después de cada tabla. La migración nunca retiene una tabla mientras espera otra. Con una segunda sentencia
-- Postgres lo rechaza entero («invalid transaction termination») sin cambiar nada.
--
-- Por tabla, y sólo si le falta algún candado (repetir tras un despliegue cortado no toma nada). Es el patrón de GitLab y de
-- strong_migrations: revisar sin candado, poner el CHECK sin validar y validar aparte.
--   1. Sin frenar a nadie, UN recorrido: que ninguna fila viole ninguno de los candados que le faltan. Si una lo viola, falla
--      diciendo cuál y la tabla queda intacta: o quedan todos los suyos o ninguno (un CHECK sin validar también revisa cada
--      UPDATE: una fila vieja que lo viola ya no se podría editar).
--   2. Los CHECK NOT VALID: ACCESS EXCLUSIVE un instante, sin recorrer la tabla. La validación de lo que ya existe va en la
--      migración siguiente, con un candado que no frena lecturas ni escrituras.
-- El exclusivo se pide con `lock_timeout` de 100 ms, en hasta 40 intentos con medio segundo entre uno y otro (como
-- `with_lock_retries` de GitLab); un intento fallido revierte su subtransacción y no deja nada, y la lectura del recorrido
-- se suelta (COMMIT) antes del primer intento, así que entre intentos la migración no tiene nada tomado. Con el exclusivo tomado NO se
-- recorre nada: sólo se anota el CHECK en el catálogo y se confirma, igual que cualquier ALTER de las demás migraciones del
-- repo, pero esperando 100 ms en vez de los 5 s del despliegue (tres rondas de auditoría pidieron acotar esto: una versión
-- anterior apartaba la tabla en SHARE para revisarla y frenaba a los escritores durante el recorrido).
-- Hueco aceptado (extremadamente raro): una fila que viole la regla guardada en los milisegundos entre el paso 1 y el 2. La
-- validación siguiente falla diciéndolo, el despliegue se detiene y esa fila no se puede editar hasta corregirla. Haría
-- falta un escritor que hoy guarde filas así: en todo el histórico de producción hay 0.
-- En cualquier fallo: `prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar`, corregir y repetir
-- el despliegue (las tablas que ya quedaron se saltan).
--
-- Reversión (no se ejecuta): ALTER TABLE "<tabla>" DROP CONSTRAINT "<nombre>";
DO $$
DECLARE
  tablas text[] := ARRAY['Payment', 'StockBatch', 'CreditItemBalance', 'CashDrawerSession', 'Customer', 'StampEvent',
                         'RawMaterialMovement', 'JournalLine', 'JournalEntry'];
  reglas text[][] := ARRAY[
    ['Payment', 'Payment_negativo_solo_en_devolucion',
     $r$"amount" <> 'NaN'::numeric AND "tipAmount" <> 'NaN'::numeric
        AND ("type" IS NOT DISTINCT FROM 'REFUND' OR ("amount" >= 0 AND "tipAmount" >= 0))$r$],
    ['Payment', 'Payment_saldo_reabierto_acotado',
     $r$("reopenedAmount" IS NULL OR ("type" IS NOT DISTINCT FROM 'REFUND' AND "reopenedAmount" <> 'NaN'::numeric
            AND "reopenedAmount" BETWEEN 0 AND abs("amount")))
        AND ("reopenedTipAmount" IS NULL OR ("type" IS NOT DISTINCT FROM 'REFUND' AND "reopenedTipAmount" <> 'NaN'::numeric
            AND "reopenedTipAmount" BETWEEN 0 AND abs("tipAmount")))$r$],
    ['StockBatch', 'StockBatch_restante_no_negativo',
     $r$"remainingQuantity" >= 0 AND "remainingQuantity" <> 'NaN'::numeric$r$],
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
  tabla text;
  faltan integer[];
  todas text;
  i integer;
  intento integer;
  hay boolean;
BEGIN
  FOREACH tabla IN ARRAY tablas LOOP
    SELECT array_agg(n ORDER BY n) INTO faltan
    FROM generate_series(1, array_length(reglas, 1)) AS n
    WHERE reglas[n][1] = tabla
      AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = reglas[n][2] AND conrelid = format('%I', tabla)::regclass);
    CONTINUE WHEN faltan IS NULL;
    SELECT string_agg(format('(%s)', reglas[n][3]), ' AND ' ORDER BY n) INTO todas FROM unnest(faltan) AS n;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE NOT (%s))', tabla, todas) INTO hay;
    IF hay THEN
      -- Sólo en el camino de error: cuál de las reglas es, para decirlo.
      FOREACH i IN ARRAY faltan LOOP
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE NOT (%s))', tabla, reglas[i][3]) INTO hay;
        IF hay THEN
          RAISE EXCEPTION 'Hay filas en "%" que violan %. Esa tabla no se cambió: corrígelas y repite el despliegue tras prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar.', tabla, reglas[i][2]
            USING ERRCODE = 'check_violation';
        END IF;
      END LOOP;
    END IF;
    -- Suelta la lectura del recorrido ANTES de pedir el exclusivo: si no, la migración la conservaría durante las pausas entre
    -- intentos, y otro ALTER sobre la tabla (y los cobros formados detrás de él) esperaría a que termine de reintentar.
    COMMIT;
    FOR intento IN 1..40 LOOP
      BEGIN
        PERFORM set_config('lock_timeout', '100ms', true);
        FOREACH i IN ARRAY faltan LOOP
          EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID', tabla, reglas[i][2], reglas[i][3]);
        END LOOP;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        IF intento = 40 THEN
          RAISE EXCEPTION 'No se pudo apartar "%" en 40 intentos (una transacción larga la tiene). Esa tabla no se cambió: repite el despliegue tras prisma migrate resolve --rolled-back 20261208130000_candados_de_fila_lote_1_agregar.', tabla
            USING ERRCODE = 'lock_not_available';
        END IF;
        PERFORM pg_sleep(0.5);
      END;
    END LOOP;
    COMMIT;
  END LOOP;
END $$;
