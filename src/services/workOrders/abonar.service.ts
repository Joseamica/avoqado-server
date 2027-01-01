/** Anotar un abono: abre la cuenta del encargo si hace falta, escoge la caja del efectivo y cobra por el mismo camino que «Pago manual». */
import type { PaymentMethod, Prisma } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { getContext, runWithContext } from '@/observability/executionContext'
import { CODIGO_VENTA_YA_COBRADA, createManualPayment } from '@/services/dashboard/manualPayment.service'
import { NOMBRE_DE_LA_PRINCIPAL } from '@/services/shared/cajaDelAparato'
import { marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { usaCaja } from '@/services/shared/cajaPorDefecto'
import prisma from '@/utils/prismaClient'
import { isDeadlockError, isModelLockTimeoutError, isRetryableDbError } from '@/utils/serializableRetry'
import { conEncargo, encargoCambiado, encargoCerrado, personaDe, type Actor } from './candado'
import { revisarAbono } from './contenido'
import { abrirCuentaEnTx, saldoDelEncargo } from './cuenta'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

export interface AbonoInput {
  moneyKey: string
  amount: Prisma.Decimal
  method: Extract<PaymentMethod, 'CASH' | 'BANK_TRANSFER' | 'CREDIT_CARD' | 'DEBIT_CARD'>
  /** `PRINCIPAL` o el id de una caja extra. Sólo cuenta en efectivo. */
  cashRegister?: string
  /** Lo que faltaba en la pantalla de quien cobra. */
  expectedRemaining: Prisma.Decimal
  note?: string
}

type Db = Pick<Prisma.TransactionClient, 'cashDrawerSession'>

export const cajasAbiertas = (db: Db, venueId: string) =>
  db.cashDrawerSession.findMany({
    where: { venueId, status: 'OPEN' },
    orderBy: { openedAt: 'asc' },
    take: 100, // una por caja: la base no deja dos abiertas de la misma
    select: { cashRegisterId: true, openedAt: true, openedByName: true, cashRegister: { select: { name: true } } },
  })

export async function cajasParaCobrar(
  venueId: string,
): Promise<{ open: { register: string; name: string; openedAt: string; openedBy: string | null }[]; usesCash: boolean }> {
  const abiertas = await cajasAbiertas(prisma, venueId)
  return {
    open: abiertas.map(c => ({
      register: c.cashRegisterId ?? 'PRINCIPAL',
      name: c.cashRegister?.name ?? NOMBRE_DE_LA_PRINCIPAL,
      openedAt: c.openedAt.toISOString(),
      openedBy: c.openedByName || null,
    })),
    usesCash: abiertas.length > 0 || (await usaCaja(prisma, venueId)),
  }
}

/** La caja a la que entra el efectivo, abierta ahora mismo. Sin ninguna, sólo en un negocio que no usa caja. */
async function cajaDelEfectivo(db: Db, venueId: string, pedida: string | undefined): Promise<string | undefined> {
  const abiertas = (await cajasAbiertas(db, venueId)).map(c => c.cashRegisterId ?? 'PRINCIPAL')
  const mal = (texto: string) => new BadRequestError(texto, 'WORK_ORDER_REGISTER')
  if (!abiertas.length) {
    if (pedida || (await usaCaja(db, venueId))) throw mal('Abre la caja en el punto de venta para recibir efectivo.')
    return undefined
  }
  if (!pedida && abiertas.length > 1) throw mal('Escoge a qué caja entra el efectivo.')
  const caja = pedida ?? abiertas[0]
  if (!abiertas.includes(caja)) throw mal('Esa caja no está abierta. Escoge otra.')
  return caja
}

/**
 * Lo que contesta el camino común de cobrar o devolver, dicho para quien está en la ficha de un encargo. Un choque que la base no resolvió
 * deshizo todo: no se guardó nada.
 */
export function enLlano(error: unknown): unknown {
  const { code } = error as { code?: string }
  if (code === CODIGO_VENTA_YA_COBRADA) return encargoCambiado()
  const choque = code === 'PAYMENT_RETRY_REQUIRED' || isRetryableDbError(error) || isDeadlockError(error) || isModelLockTimeoutError(error)
  return choque ? new ConflictError('No se pudo anotar. Vuelve a intentarlo.', 'PAYMENT_RETRY_REQUIRED') : error
}

/** En una copia de la petición: la caja que se marca para este movimiento no alcanza a otro. */
export const conSuCaja = <T>(caja: string | undefined, moneyKey: string, mover: () => Promise<T>): Promise<T> =>
  runWithContext({ ...(getContext() ?? { correlationId: moneyKey, source: 'http', entrypoint: 'encargos' }) }, () => {
    if (caja) marcarCobroDeLaPeticion({ cajaDelCobro: caja, deLaCola: false, createdAtLocal: null })
    return mover()
  })

export const llaveDeOtraCosa = () => new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')

/** Repetirlo con su llave no escribe nada, como haya quedado el encargo. `yaQuedo` truena si esa llave es de otra cosa. */
export async function unaSolaVez(yaQuedo: () => Promise<boolean>, mover: () => Promise<void>): Promise<void> {
  if (await yaQuedo()) return
  try {
    await mover()
  } catch (error) {
    // Pudo entrar mientras tanto: la misma llave en otra petición, o se guardó y lo que falló vino después.
    if (!(await yaQuedo())) throw enLlano(error)
  }
}

/** Abrir la cuenta y cobrar son dos transacciones: si el servidor muere en medio, el siguiente intento usa la misma cuenta. */
export async function abonar(venueId: string, id: string, p: AbonoInput, actor: Actor): Promise<FichaVista> {
  const yaQuedo = async () => {
    const pago = await prisma.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: p.moneyKey } },
      select: { amount: true, method: true, order: { select: { workOrderId: true } } },
    })
    if (pago && !(pago.order?.workOrderId === id && pago.amount.equals(p.amount) && pago.method === p.method)) throw llaveDeOtraCosa()
    return !!pago
  }
  await unaSolaVez(yaQuedo, () => cobrar(venueId, id, p, actor))
  return fichaDe(venueId, id, actor)
}

async function cobrar(venueId: string, id: string, p: AbonoInput, actor: Actor): Promise<void> {
  const { orderId, caja } = await conEncargo(venueId, id, { conCuenta: true, cerrado: 'dejar' }, async (tx, encargo, cuenta) => {
    if (encargo.status === 'CANCELLED') throw encargoCerrado()
    const { falta } = await saldoDelEncargo(tx, encargo)
    // Sin aprobar no debe nada: que lo diga quien abre la cuenta.
    if (encargo.acceptedQuoteId && !falta.equals(p.expectedRemaining)) throw encargoCambiado()
    const abierta = await abrirCuentaEnTx(tx, encargo, cuenta, personaDe(actor))
    revisarAbono(abierta, p.amount, falta)
    return { orderId: abierta.id, caja: p.method === 'CASH' ? await cajaDelEfectivo(tx, venueId, p.cashRegister) : undefined }
  })

  await conSuCaja(caja, p.moneyKey, () =>
    createManualPayment(
      venueId,
      actor.staffId,
      {
        orderId,
        amount: p.amount.toFixed(2),
        tipAmount: '0',
        method: p.method,
        source: 'OTHER',
        reason: p.note,
        idempotencyKey: p.moneyKey,
      },
      0,
      { expectedRemaining: p.expectedRemaining },
    ),
  )
}
