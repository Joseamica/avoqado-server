-- Planes libres E (Codex b1e r1 #3, R19, R26): el apunte guarda la versión EXACTA de la oferta con la que se guardó la tarjeta.
-- «Paga 12 meses» y la primera entrega la usan, nunca «la versión más nueva que lista esta publicación» (una versión nueva reusa la
-- publicación que no cambió). Aditiva: las filas anteriores quedan en null.
ALTER TABLE "CobroAlVencer" ADD COLUMN "ofertaNumero" INTEGER;
