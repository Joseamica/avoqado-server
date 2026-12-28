import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from '../reservation/createOrderFromReservation'
import {
  enPesos,
  palabraDelDeposito,
  respuestaDelAnticipo,
  textoDeLaRespuesta,
  whereDepositoSinDecidir,
} from '../reservation/preguntaDelAnticipo'
import { CATEGORIA_COBRO_EN_CANCELADA } from '../payments/cobroDelDeposito'
import { SQL_LATERAL_DEL_ANTICIPO } from '../reservation/reservationPrepaymentMarks'
import { abrirCasos } from './abrirCasos'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from './anticiposSinAplicar'

/**
 * Bandeja de casos de dinero (hz:0e9fdf20:D1, R9):
 *  - SIN RESPUESTA: 3 días después de terminar la cita (o de pagarse, lo último) nadie ha dicho qué pasó en la caja, o qué se hace con el
 *    dinero de quien no asistió o canceló; también lo que se pagó al reservar (hz:0e9fdf20:D4). La llave lleva la hora de la cita: con
 *    otro horario es otro caso. No se abre si esa reserva ya tiene el de «cuenta sin su anticipo», o abierto el de «pagó una cancelada»:
 *    es ese dinero.
 *  - SOBRANTE: la cuenta de su llegada fue menor que lo que pagó en línea, y la diferencia no se le descontó a nadie. También el de quien
 *    pagó TODO al reservar (hz:0e9fdf20:D4). Que el negocio baje el precio no lo provoca: esa cuenta sale por lo que pagó
 *    (`cuentaDeLaLlegada`, hz:0e9fdf20:D8), salvo que no haya historial de precios de cuando reservó.
 * Los dos se cierran solos en la misma corrida cuando dejan de ser ciertos, y como «Explicado» aunque se haya pedido devolver: esa
 * devolución puede fallar y abre su propio caso. Uno cerrado no se toca ni se reabre.
 */
export const CATEGORIA_ANTICIPO_SIN_RESPUESTA = 'RESERVATION_PREPAYMENT_UNANSWERED'
export const CATEGORIA_SOBRANTE_DEL_ANTICIPO = 'RESERVATION_PREPAYMENT_LEFTOVER'
export const llaveDeAnticipoSinRespuesta = (reservationId: string, startsAt: Date) =>
  `anticipo-sin-respuesta:${reservationId}:${startsAt.toISOString()}`
export const llaveDeSobranteDelAnticipo = (orderId: string) => `anticipo-sobrante:${orderId}`
export const motivoDelSobrante = (cita: Parameters<typeof palabraDelDeposito>[0], deposito: Prisma.Decimal, aplicado: Prisma.Decimal) =>
  `Pagó ${enPesos(deposito)} de ${palabraDelDeposito(cita)} y su cuenta fue de ${enPesos(aplicado)}: devuélvele ${enPesos(deposito.minus(aplicado))} o explica por qué no`

const DIA = 24 * 60 * 60_000
const DIAS_PARA_CONTESTAR = 3
/** Cuántos días atrás mira. Cubre un vigilante caído casi un mes. */
const VENTANA_DIAS = 30
const LECTURA_SIN_RESPUESTA = 500
const LIMITE_DE_ANTICIPOS_SIN_RESPUESTA_MS = 20_000

type Db = Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly' | 'reservation'>

export async function abrirCasosDeAnticiposSinRespuesta(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_ANTICIPOS_SIN_RESPUESTA_MS}`)
      await cerrarLosQueYaNoSon(db)
      return (await abrirSinRespuesta(db)) + (await abrirSobrantes(db))
    },
    { timeout: LIMITE_DE_ANTICIPOS_SIN_RESPUESTA_MS + 5_000, maxWait: 10_000 },
  )
}

/** Todas las páginas de una lectura con tope: lo que ya tiene su caso nunca deja fuera a lo nuevo. */
async function* paginas<T extends { id: string }>(leer: (despuesDe: { gt: string }) => Promise<T[]>) {
  for (let ultima = ''; ; ) {
    const filas = await leer({ gt: ultima })
    if (filas.length > 0) yield filas
    if (filas.length < LECTURA_SIN_RESPUESTA) return
    ultima = filas[filas.length - 1].id
  }
}

async function abrirSinRespuesta(db: Db): Promise<number> {
  const lte = new Date(Date.now() - DIAS_PARA_CONTESTAR * DIA)
  const gte = new Date(lte.getTime() - VENTANA_DIAS * DIA)
  const termino = (endsAt: Prisma.DateTimeFilter): Prisma.ReservationWhereInput => ({
    OR: [{ classSessionId: null, endsAt }, { classSession: { endsAt } }],
  })
  let nacieron = 0
  for await (const filas of paginas(id =>
    db.reservation.findMany({
      where: {
        AND: [
          whereDepositoSinDecidir(),
          termino({ lte }),
          { depositPaidAt: { lte } },
          { OR: [termino({ gte }), { depositPaidAt: { gte } }] },
          { id },
        ],
      },
      select: {
        id: true,
        venueId: true,
        confirmationCode: true,
        status: true,
        startsAt: true,
        endsAt: true,
        depositAmount: true,
        depositPaidAt: true,
        depositRequestedAt: true,
        classSession: { select: { startsAt: true, endsAt: true } },
      },
      orderBy: { id: 'asc' },
      take: LECTURA_SIN_RESPUESTA,
    }),
  )) {
    const conSuCuenta = await db.moneyAnomaly.groupBy({
      by: ['reservationId'],
      where: {
        reservationId: { in: filas.map(r => r.id) },
        OR: [{ category: CATEGORIA_ANTICIPO_SIN_APLICAR }, { category: CATEGORIA_COBRO_EN_CANCELADA, resolvedAt: null }],
      },
    })
    const yaTiene = new Set(conSuCuenta.map(c => c.reservationId))
    nacieron += await abrirCasos(
      db,
      filas
        .filter(r => !yaTiene.has(r.id))
        .map(r => {
          const { startsAt, endsAt } = r.classSession ?? r
          const pago = `Pagó ${enPesos(r.depositAmount!)} de ${palabraDelDeposito(r)} y nadie ha`
          return {
            category: CATEGORIA_ANTICIPO_SIN_RESPUESTA,
            key: llaveDeAnticipoSinRespuesta(r.id, startsAt),
            venueId: r.venueId,
            amount: r.depositAmount,
            reservationId: r.id,
            expectedState: {
              venueId: r.venueId,
              reservationId: r.id,
              confirmationCode: r.confirmationCode,
              motivo:
                r.status === 'NO_SHOW' || r.status === 'CANCELLED'
                  ? `${pago} decidido qué se hace con ellos: pide que lo decidan en su reserva. Al decidirlo, el caso se cierra solo`
                  : `${pago} dicho qué pasó en la caja: pide que lo contesten en su reserva. Al contestar, el caso se cierra solo`,
            },
            observedState: {
              estado: r.status,
              deposito: r.depositAmount!.toFixed(2),
              depositoPagado: r.depositPaidAt!.toISOString(),
              empezo: startsAt.toISOString(),
              termino: endsAt.toISOString(),
            },
          }
        }),
    )
  }
  return nacieron
}

/** Las cuentas vivas que descontaron menos que lo que su reserva pagó en línea. `filtro` usa `$1`. */
const sobrantes = (db: Db, filtro: string, $1: unknown) =>
  db.$queryRawUnsafe<
    Array<{
      order_id: string
      folio: string
      venue_id: string
      reservation_id: string
      codigo: string
      depositRequestedAt: Date | null
      deposito: string
      aplicado: string
    }>
  >(
    `SELECT "Order".id AS order_id, "Order"."orderNumber" AS folio, "Order"."venueId" AS venue_id, res.id AS reservation_id,
            res."confirmationCode" AS codigo, res."depositRequestedAt", res."depositAmount"::text AS deposito,
            anticipo.aplicado::text AS aplicado
     FROM "Order"
     JOIN "Reservation" res ON res.id = "Order"."reservationId" AND res."venueId" = "Order"."venueId"
     ${SQL_LATERAL_DEL_ANTICIPO}
     WHERE "Order"."reservationId" IS NOT NULL
       AND "Order".status NOT IN (${ALIVE_ORDER_EXCLUDED_STATUSES.map(s => `'${s}'`).join(', ')})
       AND res."depositStatus" = 'PAID' AND res."refundStatus" IS NULL
       AND anticipo.aplicado > 0 AND anticipo.aplicado < res."depositAmount"
       AND ${filtro}
     ORDER BY "Order"."createdAt", "Order".id
     LIMIT ${LECTURA_SIN_RESPUESTA}`,
    $1,
  )

async function abrirSobrantes(db: Db): Promise<number> {
  const filas = await sobrantes(
    db,
    `"Order"."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
       AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
                       WHERE m."stripeEventId" = '${llaveDeSobranteDelAnticipo('')}' || "Order".id AND m.category = '${CATEGORIA_SOBRANTE_DEL_ANTICIPO}')`,
    VENTANA_DIAS,
  )
  return abrirCasos(
    db,
    filas.map(r => {
      const [deposito, aplicado] = [new Prisma.Decimal(r.deposito), new Prisma.Decimal(r.aplicado)]
      const sobra = deposito.minus(aplicado)
      return {
        category: CATEGORIA_SOBRANTE_DEL_ANTICIPO,
        key: llaveDeSobranteDelAnticipo(r.order_id),
        venueId: r.venue_id,
        amount: sobra,
        reservationId: r.reservation_id,
        expectedState: {
          venueId: r.venue_id,
          orderId: r.order_id,
          orderNumber: r.folio,
          reservationId: r.reservation_id,
          confirmationCode: r.codigo,
          motivo: motivoDelSobrante(r, deposito, aplicado),
        },
        observedState: { folio: r.folio, deposito: deposito.toFixed(2), anticipoAplicado: aplicado.toFixed(2) },
      }
    }),
  )
}

async function cerrarLosQueYaNoSon(db: Db): Promise<void> {
  for await (const casos of paginas(id =>
    db.moneyAnomaly.findMany({
      where: { category: { in: [CATEGORIA_ANTICIPO_SIN_RESPUESTA, CATEGORIA_SOBRANTE_DEL_ANTICIPO] }, resolvedAt: null, id },
      select: { id: true, category: true, stripeEventId: true, reservationId: true },
      orderBy: { id: 'asc' },
      take: LECTURA_SIN_RESPUESTA,
    }),
  )) {
    const lasSuyas = { id: { in: casos.map(c => c.reservationId!) } }
    const reservas = await db.reservation.findMany({
      where: lasSuyas,
      select: {
        id: true,
        venueId: true,
        startsAt: true,
        status: true,
        depositStatus: true,
        refundStatus: true,
        depositRequestedAt: true,
        classSession: { select: { startsAt: true } },
      },
      take: casos.length,
    })
    const sinContestar = await db.reservation.findMany({
      where: { AND: [whereDepositoSinDecidir(), lasSuyas] },
      select: { id: true },
      take: casos.length,
    })
    const abiertas = new Set(sinContestar.map(r => r.id))
    const cuentas = casos
      .filter(c => c.category === CATEGORIA_SOBRANTE_DEL_ANTICIPO)
      .map(c => c.stripeEventId!.slice(llaveDeSobranteDelAnticipo('').length))
    const siguen = cuentas.length > 0 ? await sobrantes(db, '"Order".id = ANY($1::text[])', cuentas) : []
    const sobran = new Set(siguen.map(r => llaveDeSobranteDelAnticipo(r.order_id)))

    const porque = async (c: (typeof casos)[number]): Promise<string | null> => {
      if (sobran.has(c.stripeEventId!)) return null
      const r = reservas.find(x => x.id === c.reservationId)
      if (!r) return 'La reserva ya no existe.'
      if (c.category === CATEGORIA_SOBRANTE_DEL_ANTICIPO)
        return r.refundStatus
          ? textoDeLaRespuesta('DEVUELTO', r)
          : `Se deshizo la llegada o se canceló: esa cuenta ya no trae el ${palabraDelDeposito(r)}.`
      if (abiertas.has(r.id))
        return c.stripeEventId === llaveDeAnticipoSinRespuesta(r.id, (r.classSession ?? r).startsAt) ? null : 'La cita cambió de horario.'
      const cancelada = r.status === 'CANCELLED'
      if (cancelada && r.refundStatus) return `La reserva se canceló. ${textoDeLaRespuesta('DEVUELTO', r)}`
      // «No vino» no decide sobre el dinero (hz:0e9fdf20:D4): lo que cierra el caso es que el negocio se lo quede o que ya se devuelva.
      // Cancelada, pudo retenerlo la política sin que nadie contestara, y en la fila no se distingue.
      if (r.depositStatus === 'FORFEITED' && !r.refundStatus) return cancelada ? 'El negocio se lo quedó.' : textoDeLaRespuesta('KEPT', r)
      const respuesta = await respuestaDelAnticipo(db, { venueId: r.venueId, reservationId: r.id })
      if (respuesta === 'DEVUELTO' || (respuesta === 'NO_SHOW' && r.refundStatus)) return textoDeLaRespuesta('DEVUELTO', r)
      if (respuesta && respuesta !== 'ABIERTA') return textoDeLaRespuesta(respuesta, r)
      return cancelada ? 'La reserva se canceló.' : `Esa reserva ya no trae un ${palabraDelDeposito(r)} pagado sin usar.`
    }
    const cierres = new Map<string, string[]>()
    for (const c of casos) {
      const texto = await porque(c)
      if (texto) cierres.set(texto, [...(cierres.get(texto) ?? []), c.id])
    }
    for (const [resolution, ids] of cierres)
      await db.moneyAnomaly.updateMany({
        where: { id: { in: ids }, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO', resolution },
      })
  }
}
