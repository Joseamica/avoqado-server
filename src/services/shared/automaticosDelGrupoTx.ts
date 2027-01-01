/**
 * 🔴 DINERO (hz:2eb4740a:D14): en una mesa, lo YA enviado sigue a su cliente. Al elegirlo, cambiarlo o quitarlo, a cada producto se le decide
 * otra vez el descuento que la caja le puso sola, con la hora a la que se agregó y la misma tabla que corre en las cajas (`alCambiarDeCliente`).
 * Lo que no se puede mover (con un pago, o con la terminal cobrando) se queda igual y se dice: nunca impide cambiar al cliente.
 */
import { Prisma } from '@prisma/client'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { zonaDelNegocio } from '@/services/exports/horaDelNegocio'
import { COLUMNAS_DEL_ESPEJO, noRebajarDosVecesEnTx, renglonDelEspejo } from '@/services/mobile/separarCuenta/espejoDeUnRenglon'
import { TOPE_DE_FILAS_AL_SEPARAR } from '@/services/mobile/separarCuenta/separacionCuadra'
import type { TxConReintento } from '@/utils/serializableRetry'
import { abonoDeLaCuentaEnTx, cobroDeTerminalEnCurso, totalSinPropinaDeLaCabecera } from './cuentaConAbono'
import { bloquearCuentaParaEditar } from './cuentaCancelada'
import { filaDelAutomatico, grupoDelCliente } from './decidirAutomatico'
import { loQueRebaja, rebajaDe, rebajaDelAutomaticoCents } from './descuentoSoloEnLaCaja'
import { alCambiarDeCliente, reglasDeCaja, type ReglaConAlcance } from './reglasDeCaja'
import {
  aCentavos,
  leerReparto,
  repartosDeLaOrden,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
} from './repartoDescuento'
import { catalogoDe, conservarDescuentoHistorico, revertirDescuentoDelRenglon } from './repartoDescuentoTx'
import { devolverUsoDeLaFilaQueSeQuitaEnTx, sumarUsosDeVentaEnTx, tomarFilas } from './usoDelDescuento'

const RENGLON = {
  id: true,
  productId: true,
  productName: true,
  product: { select: { categoryId: true } },
  quantity: true,
  weightQuantity: true,
  unitPrice: true,
  total: true,
  discountAmount: true,
  isCortesia: true,
  orderPromotionId: true,
  areaTicketLineId: true,
  releasedAreaTicketLineId: true,
  giftCardId: true,
  creditPackId: true,
  automaticosQuitados: true,
  agregadoEn: true,
  sentAt: true,
  createdAt: true,
} as const satisfies Prisma.OrderItemSelect

const FILA = {
  ...COLUMNAS_DEL_ESPEJO,
  id: true,
  createdAt: true,
  orderId: true,
  discountId: true,
  name: true,
  value: true,
  taxReduction: true,
  isAutomatic: true,
  usoContado: true,
  appliedToItemIds: true,
  // El grupo de HOY: uno que el dueño ya borró cuenta como general y se queda.
  discount: { select: { customerGroupId: true } },
} as const satisfies Prisma.OrderDiscountSelect

type Renglon = Prisma.OrderItemGetPayload<{ select: typeof RENGLON }>
type Fila = Prisma.OrderDiscountGetPayload<{ select: typeof FILA }>
type Cambio = { renglon: Renglon; sale: Fila | null; entra: { regla: ReglaConAlcance; pesos: number } | null }

/** Sin otro que tome su lugar sólo se va el de un grupo: el de todos se queda, o elegir al cliente subiría el precio. */
const seMueve = ({ sale, entra }: Cambio) => entra !== null || !!sale?.discount?.customerGroupId

const horaDe = (r: Renglon) => r.agregadoEn ?? r.sentAt ?? r.createdAt

/** Los productos que esa fila rebaja. Un % de categoría que se recalcula no cuenta: convive con el automático, como en una ronda. */
const susRenglones = (f: Fila): string[] => {
  if (!f.aplicacionId && seRecalculaDentroDeSuAmbito(f)) return []
  const reparto = leerReparto(f.reparto)
  if (!reparto) return f.appliedToItemIds
  return reparto.alcance === 'DIRIGIDO' || f.aplicacionId ? Object.keys(reparto.renglones) : []
}

/**
 * Los centavos de esos descuentos que ya no caben en los productos que rebajan, con el reparto de verdad: uno puede ser sólo de lo que había al
 * ponerlo, o no tocar los combos. ponytail: no cuenta los % que se recalculan; uno puesto antes que un fijo de sólo algunos productos puede
 * quitarle lugar. El total sale bien, pero esa cuenta no se deja separar.
 *
 * ponytail: con un descuento en pesos en la cuenta se repite el reparto por cada producto, y crece con el cuadrado: 500 productos ≈ 0.5 s, 2,000
 * (el tope) ≈ 5 a 9 s; sin él no cuesta. Y se decide en el orden de la cuenta: el lugar que deja uno de abajo ya no le llega al de arriba que
 * se quedó sin él. Nunca rebaja de más. Si una cuenta así existe, calcular el lugar libre una vez e irlo restando.
 */
function quedaFuera(renglones: Renglon[], filas: Fila[]): number {
  if (filas.length === 0) return 0
  const repartos = repartosDeLaOrden(renglones, filas)
  const suyos = (f: Fila) => Object.values(repartos.get(f.id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
  return filas.reduce((s, f) => s + aCentavos(f.amount) - suyos(f), 0)
}

/** Sólo un producto sin ninguna rebaja, o con una sola: la que la caja le puso. En la duda, no se toca. */
export function queSeMueve(p: {
  renglones: Renglon[]
  filas: Fila[]
  reglas: ReglaConAlcance[]
  zona: string
  grupoId: string | null
}): Cambio[] {
  // Uno en pesos de toda la cuenta conserva su importe: el del grupo sólo toma el lugar que le deja. Uno en % sí cede.
  const conservan = p.filas.filter(f => leerReparto(f.reparto)?.espejo === false && !seRecalculaComoPorcentajeDeCuenta(f))
  const fueraAntes = quedaFuera(p.renglones, conservan)
  let hoy = p.renglones
  return p.renglones.flatMap((r): Cambio[] => {
    if (!r.productId || r.isCortesia || r.orderPromotionId || r.giftCardId || r.creditPackId) return []
    if (r.areaTicketLineId || r.releasedAreaTicketLineId) return []
    const [sale = null, ...otras] = p.filas.filter(f => susRenglones(f).includes(r.id))
    if (sale ? otras.length > 0 || !sale.isAutomatic || renglonDelEspejo(sale) !== r.id : aCentavos(r.discountAmount) !== 0) return []

    const baseCents = aCentavos(r.total)
    const cantidad = { piezas: r.quantity, gramos: r.weightQuantity === null ? null : Math.round(Number(r.weightQuantity) * 1000) }
    const cambio = alCambiarDeCliente({
      reglas: p.reglas,
      producto: { id: r.productId, categoryId: r.product?.categoryId ?? null, precioCents: aCentavos(r.unitPrice) },
      hora: horaDe(r),
      zona: p.zona,
      renglon: { baseCents, ...cantidad },
      trae: sale && { id: sale.discountId ?? '', grupoId: sale.discount?.customerGroupId ?? null, rebaja: loQueRebaja(sale) },
      quitadas: r.automaticosQuitados,
      grupoId: p.grupoId,
    })
    if (!cambio.cambia) return []
    const { regla } = cambio
    // Ese mismo descuento, puesto a mano en su categoría, ya lo rebaja.
    const yaLoTiene = p.filas.some(f => f !== sale && catalogoDe(f) === regla?.id && leerReparto(f.reparto)?.renglones[r.id])
    let cents = regla && !yaLoTiene ? rebajaDelAutomaticoCents(rebajaDe(regla), baseCents, cantidad) : 0
    const con = (c: number) => hoy.map(x => (x === r ? { ...x, discountAmount: new Prisma.Decimal(c).div(100) } : x))
    const sobran = () => quedaFuera(con(cents), conservan) - fueraAntes
    while (cents > 0 && sobran() > 0) cents = Math.max(0, cents - sobran())
    // El de todos sólo cede ante uno que rebaje más que él.
    const minimo = sale && !sale.discount?.customerGroupId ? aCentavos(sale.amount) : 0
    const este: Cambio = { renglon: r, sale, entra: regla && cents > minimo ? { regla, pesos: cents / 100 } : null }
    if (!seMueve(este)) return []
    hoy = con(cents)
    return [este]
  })
}

export type Movidos = {
  puestos: Array<{ itemId: string; producto: string | null; discountId: string; name: string; pesos: number }>
  quitados: Array<{ itemId: string; producto: string | null; discountId: string | null; name: string; pesos: number }>
  /** Había algo que mover y se quedó igual. */
  seQuedoIgual: 'CON_PAGO' | 'COBRO_EN_LA_TERMINAL' | null
}

/** Bajo el candado de la cuenta, después de escribir al titular nuevo. No lanza por no poder mover: se queda igual. */
export async function moverLoEnviadoAlClienteEnTx(
  tx: TxConReintento,
  v: { venueId: string; orderId: string; cliente: string | null; quien: string | null },
): Promise<Movidos> {
  const { venueId, orderId } = v
  const nada: Movidos = { puestos: [], quitados: [], seQuedoIgual: null }
  const grupoId = await grupoDelCliente(tx, venueId, v.cliente)
  // Cerrada o cobrada es historia, y de una importada, un pedido en línea o una de tarjetas de regalo el precio no lo decide esta cuenta.
  const cuenta = await tx.order.findFirst({
    where: {
      id: orderId,
      venueId,
      status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
      paymentStatus: { notIn: ['PAID', 'REFUNDED'] },
      originSystem: 'AVOQADO',
      onlineOrder: { is: null },
      items: { none: { giftCardId: { not: null } } },
    },
    select: {
      status: true,
      paymentStatus: true,
      paidAmount: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      contratoDePrecio: true,
      taxAmount: true,
      orderDiscounts: { select: FILA, orderBy: { id: 'asc' }, take: TOPE_DE_FILAS_AL_SEPARAR },
    },
  })
  if (!cuenta || (grupoId === null && !cuenta.orderDiscounts.some(f => f.isAutomatic && f.discount?.customerGroupId))) return nada

  const renglones = await tx.orderItem.findMany({
    where: { orderId },
    select: RENGLON,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  if (renglones.length === 0) return nada
  // Desde la hora más vieja: una que terminó a las 7:00 todavía le toca a lo de las 6:58.
  const reglas = await reglasDeCaja(tx, venueId, new Date(Math.min(...renglones.map(r => horaDe(r).getTime()))))
  const zona = await zonaDelNegocio(venueId, tx)
  const decididos = queSeMueve({ renglones, filas: cuenta.orderDiscounts, reglas, zona, grupoId })
  if (decididos.length === 0) return nada

  if (cuenta.paymentStatus === 'PARTIAL' || (await abonoDeLaCuentaEnTx(tx, venueId, { id: orderId })))
    return { ...nada, seQuedoIgual: 'CON_PAGO' }
  if (await cobroDeTerminalEnCurso(tx, { venueId, orderId })) return { ...nada, seQuedoIgual: 'COBRO_EN_LA_TERMINAL' }

  // Cuenta → todos los descuentos de una vez → filas, el orden de `usoDelDescuento.ts`.
  await bloquearCuentaParaEditar(tx, { venueId, orderId })
  const ids = decididos.flatMap(c => [c.sale?.discountId, c.entra?.regla.id]).filter((id): id is string => !!id)
  const vivos = new Set((await tomarFilas(tx, venueId, [...new Set(ids)])).map(d => d.id))
  // El dueño lo borró en ese instante: ya no entra.
  const cambios = decididos.map(c => (c.entra && !vivos.has(c.entra.regla.id) ? { ...c, entra: null } : c)).filter(seMueve)
  if (cambios.length === 0) return nada

  await conservarDescuentoHistorico(tx, orderId, cuenta.discountAmount)
  const salen = cambios.flatMap(({ sale }) => sale ?? [])
  for (const fila of salen) {
    await devolverUsoDeLaFilaQueSeQuitaEnTx(tx, venueId, fila, 'marca')
    await revertirDescuentoDelRenglon(tx, orderId, fila)
  }
  if (salen.length > 0) {
    const impuesto = salen.reduce((s, f) => s.plus(f.taxReduction), new Prisma.Decimal(0))
    if (impuesto.gt(0)) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: impuesto } } })
    await tx.orderDiscount.deleteMany({ where: { orderId, id: { in: salen.map(f => f.id) } } })
  }

  const entran = cambios.flatMap(({ renglon, entra }) => (entra ? [{ itemId: renglon.id, producto: renglon.productName, ...entra }] : []))
  const nuevas: Array<Prisma.OrderDiscountGetPayload<object>> = []
  for (const { itemId, regla, pesos } of entran) {
    const { id: discountId, name } = regla
    const decision = { entra: true as const, discountId, name, rebaja: rebajaDe(regla), sinComprobar: null, rastro: { discountId } }
    nuevas.push(await tx.orderDiscount.create({ data: { ...filaDelAutomatico({ orderId, itemId, decision, pesos }), usoContado: true } }))
    await tx.orderItem.update({ where: { id: itemId }, data: { discountAmount: pesos, appliedDiscountId: discountId } })
  }
  await noRebajarDosVecesEnTx(tx, orderId, nuevas)
  const discountIds = entran.map(e => e.regla.id)
  await sumarUsosDeVentaEnTx(tx, { venueId, orderId, discountIds, quien: v.quien, unoPorFila: true })
  const { recalculateOrderTotals } = await import('@/services/mobile/comp-item.mobile.service')
  const puerta = { venueId, antesSinPropina: totalSinPropinaDeLaCabecera(cuenta) }
  await recalculateOrderTotals(orderId, 0, Number(cuenta.paidAmount || 0), tx, 0, puerta)

  const puestos = entran.map(({ itemId, producto, regla, pesos }) => ({ itemId, producto, discountId: regla.id, name: regla.name, pesos }))
  const quitados = cambios.flatMap(({ renglon, sale }) =>
    sale
      ? [{ itemId: renglon.id, producto: renglon.productName, discountId: sale.discountId, name: sale.name, pesos: Number(sale.amount) }]
      : [],
  )
  await writeLegacyActivityAuditTx(tx, {
    staffId: v.quien,
    venueId,
    action: 'ORDER_GROUP_DISCOUNT_MOVED',
    entity: 'Order',
    entityId: orderId,
    data: { customerId: v.cliente, puestos, quitados },
  })
  return { puestos, quitados, seQuedoIgual: null }
}
