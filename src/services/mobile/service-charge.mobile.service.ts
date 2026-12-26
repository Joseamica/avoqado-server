import { rechazarSiCuentaAnuladaEnTx, bloquearCuentaParaEditar } from '../shared/cuentaCancelada'
import {
  CUENTA_CON_ABONO_SIN_CARGOS,
  CUENTA_DEVUELTA_SIN_CARGOS,
  cabeceraConPago,
  rechazarSiTieneAbonoEnTx,
  tieneAbonoEnTx,
} from '../shared/cuentaConAbono'
/**
 * Cobros por servicio ("Cobros por servicio" en el panel del cheque).
 *
 * 🔴 MONEY — por qué esto NO es un descuento ni una propina:
 * - Un DESCUENTO resta del total.
 * - La PROPINA suma pero pasa al MESERO y no causa IVA.
 * - Un COBRO POR SERVICIO suma y es INGRESO GRAVABLE DEL NEGOCIO: entra al
 *   subtotal facturable, al corte y al CFDI.
 * Meterlo como "importe personalizado" cuadraría el total pero lo contaría como
 * venta de producto; meterlo como propina lo sacaría del IVA. De ahí el modelo
 * propio (ServiceCharge / OrderServiceCharge) y el campo Order.serviceChargeAmount.
 *
 * El cálculo vive en recalculateOrderTotals (misma maquinaria que descuentos y
 * cortesía): base = subtotal − descuentos, y los % se re-calculan solos cuando
 * la cuenta cambia.
 */

import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { esEntero } from '../../lib/llavesDeCuenta'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { esOrdenImportada, esPedidoDePlataforma, rechazarSiEsImportada } from '../shared/ordenImportada'
import { esCuentaDeTarjetasEnTx, rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import { aCentavos } from '../shared/repartoDescuento'
import { conservarDescuentoHistorico } from '../shared/repartoDescuentoTx'
import { baseDeCargos, importeDeCargo } from '../shared/serviceCharges'
import { horaDeApertura, SE_LEE_COMO_AUTOMATICO, seRetiraSolo } from '../shared/cargoPorRenglones'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { DomainRejected, executeHttpOperation, type HttpOperation, type OperationReply } from './http-operation.mobile.service'
import {
  AutorizacionNoSirveError,
  exigirPinDeOperacionEnTx,
  pinGastadoEnSuLlave,
  type AutorizacionAtada,
} from './permission-override.mobile.service'
import { reglasDeSusSeparacionesEnTx } from './separarCuenta/unirPartes'

/** Resuelve StaffVenue.id: appliedById NO acepta un Staff.id (P2003). */
async function resolveStaffVenueId(tx: Prisma.TransactionClient, venueId: string, staffId?: string): Promise<string | undefined> {
  if (!staffId) return undefined
  const sv = await tx.staffVenue.findUnique({
    where: { staffId_venueId: { staffId, venueId } },
    select: { id: true },
  })
  return sv?.id
}

/** Catálogo de cobros por servicio del venue (los activos). */
export async function listServiceCharges(venueId: string) {
  const rows = await prisma.serviceCharge.findMany({
    where: { venueId, active: true },
    orderBy: [{ autoApplyMinCovers: 'asc' }, { name: 'asc' }],
  })
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    type: r.type,
    value: Number(r.value),
    taxable: r.taxable,
    autoApplyMinCovers: r.autoApplyMinCovers,
  }))
}

/** Los cobros YA aplicados a una cuenta. */
export async function listOrderServiceCharges(venueId: string, orderId: string) {
  const order = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { id: true } })
  if (!order) throw new NotFoundError('Orden no encontrada')
  const rows = await prisma.orderServiceCharge.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })
  return rows.map(r => ({
    id: r.id,
    serviceChargeId: r.serviceChargeId,
    name: r.name,
    type: r.type,
    value: Number(r.value),
    amount: Number(r.amount),
    isAutomatic: SE_LEE_COMO_AUTOMATICO,
  }))
}

/** Guard compartido: solo se toca una cuenta abierta. */
async function requireOpenOrder(tx: Prisma.TransactionClient, venueId: string, orderId: string) {
  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { id: true, subtotal: true, discountAmount: true, paymentStatus: true, paidAmount: true, covers: true, originSystem: true },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')
  await rechazarCargoSiYaHayDinero(tx, venueId, order)
  return order
}

/** Con dinero cobrado no se tocan los cargos. Una sola regla para el POS, la TPV, la cola y la vista previa del MCP. */
export async function rechazarCargoSiYaHayDinero(
  db: Prisma.TransactionClient,
  venueId: string,
  order: { id: string; paymentStatus: string | null; paidAmount: Prisma.Decimal | null },
): Promise<void> {
  // Una venta cerrada no se reabre al devolver (`esVentaCerrada`): ahí no se pide devolver nada.
  if (order.paymentStatus === 'PAID') throw new BadRequestError('No se puede modificar una orden ya pagada')
  // Con cobros registrados, «primero devuelve el pago», aunque la cabecera todavía no los refleje (D3, Codex r1 #2: vales V7,
  // cuentas viejas en PENDING). Va antes que la cabecera para no decir «ya pagada» con saldo por cobrar (hz:518a5782:D11).
  await rechazarSiTieneAbonoEnTx(db, venueId, order, CUENTA_CON_ABONO_SIN_CARGOS, CUENTA_DEVUELTA_SIN_CARGOS)
  // La cuenta vieja con el pago sólo en el resumen. D3 (Codex r3 #4): la misma regla de la cabecera que la cortesía.
  if (cabeceraConPago(order)) throw new BadRequestError('No se puede modificar una orden ya pagada')
}

/** Monto de un cargo sobre la base (subtotal − descuentos) de la cuenta. */
/** La fórmula compartida (`importeDeCargo`): el mismo número que después escribe el recálculo (Codex r4 #2). */
function computeAmount(type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number, base: Prisma.Decimal | number): number {
  return importeDeCargo(type, value, base).toNumber()
}

/** El cobro que ya está en la cuenta, lo pusiera una persona o se pusiera solo, con los totales de la cuenta como está. */
async function cargoPuestoEnTx(tx: Prisma.TransactionClient, venueId: string, orderId: string, serviceChargeId: string) {
  const row = await tx.orderServiceCharge.findFirst({
    where: { orderId, serviceChargeId },
    select: { id: true, name: true, amount: true },
  })
  if (!row) return null
  const o = await tx.order.findFirstOrThrow({
    where: { id: orderId, venueId },
    select: { subtotal: true, discountAmount: true, serviceChargeAmount: true, total: true, version: true },
  })
  const totals = {
    subtotal: Number(o.subtotal),
    discountAmount: Number(o.discountAmount),
    serviceChargeAmount: Number(o.serviceChargeAmount),
    total: Number(o.total),
    version: o.version,
  }
  return { row, totals }
}

/** Permisos 4e-5 (hz:1c2e2347:D7): lo que vio el gerente al poner su PIN, tal como llegó en el cuerpo (sin validar). */
type CargoConPin = { autorizacion: AutorizacionAtada; hastaCentavos: number }

/** La fila `ORDER_SERVICE_CHARGE_APPLIED`: con PIN se escribe en la transacción que lo pone; sin él, después del commit, como siempre. */
const bitacoraDelCargo = (
  p: { venueId: string; orderId: string; serviceChargeId: string; staffId?: string },
  puesto: { charge: { name: string }; amount: number },
  autorizadoPor?: string,
) => ({
  action: 'ORDER_SERVICE_CHARGE_APPLIED',
  entity: 'Order',
  entityId: p.orderId,
  staffId: p.staffId,
  venueId: p.venueId,
  data: {
    serviceChargeId: p.serviceChargeId,
    name: puesto.charge.name,
    amount: puesto.amount,
    ...(autorizadoPor ? { autorizadoPor } : {}),
  },
})

/**
 * Aplica un cobro del catálogo a la cuenta abierta.
 *
 * Permisos 4e-5 (hz:1c2e2347:D7): con `conPin` (sólo el POS con red) el cobro sale si no pone más de `hastaCentavos`; se revisa también si
 * la persona ya tiene el permiso. No se compara la versión de la cuenta: decide el importe. El PIN se gasta y la bitácora se escribe aquí.
 */
export async function applyServiceChargeInTransaction(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  serviceChargeId: string,
  staffId?: string,
  conPin?: CargoConPin,
  /** La cola sin red: el MESERO ya se lo dijo al cliente; que el DUEÑO lo apagara después no lo deshace. */
  aunqueEsteApagado = false,
) {
  if (conPin) {
    if (!esEntero(conPin.hastaCentavos)) throw new AutorizacionNoSirveError('NO_SIRVE', conPin.autorizacion.llave)
    // Permisos 4e-5 (hz:1c2e2347:D7): sólo el candado, y la repetida (se perdió la respuesta) ANTES de preguntar si la cuenta ya se cobró:
    // si el cobro sigue puesto contesta la cuenta de hoy sin escribir nada; si otra persona lo quitó, lo dice y no lo vuelve a poner.
    if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
    if (await pinGastadoEnSuLlave(tx, venueId, conPin.autorizacion)) {
      const puesto = await cargoPuestoEnTx(tx, venueId, orderId, serviceChargeId)
      if (!puesto) throw new BadRequestError('Ese cobro ya se había puesto y otra persona lo quitó.')
      const { row, totals } = puesto
      return { charge: { name: row.name }, row, amount: Number(row.amount), totals, yaHecho: true as const }
    }
  }
  const order = await requireOpenOrder(tx, venueId, orderId)
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cargos por servicio')

  const charge = await tx.serviceCharge.findFirst({
    where: { id: serviceChargeId, venueId, ...(aunqueEsteApagado ? {} : { active: true }) },
  })
  if (!charge) throw new NotFoundError('Cobro por servicio no encontrado')

  const already = await tx.orderServiceCharge.findFirst({ where: { orderId, serviceChargeId } })
  if (already) throw new BadRequestError('Ese cobro ya está aplicado a la cuenta')

  const base = baseDeCargos(order.subtotal, order.discountAmount)
  const amount = computeAmount(charge.type, Number(charge.value), base)
  // Permisos 4e-5 (hz:1c2e2347:D7): creció la cuenta o el dueño lo subió, y ya es más de lo que vio el gerente.
  if (conPin && aCentavos(amount) > conPin.hastaCentavos) throw new AutorizacionNoSirveError('CUENTA_CAMBIO', conPin.autorizacion.llave)

  // Permisos 4e-5 (hz:1c2e2347:D7): un descuento viejo que sólo vive en la cabecera gana su fila; sin ella, el recálculo de abajo lo borraba
  // y el cobro salía sobre la cuenta sin descontar, por encima de lo que vio el gerente.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  const row = await tx.orderServiceCharge.create({
    data: {
      orderId,
      serviceChargeId: charge.id,
      name: charge.name,
      type: charge.type,
      value: charge.value,
      amount: new Prisma.Decimal(amount),
      taxable: charge.taxable,
      isAutomatic: false,
      appliedById: await resolveStaffVenueId(tx, venueId, staffId),
    },
  })

  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  const totals = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx)

  if (conPin) {
    // Permisos 4e-5 (hz:1c2e2347:D7): cualquier error de aquí en adelante revierte el cobro, el gasto del PIN y su bitácora.
    const { autorizacion } = conPin
    const autorizadoPor = autorizacion.requerido ? await exigirPinDeOperacionEnTx(tx, venueId, autorizacion) : undefined
    await tx.activityLog.create({
      data: bitacoraDelCargo({ venueId, orderId, serviceChargeId, staffId }, { charge, amount }, autorizadoPor),
    })
  }

  return { charge, row, amount, totals }
}

export async function applyServiceCharge(
  venueId: string,
  orderId: string,
  serviceChargeId: string,
  staffId?: string,
  conPin?: CargoConPin,
) {
  const puesto = await withDeadlockRetry(tx => applyServiceChargeInTransaction(tx, venueId, orderId, serviceChargeId, staffId, conPin), {
    etiqueta: 'applyServiceCharge',
    ...ORDER_LOCK_WAIT_BUDGET,
  }).catch(err => {
    if ((err as { code?: string }).code === 'P2002') throw new BadRequestError('Ese cobro ya está aplicado a la cuenta')
    throw err
  })
  // Permisos 4e-5 (hz:1c2e2347:D7): la repetida no cambió nada, y con PIN la bitácora ya se escribió en la transacción.
  if (!puesto.yaHecho) avisarQueCambioLaCuenta(venueId, orderId)
  if (!conPin)
    void (await import('../dashboard/activity-log.service')).logAction(
      bitacoraDelCargo({ venueId, orderId, serviceChargeId, staffId }, puesto),
    )

  return puesto.totals
}

/**
 * 🔴 hz:6d7988af:D4 · un registro por toque (founder, 6-dic: «Que dice la regla del mercado»; como Stripe y la API de Square). El POST
 * del cargo con `httpOperation` y el reenvío de la cola de ESE toque usan la MISMA llave (`http:v1:<id del intent>`, con el aparato de
 * la llave): el primero aparta el recibo, aplica y guarda su desenlace en la MISMA transacción; el otro espera ese recibo y recibe el
 * mismo desenlace. Lo que pasó después (la CAJERA quitó el cargo, la cuenta se reabrió) no se deshace ni se vuelve a decidir.
 *
 * `cola` (sólo el reenvío; el POST decide como siempre):
 * - con el candado de la cuenta, si ese cargo ya está puesto (app vieja sin llave: su POST entró y se perdió la respuesta; o se puso solo
 *   por el número de personas), lo que pedía el toque ya es cierto: «aplicado», sin escribir. Va después de «¿anulada?» y antes de «¿cobrada?» y de la mesa, como hasta hoy;
 * - `soloSusMesas`: la regla de propiedad de mesa aplica a quien encoló; la mesa se lee con el candado tomado (Codex r6 #2), y el
 *   rechazo queda en el recibo como cualquier otro.
 */
export async function aplicarCargoConRecibo(p: {
  venueId: string
  orderId: string
  serviceChargeId: string
  staffId: string
  operation: HttpOperation
  cola?: { soloSusMesas: boolean }
}): Promise<OperationReply> {
  const { venueId, orderId, serviceChargeId, staffId, cola } = p
  const manifest = { action: 'applyServiceCharge' as const, refs: { orderId, serviceChargeId }, payload: {} }
  // Codex r13 #1: el reenvío de la cola es el mismo toque aunque suba con la sesión de otra persona (cambio de usuario).
  const input = { venueId, actorId: staffId, operation: p.operation, manifest, ...(cola ? { deLaCola: true as const } : {}) }
  const reply = await executeHttpOperation(input, async tx => {
    if (cola) {
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
      await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
      const puesto = await cargoPuestoEnTx(tx, venueId, orderId, serviceChargeId)
      if (puesto)
        return {
          response: { status: 200, body: { success: true, data: puesto.totals } },
          affectedRefs: [{ kind: 'Order', id: orderId }],
        }
      if (cola.soloSusMesas) await rechazarSiLaMesaEsDeOtro(tx, venueId, orderId, staffId)
    }
    const r = await applyServiceChargeInTransaction(tx, venueId, orderId, serviceChargeId, staffId, undefined, !!cola)
    return {
      audit: { serviceChargeId, name: r.charge.name, amount: r.amount },
      response: { status: 200, body: { success: true, data: r.totals } },
      affectedRefs: [
        { kind: 'Order', id: orderId },
        { kind: 'OrderServiceCharge', id: r.row.id },
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && reply.audit) {
    avisarQueCambioLaCuenta(venueId, orderId) // D2: sólo si este toque puso el cargo (el ya puesto de la cola no escribe ni avisa)
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'ORDER_SERVICE_CHARGE_APPLIED',
      entity: 'Order',
      entityId: orderId,
      staffId,
      venueId,
      data: reply.audit as { serviceChargeId: string; name: string; amount: number },
    })
  }
  return reply
}

/** La misma regla que `checkTableOwnership`, leída con la transacción que ya tiene la cuenta apartada. */
export async function rechazarSiLaMesaEsDeOtro(tx: Prisma.TransactionClient, venueId: string, orderId: string, staffId: string) {
  const o = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { tableId: true, servedById: true, servedBy: { select: { firstName: true, lastName: true } } },
  })
  if (!o?.tableId || !o.servedById || o.servedById === staffId) return // mostrador, sin mesero o suya
  const nombre = o.servedBy ? `${o.servedBy.firstName} ${o.servedBy.lastName}`.trim() : 'otro mesero'
  throw new DomainRejected({ status: 403, code: 'TABLE_OWNED_BY_OTHER', message: `Solo ${nombre} puede modificar esta mesa` })
}

/** Quita el cobro usando la transacción del caller. */
export async function removeServiceChargeInTransaction(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  orderServiceChargeId: string,
) {
  const order = await requireOpenOrder(tx, venueId, orderId)
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cambios de cargo por servicio')

  const row = await tx.orderServiceCharge.findFirst({ where: { id: orderServiceChargeId, orderId } })
  if (!row) throw new NotFoundError('Cobro no aplicado a esta orden')

  await tx.orderServiceCharge.delete({ where: { id: row.id } })
  // Lo quitó una persona: ese cargo ya no se pone solo en esta cuenta, aunque lo hubiera puesto a mano (hz:bbceb700:D9).
  if (row.serviceChargeId) {
    await tx.order.update({ where: { id: orderId }, data: { cobrosPorServicioQuitados: { push: row.serviceChargeId } } })
  }

  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  // D3 «D» (Codex r2 #2): la terminal cobra el importe que se le mandó; quitar el cargo mientras cobra dejaría la cuenta debajo. Lo
  // decide la puerta común (sólo si de verdad baja el total).
  const totals = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx, 0, { venueId })

  return { row, totals }
}

/** Quita un cobro aplicado de la cuenta. */
export async function removeServiceCharge(venueId: string, orderId: string, orderServiceChargeId: string, staffId?: string) {
  const { row, totals } = await prisma.$transaction(
    tx => removeServiceChargeInTransaction(tx, venueId, orderId, orderServiceChargeId),
    ORDER_LOCK_WAIT_BUDGET,
  )
  avisarQueCambioLaCuenta(venueId, orderId)

  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'ORDER_SERVICE_CHARGE_REMOVED',
    entity: 'Order',
    entityId: orderId,
    staffId,
    venueId,
    data: { orderServiceChargeId, name: row.name },
  })

  return totals
}

/**
 * Auto-aplica los cobros cuya regla de comensales ya se cumple ("Servicio 13%
 * para grupos de 8+"). Idempotente: nunca duplica uno ya aplicado, y quita el
 * automático si los comensales BAJARON por debajo del mínimo (corregir el
 * conteo no debe dejar cobrando de más).
 * Una regla creada, cambiada o reactivada DESPUÉS de abrir la cuenta no la toca: ni pone ni quita (el cliente ya se sentó con otras
 * condiciones). Y la que una persona quitó de la cuenta no vuelve (`Order.cobrosPorServicioQuitados`).
 * Se llama al abrir la mesa y al cambiar el conteo de comensales.
 */
export async function syncAutomaticServiceCharges(venueId: string, orderId: string, tx?: Prisma.TransactionClient, alAbrir = false) {
  // A supplied tx already owns the Order lock (covers/merge). Standalone
  // controller calls are a separate atomic operation from prior addItems.
  if (tx) return syncAutomaticServiceChargesInTransaction(tx, venueId, orderId)
  const totals = await prisma.$transaction(async db => {
    if (!(await bloquearCuentaParaEditar(db, { venueId, orderId }))) return null
    return syncAutomaticServiceChargesInTransaction(db, venueId, orderId, undefined, true, alAbrir)
  }, ORDER_LOCK_WAIT_BUDGET)
  // D2 (Codex r4 #2): la ronda o la mesa ya avisaron ANTES de este guardado; si puso o quitó el cargo, se avisa otra vez.
  if (totals) avisarQueCambioLaCuenta(venueId, orderId)
  return totals
}

export type AutomaticServiceChargeCapture = { createdIds: string[]; deletedIds: string[]; recalculatedIds: string[] }

export async function syncAutomaticServiceChargesInTransaction(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  capture?: AutomaticServiceChargeCapture,
  /** «Fusionar» la pasa en false: revisa UNA vez el total final contra el de antes de juntar (Codex r7 #1). */
  conPuerta = true,
  /** La cuenta acaba de nacer en su mesa. */
  alAbrir = false,
) {
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  async function capturedAmounts() {
    const amounts = new Map<string, Prisma.Decimal>()
    let cursor: string | undefined
    for (;;) {
      const page = await tx.orderServiceCharge.findMany({
        where: { orderId },
        select: { id: true, amount: true },
        orderBy: { id: 'asc' },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      })
      for (const row of page) amounts.set(row.id, row.amount)
      if (page.length < 100) return amounts
      cursor = page[page.length - 1].id
    }
  }
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      createdAt: true,
      clientCreatedAt: true,
      subtotal: true,
      discountAmount: true,
      paymentStatus: true,
      paidAmount: true,
      covers: true,
      tableId: true,
      originSystem: true,
      cobrosPorServicioQuitados: true,
    },
  })
  if (!order) return null
  if (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIAL') return null
  // D3 (Codex r2 #2, r3 #2): tampoco con un cobro registrado que la cabecera aún no refleja (cripto, vales): quitar el cargo automático
  // al bajar «Comensales» la dejaría debajo de lo cobrado. Con la terminal cobrando decide la puerta del recálculo de abajo («D», Codex
  // r6 #6): poner un cargo pasa; quitarlo (baja el total) espera con 409 y no se guarda nada.
  if (await tieneAbonoEnTx(tx, venueId, order)) return null
  // R11 (Codex r5): lo automático no truena sobre una importada de SoftRestaurant, pero tampoco la rearma (su cabecera manda y sus
  // renglones traen el IVA dentro): como cuando la regla no aplica.
  // Rappi 2b (T10): tampoco rearma un pedido de plataforma (su total lo manda la plataforma).
  if (esOrdenImportada(order) || esPedidoDePlataforma(order)) return null
  if (await esCuentaDeTarjetasEnTx(tx, orderId)) return null

  const covers = order.covers ?? 0
  const rules = await tx.serviceCharge.findMany({
    where: { venueId, active: true, autoApplyMinCovers: { not: null }, updatedAt: { lte: horaDeApertura(order) } },
  })
  const applied = await tx.orderServiceCharge.findMany({ where: { orderId } })
  const base = baseDeCargos(order.subtotal, order.discountAmount)

  let changed = false
  let yaDecididas: Set<string> | undefined

  for (const rule of rules) {
    const min = rule.autoApplyMinCovers as number
    const existing = applied.find(a => a.serviceChargeId === rule.id)
    // hz:0dc01bdd:D11: «Sin comensales» deja la mesa sin número, y una regla «desde 1 persona» es la de toda mesa: entra al abrirla y no se
    // retira sola. A las demás cuentas sin número (una que se juntó o se pasó a una mesa) no se les pone nada.
    const enTodaMesa = min <= 1 && order.covers === null && order.tableId !== null
    const qualifies = covers >= min || (enTodaMesa && alAbrir)

    if (qualifies && !existing) {
      if (order.cobrosPorServicioQuitados.includes(rule.id)) continue
      // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
      // La cuenta se separó con este cargo y ya no lo trae: alguien lo quitó, y ni en esa cuenta ni en las que salgan de ella vuelve solo.
      yaDecididas ??= await reglasDeSusSeparacionesEnTx(tx, venueId, orderId)
      if (yaDecididas.has(rule.id)) continue
      const created = await tx.orderServiceCharge.createMany({
        skipDuplicates: true,
        data: {
          orderId,
          serviceChargeId: rule.id,
          name: rule.name,
          type: rule.type,
          value: rule.value,
          amount: new Prisma.Decimal(computeAmount(rule.type, Number(rule.value), base)),
          taxable: rule.taxable,
          isAutomatic: true,
        },
      })
      if (capture && created.count > 0) {
        const row = await tx.orderServiceCharge.findUniqueOrThrow({
          where: { orderId_serviceChargeId: { orderId, serviceChargeId: rule.id } },
          select: { id: true },
        })
        capture.createdIds.push(row.id)
      }
      // ON CONFLICT preserves manual rows and never aborts the caller's tx.
      changed = created.count > 0 || changed
    } else if (!qualifies && !enTodaMesa && existing && seRetiraSolo(existing)) {
      // Bajaron los comensales: el cargo automático deja de corresponder (el de una cuenta ya separada se queda, `seRetiraSolo`).
      await tx.orderServiceCharge.delete({ where: { id: existing.id } })
      if (capture) capture.deletedIds.push(existing.id)
      changed = true
    }
  }

  if (!changed) return null

  // Complete cursor pages under the caller's Order lock; no capture reads without a sink.
  const before = capture ? await capturedAmounts() : new Map<string, Prisma.Decimal>()
  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  const totals = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx, 0, conPuerta ? { venueId } : undefined)
  if (capture) {
    const after = await capturedAmounts()
    for (const [id, amount] of after) {
      const prior = before.get(id)
      if (prior && !prior.equals(amount)) capture.recalculatedIds.push(id)
    }
  }
  return totals
}
