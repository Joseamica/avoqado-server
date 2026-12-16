-- Planes libres C2: el registro de los abonos SPEI comprobados en el banco (un solo destino por abono), las transferencias que salen
-- de la cuenta de Avoqado para devolverlos, la marca del estreno y la forma de aprobación de cada pedido de terminal.
-- Aditiva: tablas nuevas y una columna con default; ninguna fila de hoy cambia de comportamiento (todo pedido de hoy queda «LIGA»).

-- 1. El abono: se registra SIN_APLICAR y recibe UN destino.
CREATE TABLE "DepositoRecibido" (
    "id" TEXT NOT NULL,
    "bancoEmisor" TEXT NOT NULL,
    "fechaOperacion" DATE NOT NULL,
    "clave" TEXT NOT NULL,
    "montoCents" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "aplicadoCents" INTEGER NOT NULL DEFAULT 0,
    "devueltoCents" INTEGER NOT NULL DEFAULT 0,
    "explicadoCents" INTEGER NOT NULL DEFAULT 0,
    "motivoDiferencia" TEXT,
    "destino" TEXT NOT NULL DEFAULT 'SIN_APLICAR',
    "venueId" TEXT NOT NULL,
    "registradoEnIntentoId" TEXT,
    "registradoEnPedidoId" TEXT,
    "intentoId" TEXT,
    "terminalOrderId" TEXT,
    "pedidoDeLaDevolucionId" TEXT,
    "motivo" TEXT,
    "aplicadoEn" TIMESTAMP(3),
    "aplicadoPorId" TEXT,
    "devolucionTomadaPor" TEXT,
    "devolucionTomadaEn" TIMESTAMP(3),
    "registradoPorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepositoRecibido_pkey" PRIMARY KEY ("id"),
    -- La llave del CEP: participante emisor tal como viene (el catálogo sólo pone el nombre), clave de rastreo normalizada.
    CONSTRAINT "DepositoRecibido_banco_check" CHECK ("bancoEmisor" ~ '^[0-9]{4,5}$'),
    CONSTRAINT "DepositoRecibido_clave_check" CHECK ("clave" ~ '^[A-Z0-9]{1,30}$'),
    CONSTRAINT "DepositoRecibido_monto_check" CHECK ("montoCents" > 0),
    CONSTRAINT "DepositoRecibido_revision_check" CHECK ("revision" >= 1),
    CONSTRAINT "DepositoRecibido_destino_check" CHECK ("destino" IN ('SIN_APLICAR', 'PLAN', 'PEDIDO_TERMINAL', 'DEVOLUCION')),
    -- Familia S: recibido = aplicado + pendiente + devuelto + explicado; lo pendiente nunca es negativo.
    CONSTRAINT "DepositoRecibido_dinero_check" CHECK (
        "aplicadoCents" >= 0 AND "devueltoCents" >= 0 AND "explicadoCents" >= 0
        AND "aplicadoCents"::bigint + "devueltoCents" + "explicadoCents" <= "montoCents"
    ),
    -- La forma de cada destino: qué referencia lleva y cuánto aplica.
    CONSTRAINT "DepositoRecibido_forma_check" CHECK (
        ("destino" = 'SIN_APLICAR' AND "intentoId" IS NULL AND "terminalOrderId" IS NULL AND "pedidoDeLaDevolucionId" IS NULL
            AND "aplicadoCents" = 0 AND "devueltoCents" = 0 AND "explicadoCents" = 0)
        OR ("destino" = 'PLAN' AND "intentoId" IS NOT NULL AND "terminalOrderId" IS NULL AND "pedidoDeLaDevolucionId" IS NULL)
        OR ("destino" = 'PEDIDO_TERMINAL' AND "terminalOrderId" IS NOT NULL AND "intentoId" IS NULL AND "pedidoDeLaDevolucionId" IS NULL
            AND "aplicadoCents" = "montoCents" AND "explicadoCents" = 0)
        OR ("destino" = 'DEVOLUCION' AND "terminalOrderId" IS NULL AND ("intentoId" IS NULL OR "pedidoDeLaDevolucionId" IS NULL)
            AND "aplicadoCents" = 0 AND "explicadoCents" = 0)
    ),
    CONSTRAINT "DepositoRecibido_aplicadoEn_check" CHECK (("aplicadoEn" IS NULL) = ("destino" = 'SIN_APLICAR')),
    CONSTRAINT "DepositoRecibido_toma_check" CHECK (("devolucionTomadaPor" IS NULL) = ("devolucionTomadaEn" IS NULL))
);

CREATE UNIQUE INDEX "DepositoRecibido_intentoId_key" ON "DepositoRecibido"("intentoId");
CREATE UNIQUE INDEX "DepositoRecibido_bancoEmisor_fechaOperacion_clave_key" ON "DepositoRecibido"("bancoEmisor", "fechaOperacion", "clave");
CREATE INDEX "DepositoRecibido_destino_createdAt_idx" ON "DepositoRecibido"("destino", "createdAt");
CREATE INDEX "DepositoRecibido_registradoEnIntentoId_idx" ON "DepositoRecibido"("registradoEnIntentoId");
CREATE INDEX "DepositoRecibido_venueId_createdAt_idx" ON "DepositoRecibido"("venueId", "createdAt");
-- Un pedido se paga una vez; la devolución de un abono incompleto no le impide pagarse con otro SPEI (r8 #3).
CREATE UNIQUE INDEX "DepositoRecibido_terminalOrderId_pagado_key" ON "DepositoRecibido"("terminalOrderId") WHERE "destino" = 'PEDIDO_TERMINAL';

ALTER TABLE "DepositoRecibido" ADD CONSTRAINT "DepositoRecibido_registradoEnPedidoId_fkey" FOREIGN KEY ("registradoEnPedidoId") REFERENCES "TerminalOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DepositoRecibido" ADD CONSTRAINT "DepositoRecibido_terminalOrderId_fkey" FOREIGN KEY ("terminalOrderId") REFERENCES "TerminalOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DepositoRecibido" ADD CONSTRAINT "DepositoRecibido_pedidoDeLaDevolucionId_fkey" FOREIGN KEY ("pedidoDeLaDevolucionId") REFERENCES "TerminalOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Cada transferencia que sale de la cuenta de Avoqado para devolver un abono (r12 #2): la misma salida no cierra dos deudas.
CREATE TABLE "SalidaBancaria" (
    "id" TEXT NOT NULL,
    "bancoEmisor" TEXT NOT NULL,
    "fechaOperacion" DATE NOT NULL,
    "clave" TEXT NOT NULL,
    "montoCents" INTEGER NOT NULL,
    "devueltoCents" INTEGER NOT NULL,
    "depositoId" TEXT NOT NULL,
    "archivoPath" TEXT,
    "registradoPorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalidaBancaria_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalidaBancaria_banco_check" CHECK ("bancoEmisor" ~ '^[0-9]{4,5}$'),
    CONSTRAINT "SalidaBancaria_clave_check" CHECK ("clave" ~ '^[A-Z0-9]{1,30}$'),
    CONSTRAINT "SalidaBancaria_monto_check" CHECK ("montoCents" > 0),
    CONSTRAINT "SalidaBancaria_devuelto_check" CHECK ("devueltoCents" >= 0 AND "devueltoCents" <= "montoCents")
);

CREATE UNIQUE INDEX "SalidaBancaria_bancoEmisor_fechaOperacion_clave_key" ON "SalidaBancaria"("bancoEmisor", "fechaOperacion", "clave");
CREATE INDEX "SalidaBancaria_depositoId_idx" ON "SalidaBancaria"("depositoId");
ALTER TABLE "SalidaBancaria" ADD CONSTRAINT "SalidaBancaria_depositoId_fkey" FOREIGN KEY ("depositoId") REFERENCES "DepositoRecibido"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. La marca del estreno: una sola fila; existe desde que se activa la primera oferta v2.
CREATE TABLE "EstrenoDelRegistroSpei" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "estrenadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "estrenadoPorId" TEXT,

    CONSTRAINT "EstrenoDelRegistroSpei_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EstrenoDelRegistroSpei_una_check" CHECK ("id" = 1)
);

-- 4. Un depósito no se borra ni se reescribe: sólo se corrige sin destino, recibe UN destino y, con él, sólo resuelve lo pendiente.
CREATE OR REPLACE FUNCTION deposito_recibido_inmutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un depósito no se borra (%)', OLD.id;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW."registradoPorId" IS DISTINCT FROM OLD."registradoPorId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: su identidad no cambia (%)', OLD.id;
  END IF;
  IF NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: cada cambio sube la revisión (%)', OLD.id;
  END IF;

  IF OLD.destino = 'SIN_APLICAR' AND NEW.destino = 'SIN_APLICAR' THEN
    -- Sin destino: sus datos y su negocio se corrigen; dónde se registró sólo se llena si estaba vacío, o se suelta al cambiar de negocio.
    IF NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
       AND NOT (OLD."registradoEnIntentoId" IS NULL OR (NEW."registradoEnIntentoId" IS NULL AND NEW."venueId" IS DISTINCT FROM OLD."venueId")) THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el aviso donde se registró no se reemplaza (%)', OLD.id;
    END IF;
    IF NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
       AND NOT (OLD."registradoEnPedidoId" IS NULL OR (NEW."registradoEnPedidoId" IS NULL AND NEW."venueId" IS DISTINCT FROM OLD."venueId")) THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el pedido donde se registró no se reemplaza (%)', OLD.id;
    END IF;
    IF NEW."devolucionTomadaPor" IS NOT NULL OR NEW.motivo IS NOT NULL OR NEW."motivoDiferencia" IS NOT NULL
       OR NEW."aplicadoPorId" IS NOT NULL THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un abono sin destino no se toma ni se aplica (%)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.destino = 'SIN_APLICAR' THEN
    -- Recibe su destino, una sola vez, sin cambiar de negocio ni sus datos.
    IF NEW."venueId" IS DISTINCT FROM OLD."venueId" OR NEW."bancoEmisor" IS DISTINCT FROM OLD."bancoEmisor"
       OR NEW."fechaOperacion" IS DISTINCT FROM OLD."fechaOperacion" OR NEW.clave IS DISTINCT FROM OLD.clave
       OR NEW."montoCents" IS DISTINCT FROM OLD."montoCents"
       OR NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
       OR NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
       OR NEW."devueltoCents" <> OLD."devueltoCents" OR NEW."explicadoCents" <> OLD."explicadoCents" THEN
      RAISE EXCEPTION 'DEPOSITO_INMUTABLE: al recibir destino sólo cambia su destino (%)', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  -- Con destino: llave, monto, negocio, destino y referencias fijos; sólo se resuelve lo pendiente.
  IF NEW.destino IS DISTINCT FROM OLD.destino OR NEW."venueId" IS DISTINCT FROM OLD."venueId"
     OR NEW."bancoEmisor" IS DISTINCT FROM OLD."bancoEmisor" OR NEW."fechaOperacion" IS DISTINCT FROM OLD."fechaOperacion"
     OR NEW.clave IS DISTINCT FROM OLD.clave OR NEW."montoCents" IS DISTINCT FROM OLD."montoCents"
     OR NEW."intentoId" IS DISTINCT FROM OLD."intentoId" OR NEW."terminalOrderId" IS DISTINCT FROM OLD."terminalOrderId"
     OR NEW."pedidoDeLaDevolucionId" IS DISTINCT FROM OLD."pedidoDeLaDevolucionId"
     OR NEW."registradoEnIntentoId" IS DISTINCT FROM OLD."registradoEnIntentoId"
     OR NEW."registradoEnPedidoId" IS DISTINCT FROM OLD."registradoEnPedidoId"
     OR NEW.motivo IS DISTINCT FROM OLD.motivo OR NEW."aplicadoEn" IS DISTINCT FROM OLD."aplicadoEn"
     OR NEW."aplicadoPorId" IS DISTINCT FROM OLD."aplicadoPorId" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: un depósito con destino no cambia (%)', OLD.id;
  END IF;
  IF NEW."aplicadoCents" > OLD."aplicadoCents" OR NEW."devueltoCents" < OLD."devueltoCents"
     OR NEW."explicadoCents" < OLD."explicadoCents" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: lo aplicado sólo baja y lo devuelto o explicado sólo sube (%)', OLD.id;
  END IF;
  IF NEW."motivoDiferencia" IS DISTINCT FROM OLD."motivoDiferencia" AND NEW."explicadoCents" = OLD."explicadoCents" THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: el motivo sólo cambia al explicar el sobrante (%)', OLD.id;
  END IF;
  IF OLD."devolucionTomadaPor" IS NOT NULL AND (NEW."devolucionTomadaPor" IS DISTINCT FROM OLD."devolucionTomadaPor"
     OR NEW."devolucionTomadaEn" IS DISTINCT FROM OLD."devolucionTomadaEn") THEN
    RAISE EXCEPTION 'DEPOSITO_INMUTABLE: la devolución ya la tomó otra persona (%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER deposito_recibido_inmutable
BEFORE UPDATE OR DELETE ON "DepositoRecibido"
FOR EACH ROW EXECUTE FUNCTION deposito_recibido_inmutable();

CREATE OR REPLACE FUNCTION salida_bancaria_inmutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SALIDA_INMUTABLE: una transferencia de salida no se cambia ni se borra (%)', OLD.id;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER salida_bancaria_inmutable
BEFORE UPDATE OR DELETE ON "SalidaBancaria"
FOR EACH ROW EXECUTE FUNCTION salida_bancaria_inmutable();

-- 5. Cada pedido de terminal nace con su forma de aprobación (Astra 4, opción C): un SPEI después del estreno, CON_DEPOSITO.
ALTER TABLE "TerminalOrder" ADD COLUMN "aprobacionSpei" TEXT NOT NULL DEFAULT 'LIGA';
ALTER TABLE "TerminalOrder" ADD CONSTRAINT "TerminalOrder_aprobacionSpei_check" CHECK ("aprobacionSpei" IN ('LIGA', 'CON_DEPOSITO'));

CREATE OR REPLACE FUNCTION terminal_order_forma_de_aprobacion() RETURNS trigger AS $$
BEGIN
  IF NEW."paymentMethod" = 'SPEI' AND EXISTS (SELECT 1 FROM "EstrenoDelRegistroSpei") THEN
    NEW."aprobacionSpei" := 'CON_DEPOSITO';
  ELSE
    NEW."aprobacionSpei" := 'LIGA';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER terminal_order_forma_de_aprobacion
BEFORE INSERT ON "TerminalOrder"
FOR EACH ROW EXECUTE FUNCTION terminal_order_forma_de_aprobacion();

-- Un pedido CON_DEPOSITO sólo se paga con su depósito registrado; uno LIGA pasa como hoy, sin ninguna lectura.
CREATE OR REPLACE FUNCTION terminal_order_spei_con_deposito() RETURNS trigger AS $$
BEGIN
  IF NEW."aprobacionSpei" IS DISTINCT FROM OLD."aprobacionSpei" THEN
    RAISE EXCEPTION 'FORMA_DE_APROBACION_FIJA: la forma de aprobación de un pedido no cambia (%)', OLD.id;
  END IF;
  IF NEW."aprobacionSpei" = 'CON_DEPOSITO' AND NEW."paymentStatus" = 'PAID' AND OLD."paymentStatus" IS DISTINCT FROM 'PAID'
     AND NOT EXISTS (SELECT 1 FROM "DepositoRecibido" d WHERE d."terminalOrderId" = NEW.id AND d.destino = 'PEDIDO_TERMINAL') THEN
    RAISE EXCEPTION 'SPEI_SIN_DEPOSITO: el pedido % se aprueba con los datos de su depósito', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER terminal_order_spei_con_deposito
BEFORE UPDATE OF "paymentStatus", "aprobacionSpei" ON "TerminalOrder"
FOR EACH ROW EXECUTE FUNCTION terminal_order_spei_con_deposito();

-- 6. Bases locales con una v2 ya vigente: ya estrenaron. Producción no tiene v2. Límite conocido (NO-BLOQUEA): ahí los pedidos de
--    antes quedan LIGA y se aprueban por la liga.
INSERT INTO "EstrenoDelRegistroSpei" ("id", "estrenadoEn")
SELECT 1, (now() AT TIME ZONE 'utc')
FROM "PlanOfferPointer" p
JOIN "PlanOfferVersion" v ON v.id = p."currentVersionId"
WHERE v.definition->>'schemaVersion' = '2'
ON CONFLICT ("id") DO NOTHING;
