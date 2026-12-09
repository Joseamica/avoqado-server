-- Valida los diez CHECK que 20261208130000 puso NOT VALID (hz:46220f3c:D1). VALIDATE toma SHARE UPDATE EXCLUSIVE: recorre cada
-- tabla sin frenar lecturas ni escrituras (sólo choca con otro DDL o un VACUUM). La migración anterior comprobó que ninguna
-- fila los violaba y desde su CHECK no entra otra. Sólo fallaría por una fila guardada en los milisegundos entre esa revisión
-- y su CHECK (extremadamente raro): se corrige esa fila y se repite.
-- 🔴 UNA sola sentencia, como la anterior: confirma después de cada candado y no retiene una tabla mientras recorre otra.
-- Si fallara por el candado (otro DDL sobre la tabla más de 5 s), los ya validados quedan y los CHECK siguen revisando toda
-- fila nueva; se repite con `prisma migrate resolve --rolled-back 20261208130001_candados_de_fila_lote_1_validar`.
-- Repetirla ya validada no hace nada.
DO $$
DECLARE
  candados text[][] := ARRAY[
    ['Payment', 'Payment_negativo_solo_en_devolucion'],
    ['Payment', 'Payment_saldo_reabierto_acotado'],
    ['StockBatch', 'StockBatch_restante_no_negativo'],
    ['CreditItemBalance', 'CreditItemBalance_saldo_no_negativo'],
    ['CashDrawerSession', 'CashDrawerSession_importes_fisicos'],
    ['Customer', 'Customer_puntos_no_negativos'],
    ['StampEvent', 'StampEvent_signo_por_tipo'],
    ['RawMaterialMovement', 'RawMaterialMovement_traslado_signo'],
    ['JournalLine', 'JournalLine_cargo_o_abono'],
    ['JournalEntry', 'JournalEntry_totales_cuadrados']
  ];
BEGIN
  FOR i IN 1..array_length(candados, 1) LOOP
    EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', candados[i][1], candados[i][2]);
    COMMIT;
  END LOOP;
END $$;
