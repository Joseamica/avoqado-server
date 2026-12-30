import { Prisma } from '@prisma/client'
import { utcTs } from '../../utils/sqlDates'
import { abrirCasos } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:57ef22f9:D4): una liga de pago mandó un cobro y a los 15 min no hay venta, porque nadie sabe si entró o
 * porque sí entró y la venta no se pudo guardar. Un caso por sesión; lo abre y lo cierra el barrido (`mercadopago-cierre-perdido.job.ts`).
 * 🔴 Cuándo nace lo dice `CheckoutSession.chargeReviewAt`, que se guarda ANTES de mandar el cobro. Nunca se deduce de los avisos de Mercado
 * Pago (se dejan de seguir por muchas razones) ni de `updatedAt` (lo mueve el barrido): cada una de esas pistas escondió un cobro.
 * 🔴 Sólo se cierra solo si ya hay venta, o si el procesador dijo que no entró o que se devolvió: «en revisión» o «aprobado sin venta» no
 * bastan. El que cerró una persona no se reabre, salvo que haya algo que no pudo ver: el cobro entró después, o su plazo se movió después
 * (Mercado Pago contestó «en revisión», o el cliente repetía su envío justo cuando lo cerraba).
 */
export const CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR = 'PAYMENT_LINK_CHARGE_UNCONFIRMED'
const LLAVE = 'liga-sin-confirmar:'
/** Un día sin que Mercado Pago diga nada de un pago «en revisión» o de una ficha: ya es una duda. */
export const SIN_NOTICIAS_MS = 24 * 60 * 60_000

/** 15 min desde ahora, o antes si ya corría un plazo: repetir el envío no lo alarga. */
export function plazoDeRevision(previo: Date | null | undefined, ahora: Date): Date {
  const en15 = new Date(ahora.getTime() + 15 * 60_000)
  return previo && previo < en15 ? previo : en15
}

/** Lo más que tarda un envío con sus repeticiones (`createPayment`: 53 s), con holgura. */
const ENVIO_MS = 2 * 60_000

/**
 * Se va a mandar el cobro. Si el plazo ya se venció, su caso puede estar abierto y alguien cerrándolo: se mueve al final de este envío, así
 * un cierre hecho mientras todavía podía cobrar no cuenta. Se guarda antes de mandarlo: si el proceso muere a la mitad, también vale.
 */
export const plazoAlMandar = (previo: Date | null | undefined, ahora: Date): Date =>
  previo && previo <= ahora ? new Date(ahora.getTime() + ENVIO_MS) : plazoDeRevision(previo, ahora)

type Sesion = {
  sessionId: string
  amount: Prisma.Decimal
  metadata: unknown
  createdAt: Date
  completedAt: Date | null
  chargeReviewAt: Date | null
  ecommerceMerchant: { provider: { code: string } }
  paymentLink: { id: string; title: string; venueId: string } | null
}

export async function abrirCasosDeCobrosSinConfirmar(
  db: Pick<Prisma.TransactionClient, 'moneyAnomaly'>,
  sesiones: Sesion[],
  now: Date,
): Promise<void> {
  await abrirCasos(
    db,
    sesiones.map(s => {
      const proveedor = s.ecommerceMerchant.provider.code === 'MERCADO_PAGO' ? 'Mercado Pago' : 'Blumon'
      return {
        category: CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR,
        key: `${LLAVE}${s.sessionId}`,
        venueId: s.paymentLink?.venueId ?? null,
        amount: s.amount,
        expectedState: {
          motivo: `Se mandó este cobro y no hay venta. Búscalo en ${proveedor} con su referencia. Si entró, regístralo o devuélvelo. Si no entró, ciérralo: para cobrar otra vez, el negocio crea otra liga`,
        },
        observedState: {
          liga: s.paymentLink?.title ?? null,
          paymentLinkId: s.paymentLink?.id ?? null,
          sessionId: s.sessionId,
          proveedor,
          cuentaDelProveedor: (s.metadata as { mpUserId?: string } | null)?.mpUserId ?? null,
          formularioAbierto: s.createdAt.toISOString(),
        },
      }
    }),
  )
  const conNoticias = sesiones.flatMap(s =>
    [s.completedAt, s.chargeReviewAt].flatMap(desde =>
      desde ? { stripeEventId: `${LLAVE}${s.sessionId}`, resolvedAt: { lt: desde } } : [],
    ),
  )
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

/** Una persona ya revisó ese cobro y lo cerró: como el caso ya no avisaría, su formulario no debe mandar otro. */
export async function loCerroUnaPersona(db: Pick<Prisma.TransactionClient, 'moneyAnomaly'>, sessionId: string): Promise<boolean> {
  const caso = await db.moneyAnomaly.findFirst({
    where: {
      stripeEventId: `${LLAVE}${sessionId}`,
      category: CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR,
      resolvedAt: { not: null },
      resolvedBy: { not: 'SYSTEM' },
    },
    select: { id: true },
  })
  return !!caso
}

export async function cerrarCobrosYaConfirmados(db: Pick<Prisma.TransactionClient, '$executeRaw'>, now: Date): Promise<number> {
  return db.$executeRaw`
    UPDATE "MoneyAnomaly" m
    SET "resolvedAt" = ${utcTs(now)}, "resolvedBy" = 'SYSTEM', "resolutionKind" = 'EXPLICADO',
        "resolution" = 'Ya hay venta de ese cobro, o el procesador dijo que no entró o que se devolvió.'
    WHERE m."category" = ${CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR}
      AND m."resolvedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "CheckoutSession" cs
        WHERE cs."sessionId" = substr(m."stripeEventId", ${LLAVE.length + 1}::int)
          AND cs."paymentId" IS NULL AND cs."status" NOT IN ('CANCELLED', 'FAILED')
      )`
}
