-- hz:9d7aece9:D3. Sólo agrega: nadie cambia el día que se publica.
-- globalDelNegocio: los comercios que nadie ha agregado (una terminal nueva) entran a la factura global de Avoqado. Apagado de fábrica.
-- globalDesde: la última vez que se prendió o creció la global de este RFC; un periodo que cerró antes no se timbra solo. NULL = desde antes.
ALTER TABLE "FiscalEmisor"
  ADD COLUMN "globalDelNegocio" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "globalDesde" TIMESTAMP(3);
