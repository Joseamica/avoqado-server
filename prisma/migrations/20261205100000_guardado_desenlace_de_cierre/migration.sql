-- Pedir sin caja prendida: «Ya llegó» deja escrito el desenlace con que cerró un guardado sin convertirlo («cóbralo como venta
-- nueva»). Aditiva y nula: las filas de hoy no cambian.
ALTER TABLE "OnlineOrderGuardado" ADD COLUMN "desenlaceDeCierre" JSONB;
