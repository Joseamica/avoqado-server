/**
 * El tablero por etapa y mover una pieza. Un renglón por encargo en «Cotizado» y uno por pieza en lo demás: cada etapa viva, una sola
 * columna con las archivadas que tengan piezas, y «Listo».
 */
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { ajustesParaEscribir, etapasVivas } from './ajustes.service'
import { anotarPaso, conEncargo, versionesDe, type Actor } from './candado'
import { saldosDe } from './cuenta'
import { CAMBIO_PENDIENTE, CUANDO, ENCARGOS, ENTREGA, VIVA } from './lista.service'
import { diaDe, diaDeLaFecha, folioDeEncargo } from './reglas'
import type { ColumnaDelTablero, FichaVista, TarjetaDelTablero } from './tipos'
import { fichaDe } from './vista'

const POR_COLUMNA = 20
const TOPE = 50

type Fila = Omit<TarjetaDelTablero, 'folio' | 'promisedOn' | 'depositMissing'> & {
  columna: string
  lugar: number
  total: number
  number: number
  promisedOn: Date | null
}

/** Una página de cada columna, o de una sola, con sus totales. `vivas` se lee antes: así ninguna pieza se queda sin columna. */
async function leer(venueId: string, vivas: string[], page: number, pageSize: number, sola?: string) {
  const desde = (page - 1) * pageSize
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  const hoy = diaDe(new Date(), timezone)
  // El primero de cada columna viene siempre: trae el total aunque la página pedida esté vacía.
  const filas = await prisma.$queryRaw<Fila[]>`
    SELECT n.columna, n.lugar, n.total, n."workOrderId", n."itemId", n.number, n."customerName", n."promisedOn", n."promisedTime", n."changePending", n."when",
           COALESCE(n.title, p.title) AS title, p.pieces, CASE WHEN n.columna = 'archived' THEN s.name END AS "stageName"
    FROM (
      SELECT t.*, count(*) OVER (PARTITION BY t.columna)::int AS total,
             row_number() OVER (PARTITION BY t.columna ORDER BY t."promisedOn" NULLS LAST, t.number DESC, t."itemId")::int AS lugar
      FROM (
        SELECT CASE WHEN w.status = 'QUOTED' THEN 'quoted' WHEN i."readyAt" IS NOT NULL THEN 'ready'
                    WHEN i."stageId" = ANY(${vivas}) THEN i."stageId" ELSE 'archived' END AS columna,
               w.id AS "workOrderId", i.id AS "itemId", i.title, i."stageId", w.number, w."customerName", v.id AS "quoteId", ${ENTREGA}, ${CAMBIO_PENDIENTE},
               ${CUANDO(hoy, Prisma.sql`i."readyAt" IS NULL`)}
        FROM ${ENCARGOS} LEFT JOIN "WorkOrderItem" i ON i."workOrderId" = w.id AND ${VIVA}
        WHERE w."venueId" = ${venueId} AND (w.status = 'QUOTED' OR (w.status = 'ACCEPTED' AND i.id IS NOT NULL))
      ) t WHERE ${sola ? Prisma.sql`t.columna = ${sola}` : Prisma.sql`true`}
    ) n CROSS JOIN LATERAL (
      SELECT (array_agg(p.title ORDER BY p.position))[1] AS title, count(*)::int AS pieces FROM "WorkOrderQuoteItem" p WHERE p."quoteId" = n."quoteId"
    ) p LEFT JOIN "WorkOrderStage" s ON s.id = n."stageId"
    WHERE n.lugar = 1 OR (n.lugar > ${desde} AND n.lugar <= ${desde + pageSize}) ORDER BY n.columna, n.lugar`

  const aprobados = filas.filter(f => f.columna !== 'quoted' && f.lugar > desde).map(f => f.workOrderId)
  const saldos = await saldosDe(prisma, venueId, [...new Set(aprobados)])

  return (key: string): { total: number; cards: TarjetaDelTablero[] } => {
    const suyas = filas.filter(f => f.columna === key)
    return {
      total: suyas[0]?.total ?? 0,
      cards: suyas
        .filter(f => f.lugar > desde)
        .map(({ columna: _c, lugar: _l, total: _t, number, promisedOn, ...f }) => {
          const saldo = saldos.get(f.workOrderId)
          return {
            ...f,
            folio: folioDeEncargo(number),
            promisedOn: promisedOn && diaDeLaFecha(promisedOn),
            ...(saldo && { depositMissing: saldo.anticipoQueFalta.greaterThan(0) }),
          }
        }),
    }
  }
}

export async function leerTablero(venueId: string): Promise<{ columns: ColumnaDelTablero[]; pageSize: number }> {
  const etapas = await etapasVivas(prisma, venueId)
  const columna = await leer(
    venueId,
    etapas.map(e => e.id),
    1,
    POR_COLUMNA,
  )
  const archivadas = columna('archived')
  return {
    columns: [
      { key: 'quoted', name: null, ...columna('quoted') },
      ...etapas.map(({ id: key, name }) => ({ key, name, ...columna(key) })),
      ...(archivadas.total > 0 ? [{ key: 'archived', name: null, ...archivadas }] : []),
      { key: 'ready', name: null, ...columna('ready') },
    ],
    pageSize: POR_COLUMNA,
  }
}

/** Una que no existe, o la de una etapa ya archivada, contesta vacía. */
export async function leerColumna(
  venueId: string,
  key: string,
  page: number,
  pageSize: number,
): Promise<{ cards: TarjetaDelTablero[]; total: number; page: number; pageSize: number }> {
  const porPagina = Math.min(pageSize, TOPE)
  const vivas = (await etapasVivas(prisma, venueId)).map(e => e.id)
  const columna = await leer(venueId, vivas, page, porPagina, key)
  return { ...columna(key), page, pageSize: porPagina }
}

/**
 * A una etapa viva o a «Listo» (`to: 'ready'`). Gana el último destino, así que no pide ni sube la versión del encargo. A donde ya está, no
 * pasa nada.
 */
export async function moverPieza(venueId: string, id: string, itemId: string, to: string, actor: Actor): Promise<FichaVista> {
  await conEncargo(venueId, id, {}, async (tx, encargo) => {
    if (encargo.status === 'QUOTED')
      throw new ConflictError('Este encargo todavía no está aprobado. Sus piezas se mueven cuando se apruebe.')
    // Con los ajustes tomados, nadie archiva la etapa a la que va a entrar.
    await ajustesParaEscribir(tx, venueId)
    const pieza = await tx.workOrderItem.findFirst({
      where: { id: itemId, workOrderId: id, addedAt: { not: null }, removedAt: null },
      select: { title: true, readyAt: true, stageId: true, stage: { select: { name: true } } },
    })
    if (!pieza) throw new NotFoundError('Esa pieza ya no está en el encargo. Vuelve a abrirlo.', 'WORK_ORDER_NOT_FOUND')
    if (to === (pieza.readyAt ? 'ready' : pieza.stageId)) return

    const etapa = to === 'ready' ? null : await tx.workOrderStage.findUnique({ where: { id: to, venueId } })
    if (to !== 'ready' && !etapa) throw new BadRequestError('Esa etapa ya no existe. Recarga la página.')
    if (etapa?.archivedAt) throw new ConflictError('Esa etapa ya no se usa. Elige otra.', 'WORK_ORDER_STAGE_ARCHIVED')
    await tx.workOrderItem.update({ where: { id: itemId }, data: etapa ? { stageId: etapa.id, readyAt: null } : { readyAt: new Date() } })

    const { aprobada } = await versionesDe(tx, encargo)
    // El nombre que la etapa tiene hoy, aunque después cambie; `null` es «Listo», que no es una etapa.
    await anotarPaso(tx, encargo, 'WORK_ORDER_PIECE_MOVED', aprobada!.number, actor, {
      piece: pieza.title,
      from: pieza.readyAt ? null : (pieza.stage?.name ?? null),
      to: etapa?.name ?? null,
    })
  })
  return fichaDe(venueId, id, actor)
}
