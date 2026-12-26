-- La serie de una terminal «Retirada» (la marca de robo) no vuelve a entrar, aunque la borren (founder, 25-dic, opción B: hz:7d798c6d:D7).
-- La base es la única autoridad: diez lugares crean terminales o les ponen serie, y ninguna revisión hecha ANTES de insertar cierra la
-- carrera contra quien la está borrando. Sólo agrega: tabla nueva, tres funciones y tres disparadores. No toca filas de "Terminal".
-- Reversión (no se ejecuta):
--   DROP TRIGGER "Terminal_serie_retirada_se_guarda" ON "Terminal";
--   DROP TRIGGER "Terminal_serie_retirada_antes" ON "Terminal"; DROP TRIGGER "Terminal_serie_retirada_despues" ON "Terminal";
--   DROP FUNCTION "serieRetiradaSeGuarda"(); DROP FUNCTION "serieRetiradaNoEntra"();
--   DROP FUNCTION "esSerieDeTerminalRetirada"(text, text); DROP FUNCTION "terminalSerialKey"(text);
--   DROP TABLE "RetiredTerminalSerial";
SET LOCAL lock_timeout = '5s';

CREATE TABLE "RetiredTerminalSerial" (
    "serialKey" TEXT NOT NULL,
    "serialNumber" TEXT NOT NULL,
    "terminalId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "venueName" TEXT,
    "organizationId" TEXT,
    "deletedById" TEXT,
    "deletedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RetiredTerminalSerial_pkey" PRIMARY KEY ("serialKey")
);

-- La misma llave que `terminalIdentityKey` (src/utils/terminalSerial.ts): sin espacios como los quita JavaScript, sin «AVQD-», en minúsculas.
CREATE FUNCTION "terminalSerialKey"(serie text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(regexp_replace(regexp_replace(serie, '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g'), '^AVQD-', '', 'i'))
$$;

-- ¿Está bloqueada, o es de otra terminal que sigue en RETIRED? En UNA sentencia: quien la borra pasa la serie de un lado al otro al
-- confirmar, así que cualquier lectura la ve en uno de los dos.
CREATE FUNCTION "esSerieDeTerminalRetirada"(serie text, excepto text) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM "RetiredTerminalSerial" r WHERE r."serialKey" = "terminalSerialKey"(serie))
      OR EXISTS (
        SELECT 1 FROM "Terminal" t
         WHERE t."status" = 'RETIRED' AND t."id" IS DISTINCT FROM excepto
           AND "terminalSerialKey"(serie) <> '' AND "terminalSerialKey"(t."serialNumber") = "terminalSerialKey"(serie)
      )
$$;

CREATE FUNCTION "serieRetiradaNoEntra"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Reescribir la misma serie (con o sin «AVQD-») no es ponerle otra.
  IF TG_OP = 'UPDATE' AND "terminalSerialKey"(NEW."serialNumber") = "terminalSerialKey"(OLD."serialNumber") THEN
    RETURN NEW;
  END IF;
  IF "esSerieDeTerminalRetirada"(NEW."serialNumber", NEW."id") THEN
    RAISE EXCEPTION 'TERMINAL_SERIAL_RETIRED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- ANTES: contesta que está retirada en vez de «ya existe». DESPUÉS: el alta que esperó en el índice único a que terminara el borrado
-- vuelve a leer. Sólo con el de ANTES, esa alta entraba.
CREATE TRIGGER "Terminal_serie_retirada_antes" BEFORE INSERT OR UPDATE OF "serialNumber" ON "Terminal"
FOR EACH ROW WHEN (NEW."serialNumber" IS NOT NULL) EXECUTE FUNCTION "serieRetiradaNoEntra"();
CREATE TRIGGER "Terminal_serie_retirada_despues" AFTER INSERT OR UPDATE OF "serialNumber" ON "Terminal"
FOR EACH ROW WHEN (NEW."serialNumber" IS NOT NULL) EXECUTE FUNCTION "serieRetiradaNoEntra"();

-- Quién la borró lo escribe el servicio en la misma transacción: aquí no se sabe.
CREATE FUNCTION "serieRetiradaSeGuarda"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "RetiredTerminalSerial" ("serialKey", "serialNumber", "terminalId", "venueId", "venueName", "organizationId", "deletedAt")
  SELECT "terminalSerialKey"(OLD."serialNumber"), OLD."serialNumber", OLD."id", OLD."venueId", v."name", v."organizationId",
         now() AT TIME ZONE 'UTC'
    FROM (SELECT 1) uno LEFT JOIN "Venue" v ON v."id" = OLD."venueId"
   WHERE "terminalSerialKey"(OLD."serialNumber") <> ''
  ON CONFLICT ("serialKey") DO UPDATE SET
    "serialNumber" = EXCLUDED."serialNumber", "terminalId" = EXCLUDED."terminalId", "venueId" = EXCLUDED."venueId",
    "venueName" = EXCLUDED."venueName", "organizationId" = EXCLUDED."organizationId", "deletedAt" = EXCLUDED."deletedAt", "deletedById" = NULL;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "Terminal_serie_retirada_se_guarda" AFTER DELETE ON "Terminal"
FOR EACH ROW WHEN (OLD."status" = 'RETIRED' AND OLD."serialNumber" IS NOT NULL) EXECUTE FUNCTION "serieRetiradaSeGuarda"();
