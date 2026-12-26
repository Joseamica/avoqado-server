-- «Permisos como Square», fase 6, paso 1 (hz:a3cf9914:D29): el SERVIDOR deja de nombrar "permissions", "deniedPermissions" y
-- "exactSince" de "VenueRolePermission" (salen del cliente de Prisma con @ignore). Desde ahora las llena la base:
--   - "exactSince": el CHECK "VenueRolePermission_exactSince_not_null" la exige y se queda. Con su valor por omisión, una fila
--     nueva nace como lista exacta también para el SERVIDOR anterior, si hay que regresar.
--   - "permissions": no tenía valor por omisión ("deniedPermissions" ya lo tiene desde 20260818203702).
-- Ninguna fila cambia: SET DEFAULT sólo vale para las que se inserten después. No recorre la tabla; pide ACCESS EXCLUSIVE un
-- instante, con 20 intentos de 200 ms como 20261205180000 (un intento que espera no forma a todo el negocio detrás de él).
-- Idempotente. Si falla: `prisma migrate resolve --rolled-back 20261226100000_vrp_columnas_viejas_se_llenan_solas` y se repite.
-- ("exactPermissions" no se toca: aquí no cambia ningún permiso.)
DO $$
DECLARE
  intento integer;
BEGIN
  FOR intento IN 1..20 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '200ms', true);
      ALTER TABLE "VenueRolePermission"
        ALTER COLUMN "permissions" SET DEFAULT ARRAY[]::TEXT[],
        ALTER COLUMN "exactSince" SET DEFAULT CURRENT_TIMESTAMP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF intento = 20 THEN
        RAISE EXCEPTION 'No se pudo apartar "VenueRolePermission" en 20 intentos (una transacción larga la tiene). No se cambió nada: repite el despliegue tras prisma migrate resolve --rolled-back 20261226100000_vrp_columnas_viejas_se_llenan_solas'
          USING ERRCODE = 'lock_not_available';
      END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
