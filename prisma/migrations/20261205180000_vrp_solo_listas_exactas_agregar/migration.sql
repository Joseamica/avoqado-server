-- «Permisos como Square», fase 3c (hz:e255fb63:D3): la base deja de aceptar filas heredadas de "VenueRolePermission".
--
-- Un solo bloque, en la transacción de este archivo: o queda todo o no cambia nada. Cada intento, dentro de su subtransacción:
--   1. Aparta la tabla en SHARE: frena a los escritores (todos toman ROW EXCLUSIVE en `candadoDelPuesto`) y deja pasar las
--      lecturas. Bajo ese candado nadie puede escribir una heredada entre la revisión y el CHECK (Codex f3c r2 #1).
--   2. Que no quede ninguna heredada. Si queda una, falla sin cambiar nada: conviértela con
--      scripts/permisos-f3-migrar-a-lista-exacta.ts. Así una base que nunca corrió el script no recibe la marca con heredadas, y
--      la validación de la migración siguiente no puede fallar por una heredada (Codex f3c r1 #2).
--   3. La marca `PlatformSettings.listasExactasDesde`, sólo donde falta (bases nuevas, la del CI, la local; en producción ya la
--      puso el script de la fase 3 y aquí ni se toca su fila). Con el CHECK el panel viejo ya no puede escribir; sin la marca el
--      editor nuevo tampoco guardaría. Va aquí y no en la migración de validar: si validar fallara, «Roles y permisos» guarda.
--   4. El CHECK NOT VALID: sube a ACCESS EXCLUSIVE un instante y no recorre la tabla; desde ahí toda fila que se inserte o se
--      actualice se revisa. La validación de lo que ya existe va en la migración siguiente, en su propia transacción y con un
--      candado que no frena lecturas ni escrituras (Codex f3-plan r3 #5 y r4 #5).
--
-- Los candados se piden en 20 intentos de 200 ms con medio segundo entre uno y otro, como `with_lock_retries` de GitLab. Mientras
-- un intento espera, lo que llega se forma detrás: con 200 ms una petición espera a lo más eso, no los 2 s de un solo intento
-- (Codex f3c r1 #1). Al fallar un intento se revierte su subtransacción y suelta TODO: entre intentos la migración no retiene
-- nada de la tabla, así que un ALTER o un VACUUM FULL de otra sesión no queda formado detrás de ella (Codex f3c r2 #2). Si en los
-- 20 no lo consigue (una transacción larga tiene la tabla), falla sin cambiar nada.
-- Idempotente (Codex f3c r1 #3): si el despliegue se corta después del COMMIT y antes de que Prisma lo anote, repetirlo no choca.
-- En cualquier fallo: `prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar` y repetir el despliegue.
--
-- Reversión (no se ejecuta; sólo hacia adelante, ver .claude/rules/critical-warnings.md):
--   ALTER TABLE "VenueRolePermission" DROP CONSTRAINT "VenueRolePermission_exactSince_not_null";
DO $$
DECLARE
  intento integer;
BEGIN
  FOR intento IN 1..20 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '200ms', true);
      LOCK TABLE "VenueRolePermission" IN SHARE MODE;
      IF EXISTS (SELECT 1 FROM "VenueRolePermission" WHERE "exactSince" IS NULL) THEN
        RAISE EXCEPTION 'Quedan filas heredadas en "VenueRolePermission". No se cambió nada: conviértelas con scripts/permisos-f3-migrar-a-lista-exacta.ts y repite el despliegue tras prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM "PlatformSettings" WHERE "id" = 'default' AND "listasExactasDesde" IS NOT NULL) THEN
        INSERT INTO "PlatformSettings" ("id", "listasExactasDesde", "updatedAt")
        VALUES ('default', NOW() AT TIME ZONE 'UTC', NOW() AT TIME ZONE 'UTC')
        ON CONFLICT ("id") DO UPDATE
          SET "listasExactasDesde" = EXCLUDED."listasExactasDesde", "updatedAt" = EXCLUDED."updatedAt"
          WHERE "PlatformSettings"."listasExactasDesde" IS NULL;
      END IF;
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
