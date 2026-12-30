// src/services/dashboard/review.dashboard.service.ts
import prisma from '../../utils/prismaClient'
import { DateFilter } from '../../schemas/dashboard/home.schema'
import { ReviewsPageQuery } from '../../schemas/dashboard/review.schema'
import { NotFoundError } from '../../errors/AppError'
import { Prisma, Review } from '@prisma/client'
import { parseDbDateRange, zonaValida } from '@/utils/datetime'
import { utcTs } from '@/utils/sqlDates'
import { escaparLike, plegarTexto, sqlNombreSinContacto, TABLA_DE_PLEGADO_SQL } from '../shared/customerSearch'
import { andAll } from './listSummary.shared'
import { logAction } from './activity-log.service'
import { getContext } from '@/observability/executionContext'

type Estrellas = 1 | 2 | 3 | 4 | 5

export interface ReviewsPage {
  reviews: (Review & { answers: { question: string; rating: number }[] })[]
  /** `total`: las del rango que pasan los filtros. */
  pagination: { page: number; pageSize: number; total: number; totalPages: number }
  /** De todas las que pasan los filtros, no de la página. `totalInRange`: las del rango, sin filtros. */
  stats: {
    totalInRange: number
    averageRating: number
    ratingCounts: Record<Estrellas, number>
    sentiment: { positive: number; neutral: number; negative: number }
    /** % que cambió el promedio de los últimos 7 días contra los 7 anteriores; 0 si el rango no trae completas las dos semanas. */
    trend: number
    /** Las preguntas que agregó el dueño, con el texto que leyó cada cliente: las 20 más contestadas. */
    questions: { question: string; average: number; count: number }[]
  }
}

const SENTIMIENTO: Record<NonNullable<ReviewsPageQuery['sentiment']>, Prisma.Sql> = {
  positive: Prisma.sql`"overallRating" >= 4`,
  neutral: Prisma.sql`"overallRating" = 3`,
  negative: Prisma.sql`"overallRating" < 3`,
}

// El `id` al final desempata: sin él, dos reseñas del mismo instante pueden salir en dos páginas o en ninguna.
const ORDEN: Record<ReviewsPageQuery['sort'], Prisma.Sql> = {
  newest: Prisma.sql`"createdAt" DESC, id DESC`,
  oldest: Prisma.sql`"createdAt", id`,
  highestRated: Prisma.sql`"overallRating" DESC, "createdAt" DESC, id DESC`,
  lowestRated: Prisma.sql`"overallRating", "createdAt" DESC, id DESC`,
  unresponded: Prisma.sql`COALESCE("responseText", '') <> '', "createdAt" DESC, id DESC`,
}

const plegada = (columna: Prisma.Sql) =>
  Prisma.sql`translate(lower(COALESCE(${columna}, '')), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a})`

/** Sin mayúsculas ni acentos, en el comentario o en el nombre. Postgres no acepta el byte nulo en un texto. */
function busqueda(search = '', sinContacto = false): Prisma.Sql[] {
  const texto = plegarTexto(search.split('\u0000').join('')).trim().slice(0, 100)
  if (!texto) return []
  const patron = `%${escaparLike(texto)}%`
  const nombre = Prisma.sql`"customerName"`
  return [
    Prisma.sql`${plegada(Prisma.sql`comment`)} LIKE ${patron} ESCAPE '!' OR ${plegada(sinContacto ? sqlNombreSinContacto(nombre) : nombre)} LIKE ${patron} ESCAPE '!'`,
  ]
}

/**
 * Las reseñas de un rango, por páginas y con sus números exactos (hz:6297cec3:D3). El rango son días completos del negocio, de
 * medianoche a medianoche: Reseñas no lleva el corte de las 4:00 de los reportes de ventas.
 */
export async function getReviewsPage(
  venueId: string,
  query: ReviewsPageQuery,
  opciones: { sinContacto?: boolean } = {},
): Promise<ReviewsPage> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError(`Venue with ID ${venueId} not found`)

  const { page, pageSize, ratings, sentiment, search, sort } = query
  // Sin fechas: los últimos 7 días, con hoy.
  const { from, to } = parseDbDateRange(query.fromDate, query.toDate, zonaValida(venue.timezone), 6)
  const filtros = andAll([
    ...(ratings ? [Prisma.sql`"overallRating" IN (${Prisma.join(ratings)})`] : []),
    ...(sentiment ? [SENTIMIENTO[sentiment]] : []),
    ...busqueda(search, opciones.sinContacto),
  ])
  const ahora = Date.now()
  const haceUnaSemana = new Date(ahora - 7 * 86_400_000)
  const haceDosSemanas = new Date(ahora - 14 * 86_400_000)
  // Con «Semana pasada», por ejemplo, compararía un pedazo de esa semana con el otro.
  const dosSemanas = from <= haceDosSemanas && to.getTime() >= ahora

  // Los números y la página salen de la misma foto, en una sola consulta.
  const [{ ids, total, ultimaSemana, semanaAnterior, ...stats }] = await prisma.$queryRaw<
    Array<
      Omit<ReviewsPage['stats'], 'trend'> & { ids: string[]; total: number; ultimaSemana: number | null; semanaAnterior: number | null }
    >
  >`
    WITH rango AS (
      SELECT id, "createdAt", "overallRating", question, comment, "customerName", "responseText" FROM "Review"
      WHERE "venueId" = ${venueId} AND "createdAt" BETWEEN ${utcTs(from)} AND ${utcTs(to)}
    ), filtradas AS (SELECT * FROM rango WHERE ${filtros})
    SELECT ARRAY(SELECT id FROM filtradas ORDER BY ${ORDEN[sort]} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}) AS ids,
      count(*)::int AS total,
      (SELECT count(*)::int FROM rango) AS "totalInRange",
      COALESCE(avg("overallRating"), 0)::float AS "averageRating",
      json_build_object(
        '1', count(*) FILTER (WHERE "overallRating" = 1), '2', count(*) FILTER (WHERE "overallRating" = 2),
        '3', count(*) FILTER (WHERE "overallRating" = 3), '4', count(*) FILTER (WHERE "overallRating" = 4),
        '5', count(*) FILTER (WHERE "overallRating" = 5)) AS "ratingCounts",
      json_build_object(
        'positive', count(*) FILTER (WHERE ${SENTIMIENTO.positive}), 'neutral', count(*) FILTER (WHERE ${SENTIMIENTO.neutral}),
        'negative', count(*) FILTER (WHERE ${SENTIMIENTO.negative})) AS sentiment,
      avg("overallRating") FILTER (WHERE "createdAt" >= ${utcTs(haceUnaSemana)})::float AS "ultimaSemana",
      avg("overallRating") FILTER (WHERE "createdAt" >= ${utcTs(haceDosSemanas)} AND "createdAt" < ${utcTs(haceUnaSemana)})::float AS "semanaAnterior",
      (SELECT COALESCE(json_agg(q), '[]') FROM (
        SELECT question, avg(rating)::float AS average, count(*)::int AS count
        FROM (
          SELECT a.question, a.rating FROM "ReviewAnswer" a JOIN filtradas f ON f.id = a."reviewId"
          -- La principal que escribió el dueño también: puede haber sido una de las otras (Codex del código r2 #4).
          UNION ALL SELECT question, "overallRating" FROM filtradas WHERE question IS NOT NULL
        ) contestadas
        GROUP BY question
        -- Primero las que hoy pregunta: una recién puesta no se queda fuera del tope (hz:736a17d8:D1, Codex r2 #6).
        ORDER BY COALESCE(question = ANY((SELECT "reviewExtraQuestions" || "reviewQuestion" FROM "VenueSettings" WHERE "venueId" = ${venueId})::text[]), FALSE) DESC,
          count(*) DESC, question LIMIT 100) q) AS questions
    FROM filtradas
  `

  const filas = await prisma.review.findMany({
    where: { venueId, id: { in: ids } },
    take: ids.length,
    include: { answers: { select: { question: true, rating: true }, orderBy: { id: 'asc' } } },
  })
  const porId = new Map(filas.map(r => [r.id, r]))
  return {
    // Una borrada entre las dos consultas no está: se salta.
    reviews: ids.flatMap(id => porId.get(id) ?? []),
    pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    stats: { ...stats, trend: dosSemanas && ultimaSemana && semanaAnterior ? (ultimaSemana / semanaAnterior - 1) * 100 : 0 },
  }
}

export async function getReviewsData(venueId: string, dateFilter: DateFilter): Promise<{ reviews: Review[] }> {
  // Verificar que el venue existe
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  const dateCondition = {
    createdAt: {
      gte: dateFilter.from,
      lte: dateFilter.to,
    },
  }

  const reviews = await prisma.review.findMany({
    where: { venueId, ...dateCondition },
    orderBy: { createdAt: 'desc' },
  })

  return { reviews }
}

/**
 * Delete a review — ADMIN/OWNER entran por el comodín `reviews:*`, no sólo el superadmin.
 * This is a hard delete - use with caution
 */
export async function deleteReview(venueId: string, reviewId: string): Promise<void> {
  // First verify the review exists
  const review = await prisma.review.findFirst({
    where: {
      id: reviewId,
      venueId,
    },
  })

  if (!review) {
    throw new NotFoundError(`Review con ID ${reviewId} no encontrado en esta sucursal`)
  }

  // Delete the review
  await prisma.review.delete({
    where: { id: reviewId },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: review.venueId,
    action: 'REVIEW_DELETED',
    entity: 'Review',
    entityId: reviewId,
    data: { rating: review.overallRating },
  })
}
