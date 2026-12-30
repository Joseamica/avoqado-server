import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ETIQUETA_METODO } from '@/services/shared/receiptLayout/prismaAdapter'
import { abrirCasos, CATEGORIA_APROBADO_TARDIO, llaveDeCobroTrasLiberar } from './abrirCasos'

/**
 * hz:15ec4b14:D11 · La misma venta se cobró con tarjeta y otra vez de otra forma. La caja mandó el cobro a la terminal, no supo cómo terminó
 * (se quedó sin red, o la terminal), avisó «Revisa la terminal» y la cajera tocó «Cobrar de todas formas». Ese segundo cobro nace diciendo de
 * qué tarjeta dudaba (`processorData.tarjetaPorConfirmar`, el `requestId`). Si las dos pasaron, aquí nace UN caso y se avisa a dueños y gerentes.
 *
 * - No frena ni cambia ningún cobro: los dos ya son dinero.
 * - El caso (con `tarjetaPago` y `otroPago`) y los avisos se guardan JUNTOS: si el caso está, el aviso salió. La llave es la de la solicitud, la
 *   misma del aprobado tardío: si aquél ya abrió el suyo, éste lo completa, y si éste ya avisó, aquél no manda el aviso general.
 * - Son dos noticias y pueden llegar en dos momentos: si la tarjeta se aprobó tarde y el efectivo de una caja sin red sube después, primero sale
 *   «El banco aprobó tarde un cobro» y luego éste. A propósito.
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
  devuelto: Prisma.Decimal
  sobra: Prisma.Decimal
  avisada: boolean
}

/** Lo que se guarda con el cobro al crearlo (un reintento devuelve ese mismo cobro y no lo cambia). Lo que no se entiende se ignora. */
export const tarjetaPorConfirmarParaGuardar = (requestId: unknown): { tarjetaPorConfirmar?: string } =>
  typeof requestId === 'string' && /^[\w-]{8,64}$/.test(requestId) ? { tarjetaPorConfirmar: requestId } : {}

/** Al registrar un cobro que trae esa duda, sin que la caja lo espere. Si falla, el vigilante lo encuentra. */
export function revisarSiSeCobroDosVeces(paymentId: string): void {
  void abrirCasosDeVentasCobradasDosVeces({ otro: paymentId }).catch(error =>
    logger.error('❌ [Casos de dinero] ventas cobradas dos veces', { paymentId, error: String(error) }),
  )
}

/**
 * El aprobado tardío pregunta antes de mandar su aviso general, que dice «si el cliente pagó otra vez, devuélvele»:
 * - `COBRADO`: la caja ya cobró esa venta otra vez. Su aviso es el de aquí; si no se pudo guardar, lo recupera el vigilante, no el general.
 * - `DEVUELTO`: lo que se cobró de más ya se reembolsó.
 * - `NINGUNO`: nadie sabe de otro cobro. También si esto falla: ante la duda, el general.
 */
export type OtroCobroDeEsaVenta = 'COBRADO' | 'DEVUELTO' | 'NINGUNO'
export async function otroCobroDeEsaVenta(venueId: string, tarjeta: string): Promise<OtroCobroDeEsaVenta> {
  // UNA lectura decide. Con otra después de guardar el aviso, si fallaba salía además el general, con un importe viejo.
  const noSePudo = (error: unknown) =>
    logger.error('❌ [Casos de dinero] ventas cobradas dos veces', { venueId, paymentId: tarjeta, error: String(error) })
  const [fila] = await buscar(prisma, { tarjeta }, { todas: true }).catch(error => (noSePudo(error), []))
  if (!fila) return 'NINGUNO'
  if (fila.avisada) return 'COBRADO'
  if (!fila.sobra.greaterThan(0)) return 'DEVUELTO'
  await abrirYAvisar(fila).catch(noSePudo)
  return 'COBRADO'
}

/** Lo ya devuelto de un cobro: sólo cuentan las devoluciones de ESE cobro, no las de otros abonos de su cuenta. */
const devueltoDe = (p: Prisma.Sql) => Prisma.sql`COALESCE((
  SELECT SUM(ABS(r.amount + r."tipAmount")) FROM "Payment" r
  WHERE r."orderId" = ${p}."orderId" AND r.type = 'REFUND' AND r.status = 'COMPLETED'
    AND r."processorData"->>'originalPaymentId' = ${p}.id), 0)`

/**
 * `sobra` = lo que el negocio tiene de más: el menor de los dos cobros menos lo ya devuelto de CUALQUIERA de los dos ($50 y $50 devueltos de
 * $100 y $100 ya son cero). Sin `todas`, sólo lo que falta avisar.
 */
const buscar = (
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  cobro: { otro?: string; tarjeta?: string },
  { todas = false } = {},
) => db.$queryRaw<VentaCobradaDosVeces[]>`
  SELECT DISTINCT ON (s.id) s.id AS solicitud, e."venueId" AS venue_id,
         t.id AS tarjeta_id, t.amount + t."tipAmount" AS tarjeta_monto, ot."orderNumber" AS tarjeta_folio,
         e.id AS otro_id, e.amount + e."tipAmount" AS otro_monto, oe."orderNumber" AS otro_folio,
         e.method::text AS otro_metodo, e."tenderLabel" AS otro_nombre, ya.devuelto, ya.sobra, ya.avisada
  FROM "Payment" e
  JOIN "TerminalPaymentRequest" s ON s."requestId" = e."processorData"->>'tarjetaPorConfirmar' AND s."venueId" = e."venueId"
  JOIN "Payment" t ON t.id = s."paymentId" AND t."venueId" = e."venueId" AND t.status = 'COMPLETED' AND t.type <> 'REFUND'
  LEFT JOIN "Order" ot ON ot.id = t."orderId"
  LEFT JOIN "Order" oe ON oe.id = e."orderId"
  CROSS JOIN LATERAL (SELECT ${devueltoDe(Prisma.raw('t'))} + ${devueltoDe(Prisma.raw('e'))} AS devuelto) d
  CROSS JOIN LATERAL (SELECT d.devuelto, LEAST(t.amount + t."tipAmount", e.amount + e."tipAmount") - d.devuelto AS sobra,
    EXISTS (SELECT 1 FROM "MoneyAnomaly" m
            WHERE m."stripeEventId" = ${llaveDeCobroTrasLiberar('')} || s.id AND m.category = ${CATEGORIA_APROBADO_TARDIO}
              AND jsonb_exists(m."observedState", 'otroPago')) AS avisada) ya
  WHERE jsonb_exists(e."processorData", 'tarjetaPorConfirmar')
    ${cobro.otro ? Prisma.sql`AND e.id = ${cobro.otro}` : Prisma.empty}
    ${cobro.tarjeta ? Prisma.sql`AND t.id = ${cobro.tarjeta}` : Prisma.empty}
    AND e.status = 'COMPLETED' AND e.type <> 'REFUND'
    AND e."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => ${DIAS}::int)
    AND t."orderId" IS DISTINCT FROM e."orderId"
    AND e.amount + e."tipAmount" > 0 -- una cuenta cerrada en $0 no es dinero
    ${todas ? Prisma.empty : Prisma.sql`AND ya.sobra > 0 AND NOT ya.avisada`}
  ORDER BY s.id, (ya.sobra > 0) DESC, e."createdAt", e.id
  LIMIT ${POR_CORRIDA}`

/**
 * Con `otro` o `tarjeta`, sólo ese cobro, al registrarlo; sin nada, los de los últimos 30 días (el vigilante). Devuelve cuántos casos
 * abrió o completó, ya avisados.
 */
export async function abrirCasosDeVentasCobradasDosVeces(cobro: { otro?: string; tarjeta?: string } = {}): Promise<number> {
  const filas = await prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_MS}`)
      return buscar(db, cobro)
    },
    { timeout: LIMITE_MS + 5_000, maxWait: 10_000 },
  )
  let avisadas = 0
  for (const f of filas) {
    try {
      if (await abrirYAvisar(f)) avisadas++
    } catch (error) {
      // Una que falla no frena a las demás; la siguiente vuelta del vigilante la encuentra otra vez.
      logger.error('❌ [Casos de dinero] ventas cobradas dos veces', { venueId: f.venue_id, paymentId: f.otro_id, error: String(error) })
    }
  }
  return avisadas
}

/** `false` si otro (el cobro, el aprobado tardío o el vigilante) ya lo abrió y avisó en ese mismo instante, o si ya no sobra nada. */
async function abrirYAvisar({ venue_id, otro_id }: VentaCobradaDosVeces): Promise<boolean> {
  const { avisoDeVentaCobradaDosVeces, duenosYGerentes, entregarAviso, guardarAviso } = await import('../tpv/avisoDeCobroTardio')
  const destinatarios = await duenosYGerentes(venue_id)
  const guardado = await prisma.$transaction(async db => {
    // Otra vez, al guardar: el vigilante trae el lote completo y mientras avisa de los primeros alguien puede reembolsar éste.
    const [f] = await buscar(db, { otro: otro_id })
    if (!f) return null
    const caso = casoDe(f)
    if ((await abrirCasos(db, [caso])) === 0) {
      const completado = await db.$executeRaw`
        UPDATE "MoneyAnomaly"
        SET "observedState" = "observedState" || ${JSON.stringify(caso.observedState)}::jsonb,
            "expectedState" = "expectedState" || ${JSON.stringify(caso.expectedState)}::jsonb, amount = ${caso.amount}::numeric
        WHERE "stripeEventId" = ${caso.key} AND category = ${caso.category} AND NOT jsonb_exists("observedState", 'otroPago')`
      if (completado === 0) return null
    }
    const aviso = avisoDeVentaCobradaDosVeces({
      venueId: f.venue_id,
      tarjeta: { paymentId: f.tarjeta_id, monto: f.tarjeta_monto, folio: f.tarjeta_folio },
      otro: { paymentId: f.otro_id, monto: f.otro_monto, folio: f.otro_folio, forma: formaDe(f) },
      devuelto: f.devuelto,
      sobra: f.sobra,
    })
    return { aviso, filas: await guardarAviso(db, aviso, destinatarios) }
  })
  if (!guardado) return false
  await entregarAviso(guardado.aviso, destinatarios, guardado.filas)
  return true
}

const formaDe = (f: VentaCobradaDosVeces) => f.otro_nombre ?? ETIQUETA_METODO[f.otro_metodo] ?? f.otro_metodo

const casoDe = (f: VentaCobradaDosVeces) => ({
  category: CATEGORIA_APROBADO_TARDIO,
  key: llaveDeCobroTrasLiberar(f.solicitud),
  venueId: f.venue_id,
  amount: f.sobra.toFixed(2),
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
