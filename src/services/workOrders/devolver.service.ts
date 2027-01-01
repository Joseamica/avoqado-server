/**
 * Regresar dinero de un abono. Devuelve por el mismo camino que «Reembolso» (`issueRefund`); aquí se decide cuánto, cómo, de qué caja sale y,
 * si ya se entregó, qué día lo paga. Si vuelve a deberse lo decide `saldoReabiertoAlReembolsar`, como en cualquier cuenta.
 */
import { Prisma, type WorkOrder } from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@/errors/AppError'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { issueRefund, listRefundsForPayment } from '@/services/dashboard/refund.dashboard.service'
import {
  decidirDestinoDelReembolso,
  errorDeNoAdmitido,
  esTenderDeSaldo,
  type DecisionDelReembolso,
} from '@/services/shared/destinoDelReembolso'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { rechazarSiLaTerminalEstaDevolviendo } from '@/services/storeCredit/terminalRefundMarker'
import { devolverConEfectivo, type CobroParaDevolver } from '@/services/tpv/terminalRefundTarget'
import prisma from '@/utils/prismaClient'
import { cajasAbiertas, conSuCaja, enLlano } from './abonar.service'
import { encargoCambiado, personaDe, repitiendoSiCambiaLaCuenta, tomarCuentaYEncargo, type Actor } from './candado'
import { pesos } from './contenido'
import { anotarMovimientoEnTx } from './dinero'
import { estaVencida, fechaDelDia } from './reglas'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

/** `SAME`: por la misma forma en que pagó. */
export type ComoSeRegresa = 'CASH' | 'BANK_TRANSFER' | 'SAME'

export interface RegresoInput {
  moneyKey: string
  /** Lo que decía la ventana que quedaba por regresar de ese abono. */
  seenRefundable: Prisma.Decimal
  amount: Prisma.Decimal
  how: ComoSeRegresa
  /** `PRINCIPAL` o el id de una caja extra. Sólo cuenta si sale efectivo. */
  cashRegister?: string
  /** `AAAA-MM-DD`: qué día paga lo que vuelve a deber, si el encargo ya se entregó. */
  dueOn?: string
}

/** Por dónde saldría: sin decirlo (`undefined`) es por donde entró. */
const medioDe = (cobro: CobroParaDevolver, how: ComoSeRegresa) => devolverConEfectivo(cobro, how === 'SAME' ? undefined : how)

/** La misma regla que las demás puertas, ya dicho que viene de Encargos. */
const decidir = (cobro: CobroParaDevolver, how: ComoSeRegresa): DecisionDelReembolso =>
  decidirDestinoDelReembolso({
    entrada: 'PANEL',
    origen: cobro.cashMachineRef ? 'MAQUINA' : 'ORDINARIO',
    medio: medioDe(cobro, how),
    esCreditoDeCambio: isExchangeCreditTenderKind(cobro.tenderSystemKind),
    esSaldo: esTenderDeSaldo(cobro.tenderSystemKind),
    cobro,
    viaEncargo: true,
  })

const pideSacarEfectivo = (d: DecisionDelReembolso) => d.admitido && d.permisoRequerido === 'payments:refund-to-cash'

/** Las formas que se ofrecen para regresar un abono. «Igual que pagó» no se repite si ya está por su nombre. */
export const formasDeRegresar = (cobro: CobroParaDevolver, sacarEfectivo: boolean): ComoSeRegresa[] =>
  (['CASH', 'BANK_TRANSFER', 'SAME'] as const).filter(how => {
    if (how === 'SAME' && (['CASH', 'BANK_TRANSFER'] as const).some(otra => medioDe(cobro, otra) === medioDe(cobro, 'SAME'))) return false
    const d = decidir(cobro, how)
    return d.admitido && (sacarEfectivo || !pideSacarEfectivo(d))
  })

/** Repetirlo con su llave contesta la ficha de ahora sin escribir nada, como haya quedado el encargo. */
export async function regresarDinero(venueId: string, id: string, paymentId: string, p: RegresoInput, actor: Actor): Promise<FichaVista> {
  const yaQuedo = async () => {
    const pago = await prisma.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: p.moneyKey } },
      select: {
        ...TENDER_SEMANTICS_SELECT,
        type: true,
        amount: true,
        tipAmount: true,
        processorData: true,
        order: { select: { workOrderId: true } },
      },
    })
    const de = (pago?.processorData ?? {}) as Prisma.JsonObject
    const esEsta =
      pago?.type === 'REFUND' &&
      pago.order?.workOrderId === id &&
      de.originalPaymentId === paymentId &&
      pago.amount.plus(pago.tipAmount).abs().equals(p.amount) &&
      // «Efectivo» de algo que ya entraba al cajón (un vale de papel) se guarda con su propia forma.
      (p.how === 'CASH' ? paymentCountsAsDrawerCash(pago) : pago.method === (p.how === 'SAME' ? de.originalMethod : p.how))
    if (pago && !esEsta) throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
    return !!pago
  }
  if (!(await yaQuedo()))
    try {
      await registrarRegreso(venueId, id, paymentId, p, actor)
    } catch (error) {
      // Pudo entrar mientras tanto: la misma llave en otra petición, o se guardó y lo que falló vino después.
      if (!(await yaQuedo())) throw enLlano(error)
    }
  return fichaDe(venueId, id, actor)
}

const centavos = (importe: Prisma.Decimal) => importe.times(100).round().toNumber()

async function registrarRegreso(venueId: string, id: string, paymentId: string, p: RegresoInput, actor: Actor): Promise<void> {
  const fila = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      venueId,
      order: { workOrderId: id },
      status: 'COMPLETED',
      OR: [{ type: null }, { type: { not: 'REFUND' } }],
    },
    include: { tenderType: { select: { systemKind: true } } },
  })
  if (!fila) throw new NotFoundError('No encontramos ese abono en este encargo.')
  const cobro: CobroParaDevolver = { ...fila, tenderSystemKind: fila.tenderType?.systemKind }
  const destino = decidir(cobro, p.how)
  if (!destino.admitido) throw errorDeNoAdmitido(destino)
  if (pideSacarEfectivo(destino) && !actor.sacarEfectivo)
    throw new ForbiddenError('No tienes permiso para regresar este abono en efectivo de la caja.', 'REFUND_NEEDS_REFUND_TO_CASH')
  const medio = medioDe(cobro, p.how)
  const caja = (medio ? medio === 'CASH' : paymentCountsAsDrawerCash(cobro)) ? p.cashRegister : undefined

  // Primero sale la venta; la propina, sólo con lo que pase de ella. Leerlo antes de tomar el cobro no lo puede equivocar: si en medio
  // se devuelve algo, lo que queda ya no es lo que se veía.
  const devuelto = (await listRefundsForPayment(venueId, paymentId)).filter(r => r.status === 'COMPLETED')
  const quedaDeVenta = centavos(fila.amount) - devuelto.reduce((suma, r) => suma + centavos(new Prisma.Decimal(r.saleAmount).abs()), 0)
  const amount = centavos(p.amount)

  let encargo: WorkOrder
  await repitiendoSiCambiaLaCuenta(venueId, id, () =>
    conSuCaja(caja, p.moneyKey, () =>
      issueRefund({
        venueId,
        paymentId,
        amount,
        tipRefundCents: Math.max(0, amount - Math.max(0, quedaDeVenta)),
        reason: 'OTHER',
        staffId: personaDe(actor),
        refundMethod: medio,
        permisoConcedido: destino.permisoRequerido,
        idempotencyKey: p.moneyKey,
        // «Sólo saldo a favor» no se aplica: es dinero de un trabajo que todavía no se entrega.
        reglasBajoCandado: async (tx, { original, remainingBeforeCents }) => {
          ;({ encargo } = await tomarCuentaYEncargo(tx, venueId, id))
          if (remainingBeforeCents !== centavos(p.seenRefundable)) throw encargoCambiado()
          if (amount > remainingBeforeCents)
            throw new BadRequestError(`De este abono puedes regresar ${pesos(p.seenRefundable)} o menos.`, 'WORK_ORDER_AMOUNT', {
              suggested: p.seenRefundable.toNumber(),
            })
          if (caja) await exigirAbierta(tx, venueId, caja)
          await rechazarSiLaTerminalEstaDevolviendo(venueId, { orderId: original.orderId }, tx)
        },
        encargo: {
          alTerminar: async (tx, { refundPaymentId, reabrio }) => {
            const dueOn = reabrio && encargo.status === 'DELIVERED' ? await fiar(tx, encargo, fila.orderId!, p.dueOn) : undefined
            const datos = { amount: p.amount.toNumber(), reopened: reabrio, ...(dueOn && { dueOn }) }
            await anotarMovimientoEnTx(tx, refundPaymentId, actor.staffId, 'WORK_ORDER_REFUNDED', datos)
          },
        },
      }),
    ),
  )
}

async function exigirAbierta(tx: Prisma.TransactionClient, venueId: string, caja: string): Promise<void> {
  const abiertas = await cajasAbiertas(tx, venueId)
  if (abiertas.some(c => (c.cashRegisterId ?? 'PRINCIPAL') === caja)) return
  const mal = abiertas.length ? 'Esa caja no está abierta. Escoge otra.' : 'Abre la caja en el punto de venta para regresar efectivo.'
  throw new BadRequestError(mal, 'WORK_ORDER_REGISTER')
}

/** Lo ya entregado que vuelve a deberse es una cuenta por cobrar, con su día. */
async function fiar(tx: Prisma.TransactionClient, { id, venueId }: WorkOrder, orderId: string, dueOn: string | undefined): Promise<string> {
  if (!dueOn) throw new BadRequestError('Escoge qué día te lo paga.', 'WORK_ORDER_DUE_ON')
  const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  if (estaVencida(dueOn, new Date(), timezone)) throw new BadRequestError('Ese día ya pasó. Escoge hoy o uno después.', 'WORK_ORDER_DUE_ON')
  await tx.order.update({ where: { id: orderId, venueId }, data: { payLater: true } })
  await tx.workOrder.update({ where: { id, venueId }, data: { creditDueOn: fechaDelDia(dueOn) } })
  return dueOn
}
