/**
 * Cambiar lo acordado cuando ya hay cuenta: el precio, la tasa y lo recibido antes de usar Avoqado.
 *
 * Lo que se cobra cambia por la DIFERENCIA con lo acordado antes: lo ya pagado, lo regresado y lo perdonado se quedan como están, y una
 * cuenta cerrada no se toca.
 */
import { Prisma, type Order, type WorkOrder, type WorkOrderQuote } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { FULL_PAYMENT_TOLERANCE } from '@/services/shared/orderBalance'
import type { TxConReintento } from '@/utils/serializableRetry'
import { anotarPaso, conEncargo, personaDe, versionesDe, type Actor } from './candado'
import {
  cerrarSinCobroEnTx,
  dejarEnCeroEnTx,
  pesos,
  reescribirCuentaEnTx,
  sinEsperarEnLaTerminal,
  sinUnCentavoPorCobrar,
  type CierreSinCobro,
} from './contenido'
import {
  abrirAdicionalEnTx,
  esAdicional,
  loAprobado,
  renglonesDe,
  renglonesDeLoAprobado,
  saldoDelEncargo,
  type RenglonDeCuenta,
} from './cuenta'
import type { FichaVista, TasaDeEncargo } from './tipos'
import { fichaDe } from './vista'

/**
 * Por qué el total acordado no puede pasar de `antes` a `ahora`, o `null`. Sin aprobar todavía, `antes` no existe; sin una cuenta abierta,
 * `valeLaAbierta` tampoco. `recibido` es todo lo que entró, también lo de antes y sin lo perdonado. El texto es para el negocio: al cliente
 * no se le habla de devolver ni de centavos.
 */
export function porQueNoSePuedeCambiar(p: {
  antes: Prisma.Decimal | null
  ahora: Prisma.Decimal
  recibidoEnLaAbierta: Prisma.Decimal
  valeLaAbierta: Prisma.Decimal | null
  recibidoAntes: Prisma.Decimal
  recibido: Prisma.Decimal
  huboCuenta: boolean
  huboCobro: boolean
}): { code: 'REFUND_FIRST' | 'ONE_CENT' | 'ALREADY_PAID'; message: string } | null {
  const { antes, ahora, recibidoEnLaAbierta, valeLaAbierta, recibidoAntes, recibido, huboCuenta, huboCobro } = p
  const cambio = ahora.minus(antes ?? 0)
  if (antes && cambio.isZero()) return null
  if (antes && cambio.abs().equals(FULL_PAYMENT_TOLERANCE))
    return { code: 'ONE_CENT', message: `El precio no puede cambiar por sólo $0.01. Déjalo en ${pesos(antes)}.` }

  // Una cuenta cerrada no se vuelve a escribir: sólo se mueve la que siga abierta, o lo que suba va en otra.
  const seCobra = valeLaAbierta ? valeLaAbierta.plus(cambio) : huboCuenta ? cambio : ahora.minus(recibidoAntes)
  if (seCobra.isNegative()) {
    if (ahora.greaterThanOrEqualTo(recibidoAntes))
      return {
        code: 'ALREADY_PAID',
        // Regresar dinero no baja el precio: si pareciera que sí, lo regresarían otra vez.
        message: 'Este encargo ya está pagado: su precio ya no baja. Si le vas a regresar dinero, hazlo en «Dinero» y quita este cambio.',
      }
    // Con un abono, aunque ya se haya regresado, lo recibido antes no se corrige.
    const message = huboCobro
      ? `El precio no puede ser menor que los ${pesos(recibidoAntes)} que recibiste antes de usar Avoqado.`
      : 'Corrige primero lo recibido antes de usar Avoqado.'
    return { code: 'REFUND_FIRST', message }
  }
  const falta = seCobra.minus(recibidoEnLaAbierta)
  if (falta.isNegative())
    return { code: 'REFUND_FIRST', message: `Ya recibiste ${pesos(recibido)}. Devuelve ${pesos(falta.abs())} antes de bajar el precio.` }
  if (falta.equals(FULL_PAYMENT_TOLERANCE))
    return { code: 'ONE_CENT', message: `Con eso faltaría $0.01. Deja el precio en ${pesos(ahora.minus(falta))}.` }
  return null
}

/**
 * Por qué esta versión no puede ser lo acordado, o `null`. Al guardarla y al mandarla sólo adelanta el aviso: la que decide es la de aprobar,
 * con la cuenta tomada.
 */
export function porQueNoCabe(
  encargo: WorkOrder,
  { acordado, recibido, huboCobro, cuentas }: Awaited<ReturnType<typeof saldoDelEncargo>>,
  { total, ivaTratamiento }: Pick<WorkOrderQuote, 'total' | 'ivaTratamiento'>,
): BadRequestError | ConflictError | null {
  const nada = new Prisma.Decimal(0)
  // Cada cobro ya lleva su IVA, aunque después se haya regresado.
  if (huboCobro && ivaTratamiento !== encargo.ivaTratamiento)
    return new BadRequestError('Ya hay un abono: el IVA no se cambia.', 'WORK_ORDER_HAS_PAYMENTS')
  const abierta = cuentas.find(c => !c.cerrada)
  const recibidoAntes = encargo.receivedBefore ?? nada
  const no = porQueNoSePuedeCambiar({
    antes: encargo.acceptedQuoteId ? acordado : null,
    ahora: total,
    recibidoEnLaAbierta: abierta?.total.minus(abierta.falta) ?? nada,
    valeLaAbierta: abierta?.total ?? null,
    recibidoAntes,
    recibido: recibido.plus(recibidoAntes),
    huboCuenta: cuentas.length > 0,
    huboCobro,
  })
  if (!no) return null
  return no.code === 'ONE_CENT'
    ? new BadRequestError(no.message, 'WORK_ORDER_AMOUNT')
    : new ConflictError(no.message, 'WORK_ORDER_PRICE_BELOW_PAID')
}

/** Les quita `cuanto`, del último hacia atrás. Los de un Adicional son todos de una pieza. */
function restar(renglones: RenglonDeCuenta[], cuanto: Prisma.Decimal): RenglonDeCuenta[] {
  let porQuitar = cuanto
  return renglones
    .reverse()
    .flatMap(r => {
      const quita = Prisma.Decimal.min(porQuitar, r.total)
      porQuitar = porQuitar.minus(quita)
      const total = r.total.minus(quita)
      return total.isZero() ? [] : [{ ...r, unitPrice: total, total }]
    })
    .reverse()
}

/**
 * La cuenta dice lo que el encargo ya dice. Recibe el encargo DESPUÉS de cambiarlo y, en `cambio`, cuánto más (o menos) se cobra. Quien
 * llama ya revisó que quepa. Si con eso queda pagada contesta su cierre, y después del commit toca `trasCerrarSinCobro`.
 *
 * Sin ninguna cuenta no hace nada: la principal la abre el primer abono, con lo de ahora.
 */
export async function ajustarCuentaEnTx(
  tx: TxConReintento,
  encargo: WorkOrder,
  abierta: Order | null,
  { cambio, motivo, persona }: { cambio: Prisma.Decimal; motivo: string; persona: string | null },
): Promise<CierreSinCobro | null> {
  const { id: workOrderId, venueId } = encargo
  const esLaPrincipal = abierta && !esAdicional(encargo, abierta)
  if (!esLaPrincipal && cambio.greaterThan(0)) {
    if (abierta || (await tx.order.count({ where: { venueId, workOrderId } })))
      await abrirAdicionalEnTx(tx, encargo, abierta, { monto: cambio, motivo: motivo.toLowerCase(), creadaPor: persona })
    return null
  }
  if (!abierta) return null

  const ivaTratamiento = encargo.ivaTratamiento as TasaDeEncargo
  const renglones = esLaPrincipal
    ? renglonesDeLoAprobado(encargo, await loAprobado(tx, encargo))
    : restar(await renglonesDe(tx, abierta), cambio.abs()).map(r => ({ ...r, ivaTratamiento }))
  if (renglones.every(r => r.total.isZero())) {
    await dejarEnCeroEnTx(tx, encargo, abierta, motivo)
    return null
  }
  const { cuenta, falta } = await reescribirCuentaEnTx(tx, abierta, { renglones })
  return falta.isZero() ? cerrarSinCobroEnTx(tx, cuenta, { staffId: persona, conEfectos: true }) : null
}

/** Lo recibido antes no pasa del total, ni deja un centavo por cobrar. */
export function exigirQueQuepaLoDeAntes(recibidoAntes: Prisma.Decimal, total: Prisma.Decimal): void {
  const cabe = { suggested: total.toNumber() }
  if (recibidoAntes.greaterThan(total))
    throw new BadRequestError(`Es más que el total del encargo. Anota ${pesos(total)} o menos.`, 'WORK_ORDER_AMOUNT', cabe)
  sinUnCentavoPorCobrar(total.minus(recibidoAntes), `Anota ${pesos(total)}.`, cabe)
}

/** Para un trabajo que ya venía a medias. No es un cobro ni una venta: baja lo que falta, y sólo se corrige mientras no haya un abono. */
export async function cambiarLoRecibidoAntes(
  venueId: string,
  id: string,
  { expectedVersion, amount }: { expectedVersion: number; amount: Prisma.Decimal },
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { conCuenta: true, expectedVersion }, async (tx, encargo, abierta) => {
    sinEsperarEnLaTerminal(abierta, 'cambiar lo recibido antes')
    const { falta, huboCobro } = await saldoDelEncargo(tx, encargo)
    if (huboCobro) throw new ConflictError('Ya hay un abono: lo recibido antes ya no se cambia.', 'WORK_ORDER_HAS_PAYMENTS')
    const { aprobada, borrador, mandada } = await versionesDe(tx, encargo)
    const { total, number } = (aprobada ?? borrador ?? mandada)!
    exigirQueQuepaLoDeAntes(amount, total)
    const antes = encargo.receivedBefore ?? new Prisma.Decimal(0)
    const cambio = antes.minus(amount)
    // Lo que faltaba se le perdonó.
    if (aprobada && falta.plus(cambio).isNegative())
      throw new ConflictError('Este encargo ya no debe nada: lo recibido antes ya no se cambia.', 'WORK_ORDER_HAS_PAYMENTS')

    const data = { receivedBefore: amount.isZero() ? null : amount, version: { increment: 1 } }
    const cambiado = await tx.workOrder.update({ where: { id, venueId }, data })
    // Sin un solo cobro, ninguna cuenta puede quedar pagada: a lo más, en $0.
    await ajustarCuentaEnTx(tx, cambiado, abierta, { cambio, motivo: 'Ajuste de lo recibido antes', persona: personaDe(actor) })
    const datos = { before: antes.toNumber(), after: amount.toNumber() }
    await anotarPaso(tx, encargo, 'WORK_ORDER_RECEIVED_BEFORE_SET', number, actor, datos)
  })
  return fichaDe(venueId, id, actor)
}
