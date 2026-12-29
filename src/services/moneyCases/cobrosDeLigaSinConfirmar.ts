import { Prisma } from '@prisma/client'
import { utcTs } from '../../utils/sqlDates'
import { abrirCasos } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:57ef22f9:D4): una liga de pago mandó un cobro y a los 15 min no hay venta, porque nadie sabe si entró o
 * porque sí entró y la venta no se pudo guardar. Un caso por sesión; lo abre y lo cierra el barrido (`mercadopago-cierre-perdido.job.ts`).
 * 🔴 Sólo se cierra solo si ya hay venta, o si el procesador dijo que no entró o que se devolvió: «en revisión» o «aprobado sin venta» no
 * bastan. El que cerró una persona no se reabre, salvo que el cobro haya entrado DESPUÉS: eso no lo pudo ver.
 */
export const CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR = 'PAYMENT_LINK_CHARGE_UNCONFIRMED'
const LLAVE = 'liga-sin-confirmar:'

type Sesion = {
  sessionId: string
  amount: Prisma.Decimal
  metadata: unknown
  updatedAt: Date
  completedAt: Date | null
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
          enviado: s.updatedAt.toISOString(),
        },
      }
    }),
  )
  const entraron = sesiones.flatMap(s =>
    s.completedAt ? { stripeEventId: `${LLAVE}${s.sessionId}`, resolvedAt: { lt: s.completedAt } } : [],
  )
  if (entraron.length === 0) return
  // Con plazo nuevo. La nota de quien lo cerró sigue en la bitácora (`MONEY_CASE_CLOSED`).
  await db.moneyAnomaly.updateMany({
    where: { category: CATEGORIA_COBRO_DE_LIGA_SIN_CONFIRMAR, OR: entraron },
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
