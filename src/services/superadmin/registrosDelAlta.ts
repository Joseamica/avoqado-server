/**
 * Planes editables B3: las dos piezas SQL que comparten la tabla «Versiones» y el correo de las altas a medias, sobre una
 * Organization con alias `o`. UNA sola regla de «quién es un registro» para las dos.
 *
 * 🔴 Cada condición da verdadero o falso, nunca NULL: en un `WHERE`, un NULL tira el renglón en silencio (r3 #1). Por eso los
 * campos que pueden faltar (el tipo del alta, el dominio de un correo) pasan por `COALESCE` y cada pregunta es un `EXISTS`.
 */
import { Prisma } from '@prisma/client'
import { DOMINIOS_DE_PRUEBA } from '../crm/internalEmail'
import { teamOrganizationId } from '../crm/inbound.service'
import { REAL_VENUE_SQL } from '../crm/realVenueSql'

/**
 * Lo que quita `String.prototype.trim()` (los espacios y fines de línea de Unicode, no sólo el espacio), sacado del propio JS: así
 * `BTRIM` recorta exactamente lo mismo que `esCorreoDePrueba` y un tabulador o un espacio duro no esconden un correo de prueba.
 */
const ESPACIOS_DE_TRIM = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i))
  .filter(c => c.trim() === '')
  .join('')

/** El dominio de un correo, en minúsculas y sin espacios, o '' (la misma lectura que `esCorreoDePrueba`). */
const dominio = (correo: Prisma.Sql) =>
  Prisma.sql`COALESCE(LOWER(SUBSTRING(BTRIM(${correo}, ${ESPACIOS_DE_TRIM}) FROM '^.+@([^@]*)$')), '')`
const esDePrueba = (correo: Prisma.Sql) => Prisma.sql`${dominio(correo)} IN (${Prisma.join(DOMINIOS_DE_PRUEBA)})`

/** Un dueño activo de `o`: `role = OWNER`, la membresía activa y la persona activa. */
const DUENO_ACTIVO = Prisma.sql`so."organizationId" = o."id" AND so."role" = 'OWNER' AND so."isActive" = true AND s."active" = true`

const algunaSucursalReal = Prisma.sql`EXISTS (SELECT 1 FROM "Venue" v WHERE v."organizationId" = o."id" AND ${REAL_VENUE_SQL})`

/**
 * ¿`o` es un registro del alta? Un alta propia (su progreso trae `acquisitionSource` y nació junto con ella, a lo más 10 s después:
 * los tres caminos del alta propia —la landing, el registro del panel y el de Google— crean las dos en la MISMA transacción; una
 * organización hecha a mano que abre el asistente después, aunque sea a los 5 min, no cuenta, r3 #7), que no es la del equipo de ventas, ni está oculta en el CRM
 * (la condición de `crm/clientsSql.ts`, r3 #8), ni es una prueba interna (el correo de la organización o el de algún dueño
 * activo con un dominio de `DOMINIOS_DE_PRUEBA`), ni una demo (eligió DEMO o sólo tiene sucursales demo, sin ninguna real).
 * Lee la organización del equipo una vez (con `tx`, dentro de esa transacción).
 *
 * `incluirDemos`: también quien eligió la demo (el aviso a Meta de «cuenta creada», hz:456f47b2:D2: crear la cuenta ya es el hito,
 * aunque después pruebe con datos de mentira). Lo demás, igual.
 */
export async function registroContableSql(opts: { incluirDemos?: boolean } = {}, tx?: Prisma.TransactionClient): Promise<Prisma.Sql> {
  // B4 (T3b): con `tx`, la organización del equipo se lee en la MISMA foto que el conteo («Versiones»); sin él, como siempre.
  const teamOrgId = tx
    ? ((await tx.crmTeam.findUnique({ where: { key: 'default' }, select: { organizationId: true } }))?.organizationId ?? null)
    : await teamOrganizationId()
  return Prisma.sql`(
    EXISTS (
      SELECT 1 FROM "OnboardingProgress" op
      WHERE op."organizationId" = o."id" AND op."acquisitionSource" IS NOT NULL
        AND op."startedAt" <= o."createdAt" + interval '10 seconds'
        ${opts.incluirDemos ? Prisma.empty : Prisma.sql`AND NOT (COALESCE(op."step2_onboardingType"::text, '') = 'DEMO' AND NOT ${algunaSucursalReal})`}
    )
    ${teamOrgId ? Prisma.sql`AND o."id" <> ${teamOrgId}` : Prisma.empty}
    AND NOT EXISTS (SELECT 1 FROM "CrmHiddenClient" h WHERE h."organizationId" = o."id")
    AND NOT ${esDePrueba(Prisma.sql`o."email"`)}
    AND NOT EXISTS (
      SELECT 1 FROM "StaffOrganization" so JOIN "Staff" s ON s."id" = so."staffId"
      WHERE ${DUENO_ACTIVO} AND ${esDePrueba(Prisma.sql`s."email"`)}
    )
    ${
      opts.incluirDemos
        ? Prisma.empty
        : Prisma.sql`AND NOT (
      EXISTS (
        SELECT 1 FROM "Venue" v
        WHERE v."organizationId" = o."id" AND (v."status"::text IN ('LIVE_DEMO', 'TRIAL') OR v."demoExpiresAt" IS NOT NULL)
      )
      AND NOT ${algunaSucursalReal}
    )`
    }
  )`
}

/**
 * El dueño de `o` (activo; el primario y, si no, el que entró primero), con `firstName`, `lastName`, `email` y `phone`. Una
 * subconsulta para `LEFT JOIN LATERAL ${duenoActivoSql} d ON true`: sin dueño activo, sus columnas salen NULL.
 */
export const duenoActivoSql = Prisma.sql`(
  SELECT s."firstName", s."lastName", s."email", s."phone"
  FROM "StaffOrganization" so JOIN "Staff" s ON s."id" = so."staffId"
  WHERE ${DUENO_ACTIVO}
  ORDER BY so."isPrimary" DESC, so."joinedAt" ASC, so."id" ASC
  LIMIT 1
)`
