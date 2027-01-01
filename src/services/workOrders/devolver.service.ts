/**
 * Regresar dinero de un abono, corregir uno que se anotó mal y «Todavía lo debe».
 *
 * Regresar devuelve por el mismo camino que «Reembolso» (`issueRefund`); aquí se decide cuánto, cómo, de qué caja sale y, si ya se entregó,
 * qué día lo paga. Si vuelve a deberse lo decide `saldoReabiertoAlReembolsar`, como en cualquier cuenta.
 *
 * Corregir no mueve dinero: una devolución por lo que se anotó de más, o un abono más por lo que faltó, en la caja y el turno donde entró.
 */
import { Prisma, type Order, type Payment, type WorkOrder } from '@prisma/client'
import { BadRequestError, ForbiddenError, NotFoundError } from '@/errors/AppError'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { issueRefund, listRefundsForPayment } from '@/services/dashboard/refund.dashboard.service'
import {
  decidirDestinoDelReembolso,
  errorDeNoAdmitido,
  esTenderDeSaldo,
  type DecisionDelReembolso,
} from '@/services/shared/destinoDelReembolso'
import { FULL_PAYMENT_TOLERANCE, isRefundPayment } from '@/services/shared/orderBalance'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { rechazarSiLaTerminalEstaDevolviendo } from '@/services/storeCredit/terminalRefundMarker'
import { devolverConEfectivo, type CobroParaDevolver } from '@/services/tpv/terminalRefundTarget'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'
import { cajasAbiertas, conSuCaja, llaveDeOtraCosa, unaSolaVez } from './abonar.service'
import {
  anotarPaso,
  conEncargo,
  encargoCambiado,
  encargoCerrado,
  personaDe,
  repitiendoSiCambiaLaCuenta,
  tomarCuentaYEncargo,
  versionesDe,
  type Actor,
} from './candado'
import { pesos, sinEsperarEnLaTerminal } from './contenido'
import { abrirAdicionalEnTx, cuentaSinCerrar } from './cuenta'
import { anotarMovimientoEnTx, cuantoEntro, deLaCorreccion, nadieLaDebe, origenDelCobro, seAnotoAMano } from './dinero'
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
    if (pago && !esEsta) throw llaveDeOtraCosa()
    return !!pago
  }
  await unaSolaVez(yaQuedo, () => registrarRegreso(venueId, id, paymentId, p, actor))
  return fichaDe(venueId, id, actor)
}

const centavos = (importe: Prisma.Decimal) => importe.times(100).round().toNumber()
const abonoNoEncontrado = () => new NotFoundError('No encontramos ese abono en este encargo.')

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
  if (!fila) throw abonoNoEncontrado()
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
          const tomados = await tomarCuentaYEncargo(tx, venueId, id)
          encargo = tomados.encargo
          sinEsperarEnLaTerminal(tomados.abierta, 'regresar dinero')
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

/** Lo entregado que se debe es una cuenta por cobrar, con el día en que lo paga. */
export async function fiar(
  tx: Prisma.TransactionClient,
  { id, venueId }: WorkOrder,
  orderId: string,
  dueOn: string | undefined,
): Promise<string> {
  if (!dueOn) throw new BadRequestError('Escoge qué día te lo paga.', 'WORK_ORDER_DUE_ON')
  const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  if (estaVencida(dueOn, new Date(), timezone)) throw new BadRequestError('Ese día ya pasó. Escoge hoy o uno después.', 'WORK_ORDER_DUE_ON')
  await tx.order.update({ where: { id: orderId, venueId }, data: { payLater: true } })
  await tx.workOrder.update({ where: { id, venueId }, data: { creditDueOn: fechaDelDia(dueOn) } })
  return dueOn
}

export interface CorreccionInput {
  moneyKey: string
  /** «Cuánto entró» como lo enseñó la ventana. */
  seenAmount: Prisma.Decimal
  actualAmount: Prisma.Decimal
  /** `AAAA-MM-DD`: qué día paga lo que vuelve a deber, si el encargo ya se entregó. */
  dueOn?: string
}

/** «Lo anoté mal»: cuánto entró de verdad. Sirve el id del abono o el de cualquiera de sus correcciones. */
export async function corregirAbono(venueId: string, id: string, paymentId: string, p: CorreccionInput, actor: Actor): Promise<FichaVista> {
  const yaQuedo = async () => {
    const fila = await prisma.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: p.moneyKey } },
      select: { id: true, processorData: true, order: { select: { workOrderId: true } } },
    })
    if (!fila) return false
    const { before, after } = deLaCorreccion(fila)
    const esEsta =
      fila.order?.workOrderId === id &&
      before === p.seenAmount.toNumber() &&
      after === p.actualAmount.toNumber() &&
      (await cuantoEntro(prisma, fila.id)).pagos.some(otro => otro.id === paymentId)
    if (!esEsta) throw llaveDeOtraCosa()
    return true
  }
  await unaSolaVez(yaQuedo, () => registrarCorreccion(venueId, id, paymentId, p, actor))
  return fichaDe(venueId, id, actor)
}

async function registrarCorreccion(venueId: string, id: string, paymentId: string, p: CorreccionInput, actor: Actor): Promise<void> {
  const { moneyKey, seenAmount, actualAmount, dueOn } = p
  const suyo = await prisma.payment.findFirst({
    where: { id: paymentId, venueId, order: { workOrderId: id }, status: 'COMPLETED' },
    select: { order: { select: { workOrder: { select: { status: true } } } } },
  })
  if (!suyo) throw abonoNoEncontrado()
  const { entro, regresado, pagos } = await cuantoEntro(prisma, paymentId)
  const [abono] = pagos
  if (isRefundPayment(abono)) throw abonoNoEncontrado()
  if (suyo.order?.workOrder?.status === 'CANCELLED') throw encargoCerrado()
  if (!seAnotoAMano(abono))
    throw new BadRequestError('Este abono se cobró en la terminal o en el punto de venta: no se corrige, se le regresa el dinero.')
  if (!entro.equals(seenAmount)) throw encargoCambiado()
  const mal = (texto: string, suggested?: Prisma.Decimal) =>
    new BadRequestError(texto, 'WORK_ORDER_AMOUNT', suggested && { suggested: suggested.toNumber() })
  if (actualAmount.equals(entro)) throw mal(`Ya dice ${pesos(entro)}. Escribe cuánto entró de verdad.`)
  if (actualAmount.lessThan(regresado))
    throw mal(`De este abono ya le regresaste ${pesos(regresado)}. Escribe ${pesos(regresado)} o más.`, regresado)

  const correccion = { ...(await origenDelCobro(prisma, abono)), before: entro.toNumber(), after: actualAmount.toNumber() }
  const caja = await cajaDeOrigen(venueId, abono, correccion.sesionId)

  if (actualAmount.greaterThan(entro)) {
    const abierta = await cuentaSinCerrar(prisma, venueId, id)
    if (!abierta) throw mal(`Este encargo ya no debe nada: no pudieron entrar más de ${pesos(entro)}.`, entro)
    const amount = actualAmount.minus(entro).toFixed(2)
    const { method, source, externalSource } = abono
    const cobro = { orderId: abierta.id, amount, tipAmount: '0', method, source, externalSource: externalSource ?? undefined }
    await conSuCaja(caja, moneyKey, () =>
      createManualPayment(venueId, actor.staffId, { ...cobro, idempotencyKey: moneyKey } as Parameters<typeof createManualPayment>[2], 0, {
        corrige: { ...correccion, paymentId: abono.id },
      }),
    )
    return
  }

  // Sale entera de uno solo de sus cobros: primero de las correcciones, al final del abono.
  const deMas = entro.minus(actualAmount)
  const queda = (de: string) =>
    Prisma.Decimal.sum(0, ...pagos.filter(o => o.id === de || deLaCorreccion(o).originalPaymentId === de).map(o => o.amount))
  const cobros = pagos.filter(o => !isRefundPayment(o)).reverse()
  const cobro = cobros.find(o => queda(o.id).greaterThanOrEqualTo(deMas))
  if (!cobro) {
    const primero = entro.minus(Prisma.Decimal.max(...cobros.map(o => queda(o.id))))
    throw mal(`Corrige primero a ${pesos(primero)}.`, primero)
  }

  let encargo: WorkOrder
  let abierta: Order | null
  await repitiendoSiCambiaLaCuenta(venueId, id, () =>
    conSuCaja(caja, moneyKey, () =>
      issueRefund({
        venueId,
        paymentId: cobro.id,
        amount: centavos(deMas),
        tipRefundCents: 0,
        reason: 'ACCIDENTAL_CHARGE',
        note: 'Corrección de un abono',
        staffId: personaDe(actor),
        idempotencyKey: moneyKey,
        reglasBajoCandado: async tx => {
          ;({ encargo, abierta } = await tomarCuentaYEncargo(tx, venueId, id))
          if (encargo.status === 'CANCELLED') throw encargoCerrado()
          sinEsperarEnLaTerminal(abierta, 'corregir un abono')
          const ahora = await cuantoEntro(tx, abono.id)
          if (!ahora.entro.equals(entro) || !ahora.regresado.equals(regresado)) throw encargoCambiado()
          await rechazarSiLaTerminalEstaDevolviendo(venueId, { orderId: cobro.orderId }, tx)
        },
        encargo: {
          correccion,
          alTerminar: async (tx, { refundPaymentId, reabrio }) => {
            if (!reabrio && deMas.lessThanOrEqualTo(FULL_PAYMENT_TOLERANCE))
              throw mal(`Una diferencia de ${pesos(deMas)} no se puede corregir en una cuenta ya pagada.`)
            const debe = reabrio
              ? cobro.orderId!
              : await debidaEnOtra(tx, encargo, abierta, refundPaymentId, 'corrección de un abono', actor)
            const dia = encargo.status === 'DELIVERED' ? { dueOn: await fiar(tx, encargo, debe, dueOn) } : {}
            const datos = { before: correccion.before, after: correccion.after, ...dia }
            await anotarMovimientoEnTx(tx, refundPaymentId, actor.staffId, 'WORK_ORDER_PAYMENT_CORRECTED', datos)
          },
        },
      }),
    ),
  )
}

/** Para `conSuCaja`: la caja donde entró el efectivo, aunque su apertura ya esté firmada, o ninguna. */
async function cajaDeOrigen(venueId: string, abono: Payment, sesionId: string | null): Promise<string | undefined> {
  if (!paymentCountsAsDrawerCash(abono)) return undefined
  if (!sesionId) return 'NINGUNA'
  const sesion = await prisma.cashDrawerSession.findFirst({ where: { id: sesionId, venueId }, select: { cashRegisterId: true } })
  return sesion?.cashRegisterId ?? 'PRINCIPAL'
}

/** Su cuenta ya está pagada y no se reescribe: la venta de esa devolución se debe en el Adicional, y queda dicho en cuál. */
async function debidaEnOtra(
  tx: TxConReintento,
  encargo: WorkOrder,
  abierta: Order | null,
  refundId: string,
  motivo: string,
  actor: Actor,
): Promise<string> {
  const { amount, processorData } = await tx.payment.findUniqueOrThrow({ where: { id: refundId } })
  const { id } = await abrirAdicionalEnTx(tx, encargo, abierta, { monto: amount.abs(), motivo, creadaPor: personaDe(actor) })
  await tx.payment.update({ where: { id: refundId }, data: { processorData: { ...(processorData as Prisma.JsonObject), debidaEn: id } } })
  return id
}

/** «Todavía lo debe»: lo que se le regresó de una cuenta ya pagada vuelve a cobrarse, en el Adicional. */
export async function todaviaLoDebe(
  venueId: string,
  id: string,
  refundId: string,
  { expectedVersion, dueOn }: { expectedVersion: number; dueOn?: string },
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { conCuenta: true, expectedVersion, cerrado: 'dejar' }, async (tx, encargo, abierta) => {
    const devolucion = await tx.payment.findFirst({
      where: { id: refundId, venueId, order: { workOrderId: id }, status: 'COMPLETED', type: 'REFUND' },
    })
    if (!devolucion) throw new NotFoundError('No encontramos esa devolución en este encargo.')
    if (encargo.status === 'CANCELLED') throw encargoCerrado()
    sinEsperarEnLaTerminal(abierta, 'anotar que todavía lo debe')
    const { correccion, debidaEn } = deLaCorreccion(devolucion)
    if (debidaEn && !correccion) throw encargoCambiado()
    if (!nadieLaDebe(devolucion)) throw new BadRequestError('Eso ya está en lo que falta por cobrar.')

    const debe = await debidaEnOtra(tx, encargo, abierta, refundId, 'dinero regresado', actor)
    await tx.workOrder.update({ where: { id, venueId }, data: { version: { increment: 1 } } })
    const dia = encargo.status === 'DELIVERED' ? { dueOn: await fiar(tx, encargo, debe, dueOn) } : {}
    const datos = { amount: devolucion.amount.abs().toNumber(), ...dia }
    await anotarPaso(tx, encargo, 'WORK_ORDER_STILL_OWED', (await versionesDe(tx, encargo)).aprobada?.number, actor, datos)
  })
  return fichaDe(venueId, id, actor)
}
