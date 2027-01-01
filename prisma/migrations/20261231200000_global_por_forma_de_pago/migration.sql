-- hz:eebc2dd4:D2. Sólo agrega: nadie cambia el día que se publica.
-- globalPorFormaDePago: una factura global por cada forma de pago, en vez de una sola por periodo. Apagado de fábrica.
ALTER TABLE "FiscalEmisor" ADD COLUMN "globalPorFormaDePago" BOOLEAN NOT NULL DEFAULT false;
