import { Prisma } from '@prisma/client'
import { utcTs } from '../../utils/sqlDates'
import { abrirCasos } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:57ef22f9:D4): una liga de pago, o la página de cobro del negocio (hz:3e3883b6:D4), mandó un cobro y a los
 * 15 min no hay venta, porque nadie sabe si entró o porque sí entró y la venta no se pudo guardar. Un caso por sesión; lo abre y lo cierra el barrido (`mercadopago-cierre-perdido.job.ts`).
 * 🔴 Cuándo nace lo dice `CheckoutSession.chargeReviewAt`, que se guarda ANTES de mandar el cobro. Nunca se deduce de los avisos de Mercado
 * Pago (se dejan de seguir por muchas razones) ni de `updatedAt` (lo mueve el barrido): cada una de esas pistas escondió un cobro.
 * 🔴 Sólo se cierra solo si ya hay venta, o si el procesador dijo que no entró o que se devolvió: «en revisión» o «aprobado sin venta» no
 * bastan, y que la sesión ya no exista tampoco. El que cerró una persona no se reabre, salvo que el procesador diga algo: el cobro entró
 * después, o quedó «en revisión» y lleva un día callado. Cuando existe un caso ya no hay ningún envío en camino (`reclamarCobro`), así que
 * quien lo cierra ve lo definitivo.
 */
export const CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR = 'PAYMENT_LINK_CHARGE_UNCONFIRMED'
const LLAVE = 'liga-sin-confirmar:'
/** El procesador dijo que no entró o que se devolvió. PROCESSING es el «no» de Blumon: su tarjeta sigue capturada, sin ningún envío. */
export const COBRO_CON_UN_NO = ['CANCELLED', 'FAILED', 'PROCESSING'] as const
/** Un día sin que Mercado Pago diga nada de un pago «en revisión» o de una ficha: ya es una duda. */
export const SIN_NOTICIAS_MS = 24 * 60 * 60_000

/** 15 min desde ahora, o antes si ya corría un plazo: repetir el envío no lo alarga. */
export function plazoDeRevision(previo: Date | null | undefined, ahora: Date): Date {
  const en15 = new Date(ahora.getTime() + 15 * 60_000)
  return previo && previo < en15 ? previo : en15
}

type Sesion = {
  sessionId: string
  amount: Prisma.Decimal
  metadata: unknown
  createdAt: Date
  completedAt: Date | null
  chargeReviewAt: Date | null
  paymentLink: { id: string; title: string; venueId: string } | null
  ecommerceMerchant: { venueId: string }
}

export async function abrirCasosDeCobrosSinConfirmar(
  db: Pick<Prisma.TransactionClient, 'moneyAnomaly'>,
  sesiones: Sesion[],
  now: Date,
): Promise<void> {
  await abrirCasos(
    db,
    sesiones.map(s => {
      const proveedor = s.sessionId.startsWith('cs_mp_') ? 'Mercado Pago' : 'Blumon' // el canal pudo cambiar de proveedor
      return {
        category: CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR,
        key: `${LLAVE}${s.sessionId}`,
        venueId: s.paymentLink?.venueId ?? s.ecommerceMerchant.venueId,
        amount: s.amount,
        expectedState: {
          motivo: `Se mandó este cobro y no hay venta. Búscalo en ${proveedor} con su referencia. Si entró, regístralo o devuélvelo. Si no entró, ciérralo: ${
            s.paymentLink ? 'para cobrar otra vez, el negocio crea otra liga' : 'el cliente puede volver a pagar en la página del negocio'
          }`,
        },
        observedState: {
          ...(s.paymentLink ? { liga: s.paymentLink.title, paymentLinkId: s.paymentLink.id } : { origen: 'Página de cobro del negocio' }),
          sessionId: s.sessionId,
          proveedor,
          cuentaDelProveedor: (s.metadata as { mpUserId?: string } | null)?.mpUserId ?? null,
          formularioAbierto: s.createdAt.toISOString(),
        },
      }
    }),
  )
  // Aprobado, la noticia es la aprobación: su plazo puede vencer después de que alguien lo cerró, sin que nadie haya dicho nada más.
  const conNoticias = sesiones.flatMap(s => {
    const desde = s.completedAt ?? s.chargeReviewAt
    return desde ? { stripeEventId: `${LLAVE}${s.sessionId}`, resolvedAt: { lt: desde } } : []
  })
  if (conNoticias.length === 0) return
  // Con plazo nuevo. La nota de quien lo cerró sigue en la bitácora (`MONEY_CASE_CLOSED`).
  await db.moneyAnomaly.updateMany({
    where: { category: CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR, OR: conNoticias },
    data: {
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
      resolutionKind: null,
      escalatedAt: null,
      dueAt: new Date(now.getTime() + 3 * 24 * 60 * 60_000),
    },
  })
}

export async function cerrarCobrosYaConfirmados(db: Pick<Prisma.TransactionClient, '$executeRaw'>, now: Date): Promise<number> {
  return db.$executeRaw`
    UPDATE "MoneyAnomaly" m
    SET "resolvedAt" = ${utcTs(now)}, "resolvedBy" = 'SYSTEM', "resolutionKind" = 'EXPLICADO',
        "resolution" = 'Ya hay venta de ese cobro, o el procesador dijo que no entró o que se devolvió.'
    WHERE m."category" = ${CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR}
      AND m."resolvedAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM "CheckoutSession" cs
        WHERE cs."sessionId" = substr(m."stripeEventId", ${LLAVE.length + 1}::int)
          AND (cs."paymentId" IS NOT NULL OR cs."status"::text IN (${Prisma.join([...COBRO_CON_UN_NO])}))
      )`
}

/**
 * Los cobros de este canal cuyo caso ya cerró alguien, sin noticias del procesador después (la misma cuenta con la que un caso se reabre):
 * ya no hay nada que esperar de ellos, así que no impiden eliminar el canal.
 */
export async function cobrosYaRevisados(db: Pick<Prisma.TransactionClient, '$queryRaw'>, ecommerceMerchantId: string): Promise<string[]> {
  const filas = await db.$queryRaw<Array<{ sessionId: string }>>`
    SELECT cs."sessionId" FROM "CheckoutSession" cs
    JOIN "MoneyAnomaly" m
      ON m."stripeEventId" = ${LLAVE}::text || cs."sessionId" AND m."category" = ${CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR}
    WHERE cs."ecommerceMerchantId" = ${ecommerceMerchantId}
      AND cs."paymentId" IS NULL
      AND m."resolvedAt" >= COALESCE(cs."completedAt", cs."chargeReviewAt")`
  return filas.map(f => f.sessionId)
}
