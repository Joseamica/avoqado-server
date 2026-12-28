import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { sqlCuentasDeLaCompra } from '@/services/exchanges/exchangeMarks'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { METODOS_DE_PAGO_DEL_RECIBO } from '@/services/email.service'
import { abrirCasos } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:dbbb9a75:D5): la terminal registró un reembolso a la tarjeta y esa compra ya tenía otro por otro medio. La
 * terminal devuelve ANTES de avisar y puede tardar; si en ese rato alguien devuelve la misma pieza en la caja, los dos caben en la venta y
 * ningún tope lo nota. Esto no lo evita: lo enseña, para que una persona lo explique o recupere el dinero.
 * Lee lo ya guardado y no toca el registro del reembolso: ni lo frena si falla, ni pierde el caso en un reinicio.
 *
 * - La de la terminal (`t`) se reconoce por `isPartialRefund`, que sólo escribe `recordRefund`. La autorización no sirve: el panel la puede
 *   corregir y la terminal la puede mandar vacía.
 * - La otra (`r`) es de la misma compra (`sqlCuentasDeLaCompra`: también las cuentas unidas por un Cambio), hasta 3 días antes. Dos tarjetas
 *   devueltas en la terminal son lo normal y no abren caso. Tampoco el reembolso en varios cobros que ya dice que `t` es parte de él, ni el
 *   reverso de «Pagado en línea» (deshacer una llegada), que no saca dinero.
 * - Si `t` ya tiene su caso de saldo a favor duplicado, no se abre otro.
 *
 * Abre casos de más, que se cierran «Explicado»: un producto devuelto en efectivo y luego OTRO a la tarjeta. La terminal no manda la hora
 * en que el banco aprobó; con ella se podría saber cuál fue primero.
 */
export const CATEGORIA_DOBLE_DEVOLUCION = 'TPV_REFUND_AFTER_OTHER_REFUND'
export const llaveDeDobleDevolucion = (refundPaymentId: string) => `doble-devolucion-terminal:${refundPaymentId}`

const DIAS_DE_LA_TERMINAL = 30
const DIAS_DEL_OTRO = 3
/** Dos reembolsos que esperan la misma cuenta pueden quedar con las horas al revés, cuando mucho lo que dura la transacción de la terminal. */
const CRUCE_SEGUNDOS = ORDER_LOCK_WAIT_BUDGET.timeout / 1000
/** Tope por corrida: los que ya tienen caso salen antes, así que la siguiente (cada 6 h) sigue con los que faltan. */
export const DOBLES_DEVOLUCIONES_POR_CORRIDA = 200
export const LIMITE_DE_DOBLES_DEVOLUCIONES_MS = 20_000

const MOTIVO =
  'La terminal registró un reembolso a la tarjeta y hay otro cercano en la misma compra. Confirma con el negocio cuánto recibió el cliente ' +
  'por cada uno. Si fueron por productos distintos, ciérralo «Explicado». Si fue lo mismo dos veces, recupera lo que salió de más y ' +
  'ciérralo «Devuelto»'

const deLaTerminal = (p: Prisma.Sql) =>
  Prisma.sql`(${p}.method IN ('CREDIT_CARD', 'DEBIT_CARD') AND COALESCE(jsonb_exists(${p}."processorData", 'isPartialRefund'), FALSE))`

export async function abrirCasosDeDoblesDevoluciones(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_DOBLES_DEVOLUCIONES_MS}`)
      return abrirCasosDeDoblesDevolucionesEn(db)
    },
    { timeout: LIMITE_DE_DOBLES_DEVOLUCIONES_MS + 5_000, maxWait: 10_000 },
  )
}

async function abrirCasosDeDoblesDevolucionesEn(db: Pick<Prisma.TransactionClient, '$queryRaw' | 'moneyAnomaly'>) {
  const t = Prisma.raw('t')
  const r = Prisma.raw('r')
  const filas = await db.$queryRaw<
    Array<{
      id: string
      venue_id: string
      order_id: string
      folio: string
      monto: Prisma.Decimal
      registrado: Date
      autorizacion: string | null
      otro_monto: Prisma.Decimal
      otro_cuando: Date
      otro_medio: string
      otro_nombre: string | null
      otros: string
    }>
  >`
    SELECT t.id, t."venueId" AS venue_id, t."orderId" AS order_id, o."orderNumber" AS folio, ABS(t.amount + t."tipAmount") AS monto,
           t."createdAt" AS registrado, t."authorizationNumber" AS autorizacion, otro.*
    FROM "Payment" t
    JOIN "Order" o ON o.id = t."orderId"
    CROSS JOIN LATERAL (
      SELECT ABS(SUM(r.amount + r."tipAmount")) AS otro_monto, MAX(r."createdAt") AS otro_cuando,
             (ARRAY_AGG(r.method::text ORDER BY r."createdAt" DESC, r.id))[1] AS otro_medio,
             (ARRAY_AGG(r."tenderLabel" ORDER BY r."createdAt" DESC, r.id))[1] AS otro_nombre,
             STRING_AGG(r.id, ', ' ORDER BY r."createdAt", r.id) AS otros
      FROM "Payment" r
      WHERE r."orderId" IN (${sqlCuentasDeLaCompra(Prisma.sql`t."venueId"`, Prisma.sql`t."orderId"`)})
        AND r."venueId" = t."venueId" AND r.type = 'REFUND' AND r.status = 'COMPLETED' AND NOT ${deLaTerminal(r)}
        AND ${sqlPaymentIsNotReservationPrepayment('r')}
        AND r."createdAt" BETWEEN t."createdAt" - make_interval(days => ${DIAS_DEL_OTRO}::int)
                              AND t."createdAt" + make_interval(secs => ${CRUCE_SEGUNDOS}::int)
        AND NOT COALESCE(jsonb_exists(r."processorData"->'refundGroup'->'covers', t.id), FALSE)
    ) otro
    WHERE t.type = 'REFUND' AND t.status = 'COMPLETED' AND ${deLaTerminal(t)}
      AND t."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => ${DIAS_DE_LA_TERMINAL}::int)
      AND otro.otros IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
                      WHERE m."stripeEventId" IN (${llaveDeDobleDevolucion('')} || t.id, 'giftcard:STORE_CREDIT_DOUBLE_REFUND:' || t.id))
    ORDER BY t."createdAt", t.id
    LIMIT ${DOBLES_DEVOLUCIONES_POR_CORRIDA}`
  return abrirCasos(
    db,
    filas.map(f => ({
      category: CATEGORIA_DOBLE_DEVOLUCION,
      key: llaveDeDobleDevolucion(f.id),
      venueId: f.venue_id,
      // Lo más que pudo salir dos veces.
      amount: Prisma.Decimal.min(f.monto, f.otro_monto).toFixed(2),
      expectedState: { orderId: f.order_id, orderNumber: f.folio, motivo: MOTIVO },
      observedState: {
        terminalMonto: f.monto.toFixed(2),
        terminalCuando: f.registrado.toISOString(),
        authorizationNumber: f.autorizacion,
        refundPaymentId: f.id,
        otroMonto: f.otro_monto.toFixed(2),
        otroMedio: f.otro_nombre ?? METODOS_DE_PAGO_DEL_RECIBO[f.otro_medio] ?? f.otro_medio,
        otroCuando: f.otro_cuando.toISOString(),
        otrosReembolsos: f.otros,
      },
    })),
  )
}
