-- Autofactura con el QR del ticket en un negocio sin terminal (hz:b0c28cec:D3, 3-dic-2026).
-- Interruptor por RFC: «Que el cliente se facture solo con el QR del ticket». Sólo cuenta cuando ese es el ÚNICO RFC del negocio
-- y no tiene comercios ligados; con comercios, la autofactura se prende en cada comercio, como siempre.
-- Apagado de fábrica. ADITIVA: una columna nueva con default; no toca ningún dato existente.
ALTER TABLE "FiscalEmisor" ADD COLUMN "autofacturaSinComercio" BOOLEAN NOT NULL DEFAULT false;
