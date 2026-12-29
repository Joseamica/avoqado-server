// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Order, OrderDiscount, OrderItem, OrderServiceCharge, Prisma, PrismaClient } from '@prisma/client'
import AppError, { BadRequestError } from '@/errors/AppError'
import { rechazarSiEsCuentaDeTarjetas } from '@/services/giftCards/cuentaDeTarjetas'
import { tieneRenglonDeTarjeta } from '@/services/giftCards/giftCardPredicados'
import { baseDelCargo } from '@/services/shared/cargoPorRenglones'
import { textoDeCuentaAnulada } from '@/services/shared/cuentaCancelada'
import { CUENTA_CON_COBRO_SIN_SEPARAR } from '@/services/shared/cuentaConAbono'
import { rechazarSiLaCuentaTieneVales } from '@/services/shared/cuentaConVales'
import { rechazarSiEsImportada } from '@/services/shared/ordenImportada'
import { clienteDelFiado } from '@/services/shared/porCobrar'
import { aCentavos, leerReparto, reduccionesQueNoVuelven } from '@/services/shared/repartoDescuento'
import { rechazarSiRestaronIvaConLaReglaAnterior } from '@/services/shared/repartoDescuentoTx'
import { renglonDelEspejo } from './espejoDeUnRenglon'

const QUITA_LOS_DESCUENTOS_PARA_SEPARAR =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'

type Cuenta = Pick<
  Order,
  | 'id'
  | 'status'
  | 'paymentStatus'
  | 'payLater'
  | 'customerId'
  | 'originSystem'
  | 'contratoDePrecio'
  | 'discountAmount'
  | 'mergedIntoOrderId'
> & {
  orderCustomers: Array<{ customerId: string; isPrimary: boolean }>
  areaTicketCheckoutSession: { id: string } | null
  items: Array<Pick<OrderItem, 'id' | 'total' | 'isCortesia' | 'giftCardId' | 'areaTicketLineId' | 'releasedAreaTicketLineId'>>
}
type Descuento = Pick<
  OrderDiscount,
  'id' | 'name' | 'type' | 'amount' | 'taxReduction' | 'reparto' | 'isComp' | 'loyaltyTransactionId' | 'aplicacionId'
>
type Cargo = Pick<OrderServiceCharge, 'amount' | 'isAutomatic' | 'renglones'>

/**
 * Lo que una cuenta trae y no deja separarla. Una sola regla: separar la lanza y las lecturas de la cuenta la dicen antes de cobrar
 * (`noSePuedeSeparar`). Devuelve la base de los cargos por servicio, que separar usa para partirlos. `conAbono`: si a la cuenta le queda
 * dinero cobrado; sólo se pregunta cuando la cabecera no lo dice.
 */
export async function exigirQueSePuedaSeparar(
  db: Prisma.TransactionClient | PrismaClient,
  cuenta: Cuenta,
  descuentos: Descuento[],
  cargos: Cargo[],
  conAbono: () => unknown,
): Promise<Record<string, number>> {
  if (cuenta.payLater === true) clienteDelFiado(cuenta) // una cuenta con dos clientes no se divide (FIADO_CON_DOS_CLIENTES)
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(cuenta)
  if (tieneRenglonDeTarjeta(cuenta.items)) await rechazarSiEsCuentaDeTarjetas(db, cuenta.id, 'divisiones de cuenta')
  if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(cuenta.status)) {
    throw new BadRequestError(textoDeCuentaAnulada(cuenta.mergedIntoOrderId, 'La cuenta ya está cerrada'))
  }
  // D3 (Codex r4 #1): también con un cobro registrado que la cabecera aún no refleja (cripto con el cierre fallido, vales).
  if (cuenta.paymentStatus === 'PAID' || cuenta.paymentStatus === 'PARTIAL' || (await conAbono())) {
    // hz:26a49023:D7: con un abono la cuenta todavía debe; sólo PAID dice «ya pagada». Lo que se rechaza no cambia.
    throw new BadRequestError(cuenta.paymentStatus === 'PAID' ? 'No se puede separar una cuenta ya pagada' : CUENTA_CON_COBRO_SIN_SEPARAR)
  }
  // 🔴 R14-1 (founder, 17-oct): una cuenta con vales de mostrador no se separa; se paga con abonos en la misma cuenta.
  rechazarSiLaCuentaTieneVales(cuenta)
  // Un descuento de CUENTA (cupón, %, fijo) se parte por producto y el de UN producto se va con él; lo demás se sigue rechazando como antes
  // (premio, cortesía de cuenta, canje de puntos, dirigido a productos, filas sin reparto). El IVA que restó con la regla anterior no se
  // sabe repartir.
  rechazarSiRestaronIvaConLaReglaAnterior(reduccionesQueNoVuelven(cuenta.contratoDePrecio, descuentos))
  const conPremio =
    descuentos.length > 0
      ? await db.stampReward.findFirst({ where: { orderDiscountId: { in: descuentos.map(f => f.id) } }, select: { id: true } })
      : null
  // R7-1: un resto que sólo vive en la cabecera no tiene fila que partir; separarlo no cuadraba y pedía «intenta otra vez» sin remedio.
  const soloEnLaCabecera = aCentavos(cuenta.discountAmount) > descuentos.reduce((s, f) => s + aCentavos(f.amount), 0)
  if (soloEnLaCabecera || conPremio || descuentos.some(f => !sePuedePartir(f))) {
    throw new BadRequestError(QUITA_LOS_DESCUENTOS_PARA_SEPARAR)
  }
  // La base de cada renglón para un cargo es lo que cobra ya descontado, en el orden de la original. Un renglón en cortesía no pone base.
  const base = baseDelCargo(
    cuenta.items,
    descuentos.map(f => leerReparto(f.reparto)),
  )
  // Con todo en cortesía, un monto fijo sin partir no tiene a qué producto ir (`partirCargo`): también hay que quitarlo.
  const sinDonde = (sc: Cargo) => sc.renglones == null && aCentavos(sc.amount) !== 0 && Object.keys(base).length === 0
  if (cargos.some(sc => !sc.isAutomatic || sinDonde(sc))) {
    throw new BadRequestError('Quita los cobros por servicio antes de separar la cuenta.')
  }
  return base
}

/** La misma regla para quien sólo lee la cuenta: el texto con que separar la rechazaría, o `null` si se puede (hz:14c40593:D4). */
export async function noSePuedeSeparar(...cuenta: Parameters<typeof exigirQueSePuedaSeparar>): Promise<string | null> {
  try {
    await exigirQueSePuedaSeparar(...cuenta)
    return null
  } catch (error) {
    if (error instanceof AppError) return error.message
    throw error
  }
}

/**
 * Un descuento que se parte por producto (T-S): de toda la cuenta (cupón, %, fijo) o ya partido antes, con su reparto que suma su
 * importe. O el de UN producto, que viaja entero con él (hz:3d4be3d8:D3). Lo demás se sigue rechazando: premio, cortesía, canje de puntos,
 * vales, espejo de varios productos o dirigido.
 */
function sePuedePartir(f: Descuento) {
  if (renglonDelEspejo(f) !== null) return true
  // La cortesía de cuenta del catálogo se guarda con `type: 'COMP'` y sin `isComp` (Mesas y el cupón de la terminal).
  if (f.isComp || f.type === 'COMP' || f.loyaltyTransactionId != null) return false
  const reparto = leerReparto(f.reparto)
  if (!reparto) return false
  if (Object.values(reparto.renglones).reduce((s, c) => s + c, 0) !== aCentavos(f.amount)) return false
  if (f.aplicacionId != null) return true
  return reparto.alcance === 'CUENTA' && !reparto.espejo && !reparto.regalo && !reparto.deValeV7
}
