-- Valida los diez CHECK que 20261208130000 puso NOT VALID (hz:46220f3c:D1). VALIDATE toma SHARE UPDATE EXCLUSIVE: recorre cada
-- tabla sin frenar lecturas ni escrituras (sólo choca con otro DDL o un VACUUM FULL). La migración anterior comprobó que ninguna
-- fila los violaba y desde entonces no entra otra. Si fallara (otro DDL más de 5 s, o una fila que se coló en el instante entre
-- la revisión y el candado), no cambia nada y los CHECK siguen revisando toda fila nueva; se corrige y se repite con
-- `prisma migrate resolve --rolled-back 20261208130001_candados_de_fila_lote_1_validar`. Repetirla ya validada no hace nada.
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_signo_por_tipo";
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_saldo_reabierto_acotado";
ALTER TABLE "StockBatch" VALIDATE CONSTRAINT "StockBatch_restante_dentro_del_lote";
ALTER TABLE "CreditItemBalance" VALIDATE CONSTRAINT "CreditItemBalance_saldo_no_negativo";
ALTER TABLE "CashDrawerSession" VALIDATE CONSTRAINT "CashDrawerSession_importes_fisicos";
ALTER TABLE "Customer" VALIDATE CONSTRAINT "Customer_puntos_no_negativos";
ALTER TABLE "StampEvent" VALIDATE CONSTRAINT "StampEvent_signo_por_tipo";
ALTER TABLE "RawMaterialMovement" VALIDATE CONSTRAINT "RawMaterialMovement_traslado_signo";
ALTER TABLE "JournalLine" VALIDATE CONSTRAINT "JournalLine_cargo_o_abono";
ALTER TABLE "JournalEntry" VALIDATE CONSTRAINT "JournalEntry_totales_cuadrados";
