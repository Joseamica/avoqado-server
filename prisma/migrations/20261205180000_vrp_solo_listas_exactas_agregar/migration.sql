-- «Permisos como Square», fase 3c (hz:e255fb63:D3): la base deja de aceptar filas heredadas de "VenueRolePermission".
--
-- Un solo bloque, en la transacción de este archivo: o queda todo o no cambia nada.
--   1. Que no quede ninguna heredada, leyendo sin apartar la tabla. Si queda una, falla aquí sin cambiar nada: conviértela con
--      scripts/permisos-f3-migrar-a-lista-exacta.ts. Así una base que nunca corrió el script no recibe la marca (paso 2) con
--      heredadas, y la validación de la migración siguiente no falla por una heredada (Codex f3c r1 #2).
--   2. La marca `PlatformSettings.listasExactasDesde`, donde faltaba (bases nuevas, la del CI, la local; en producción ya la puso
--      el script de la fase 3 y aquí no cambia). Con el CHECK el panel viejo ya no puede escribir; sin la marca el editor nuevo
--      tampoco guardaría. Va en esta migración y no en la de validar: si validar fallara, la marca ya está y «Roles y permisos»
--      sigue guardando.
--   3. El CHECK NOT VALID: aparta la tabla (ACCESS EXCLUSIVE) un instante y no la recorre; desde ahí toda fila que se inserte o se
--      actualice se revisa. La validación de lo que ya existe va en la migración siguiente, en su propia transacción y con un
--      candado que no frena lecturas ni escrituras (Codex f3-plan r3 #5 y r4 #5).
--
-- La marca y el CHECK se piden con reintentos, como `with_lock_retries` de GitLab: 20 intentos de 200 ms con medio segundo entre
-- uno y otro. Mientras un intento espera, las lecturas de permisos que llegan se forman detrás de él: con 200 ms, una petición
-- espera a lo más eso, no los 2 s de un solo intento (Codex f3c r1 #1). Si en los 20 no lo consigue (una transacción larga tiene
-- la tabla), falla sin cambiar nada.
-- Idempotente (Codex f3c r1 #3): si el despliegue se corta después del COMMIT y antes de que Prisma lo anote, repetirlo no choca.
-- En cualquier fallo: `prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar` y repetir el despliegue.
--
-- Reversión (no se ejecuta; sólo hacia adelante, ver .claude/rules/critical-warnings.md):
--   ALTER TABLE "VenueRolePermission" DROP CONSTRAINT "VenueRolePermission_exactSince_not_null";
DO $$
DECLARE
  intento integer;
BEGIN
  IF EXISTS (SELECT 1 FROM "VenueRolePermission" WHERE "exactSince" IS NULL) THEN
    RAISE EXCEPTION 'Quedan filas heredadas en "VenueRolePermission". No se cambió nada: conviértelas con scripts/permisos-f3-migrar-a-lista-exacta.ts y repite el despliegue tras prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar'
      USING ERRCODE = 'check_violation';
  END IF;

  FOR intento IN 1..20 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '200ms', true);
      INSERT INTO "PlatformSettings" ("id", "listasExactasDesde", "updatedAt")
      VALUES ('default', NOW() AT TIME ZONE 'UTC', NOW() AT TIME ZONE 'UTC')
      ON CONFLICT ("id") DO UPDATE
        SET "listasExactasDesde" = EXCLUDED."listasExactasDesde", "updatedAt" = EXCLUDED."updatedAt"
        WHERE "PlatformSettings"."listasExactasDesde" IS NULL;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'VenueRolePermission_exactSince_not_null' AND conrelid = '"VenueRolePermission"'::regclass
      ) THEN
        ALTER TABLE "VenueRolePermission"
          ADD CONSTRAINT "VenueRolePermission_exactSince_not_null" CHECK ("exactSince" IS NOT NULL) NOT VALID;
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF intento = 20 THEN
        RAISE EXCEPTION 'No se pudo apartar "VenueRolePermission" en 20 intentos (una transacción larga la tiene). No se cambió nada: repite el despliegue tras prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar'
          USING ERRCODE = 'lock_not_available';
      END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
