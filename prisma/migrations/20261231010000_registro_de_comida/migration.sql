-- hz:c2377907 · registro de comida en la app de campo. Sólo agrega: sin tope, los descansos se calculan igual, y el ajuste nace apagado.
ALTER TABLE "toques_de_descanso"
  ADD COLUMN "tope" TIMESTAMP(3),
  ADD COLUMN "latitude" DOUBLE PRECISION,
  ADD COLUMN "longitude" DOUBLE PRECISION,
  ADD COLUMN "accuracy" DOUBLE PRECISION,
  ADD COLUMN "ubicacionFalsa" BOOLEAN;

ALTER TABLE "OrganizationAttendanceConfig" ADD COLUMN "registrarComida" BOOLEAN NOT NULL DEFAULT false;
