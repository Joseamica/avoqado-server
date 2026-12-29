-- hz:0e9fdf20:D24 · Con qué dejó el CLIENTE su anticipo en la caja. Aditiva: nula en todo lo que ya hay (se pagó en línea).
SET lock_timeout = '5s';
CREATE TYPE "DepositPaidWith" AS ENUM ('CASH', 'TRANSFER');
ALTER TABLE "Reservation" ADD COLUMN "depositPaidWith" "DepositPaidWith";
