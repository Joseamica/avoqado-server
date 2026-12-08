-- hz:de3ca3e4:D1 (v10.2, P2): la marca de lo que entró a una caja ya cerrada, su aviso y el aparato que subió el movimiento.
-- Aditivas: default constante (sin reescribir la tabla) o nulas. Un proceso viejo no las lee ni las escribe.
ALTER TABLE "CashDrawerEvent"
  ADD COLUMN "posteriorAlCierre" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "avisadoAt" TIMESTAMP(3),
  ADD COLUMN "createdByDeviceUid" TEXT,
  -- v12 §8 (B4): a quiénes ya les llegó el aviso del movimiento posterior.
  ADD COLUMN "avisadosA" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- v12 §6 (B8): la foto de «Métodos de pago» al firmar el corte. Nula en los cortes de antes.
ALTER TABLE "CashDrawerSession" ADD COLUMN "desgloseAlFirmar" JSONB;

