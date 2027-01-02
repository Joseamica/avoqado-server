/** Entregar un encargo, también debiendo; deshacerlo; y perdonar lo que falta. */
import type { Prisma, WorkOrder } from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { membresiaDeQuienLlama } from '@/services/tpv/discount.tpv.service'
import { anotarPaso, conEncargo, encargoCambiado, encargoCerrado, personaDe, versionesDe, type Actor } from './candado'
import { cerrarSinCobroEnTx, pesos, reescribirCuentaEnTx, sinEsperarEnLaTerminal, trasCerrarSinCobro } from './contenido'
import { abrirCuentaEnTx, renglonesDe, saldoDelEncargo } from './cuenta'
import { fiar } from './devolver.service'
import { hayCambioPendiente } from './reglas'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

const exigirAprobado = ({ status }: WorkOrder, para: string) => {
  if (status === 'QUOTED') throw new ConflictError(`Este encargo todavía no está aprobado: no se puede ${para}.`)
}

export interface EntregaInput {
  expectedVersion: number
  /** Lo que decía la ventana que falta: nadie fía otra cantidad. */
  expectedRemaining: Prisma.Decimal
  /** `AAAA-MM-DD`: qué día paga lo que queda a deber. Si ya no debe nada, no cuenta. */
  dueOn?: string
}

export async function entregar(
  venueId: string,
  id: string,
  { expectedVersion, expectedRemaining, dueOn }: EntregaInput,
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { conCuenta: true, expectedVersion }, async (tx, encargo, cuenta) => {
    exigirAprobado(encargo, 'entregar')
    const versiones = await versionesDe(tx, encargo)
    if (hayCambioPendiente(versiones)) throw new ConflictError('Falta que apruebe el cambio.', 'WORK_ORDER_CHANGE_PENDING')
    sinEsperarEnLaTerminal(cuenta, 'entregar')

    const { falta } = await saldoDelEncargo(tx, encargo)
    let debe = {}
    if (falta.greaterThan(0)) {
      if (!falta.equals(expectedRemaining)) throw encargoCambiado()
      if (!actor.fiar)
        throw new ForbiddenError(
          `No tienes permiso para entregar debiendo. Cobra los ${pesos(falta)} que faltan o pídeselo a quien sí puede.`,
        )
      const { id: orderId } = await abrirCuentaEnTx(tx, encargo, cuenta, personaDe(actor))
      debe = { amount: falta.toNumber(), dueOn: await fiar(tx, encargo, orderId, dueOn) }
    }
    await tx.workOrder.update({
      where: { id, venueId },
      data: { status: 'DELIVERED', deliveredAt: new Date(), deliveredByStaffId: personaDe(actor), version: { increment: 1 } },
    })
    await anotarPaso(tx, encargo, 'WORK_ORDER_DELIVERED', versiones.aprobada?.number, actor, debe)
  })
  return fichaDe(venueId, id, actor)
}

/** Vuelve a la etapa donde estaba, y lo que debía deja de ser una cuenta por cobrar. Con el dinero no pasa nada. */
export async function deshacerEntrega(
  venueId: string,
  id: string,
  { expectedVersion }: { expectedVersion: number },
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { conCuenta: true, expectedVersion, cerrado: 'dejar' }, async (tx, encargo, cuenta) => {
    if (encargo.status === 'CANCELLED') throw encargoCerrado()
    if (encargo.status !== 'DELIVERED') throw new ConflictError('Este encargo no está entregado.')
    if (cuenta) await tx.order.update({ where: { id: cuenta.id, venueId }, data: { payLater: false } })
    await tx.workOrder.update({
      where: { id, venueId },
      data: { status: 'ACCEPTED', deliveredAt: null, deliveredByStaffId: null, creditDueOn: null, version: { increment: 1 } },
    })
    await anotarPaso(tx, encargo, 'WORK_ORDER_DELIVERY_UNDONE', (await versionesDe(tx, encargo)).aprobada?.number, actor)
  })
  return fichaDe(venueId, id, actor)
}

/** El motivo del descuento es siempre el mismo, para que «Descuentos aplicados» los junte; lo que escribió la persona va al historial. */
const SALDO_PERDONADO = 'Saldo perdonado'

export interface PerdonInput {
  expectedVersion: number
  /** Todo lo que falta, como lo enseñó la ventana. */
  amount: Prisma.Decimal
  reason: string
}

/** Lo que falta ya no se cobra, y lo recibido se vuelve venta de hoy. Entregado o no. */
export async function perdonar(
  venueId: string,
  id: string,
  { expectedVersion, amount, reason }: PerdonInput,
  actor: Actor,
): Promise<FichaVista> {
  const persona = personaDe(actor)
  const appliedById = await membresiaDeQuienLlama(venueId, persona ?? undefined)
  const cierre = await conEncargo(venueId, id, { conCuenta: true, expectedVersion, cerrado: 'dejar' }, async (tx, encargo, abierta) => {
    if (encargo.status === 'CANCELLED') throw encargoCerrado()
    exigirAprobado(encargo, 'perdonar')
    sinEsperarEnLaTerminal(abierta, 'perdonar')
    const { falta } = await saldoDelEncargo(tx, encargo)
    if (!falta.greaterThan(0)) throw new BadRequestError('Este encargo ya no debe nada: no hay nada que perdonar.')
    if (!falta.equals(amount)) throw encargoCambiado()

    const cuenta = await abrirCuentaEnTx(tx, encargo, abierta, persona)
    const descuento = { nombre: SALDO_PERDONADO, monto: falta, reason: SALDO_PERDONADO, appliedById }
    const { cuenta: perdonada } = await reescribirCuentaEnTx(tx, cuenta, { renglones: await renglonesDe(tx, cuenta), descuento })
    const cerrada = await cerrarSinCobroEnTx(tx, perdonada, { staffId: persona, conEfectos: true })
    await tx.workOrder.update({ where: { id, venueId }, data: { version: { increment: 1 } } })
    const datos = { amount: falta.toNumber(), reason }
    await anotarPaso(tx, encargo, 'WORK_ORDER_FORGIVEN', (await versionesDe(tx, encargo)).aprobada?.number, actor, datos)
    return cerrada
  })
  await trasCerrarSinCobro(venueId, cierre)
  return fichaDe(venueId, id, actor)
}
