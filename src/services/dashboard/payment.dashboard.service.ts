// services/dashboard/payment.dashboard.service.ts

import { cobroQueLaLiquido, filaConEncargo, DE_QUE_ENCARGO, type EncargoDelCobro } from '../shared/cuentaDeEncargo'
import { COBROS_DE_VENTA } from '../shared/ticketTotals'
import { Prisma, TransactionStatus, PaymentMethod, PaymentSource, PaymentType, CardBrand, CardEntryMode } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { MOTIVO_EXCLUSION_DEL_PROTOCOLO, bloquearConSuOriginal, cobrosDelProtocolo } from '../shared/cobroDelProtocolo'
import { exchangeProtectedPayments, paymentProtectedByExchange } from '../exchanges/exchangeMarks'
import prisma from '../../utils/prismaClient'
import { STAFF_PUBLIC_SELECT } from '../../utils/staffPublicSelect'
import { PaginatedPaymentsResponse } from '../../schemas/dashboard/payment.schema'
import { logAction } from './activity-log.service'
import { devolvibleDe, leerDevolvibleDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { aCentavos } from '../shared/repartoDescuento'
import { sePuedeQuitarElCliente } from '../shared/ligaDeClienteEnVenta'
import { devueltoParaElDetalle, listRefundsForPayment } from './refund.dashboard.service'
import {
  MINDFORM_NEW_VENUE_ID,
  forEachLegacyPaymentPage,
  getLegacyPayments,
  shouldIncludeLegacyPayments,
  filterLegacyRowsByMethodSource,
  type LegacyPayment,
} from '../legacy/qrPayments.legacy.service'
import logger from '../../config/logger'
import { utcTs } from '../../utils/sqlDates'
import { getContext } from '@/observability/executionContext'
import { andAll } from './listSummary.shared'
import {
  hasClientFilters,
  paymentRowPassesClientFilters,
  paymentsClientSqlScope,
  paymentsSqlScope,
  type PaymentClientFilters,
} from './paymentSummary.dashboard.service'
import type { WhereKeyset } from '../exports/exportadores/comun'
import { conZona } from '../exports/horaDelNegocio'

/** Los de `PaymentClientFilters` (importe, internacional, marca, pestaña) los aplican la lista y sus exportes en SQL: `llavesEnSql`. */
export interface PaymentFilters extends PaymentClientFilters {
  // Multi-select filter arrays (preferred)
  merchantAccountIds?: string[]
  methods?: string[]
  sources?: string[]
  staffIds?: string[]
  /** Aparatos (ids de `Terminal`) y/o `SIN_APARATO`. Se resuelve con `conAparatosResueltos` antes de armar el where. */
  deviceIds?: string[]
  /** Interno: `deviceIds` ya resuelto. Lo llena `conAparatosResueltos`; nadie lo manda en la petición. */
  aparatos?: AparatosResueltos
  // Single-value filters kept for backward compatibility (TPV, scripts, etc.)
  merchantAccountId?: string
  method?: string
  source?: string
  staffId?: string
  search?: string
  startDate?: string
  endDate?: string
}

/**
 * `CARD` sólo existe en el puente QR legacy. Para la tabla Payment nativa equivale
 * a las dos variantes reales; sin esta expansión, seleccionar “Tarjeta” ocultaba
 * todos los pagos nuevos y el listado discrepaba del resumen.
 */
export function normalizeNativePaymentMethods(methods?: readonly string[]): string[] | undefined {
  if (!methods) return undefined
  const normalized = methods.flatMap(method => (method === 'CARD' ? ['CREDIT_CARD', 'DEBIT_CARD'] : [method]))
  return Array.from(new Set(normalized))
}

// ─── Filtro «Aparato» (30-nov-2026) ──────────────────────────────────────────
// Un cobro de la TPV dice su aparato en `terminalId`; uno del POS, en `createdByDeviceUid` (el `X-Device-ID` de la
// petición), que se liga a su `Terminal` por `(venueId, deviceUid)`. «Sin aparato» = ninguno de los dos lleva a un aparato
// de este negocio (ligas de pago, el panel, POS de antes de existir el campo, un aparato borrado).

/** El valor de `deviceIds` que pide «Sin aparato». */
export const SIN_APARATO = 'none'
// «Seleccionar todos» manda todos los del historial + «Sin aparato»; el largo de la URL lo acota antes que esto.
const MAX_APARATOS_EN_FILTRO = 1000
// ponytail: un negocio tiene decenas de aparatos; con más de esto «Sin aparato» truena (nunca recorta en silencio).
const MAX_APARATOS_DEL_NEGOCIO = 5000

export interface AparatosResueltos {
  /** Ids de `Terminal` pedidos: casan `Payment.terminalId`. */
  terminalIds: string[]
  /** `deviceUid` de esos aparatos EN ESTE negocio: casan `Payment.createdByDeviceUid`. */
  deviceUids: string[]
  sinAparato: boolean
  /** Todos los `deviceUid` del negocio (sólo con `sinAparato`): un uid que no está aquí no lleva a ningún aparato. */
  uidsDelNegocio: string[]
}

/** Resuelve `deviceIds` a lo que leen los dos `where` (Prisma y SQL). Sin `deviceIds`, devuelve los filtros tal cual. */
export async function conAparatosResueltos<F extends PaymentFilters | undefined>(venueId: string, filters: F): Promise<F> {
  if (!filters?.deviceIds?.length || filters.aparatos) return filters
  if (filters.deviceIds.length > MAX_APARATOS_EN_FILTRO) {
    throw new BadRequestError(`Puedes filtrar hasta ${MAX_APARATOS_EN_FILTRO} aparatos a la vez`)
  }
  const sinAparato = filters.deviceIds.includes(SIN_APARATO)
  const terminalIds = Array.from(new Set(filters.deviceIds.filter(id => id !== SIN_APARATO)))
  const [elegidos, delNegocio] = await Promise.all([
    terminalIds.length > 0
      ? prisma.terminal.findMany({
          where: { venueId, id: { in: terminalIds }, deviceUid: { not: null } },
          select: { deviceUid: true },
          take: terminalIds.length,
        })
      : Promise.resolve([]),
    sinAparato
      ? prisma.terminal.findMany({
          where: { venueId, deviceUid: { not: null } },
          select: { deviceUid: true },
          take: MAX_APARATOS_DEL_NEGOCIO + 1,
        })
      : Promise.resolve([]),
  ])
  if (delNegocio.length > MAX_APARATOS_DEL_NEGOCIO) {
    throw new BadRequestError('Este negocio tiene demasiados aparatos para filtrar por «Sin aparato»')
  }
  const uids = (rows: Array<{ deviceUid: string | null }>) => rows.map(r => r.deviceUid).filter((u): u is string => Boolean(u))
  return { ...filters, aparatos: { terminalIds, deviceUids: uids(elegidos), sinAparato, uidsDelNegocio: uids(delNegocio) } }
}

/** El predicado del filtro «Aparato» (Prisma). Ninguna parte ⇒ no casa nada. Espejo SQL: `aparatosSql`. */
function aparatosWhere(a: AparatosResueltos): Prisma.PaymentWhereInput {
  const or: Prisma.PaymentWhereInput[] = []
  if (a.terminalIds.length > 0) or.push({ terminalId: { in: a.terminalIds } })
  // El uid del POS sólo cuenta cuando la fila no trae terminal de la TPV: la misma prioridad que la columna (`conAparato`).
  if (a.deviceUids.length > 0) or.push({ terminalId: null, createdByDeviceUid: { in: a.deviceUids } })
  if (a.sinAparato) {
    or.push(
      a.uidsDelNegocio.length > 0
        ? { terminalId: null, OR: [{ createdByDeviceUid: null }, { createdByDeviceUid: { notIn: a.uidsDelNegocio } }] }
        : { terminalId: null },
    )
  }
  return or.length > 0 ? { OR: or } : { id: { in: [] } }
}

/** Un aparato como lo ve ESTE negocio: una terminal ya trasladada a otro negocio sale sin nombre (no se enseña el de allá). */
export type AparatoDeLaFila = { id: string; name: string | null }
export function aparatoVisto(venueId: string, t: { id: string; name: string; venueId: string }): AparatoDeLaFila {
  return { id: t.id, name: t.venueId === venueId ? t.name : null }
}

/**
 * Dos aparatos del negocio con el MISMO nombre se distinguen por la cola de su id («Caja · 7f3a»), en la tabla, el selector y el
 * archivo. Una consulta agrupada por página (los nombres de esa página).
 */
export async function desambiguarNombres(venueId: string, aparatos: AparatoDeLaFila[]): Promise<AparatoDeLaFila[]> {
  const nombres = Array.from(new Set(aparatos.map(a => a.name).filter((n): n is string => Boolean(n))))
  if (nombres.length === 0) return aparatos
  const grupos = await prisma.terminal.groupBy({ by: ['name'], where: { venueId, name: { in: nombres } }, _count: { _all: true } })
  const repetidos = new Set(grupos.filter(g => g._count._all > 1).map(g => g.name))
  const propuestas = aparatos.map(a => (a.name && repetidos.has(a.name) ? { ...a, name: `${a.name} · ${a.id.slice(-4)}` } : a))
  const cambiadas = propuestas.filter((p, i) => p.name !== aparatos[i].name).map(p => p.name as string)
  if (cambiadas.length === 0) return propuestas
  // La etiqueta corta no puede chocar con otro nombre del negocio ni con otra etiqueta (Codex código r4 #1): si choca, va el id
  // completo, que nunca se repite.
  const ocupados = new Set(
    (await prisma.terminal.groupBy({ by: ['name'], where: { venueId, name: { in: cambiadas } }, _count: { _all: true } })).map(g => g.name),
  )
  const veces = new Map<string, number>()
  for (const p of propuestas) if (p.name) veces.set(p.name, (veces.get(p.name) ?? 0) + 1)
  return propuestas.map((p, i) =>
    p.name !== aparatos[i].name && (ocupados.has(p.name as string) || (veces.get(p.name as string) ?? 0) > 1)
      ? { ...p, name: `${aparatos[i].name} · ${p.id}` }
      : p,
  )
}

/**
 * El aparato de cada fila, para la columna «Aparato»: el de `terminal` si es de la TPV; si no, el `Terminal` del negocio
 * con su `createdByDeviceUid` (UNA consulta por página). Quita `terminal` de la fila y deja `device` (campo nuevo).
 */
export async function conAparato<
  // `id` para que no sea un tipo «débil»: las filas del QR legacy no traen ninguno de los otros dos.
  T extends { id: string; terminal?: { id: string; name: string; venueId: string } | null; createdByDeviceUid?: string | null },
>(venueId: string, rows: T[]): Promise<Array<Omit<T, 'terminal'> & { device: AparatoDeLaFila | null }>> {
  const uids = Array.from(new Set(rows.filter(r => !r.terminal && r.createdByDeviceUid).map(r => r.createdByDeviceUid as string)))
  const delPos =
    uids.length > 0
      ? await prisma.terminal.findMany({
          where: { venueId, deviceUid: { in: uids } },
          select: { id: true, name: true, deviceUid: true },
          take: uids.length,
        })
      : []
  const porUid = new Map(delPos.map(t => [t.deviceUid as string, { id: t.id, name: t.name }]))
  const crudos = rows.map(({ terminal, ...resto }) => ({
    resto,
    device: terminal ? aparatoVisto(venueId, terminal) : resto.createdByDeviceUid ? (porUid.get(resto.createdByDeviceUid) ?? null) : null,
  }))
  const unicos = Array.from(new Map(crudos.filter(c => c.device).map(c => [c.device!.id, c.device!])).values())
  const vistos = new Map((await desambiguarNombres(venueId, unicos)).map(d => [d.id, d]))
  return crudos.map(({ resto, device }) => ({ ...resto, device: device ? (vistos.get(device.id) ?? device) : null }))
}

/**
 * D-3 (saldo a favor): el medio de sistema de la fila (`STORE_CREDIT`, `GIFT_CARD`, `EXCHANGE_CREDIT`) o null, como campo OPCIONAL
 * `tenderSystemKind` (el mismo nombre que el detalle del Cambio, `exchangeDetail.ts`). Sin él, el panel enseñaba una devolución a saldo
 * a favor como «Otro» (`method = OTHER`). Se lee en la MISMA consulta (este `select` en el `include`) y sólo viaja el campo plano.
 * Igual con el encargo del que es el abono (`DE_QUE_ENCARGO`): sale como `workOrder`, y sólo si es de uno.
 */
const MEDIO_DE_SISTEMA = { select: { systemKind: true } } as const
/** El aparato de la TPV de la fila (columna «Aparato»). El del POS lo pone `conAparato`. */
const APARATO_DE_LA_FILA = { select: { id: true, name: true, venueId: true } } as const
function conMedioDeSistema<T extends { tenderType?: { systemKind: string | null } | null } & Parameters<typeof filaConEncargo>[0]>(
  p: T,
): Omit<T, 'tenderType'> & { tenderSystemKind: string | null } & EncargoDelCobro {
  const { tenderType, ...resto } = filaConEncargo(p)
  return { ...resto, tenderSystemKind: tenderType?.systemKind ?? null }
}

// ─── Importe, internacional, marca y pestaña en la lista y sus exportes (hz:fe08a09c:D1) ──
// Prisma no sabe escribir `amount + tipAmount` ni la regla del JSON. Con alguno de esos filtros, el SQL de las tarjetas dice CUÁLES
// son (sólo las llaves de una página, y el total) y las filas se releen por id con el `findMany` de siempre. Sin ellos no se usa.

/** El WHERE de la lista completo, en SQL. `corte` y `keyset`: los del exporte en segundo plano. */
function dondeEnSql(venueId: string, filters: PaymentFilters | undefined, corte?: Date, keyset?: WhereKeyset): Prisma.Sql {
  const partes = [paymentsSqlScope(venueId, filters), paymentsClientSqlScope(filters)]
  if (corte) partes.push(Prisma.sql`p."createdAt" <= ${utcTs(corte)}`)
  if (keyset?.OR) {
    const { createdAt, id } = keyset.OR[1]
    partes.push(Prisma.sql`(p."createdAt", p."id") < (${utcTs(createdAt)}, ${id.lt})`)
  }
  return andAll(partes)
}

type Llave = { id: string; createdAt: Date }
const llavesEnSql = (donde: Prisma.Sql, limit: number, offset = 0, db: Prisma.TransactionClient = prisma): Promise<Llave[]> =>
  db.$queryRaw<Llave[]>`
    SELECT p."id", p."createdAt" FROM "Payment" p WHERE ${donde}
    ORDER BY p."createdAt" DESC, p."id" DESC LIMIT ${limit} OFFSET ${offset}`

async function contarEnSql(donde: Prisma.Sql): Promise<number> {
  const [fila] = await prisma.$queryRaw<Array<{ total: number }>>`SELECT COUNT(*)::int AS "total" FROM "Payment" p WHERE ${donde}`
  return fila.total
}

/** Siempre con su sucursal, aunque los ids ya salgan filtrados por ella. */
const porLlaves = (venueId: string, llaves: Array<{ id: string }>) => ({ venueId, id: { in: llaves.map(l => l.id) } })

/** Lo más nuevo primero; el id desempata los cobros del mismo instante. */
const ORDEN_DE_LA_LISTA = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]
const comparaLista = (a: Llave, b: Llave) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || b.id.localeCompare(a.id)

export async function getPaymentsData(
  venueId: string,
  page: number,
  pageSize: number,
  filters?: PaymentFilters,
): Promise<PaginatedPaymentsResponse> {
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido')
  }

  // Calculamos skip y take aquí para mantener la lógica de paginación en el servicio
  const skip = (page - 1) * pageSize
  const take = pageSize

  filters = await conAparatosResueltos(venueId, filters)
  // La cláusula 'where' es la MISMA para la búsqueda, el conteo, el export y el
  // resumen (paymentSummary.dashboard.service.ts espeja sus predicados en SQL).
  const whereClause = buildPaymentsWhereClause(venueId, filters)
  const enSql = hasClientFilters(filters) ? dondeEnSql(venueId, filters) : null

  const sharedInclude = {
    processedBy: { select: STAFF_PUBLIC_SELECT },
    shift: true,
    order: { include: { table: true, ...DE_QUE_ENCARGO } },
    merchantAccount: {
      include: {
        provider: { select: { id: true, code: true, name: true } },
      },
    },
    // E-commerce merchant (Stripe Connect / Blumon channel) for payment-link
    // rows. Dashboard's "Cuenta Comercial" column falls back to this when
    // merchantAccount is null.
    ecommerceMerchant: {
      select: {
        id: true,
        channelName: true,
        provider: { select: { id: true, code: true, name: true } },
      },
    },
    transactionCost: true,
    tenderType: MEDIO_DE_SISTEMA,
    terminal: APARATO_DE_LA_FILA,
  }

  // ─── MindForm legacy QR bridge — short-circuit pagination ───
  // For MindForm we CANNOT use Prisma's skip/take here, because we need to
  // merge its legacy payments with the new-system ones before slicing the
  // current page. Otherwise page N of the new data + all legacy gets sliced
  // wrong and later pages end up almost empty.
  // We only need the first `skip + take` rows from EACH sorted source to build
  // the exact global page; no source can contribute more than that to the top N.
  //
  // ⚠️ This list endpoint keeps its own MindForm branch because it needs
  // relations (processedBy, order.table, merchantAccount, transactionCost) that
  // the analytics helper doesn't fetch. When the native QR module ships and
  // this branch is removed, also delete src/services/legacy/mergedPayments.service.ts
  // and revert the /home analytics callers to direct prisma.payment.findMany.
  if (venueId === MINDFORM_NEW_VENUE_ID) {
    logger.info('[Payments] MindForm detected — attempting legacy QR merge', {
      venueId,
      startDate: filters?.startDate,
      endDate: filters?.endDate,
    })

    // Pre-flight: if the user's method/source filter cannot possibly match any
    // legacy row (e.g. methods=['CREDIT_CARD'] or sources=['TPV']), skip the
    // legacy DB round-trip entirely. Without this guard the legacy QR rows leak
    // into every filtered view because they ignore the filter — see Bug:
    // "filtrar Efectivo y aparecen los pagos QR".
    const methodFilterValues = filters?.methods ?? (filters?.method ? [filters.method] : undefined)
    const sourceFilterValues = filters?.sources ?? (filters?.source ? [filters.source] : undefined)
    const legacyFilter = { methods: methodFilterValues, sources: sourceFilterValues, devices: filters?.deviceIds }
    const requestedEnd = skip + take

    // Los de QR no viven en Postgres: se recorren por páginas, se cuentan todos los que pasan el filtro y sólo se guardan los que
    // pueden caer en esta página. De los de Avoqado se releen por id sólo los de la página.
    if (enSql) {
      const deQr: LegacyPayment[] = []
      let totalDeQr = 0
      const pedido = { startDate: filters?.startDate, endDate: filters?.endDate, search: filters?.search, methods: methodFilterValues }
      const leerQr = async (): Promise<{ unavailable?: boolean }> => {
        // Del puente sólo llegan cobros aceptados: en «Pendientes» y «Reembolsadas» no hay ninguno que leer…
        if (!shouldIncludeLegacyPayments(legacyFilter) || (filters?.statusTab && filters.statusTab !== 'completed')) return {}
        // …y en «Completadas», sin otro filtro, pasan todos: basta la ventana, como en «Todas» (el puente da 1,000 por lectura).
        if (requestedEnd <= 1000 && !hasClientFilters({ ...filters, statusTab: undefined })) {
          const ventana = await getLegacyPayments({ ...pedido, limit: requestedEnd })
          deQr.push(...filterLegacyRowsByMethodSource(ventana.rows, legacyFilter))
          totalDeQr = ventana.total
          return ventana
        }
        return forEachLegacyPaymentPage(pedido, rows => {
          const pasan = filterLegacyRowsByMethodSource(rows, legacyFilter).filter(r => paymentRowPassesClientFilters(r, filters))
          totalDeQr += pasan.length
          deQr.push(...pasan.slice(0, requestedEnd - deQr.length))
        })
      }
      const [llaves, totalNativos, { unavailable }] = await Promise.all([llavesEnSql(enSql, requestedEnd), contarEnSql(enSql), leerQr()])
      const pagina = [...llaves, ...deQr].sort(comparaLista).slice(skip, skip + take)
      const nativos = await prisma.payment.findMany({
        where: porLlaves(
          venueId,
          pagina.filter(f => !('amount' in f)),
        ),
        include: sharedInclude,
        take,
      })
      const porId = new Map(nativos.map(p => [p.id, conMedioDeSistema(p)]))
      const total = totalNativos + totalDeQr
      return {
        data: (await conAparato(
          venueId,
          pagina.flatMap<{ id: string }>(f => ('amount' in f ? f : (porId.get(f.id) ?? []))),
        )) as any,
        meta: {
          total,
          page,
          pageSize,
          pageCount: Math.ceil(total / pageSize),
          ...(unavailable ? { legacyUnavailable: true as const } : {}),
        },
      }
    }

    const [newPaymentsWindow, newPaymentsTotal, legacy] = await Promise.all([
      prisma.payment.findMany({
        where: whereClause,
        include: sharedInclude,
        orderBy: ORDEN_DE_LA_LISTA,
        take: requestedEnd,
      }),
      prisma.payment.count({ where: whereClause }),
      shouldIncludeLegacyPayments(legacyFilter)
        ? getLegacyPayments({
            startDate: filters?.startDate,
            endDate: filters?.endDate,
            search: filters?.search,
            methods: methodFilterValues,
            limit: requestedEnd,
          })
        : Promise.resolve({ rows: [], total: 0 } as Awaited<ReturnType<typeof getLegacyPayments>>),
    ])

    // Post-fetch: drop any legacy row that doesn't match method/source. The
    // pre-flight guard skips the query when no legacy row could match at all,
    // but when the filter is partially-matching (e.g. methods=['CASH'] still
    // matches legacy CASH rows but not legacy CARD rows) we still need to
    // narrow the merged result here.
    const filteredLegacyRows = filterLegacyRowsByMethodSource(legacy.rows, legacyFilter)

    logger.info('[Payments] Legacy merge result', {
      legacyRows: legacy.rows.length,
      legacyKept: filteredLegacyRows.length,
      legacyTotal: legacy.total,
      newRows: newPaymentsWindow.length,
    })

    const merged = [...newPaymentsWindow.map(conMedioDeSistema), ...filteredLegacyRows].sort(comparaLista)
    const combinedTotal = newPaymentsTotal + legacy.total
    // El aparato sólo de la página (no de las `skip + take` filas de la ventana); las del QR legacy salen sin aparato.
    const paginated = await conAparato(venueId, merged.slice(skip, skip + take))

    return {
      data: paginated as any,
      meta: {
        total: combinedTotal,
        page,
        pageSize,
        pageCount: Math.ceil(combinedTotal / pageSize),
        // 🔴 Aditivo: sólo aparece cuando el puente QR legacy NO pudo contestar. Sin esto, «la
        // base legacy reventó» y «no hay pagos QR» se ven idénticos en la pantalla de pagos.
        ...(legacy.unavailable ? { legacyUnavailable: true as const } : {}),
      },
    }
  }

  const llaves = enSql && (await llavesEnSql(enSql, take, skip))
  const lectura = prisma.payment.findMany({
    where: llaves ? porLlaves(venueId, llaves) : whereClause,
    include: sharedInclude,
    // Desempate por id: con el tope de 100 el cliente pagina de verdad, y dos pagos
    // con el mismo createdAt cambiaban de página entre peticiones (offset inestable).
    // Es `ORDEN_DE_LA_LISTA`, escrito aquí: la guardia de paginación sólo lee el orden a la vista.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: llaves ? 0 : skip,
    take,
  })
  // Usamos $transaction para ejecutar ambas queries en paralelo en la misma versión de la BD
  const [payments, total] = enSql
    ? await Promise.all([lectura, contarEnSql(enSql)])
    : await prisma.$transaction([lectura, prisma.payment.count({ where: whereClause })])

  // Devolvemos el objeto con el formato esperado
  return {
    data: await conAparato(venueId, payments.map(conMedioDeSistema)),
    meta: {
      total,
      page,
      pageSize,
      pageCount: Math.ceil(total / pageSize),
    },
  }
}

/**
 * The ONE `where` clause of the payments listing — shared by `getPaymentsData`, the export
 * and (mirrored predicate by predicate in SQL) the summary in
 * `paymentSummary.dashboard.service.ts`. Add a filter here → add it there → run
 * `tests/integration/dashboard/listSummary-sql-parity.integration.test.ts`.
 */
export function buildPaymentsWhereClause(venueId: string, filters?: PaymentFilters): any {
  const whereClause: any = {
    venueId,
    status: {
      not: 'PENDING' as TransactionStatus,
    },
  }
  if (!filters) return whereClause

  if (filters.merchantAccountIds && filters.merchantAccountIds.length > 0) {
    whereClause.merchantAccountId = { in: filters.merchantAccountIds }
  } else if (filters.merchantAccountId) {
    whereClause.merchantAccountId = filters.merchantAccountId
  }
  if (filters.methods && filters.methods.length > 0) {
    whereClause.method = { in: normalizeNativePaymentMethods(filters.methods) }
  } else if (filters.method) {
    const nativeMethods = normalizeNativePaymentMethods([filters.method]) ?? []
    whereClause.method = nativeMethods.length === 1 ? nativeMethods[0] : { in: nativeMethods }
  }
  if (filters.sources && filters.sources.length > 0) {
    // El origen de los cobros QR del sistema anterior no existe en este enum: Prisma tronaba. Esos los agrega `getPaymentsData`.
    whereClause.source = { in: filters.sources.filter(s => (Object.values(PaymentSource) as string[]).includes(s)) }
  } else if (filters.source) {
    whereClause.source = filters.source
  }
  if (filters.staffIds && filters.staffIds.length > 0) {
    whereClause.processedById = { in: filters.staffIds }
  } else if (filters.staffId) {
    whereClause.processedById = filters.staffId
  }
  if (filters.deviceIds && filters.deviceIds.length > 0) {
    // Truena en vez de ignorar el filtro: olvidar `conAparatosResueltos` daría los totales de TODOS los aparatos.
    if (!filters.aparatos) throw new Error('buildPaymentsWhereClause: deviceIds sin resolver (usa conAparatosResueltos)')
    // En AND: la búsqueda ya ocupa el OR de primer nivel.
    whereClause.AND = [aparatosWhere(filters.aparatos)]
  }
  if (filters.startDate || filters.endDate) {
    whereClause.createdAt = {}
    if (filters.startDate) whereClause.createdAt.gte = new Date(filters.startDate)
    if (filters.endDate) whereClause.createdAt.lte = new Date(filters.endDate)
  }
  if (filters.search) {
    const searchTerm = filters.search.trim()
    const searchNumber = parseFloat(searchTerm)
    // 🔴 `Decimal` y nunca el número: Prisma manda 9.71 como 9.710000000000001, y buscar «9.71» no encontraba ese cobro.
    const esEseImporte = isNaN(searchNumber)
      ? null
      : { gte: new Prisma.Decimal(searchNumber), lt: new Prisma.Decimal(searchNumber).plus(1) }
    whereClause.OR = [
      ...(esEseImporte ? [{ amount: esEseImporte }, { tipAmount: esEseImporte }] : []),
      { maskedPan: { contains: searchTerm, mode: 'insensitive' } },
      { referenceNumber: { contains: searchTerm, mode: 'insensitive' } },
      { authorizationNumber: { contains: searchTerm, mode: 'insensitive' } },
      {
        processedBy: {
          OR: [{ firstName: { contains: searchTerm, mode: 'insensitive' } }, { lastName: { contains: searchTerm, mode: 'insensitive' } }],
        },
      },
    ]
  }
  return whereClause
}

/**
 * Count rows that match the export filters — used as a pre-flight check before
 * pulling everything into memory.
 */
export async function countPaymentsForExport(venueId: string, filters?: PaymentFilters): Promise<number> {
  filters = await conAparatosResueltos(venueId, filters)
  if (hasClientFilters(filters)) return contarEnSql(dondeEnSql(venueId, filters))
  return prisma.payment.count({ where: buildPaymentsWhereClause(venueId, filters) })
}

/**
 * La columna «Encargo» del archivo: «Encargo E-0142» en el cobro que dejó pagada su cuenta y en lo que se le regresó; en los demás,
 * «Abono de encargo E-0142». Sólo si la página trae encargos ya pagados se leen sus otros cobros, que pueden estar en otra página.
 */
async function conColumnaDeEncargo<
  T extends { id: string; orderId: string; type: PaymentType | null } & Parameters<typeof filaConEncargo>[0],
>(filas: Promise<T[]>): Promise<Array<T & { encargo: string }>> {
  const rows = (await filas).map(filaConEncargo)
  const cuentas = [...new Set(rows.flatMap(r => (r.workOrder ? [r.orderId] : [])))]
  const pagadas =
    cuentas.length > 0
      ? await prisma.order.findMany({
          where: { id: { in: cuentas }, paymentStatus: 'PAID' },
          select: {
            shiftId: true,
            createdAt: true,
            discountAmount: true,
            payments: { where: { status: 'COMPLETED' }, select: { id: true, type: true, shiftId: true, createdAt: true } },
          },
          take: cuentas.length,
        })
      : []
  const liquidaron = new Set(pagadas.map(o => cobroQueLaLiquido(o)?.id))
  return rows.map(r => {
    const esAbono = r.type !== 'REFUND' && !liquidaron.has(r.id)
    return { ...r, encargo: r.workOrder ? `${esAbono ? 'Abono de encargo' : 'Encargo'} ${r.workOrder.folio}` : '' }
  })
}

/**
 * Fetch all matching payment rows for export (caller is responsible for caps).
 * Returns a flat shape with everything the export columns need.
 */
export async function fetchPaymentsForExport(venueId: string, filters: PaymentFilters | undefined, limit: number) {
  filters = await conAparatosResueltos(venueId, filters)
  const llaves = hasClientFilters(filters) && (await llavesEnSql(dondeEnSql(venueId, filters), limit))
  const rows = await prisma.payment.findMany({
    where: llaves ? porLlaves(venueId, llaves) : buildPaymentsWhereClause(venueId, filters),
    include: {
      processedBy: { select: { firstName: true, lastName: true } },
      order: { include: { table: { select: { number: true } }, ...DE_QUE_ENCARGO } },
      merchantAccount: { select: { displayName: true, externalMerchantId: true } },
      ecommerceMerchant: { select: { channelName: true } },
      tenderType: MEDIO_DE_SISTEMA, // «Saldo a favor», como en la pantalla
      terminal: APARATO_DE_LA_FILA,
    },
    orderBy: llaves ? ORDEN_DE_LA_LISTA : { createdAt: 'desc' },
    take: limit,
  })
  return conZona(venueId, conColumnaDeEncargo(conAparato(venueId, rows)))
}

/** Lo que leen las 15 columnas del exporte de cobros, y nada más (el GET viejo trae la fila entera + su orden con mesa). */
export const PAYMENTS_EXPORT_SELECT = {
  id: true,
  createdAt: true,
  method: true,
  source: true,
  cardBrand: true,
  maskedPan: true,
  processorData: true,
  amount: true,
  tipAmount: true,
  status: true,
  type: true,
  orderId: true,
  order: { select: DE_QUE_ENCARGO },
  tenderType: MEDIO_DE_SISTEMA,
  processedBy: { select: { firstName: true, lastName: true } },
  merchantAccount: { select: { displayName: true, externalMerchantId: true } },
  ecommerceMerchant: { select: { channelName: true } },
  terminal: APARATO_DE_LA_FILA,
  createdByDeviceUid: true,
} satisfies Prisma.PaymentSelect

/** Conteo del exporte en segundo plano: el mismo where del listado, cortado en el instante del pedido. */
export async function countPaymentsForExportHasta(venueId: string, filters: PaymentFilters | undefined, corte: Date): Promise<number> {
  filters = await conAparatosResueltos(venueId, filters)
  if (hasClientFilters(filters)) return contarEnSql(dondeEnSql(venueId, filters, corte))
  return prisma.payment.count({ where: { AND: [buildPaymentsWhereClause(venueId, filters), { createdAt: { lte: corte } }] } })
}

/** Página por keyset (createdAt desc, id desc). `AND` y no spread: el where base ya trae su `createdAt` y su `OR` de búsqueda. */
export async function fetchPaymentsExportPage(
  venueId: string,
  filters: PaymentFilters | undefined,
  corte: Date,
  keyset: WhereKeyset,
  limit: number,
) {
  filters = await conAparatosResueltos(venueId, filters)
  const enSql = hasClientFilters(filters) ? dondeEnSql(venueId, filters, corte, keyset) : null
  const leer = async (db: Prisma.TransactionClient) =>
    db.payment.findMany({
      where: enSql
        ? porLlaves(venueId, await llavesEnSql(enSql, limit, 0, db))
        : { AND: [buildPaymentsWhereClause(venueId, filters), { createdAt: { lte: corte } }, keyset] },
      select: PAYMENTS_EXPORT_SELECT,
      orderBy: ORDEN_DE_LA_LISTA,
      take: limit,
    })
  // Las dos lecturas ven la misma foto: si en medio corrigen o borran un pago, no sale uno que ya no cumple el filtro ni se acaba antes.
  const rows = enSql
    ? await prisma.$transaction(leer, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 })
    : await leer(prisma)
  return conZona(venueId, conColumnaDeEncargo(conAparato(venueId, rows)))
}

/**
 * Función para obtener un solo pago, adaptada al nuevo schema.
 */
export async function getPaymentById(venueId: string, paymentId: string) {
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      venueId,
    },
    include: {
      processedBy: { select: STAFF_PUBLIC_SELECT }, // Staff que procesó el pago
      shift: true, // Información del turno
      order: {
        include: {
          table: true, // AQUÍ INCLUIMOS LA INFORMACIÓN DE LA MESA
          ...DE_QUE_ENCARGO,
          customer: true, // Customer associated with the order (nullable)
          items: {
            // Line items (products + custom "Otro importe" entries) with their modifiers,
            // so the mobile/web drawer can render the full breakdown.
            // We also pull the product's trackInventory flag for the refund/restock flow.
            include: {
              product: {
                select: { id: true, trackInventory: true },
              },
              modifiers: {
                include: { modifier: true },
              },
            },
            orderBy: { sequence: 'asc' },
          },
        },
      },
      merchantAccount: {
        include: {
          provider: {
            select: {
              id: true,
              code: true,
              name: true,
            },
          },
        },
      },
      ecommerceMerchant: {
        select: {
          id: true,
          channelName: true,
          provider: { select: { id: true, code: true, name: true } },
        },
      },
      transactionCost: true, // Include profit/cost information
      saleVerification: true, // Pre-payment verification photos
      tenderType: MEDIO_DE_SISTEMA, // D-3: sólo el medio de sistema (`tenderSystemKind`)
      terminal: APARATO_DE_LA_FILA, // ficha del cobro: el aparato (sale como `device`, ver `conAparato`)
    },
  })

  if (!payment) {
    throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
  }

  // C2 A-R4 (aditivo, opcional): lo que cobró cada renglón completo, con el MISMO cargador que usa el escritor de devoluciones. Se omite
  // si la venta no es atribuible (A-R3). El dashboard usa `chargedTotal ?? total` en la misma cuenta por unidades que hace el servidor.
  const cobrado = payment.orderId ? await leerDevolvibleDeLaOrden(prisma, payment.orderId, aCentavos(payment.amount)) : null
  const [conMedio] = await conAparato(venueId, [conMedioDeSistema(payment)])
  if (!conMedio.order) return conMedio
  // hz:28d26371:D3: `chargedTotal` ya trae su parte del servicio en %; `chargedServiceCharge` dice cuánto.
  // hz:801a9cf9:D2 (aditivo): lo ya devuelto de cada renglón en TODA la cuenta, también desde otro de sus cobros.
  const devuelto = await devueltoParaElDetalle(venueId, conMedio.order.id, () => listRefundsForPayment(venueId, paymentId))
  const items = conMedio.order.items.map(it => {
    const ya = devuelto.get(it.id)
    return {
      ...it,
      ...devolvibleDe(cobrado, it.id),
      refundedQty: ya?.quantity ?? 0,
      refundedAmount: ((ya?.amountCents ?? 0) + (ya?.serviceChargeCents ?? 0)) / 100,
    }
  })
  // D34 (aditivo, opcional): si el PUT del panel aceptaría quitar el cliente de la venta. El panel sólo ofrece «Eliminar de la
  // transacción» cuando sí, y si no, enseña `reason`. Si esta lectura falla, el detalle responde igual y el campo dice que no se
  // pudo revisar (el panel no ofrece el botón y lo explica): pintar un botón no tumba el detalle del pago.
  // Una sola foto de la base (REPEATABLE READ, sin candados): el total de la venta y la suma de sus cobros se leen del mismo instante.
  // Sólo si la venta enseña un cliente (`order.customer`): sin él, el panel no ofrece quitarlo y no hace falta leer nada.
  const customerUnlink = !conMedio.order.customerId
    ? null
    : await prisma
        .$transaction(tx => sePuedeQuitarElCliente(tx, { venueId, orderId: conMedio.order.id }), {
          isolationLevel: 'RepeatableRead',
          maxWait: 5_000,
          timeout: 10_000,
        })
        .catch(error => {
          logger.warn('[PAYMENT.DASHBOARD] No se pudo leer si se puede quitar el cliente: el detalle sale con customerUnlink sin revisar', {
            paymentId,
            error: error instanceof Error ? error.message : String(error),
          })
          return {
            allowed: false as const,
            code: 'CUSTOMER_UNLINK_UNKNOWN',
            reason: 'No se pudo revisar si se puede quitar el cliente. Cierra y vuelve a abrir el pago.',
          }
        })
  // hz:801a9cf9:D2 (aditivo): la cuenta tiene otro cobro, así que lo que se devuelve puede salir de los dos (`refund/preview`).
  const cobros = await prisma.payment.count({ where: { venueId, orderId: conMedio.order.id, ...COBROS_DE_VENTA } })
  return { ...conMedio, order: { ...conMedio.order, items }, hasOtherPayments: cobros > 1, ...(customerUnlink && { customerUnlink }) }
}

/**
 * Update a payment — ADMIN/OWNER entran por el comodín `payments:*`, no sólo el superadmin.
 * Allows editing of specific fields
 */
export interface UpdatePaymentData {
  amount?: number
  tipAmount?: number
  status?: TransactionStatus
  method?: PaymentMethod
  cardBrand?: CardBrand
  last4?: string
  maskedPan?: string
  authorizationNumber?: string
  referenceNumber?: string
  entryMode?: CardEntryMode
}

/**
 * Codex R12-5: los campos que una edición genérica NO puede cambiar en un cobro del protocolo de costo. Se compara contra la
 * fila VIGENTE (bajo el mutex): un valor igual al actual es un no-op y pasa; uno distinto se rechaza con 409.
 */
const CAMPOS_PROTEGIDOS: (keyof UpdatePaymentData)[] = [
  'amount',
  'tipAmount',
  'status',
  'method',
  'cardBrand',
  'maskedPan',
  'authorizationNumber',
  'referenceNumber',
  'entryMode',
]
function camposQueCambian(
  actual: {
    amount: unknown
    tipAmount: unknown
    status: string
    method: string
    cardBrand: string | null
    maskedPan: string | null
    authorizationNumber: string | null
    referenceNumber: string | null
    entryMode: string | null
  },
  data: UpdatePaymentData,
): string[] {
  const vigente: Record<string, unknown> = {
    amount: Number(actual.amount),
    tipAmount: Number(actual.tipAmount),
    status: actual.status,
    method: actual.method,
    cardBrand: actual.cardBrand,
    maskedPan: actual.maskedPan,
    authorizationNumber: actual.authorizationNumber,
    referenceNumber: actual.referenceNumber,
    entryMode: actual.entryMode,
  }
  return CAMPOS_PROTEGIDOS.filter(campo => {
    const nuevo = data[campo]
    if (nuevo === undefined) return false
    const valor = campo === 'amount' || campo === 'tipAmount' ? Number(nuevo) : nuevo
    return valor !== vigente[campo]
  })
}
// Cambio de producto (spec 2026-10-20 §6.2, §6.7): de un cobro que es dinero de un cambio sólo se rechaza lo ECONÓMICO; los datos
// de referencia (tarjeta, autorización, folio, modo de lectura) se siguen corrigiendo.
const CAMPOS_ECONOMICOS: ReadonlySet<string> = new Set(['amount', 'tipAmount', 'status', 'method'])
// Codex R14-2: el REEMBOLSO de un cobro del protocolo se protege por su ORIGINAL; el 409 lo nombra (`originalPaymentId`) — mismo
// código, detalle aditivo.
const protegidoPorElProtocolo = (paymentId: string, fields: string[], originalPaymentId: string | null = null) =>
  new ConflictError(
    originalPaymentId
      ? 'Este reembolso pertenece al protocolo de costo de su cobro original (tarifa congelada y obligación de costo): su importe, propina, estado, método e identidad sólo cambian por una corrección acreditada, no por edición directa.'
      : 'Este cobro pertenece al protocolo de costo (tarifa congelada y obligación de costo): su importe, propina, estado, método e identidad sólo cambian por reembolso, anulación o corrección acreditada, no por edición directa.',
    'PAYMENT_PROTECTED_BY_COST_PROTOCOL',
    { paymentId, fields, reason: MOTIVO_EXCLUSION_DEL_PROTOCOLO, ...(originalPaymentId ? { originalPaymentId } : {}) },
  )

// Un cobro que YA movió dinero (COMPLETED, o REFUNDED) no cambia su dinero ni se borra desde el panel: se corrige con Reembolso
// (founder 23-oct, «como Square»). Este camino cambiaba la fila Payment sin recalcular la cuenta — una venta de $100 PAID cuyo
// cobro se corregía a $50 seguía PAID «debe $0» — y cambiaba `method` sin su `fundsFlow`, así que un CASH → tarjeta seguía
// contando en el cajón. Lo que no mueve dinero (marca, últimos dígitos, autorización, referencia, modo de lectura) sí se corrige.
const COBRO_YA_HECHO = new Set<string>([TransactionStatus.COMPLETED, TransactionStatus.REFUNDED])
const CAMPOS_DE_DINERO = new Set<string>(['amount', 'tipAmount', 'status', 'method'])
const cobroYaHecho = (paymentId: string, fields: string[]) =>
  new ConflictError(
    fields.includes('delete')
      ? 'Un cobro ya hecho no se borra. Para devolver dinero usa Reembolso.'
      : 'Este cobro ya se hizo: su importe, propina, estado y forma de pago no se corrigen aquí. Para devolver dinero usa Reembolso.',
    'PAYMENT_SETTLED_USE_REFUND',
    { paymentId, fields },
  )

const PROYECCION_DEL_PAYMENT = {
  processedBy: { select: STAFF_PUBLIC_SELECT },
  shift: true,
  order: { include: { table: true } },
  merchantAccount: { include: { provider: { select: { id: true, code: true, name: true } } } },
  transactionCost: true,
} as const

export async function updatePayment(venueId: string, paymentId: string, data: UpdatePaymentData) {
  // First verify the payment exists
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      venueId,
    },
  })

  if (!payment) {
    throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
  }

  // Codex R12-5: un cobro del protocolo de costo (tarifa congelada u obligación TRANSACTION_COST) conserva su verdad
  // financiera: importe, propina, estado, método e identidad del cargo no se editan aquí — reembolso, anulación y
  // corrección económica van por sus flujos, bajo su mutex. Los no-op pasan. La decisión se toma bajo el mutex del Payment
  // (el mismo que la convergencia), releyendo la fila: lo que el dashboard leyó antes puede haber cambiado.
  // Codex R13-2: relectura, clasificación, validación y UPDATE viven en la MISMA transacción que posee el mutex — también
  // cuando la clasificación es legacy. Clasificar bajo el mutex y escribir después de soltarlo dejaba una ventana en la que
  // un reembolso real metía el cobro al protocolo (obligación TRANSACTION_COST) y el UPDATE ya clasificado cruzaba encima:
  // importe original y saldo reembolsable alterados después de devolver un cargo real.
  // Codex R14-2: un REFUND se clasifica por su original y se bloquea en el orden de la unidad de costo (original → reembolso).
  const escritura = await prisma.$transaction(async tx => {
    const candado = await bloquearConSuOriginal(tx, { paymentId, venueId }, 'proteccion')
    if (!candado.existe) throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
    const vigente = await tx.payment.findFirst({ where: { id: paymentId, venueId } })
    if (!vigente) throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
    const esDelProtocolo = (await cobrosDelProtocolo(tx, [paymentId])).has(paymentId)
    if (esDelProtocolo) {
      const fields = camposQueCambian(vigente, data)
      if (fields.length > 0) throw protegidoPorElProtocolo(paymentId, fields, candado.originalPaymentId)
      // No-op sobre un cobro del protocolo: nada que escribir; se devuelve la misma proyección de siempre.
      return {
        escrito: false as const,
        payment: await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: PROYECCION_DEL_PAYMENT }),
      }
    }
    // Bajo el mismo mutex: el dinero de un cambio (`exchangeProtectedPayments`) no cambia de importe, propina, estado ni método.
    const economicos = camposQueCambian(vigente, data).filter(campo => CAMPOS_ECONOMICOS.has(campo))
    if (economicos.length > 0 && (await exchangeProtectedPayments(tx, [paymentId])).has(paymentId)) {
      throw paymentProtectedByExchange(paymentId, economicos)
    }

    // Decide sobre la fila RELEÍDA bajo el mutex: mandar los mismos valores (el formulario manda todo) no es un cambio.
    const yaHecho = COBRO_YA_HECHO.has(vigente.status)
    if (yaHecho) {
      const dinero = camposQueCambian(vigente, data).filter(campo => CAMPOS_DE_DINERO.has(campo))
      if (dinero.length > 0) throw cobroYaHecho(paymentId, dinero)
    }
    // Un importe o una propina negativos sólo existen en una devolución, y la base lo exige (CHECK
    // `Payment_negativo_solo_en_devolucion`, hz:46220f3c:D1): se dice en llano aquí, antes de que la base lo rechace con un 500.
    if (!yaHecho && vigente.type !== 'REFUND' && [data.amount, data.tipAmount].some(v => v !== undefined && v !== null && Number(v) < 0)) {
      throw new BadRequestError('El importe y la propina de un pago no pueden ser negativos.', 'PAYMENT_NEGATIVE_AMOUNT')
    }

    // This endpoint corrects bookkeeping fields; it is not a capture rail. Letting
    // a client promote PENDING/FAILED/PROCESSING to COMPLETED here would create
    // real-looking money without the Order → Payment → Shift transaction, the
    // authenticated shift attribution or its owner-facing reconciliation audit.
    // A no-op COMPLETED → COMPLETED is kept so metadata on an already captured
    // payment can still be corrected through the existing API.
    if (data.status === TransactionStatus.COMPLETED && vigente.status !== TransactionStatus.COMPLETED) {
      throw new BadRequestError(
        'Este endpoint sólo corrige datos del pago. Completa el cobro desde el flujo de captura correspondiente.',
        'PAYMENT_COMPLETION_REQUIRES_CAPTURE_FLOW',
      )
    }

    // `COMPLETED → COMPLETED` is permission to correct metadata, not permission
    // to reassert the money state. The row is the one RELEÍDA under the mutex; if a
    // concurrent authority moved it to FAILED, including stale `COMPLETED` in
    // this update would resurrect it. Omitting status makes this path a true
    // status no-op while preserving the existing metadata-correction response.
    const omitNoopCompletedStatus = data.status === TransactionStatus.COMPLETED && vigente.status === TransactionStatus.COMPLETED

    // Update the payment — dentro de la transacción que posee el mutex (Codex R13-2).
    const updated = await tx.payment.update({
      where: { id: paymentId },
      data: {
        // En un cobro ya hecho los campos de dinero llegan iguales (si no, ya se rechazó): no se reescriben.
        ...(!yaHecho && data.amount !== undefined && { amount: data.amount }),
        ...(!yaHecho && data.tipAmount !== undefined && { tipAmount: data.tipAmount }),
        ...(!yaHecho && data.status !== undefined && !omitNoopCompletedStatus && { status: data.status }),
        ...(!yaHecho && data.method !== undefined && { method: data.method }),
        ...(data.cardBrand !== undefined && { cardBrand: data.cardBrand }),
        ...(data.last4 !== undefined && { last4: data.last4 }),
        ...(data.maskedPan !== undefined && { maskedPan: data.maskedPan }),
        ...(data.authorizationNumber !== undefined && { authorizationNumber: data.authorizationNumber }),
        ...(data.referenceNumber !== undefined && { referenceNumber: data.referenceNumber }),
        ...(data.entryMode !== undefined && { entryMode: data.entryMode }),
      },
      include: PROYECCION_DEL_PAYMENT,
    })
    return { escrito: true as const, payment: updated }
  })
  if (!escritura.escrito) return escritura.payment
  const updatedPayment = escritura.payment

  logAction({
    staffId: getContext()?.userId,
    venueId: updatedPayment.venueId,
    action: 'PAYMENT_UPDATED',
    entity: 'Payment',
    entityId: updatedPayment.id,
    data: { status: updatedPayment.status, method: updatedPayment.method, amount: updatedPayment.amount },
  })

  return updatedPayment
}

/**
 * Delete a payment — ADMIN/OWNER entran por el comodín `payments:*`, no sólo el superadmin.
 * This is a hard delete - use with caution
 */
export async function deletePayment(venueId: string, paymentId: string): Promise<void> {
  // First verify the payment exists
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      venueId,
    },
    include: {
      transactionCost: true,
    },
  })

  if (!payment) {
    throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
  }

  // Delete related records first (cascading)
  await prisma.$transaction(async tx => {
    // Codex R12-5: bajo el mutex del Payment, un cobro del protocolo de costo NO se borra — borrarlo se llevaría en cascada
    // su venta financiera, su snapshot y su obligación, y dejaría la solicitud apuntando a un id inexistente.
    // Codex R14-2: tampoco el REEMBOLSO de un cobro del protocolo — su costo negativo y su venta son la contrapartida de una
    // devolución bancaria real. Candados en el orden de la unidad (original → reembolso).
    const candado = await bloquearConSuOriginal(tx, { paymentId, venueId }, 'proteccion')
    if (!candado.existe) throw new NotFoundError(`Payment con ID ${paymentId} no encontrado en esta sucursal`)
    if ((await cobrosDelProtocolo(tx, [paymentId])).has(paymentId)) {
      throw protegidoPorElProtocolo(paymentId, ['delete'], candado.originalPaymentId)
    }
    // Cambio de producto (spec 2026-10-20 §6.2, §6.7): el dinero de un cambio tampoco se borra.
    if ((await exchangeProtectedPayments(tx, [paymentId])).has(paymentId)) {
      throw paymentProtectedByExchange(paymentId, ['delete'])
    }
    const vigente = await tx.payment.findFirst({ where: { id: paymentId, venueId }, select: { status: true } })
    if (vigente && COBRO_YA_HECHO.has(vigente.status)) throw cobroYaHecho(paymentId, ['delete'])
    // Delete transaction cost if exists
    if (payment.transactionCost) {
      await tx.transactionCost.delete({
        where: { id: payment.transactionCost.id },
      })
    }

    // Delete digital receipts associated with this payment
    await tx.digitalReceipt.deleteMany({
      where: { paymentId },
    })

    // Finally delete the payment itself
    await tx.payment.delete({
      where: { id: paymentId },
    })
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: payment.venueId,
    action: 'PAYMENT_DELETED',
    entity: 'Payment',
    entityId: paymentId,
    data: { amount: payment.amount, method: payment.method },
  })
}
