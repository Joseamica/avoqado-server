import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ETIQUETA_METODO } from '@/services/shared/receiptLayout/prismaAdapter'
import { abrirCasos, CATEGORIA_APROBADO_TARDIO, llaveDeCobroTrasLiberar } from './abrirCasos'

/**
 * hz:15ec4b14:D11 · La misma venta se cobró con tarjeta y otra vez de otra forma. La caja mandó el cobro a la terminal, no supo cómo terminó
 * (se quedó sin red, o la terminal), avisó «Revisa la terminal» y la cajera tocó «Cobrar de todas formas». Ese segundo cobro dice de qué
 * tarjeta dudaba (`tarjetaPorConfirmar`, el `requestId`). Si las dos pasaron, aquí nace UN caso y se avisa a los dueños y gerentes.
 *
 * - No frena ni cambia ningún cobro: los dos ya son dinero.
 * - Si la tarjeta se aprobó tarde, `avisarAprobadoTardioDeLaSolicitud` pregunta aquí primero: sale un solo aviso, el que dice cuál reembolsar.
 *   Los dos casos usan la llave de la solicitud, así que la base deja uno.
 * - Sólo entre ventas distintas: dos cobros en la MISMA cuenta pueden ser sus partes, y lo que sobra ahí ya lo ve el vigilante (SOBREPAGO).
 */
const DIAS = 30
/** Tope por corrida: los que ya tienen caso salen antes, así que la siguiente (cada 6 h) sigue con los que faltan. */
const POR_CORRIDA = 200
const LIMITE_MS = 20_000

const MOTIVO =
  'La caja no supo si la tarjeta pasó y volvió a cobrar la misma venta; las dos entraron. Si el cliente pagó las dos veces, reembolsar una y ' +
  'cerrar «Devuelto»; si no fueron la misma venta, cerrar «Explicado»'

type VentaCobradaDosVeces = {
  solicitud: string
  venue_id: string
  tarjeta_id: string
  tarjeta_monto: Prisma.Decimal
  tarjeta_folio: string | null
  otro_id: string
  otro_monto: Prisma.Decimal
  otro_folio: string | null
  otro_metodo: string
  otro_nombre: string | null
}

/**
 * Lo que llama la ruta del cobro, después de registrarlo y ANTES de responder: si el proceso muere en medio, la caja no recibe respuesta y
 * reenvía el mismo cobro con su llave, y esto se anota entonces. Un dato que no se entiende se ignora: nunca lanza ni rechaza un cobro.
 */
export async function anotarTarjetaPorConfirmar(venueId: string, paymentId: string, requestId: unknown): Promise<void> {
  if (typeof requestId !== 'string' || !/^[\w-]{8,64}$/.test(requestId)) return
  try {
    await prisma.$executeRaw`
      UPDATE "Payment"
      SET "processorData" = CASE WHEN jsonb_typeof("processorData") = 'object' THEN "processorData" ELSE '{}'::jsonb END
                            || jsonb_build_object('tarjetaPorConfirmar', ${requestId}::text)
      WHERE id = ${paymentId} AND "venueId" = ${venueId}`
  } catch (error) {
    logger.error('❌ [Casos de dinero] no se pudo anotar la tarjeta por confirmar de un cobro (el cobro sí quedó)', {
      venueId,
      paymentId,
      requestId,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  // El aviso no detiene a la caja; si falla, el vigilante lo encuentra.
  void abrirCasosDeVentasCobradasDosVeces({ otro: paymentId }).catch(error =>
    logger.error('❌ [Casos de dinero] ventas cobradas dos veces', { venueId, paymentId, error: String(error) }),
  )
}

/**
 * Con `otro` o `tarjeta`, sólo ese cobro, al registrarlo; sin nada, los de los últimos 30 días (el vigilante). Devuelve cuántos casos
 * nacieron, ya avisados.
 */
export async function abrirCasosDeVentasCobradasDosVeces(cobro: { otro?: string; tarjeta?: string } = {}): Promise<number> {
  const nuevas = await prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_MS}`)
      const filas = await db.$queryRaw<VentaCobradaDosVeces[]>`
        SELECT DISTINCT ON (s.id) s.id AS solicitud, e."venueId" AS venue_id,
               t.id AS tarjeta_id, t.amount + t."tipAmount" AS tarjeta_monto, ot."orderNumber" AS tarjeta_folio,
               e.id AS otro_id, e.amount + e."tipAmount" AS otro_monto, oe."orderNumber" AS otro_folio,
               e.method::text AS otro_metodo, e."tenderLabel" AS otro_nombre
        FROM "Payment" e
        JOIN "TerminalPaymentRequest" s ON s."requestId" = e."processorData"->>'tarjetaPorConfirmar' AND s."venueId" = e."venueId"
        JOIN "Payment" t ON t.id = s."paymentId" AND t."venueId" = e."venueId" AND t.status = 'COMPLETED' AND t.type <> 'REFUND'
        LEFT JOIN "Order" ot ON ot.id = t."orderId"
        LEFT JOIN "Order" oe ON oe.id = e."orderId"
        WHERE jsonb_exists(e."processorData", 'tarjetaPorConfirmar')
          ${cobro.otro ? Prisma.sql`AND e.id = ${cobro.otro}` : Prisma.empty}
          ${cobro.tarjeta ? Prisma.sql`AND t.id = ${cobro.tarjeta}` : Prisma.empty}
          AND e.status = 'COMPLETED' AND e.type <> 'REFUND'
          AND e."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => ${DIAS}::int)
          AND t."orderId" IS DISTINCT FROM e."orderId"
          -- Si ya devolvieron una de las dos, no hay nada que avisar.
          AND COALESCE((SELECT SUM(ABS(r.amount + r."tipAmount")) FROM "Payment" r
                        WHERE r."orderId" IN (t."orderId", e."orderId") AND r.type = 'REFUND' AND r.status = 'COMPLETED'), 0)
              < LEAST(t.amount + t."tipAmount", e.amount + e."tipAmount")
          AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
                          WHERE m."stripeEventId" = ${llaveDeCobroTrasLiberar('')} || s.id AND m.category = ${CATEGORIA_APROBADO_TARDIO})
        ORDER BY s.id, e."createdAt", e.id
        LIMIT ${POR_CORRIDA}`
      const nacidas: VentaCobradaDosVeces[] = []
      // Uno por uno: la llave única dice a quién le toca avisar, aunque el cobro y el vigilante lo vean a la vez.
      for (const f of filas) if ((await abrirCasos(db, [casoDe(f)])) === 1) nacidas.push(f)
      return nacidas
    },
    { timeout: LIMITE_MS + 5_000, maxWait: 10_000 },
  )
  if (nuevas.length > 0) {
    const { avisarVentaCobradaDosVeces } = await import('../tpv/avisoDeCobroTardio')
    for (const f of nuevas) {
      await avisarVentaCobradaDosVeces({
        venueId: f.venue_id,
        tarjeta: { paymentId: f.tarjeta_id, montoPesos: Number(f.tarjeta_monto), folio: f.tarjeta_folio },
        otro: { paymentId: f.otro_id, montoPesos: Number(f.otro_monto), folio: f.otro_folio, forma: formaDe(f) },
      })
    }
  }
  return nuevas.length
}

const formaDe = (f: VentaCobradaDosVeces) => f.otro_nombre ?? ETIQUETA_METODO[f.otro_metodo] ?? f.otro_metodo

const casoDe = (f: VentaCobradaDosVeces) => ({
  category: CATEGORIA_APROBADO_TARDIO,
  key: llaveDeCobroTrasLiberar(f.solicitud),
  venueId: f.venue_id,
  // Lo más que el cliente pudo pagar dos veces.
  amount: Prisma.Decimal.min(f.tarjeta_monto, f.otro_monto).toFixed(2),
  expectedState: { motivo: MOTIVO },
  observedState: {
    solicitud: f.solicitud,
    tarjetaPago: f.tarjeta_id,
    tarjetaMonto: f.tarjeta_monto.toFixed(2),
    tarjetaFolio: f.tarjeta_folio,
    otroPago: f.otro_id,
    otroMonto: f.otro_monto.toFixed(2),
    otroFolio: f.otro_folio,
    otroForma: formaDe(f),
  },
})
