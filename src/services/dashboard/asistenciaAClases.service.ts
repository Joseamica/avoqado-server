/**
 * Asistencia a clases (hz:99e19f75:D4): por cada clase que ya empezó, cuántas personas tenían lugar, cuántas llegaron, cuántas no se presentaron (y a
 * cuántas de ellas les puso la falta el sistema) y a cuántas nadie les marcó nada, con los totales del periodo. Lo leen el DASHBOARD y el MCP. Cuenta personas (`partySize`), no reservas.
 */
import { ClassSessionStatus, Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { parseDbDateRange } from '@/utils/datetime'
import { HORA_DE_CORTE } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'

const PAGINA_POR_DEFECTO = 50
const PAGINA_MAXIMA = 100
/** Un año: es el histórico de un estudio, y una fila por clase pesa poco. */
const DIAS_MAXIMOS = 366

export interface FiltrosDeAsistencia {
  from?: string
  to?: string
  diaDeNegocio?: boolean
  page?: number
  pageSize?: number
  productId?: string
  staffId?: string
}
interface Conteo {
  cupo: number
  inscritos: number
  llegaron: number
  noLlegaron: number
  /** De las que no llegaron, a cuántas les puso la falta el sistema al pasar la tolerancia: nadie marcó su llegada y pudieron haber ido. */
  noLlegaronPorSistema: number
  /** Ya empezó y nadie marcó si llegaron. */
  sinMarcar: number
}
export interface ClaseConAsistencia extends Conteo {
  id: string
  empieza: Date
  clase: string
  instructor: string | null
  cancelada: boolean
}
type Opcion = { id: string; name: string }
export interface AsistenciaAClases {
  from: Date
  to: Date
  /** false = el negocio nunca ha tenido una clase: no hay nada que contar. */
  conClases: boolean
  /** Las clases e instructores del periodo, sin importar el filtro. */
  clases: Opcion[]
  instructores: Opcion[]
  /** Las canceladas se listan y se cuentan aparte: ni su cupo ni su gente suman. */
  resumen: Conteo & { clases: number; canceladas: number }
  rows: ClaseConAsistencia[]
  pagination: { page: number; pageSize: number; total: number; totalPages: number }
}

interface Leido {
  conClases: boolean
  clases: Opcion[] | null
  instructores: Opcion[] | null
  resumen: AsistenciaAClases['resumen']
  filas: Array<Omit<ClaseConAsistencia, 'empieza'> & { empieza: string }> | null
}

const entero = (valor: number | undefined, siFalta: number, maximo: number) =>
  Math.min(maximo, Math.max(1, Math.trunc(valor ?? siFalta) || siFalta))

export async function leerAsistenciaAClases(venueId: string, filtros: FiltrosDeAsistencia = {}): Promise<AsistenciaAClases> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError('No encontramos ese negocio.')
  // Sin fechas: los últimos 7 días, con hoy.
  const { from, to } = parseDbDateRange(filtros.from, filtros.to, venue.timezone, 6, filtros.diaDeNegocio ? HORA_DE_CORTE : undefined)
  if (from > to) throw new BadRequestError('El rango termina antes de empezar')
  if (Math.round((to.getTime() - from.getTime()) / 86_400_000) > DIAS_MAXIMOS) {
    throw new BadRequestError(`El rango máximo es de ${DIAS_MAXIMOS} días`)
  }
  const pageSize = entero(filtros.pageSize, PAGINA_POR_DEFECTO, PAGINA_MAXIMA)
  // El tope sólo evita un OFFSET que Postgres no sabe leer.
  const page = entero(filtros.page, 1, 1_000_000)
  const deLaClase = filtros.productId ? Prisma.sql`p."productId" = ${filtros.productId}` : Prisma.sql`true`
  const delInstructor = filtros.staffId ? Prisma.sql`p."assignedStaffId" = ${filtros.staffId}` : Prisma.sql`true`

  // Los totales y la página salen de la misma foto, en una sola consulta.
  const [{ conClases, clases, instructores, resumen, filas }] = await prisma.$queryRaw<Leido[]>`
    WITH periodo AS (
      SELECT cs.id, cs."startsAt", cs."productId", cs."assignedStaffId", cs.capacity, cs.status = ${ClassSessionStatus.CANCELLED}::"ClassSessionStatus" AS cancelada,
             pr.name AS clase, NULLIF(TRIM(CONCAT_WS(' ', s."firstName", s."lastName")), '') AS instructor
      FROM "ClassSession" cs JOIN "Product" pr ON pr.id = cs."productId" LEFT JOIN "Staff" s ON s.id = cs."assignedStaffId"
      WHERE cs."venueId" = ${venueId} AND cs."startsAt" BETWEEN ${utcTs(from)} AND ${utcTs(to)}
        AND cs."startsAt" <= ${utcTs(new Date())} -- La que no ha empezado todavía no tiene asistencia.
    ), contadas AS (
      SELECT p.*, COALESCE(r.inscritos, 0)::int AS inscritos, COALESCE(r.llegaron, 0)::int AS llegaron,
             COALESCE(r."noLlegaron", 0)::int AS "noLlegaron", COALESCE(r."noLlegaronPorSistema", 0)::int AS "noLlegaronPorSistema", COALESCE(r."sinMarcar", 0)::int AS "sinMarcar"
      FROM periodo p LEFT JOIN LATERAL (
        SELECT sum(r."partySize") AS inscritos, sum(r."partySize") FILTER (WHERE r.status IN ('CHECKED_IN', 'COMPLETED')) AS llegaron,
               sum(r."partySize") FILTER (WHERE r.status = 'NO_SHOW') AS "noLlegaron",
               sum(r."partySize") FILTER (WHERE r.status = 'NO_SHOW' AND r."statusLog"->-1->>'by' = 'SYSTEM') AS "noLlegaronPorSistema",
               sum(r."partySize") FILTER (WHERE r.status IN ('PENDING', 'CONFIRMED')) AS "sinMarcar"
        FROM "Reservation" r WHERE r."venueId" = ${venueId} AND r."classSessionId" = p.id AND r.status <> 'CANCELLED'
      ) r ON true
      WHERE ${deLaClase} AND ${delInstructor}
    )
    SELECT EXISTS (SELECT 1 FROM "ClassSession" WHERE "venueId" = ${venueId}) AS "conClases",
      (SELECT json_agg(json_build_object('id', o.id, 'name', o.name) ORDER BY o.name, o.id) FROM (SELECT DISTINCT "productId" AS id, clase AS name FROM periodo) o) AS clases,
      (SELECT json_agg(json_build_object('id', o.id, 'name', o.name) ORDER BY o.name, o.id) FROM (SELECT DISTINCT "assignedStaffId" AS id, instructor AS name FROM periodo WHERE instructor IS NOT NULL) o) AS instructores,
      (SELECT json_build_object('clases', count(*) FILTER (WHERE NOT cancelada), 'canceladas', count(*) FILTER (WHERE cancelada), 'cupo', COALESCE(sum(capacity) FILTER (WHERE NOT cancelada), 0),
          'inscritos', COALESCE(sum(inscritos) FILTER (WHERE NOT cancelada), 0), 'llegaron', COALESCE(sum(llegaron) FILTER (WHERE NOT cancelada), 0),
          'noLlegaron', COALESCE(sum("noLlegaron") FILTER (WHERE NOT cancelada), 0), 'noLlegaronPorSistema', COALESCE(sum("noLlegaronPorSistema") FILTER (WHERE NOT cancelada), 0),
          'sinMarcar', COALESCE(sum("sinMarcar") FILTER (WHERE NOT cancelada), 0)) FROM contadas) AS resumen,
      (SELECT json_agg(json_build_object('id', f.id, 'empieza', f."startsAt", 'clase', f.clase, 'instructor', f.instructor, 'cancelada', f.cancelada, 'cupo', f.capacity,
          'inscritos', f.inscritos, 'llegaron', f.llegaron, 'noLlegaron', f."noLlegaron", 'noLlegaronPorSistema', f."noLlegaronPorSistema", 'sinMarcar', f."sinMarcar") ORDER BY f."startsAt" DESC, f.id DESC)
        FROM (SELECT * FROM contadas ORDER BY "startsAt" DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}) f) AS filas
  `
  const total = resumen.clases + resumen.canceladas
  return {
    from,
    to,
    conClases,
    clases: clases ?? [],
    instructores: instructores ?? [],
    resumen,
    rows: (filas ?? []).map(f => ({ ...f, empieza: new Date(`${f.empieza}Z`) })),
    pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
  }
}
