-- hz:ddfcd1d0:D5 · CEDIS fase 0, B: la base no guarda una venta nueva ("Order") en una sucursal con las ventas apagadas
-- ("Venue"."salesEnabled" = false: un almacén, o una tienda que el dueño apagó). Los candados del código (`assertVenueSalesEnabled`)
-- siguen dando el aviso antes; esto cubre el canal que no lo traiga, de hoy o futuro.
-- Pasan, porque no son vender aquí:
--   · una venta hecha en OTRO sistema que Avoqado sólo copia ("originSystem" <> 'AVOQADO': delivery, POS externo); ya se cobró allá.
--   · LA orden que la transacción declaró en `avoqado.orden_con_ventas_apagadas` ('<venueId>|<orderId>|<motivo>', con
--     set_config(…, true)): registrar dinero que un procesador ya capturó (el aprobado manda) o una devolución. Quien declara genera
--     antes el id de esa orden (Codex r5 #4): ninguna otra orden la puede gastar, y dura sólo esa transacción.
-- Apagar las ventas espera a las ventas en curso de esa sucursal (Codex r4 #5). Así una venta, o termina antes de apagar, o lee
-- ya apagado:
--   · READ COMMITTED (casi todas): cada orden toma un candado COMPARTIDO de la sucursal antes de leer "salesEnabled" y el UPDATE que
--     la apaga toma el EXCLUSIVO. Las ventas no se esperan entre sí y editar otra cosa de la sucursal no espera nada.
--   · REPEATABLE READ/SERIALIZABLE (pocas: pago manual, folios, paquetes): la lectura va FOR SHARE sobre "VenueSalesSwitch", la copia
--     del interruptor en su propia fila (Codex r5 #2). Sobre "Venue" chocaba con quien la bloquea sin apagar nada (archivar extras,
--     guardar ajustes); sobre su fila sólo choca con quien prende o apaga las ventas.
-- "VenueSalesSwitch" la escribe SÓLO el disparador de "Venue" (alta y cambio real de "salesEnabled"): los escritores de hoy no cambian.
-- El código traduce el rechazo (P0001 con este texto) al 403 VENUE_SALES_DISABLED de siempre (`src/utils/ventasApagadas.ts`).
-- ponytail: el apagado espera a las ventas en curso de esa sucursal (pocos segundos; si su transacción tiene plazo corto puede
-- vencer y se repite). Y si en el mismo instante una venta a medias edita la fila de "Venue", o el UPDATE que apaga cambia también
-- una llave única (el slug), las dos se esperan y Postgres aborta una con 40P01: la red de interbloqueo o la persona la repite.
-- Reversión (no se ejecuta):
--   DROP TRIGGER IF EXISTS "Venue_copia_el_interruptor_de_ventas_al_cambiar" ON "Venue";
--   DROP TRIGGER IF EXISTS "Venue_copia_el_interruptor_de_ventas_al_nacer" ON "Venue";
--   DROP FUNCTION IF EXISTS "copiarInterruptorDeVentas"();
--   DROP TRIGGER IF EXISTS "Venue_apagar_ventas_espera_las_ventas_en_curso" ON "Venue";
--   DROP FUNCTION IF EXISTS "apagarVentasEsperaLasVentasEnCurso"();
--   DROP TRIGGER IF EXISTS "Order_solo_en_sucursal_que_vende" ON "Order";
--   DROP FUNCTION IF EXISTS "ordenSoloEnSucursalQueVende"();
--   DROP TABLE IF EXISTS "VenueSalesSwitch";
BEGIN;
SET LOCAL lock_timeout = '5s';

-- La copia del interruptor (sin FK a "Venue", como "Exchange": una fila suelta no estorba y no agrega candados a "Venue").
CREATE TABLE "VenueSalesSwitch" (
    "venueId" TEXT NOT NULL,
    "salesEnabled" BOOLEAN NOT NULL,

    CONSTRAINT "VenueSalesSwitch_pkey" PRIMARY KEY ("venueId")
);

CREATE OR REPLACE FUNCTION "copiarInterruptorDeVentas"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "VenueSalesSwitch" ("venueId", "salesEnabled") VALUES (NEW.id, NEW."salesEnabled")
  ON CONFLICT ("venueId") DO UPDATE SET "salesEnabled" = EXCLUDED."salesEnabled";
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "Venue_copia_el_interruptor_de_ventas_al_nacer" ON "Venue";
CREATE TRIGGER "Venue_copia_el_interruptor_de_ventas_al_nacer"
AFTER INSERT ON "Venue"
FOR EACH ROW EXECUTE FUNCTION "copiarInterruptorDeVentas"();

-- Sólo un cambio REAL: un guardado que repite el mismo valor no toca la fila (no espera a las ventas en curso).
DROP TRIGGER IF EXISTS "Venue_copia_el_interruptor_de_ventas_al_cambiar" ON "Venue";
CREATE TRIGGER "Venue_copia_el_interruptor_de_ventas_al_cambiar"
AFTER UPDATE OF "salesEnabled" ON "Venue"
FOR EACH ROW
WHEN (NEW."salesEnabled" IS DISTINCT FROM OLD."salesEnabled")
EXECUTE FUNCTION "copiarInterruptorDeVentas"();

-- Después de los disparadores: una sucursal que nazca mientras tanto ya queda copiada (y el ON CONFLICT no la duplica).
INSERT INTO "VenueSalesSwitch" ("venueId", "salesEnabled")
SELECT id, "salesEnabled" FROM "Venue"
ON CONFLICT ("venueId") DO UPDATE SET "salesEnabled" = EXCLUDED."salesEnabled";

CREATE OR REPLACE FUNCTION "ordenSoloEnSucursalQueVende"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  declarada text := coalesce(current_setting('avoqado.orden_con_ventas_apagadas', true), '');
  vende boolean;
BEGIN
  IF NEW."originSystem" <> 'AVOQADO' THEN
    RETURN NEW;
  END IF;
  IF declarada <> '' AND split_part(declarada, '|', 1) = NEW."venueId" AND split_part(declarada, '|', 2) = NEW.id THEN
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') = 'read committed' THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('ventas-de-la-sucursal:' || NEW."venueId", 0));
    SELECT "salesEnabled" INTO vende FROM "Venue" WHERE id = NEW."venueId"; -- foto nueva, tomada ya con el candado
  ELSE
    -- La foto de REPEATABLE READ/SERIALIZABLE puede ser de antes del apagado. FOR SHARE (por id, sin filtrar el valor) espera al
    -- apagado en curso y, ya confirmado, da el 40001 que su reintento resuelve con una foto nueva; y mientras esta venta siga
    -- abierta el apagado la espera. Sin el candado de arriba: los dos juntos, en otro orden que el apagado, se interbloquean.
    SELECT "salesEnabled" INTO vende FROM "VenueSalesSwitch" WHERE "venueId" = NEW."venueId" FOR SHARE;
    IF NOT FOUND THEN -- una sucursal sin copia (no debería existir): la regla de antes, sobre "Venue"
      SELECT "salesEnabled" INTO vende FROM "Venue" WHERE id = NEW."venueId" FOR SHARE;
    END IF;
  END IF;
  IF vende = false THEN
    RAISE EXCEPTION 'VENUE_SALES_DISABLED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "Order_solo_en_sucursal_que_vende" ON "Order";
CREATE TRIGGER "Order_solo_en_sucursal_que_vende"
BEFORE INSERT ON "Order"
FOR EACH ROW EXECUTE FUNCTION "ordenSoloEnSucursalQueVende"();

CREATE OR REPLACE FUNCTION "apagarVentasEsperaLasVentasEnCurso"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ventas-de-la-sucursal:' || NEW.id, 0));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "Venue_apagar_ventas_espera_las_ventas_en_curso" ON "Venue";
CREATE TRIGGER "Venue_apagar_ventas_espera_las_ventas_en_curso"
BEFORE UPDATE OF "salesEnabled" ON "Venue"
FOR EACH ROW
WHEN (NEW."salesEnabled" = false AND OLD."salesEnabled" IS DISTINCT FROM false)
EXECUTE FUNCTION "apagarVentasEsperaLasVentasEnCurso"();

COMMIT;
