// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { Prisma, type Order, type OrderDiscount, type OrderServiceCharge, type SeparacionDeCuenta } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import type { CentavosDelCargo } from '@/services/shared/cargoPorRenglones'
import type { EsperadoDeUnir } from '@/services/shared/lugarEsperado'
import { aCentavos, comoJson, esParteDePorcentaje, leerReparto, type RepartoDescuento } from '@/services/shared/repartoDescuento'
import { tomarFilas } from '@/services/shared/usoDelDescuento'
import { estadoDeLaCuenta } from '@/services/tpv/tarjetaDeLaCuenta'
import type { TxConReintento } from '@/utils/serializableRetry'
import { renglonDelEspejo } from './espejoDeUnRenglon'
import { huellaDeLaCuentaEnTx } from './huellaDeLaCuenta'
import { TOPE_DE_FILAS_AL_SEPARAR } from './separacionCuadra'
import { respuestaGuardada } from './separarEnLaCola'

/**
 * El camino de regreso de «Separar cuenta», sobre la unión de siempre (`mergeOrdersInTransaction`, que tiene los candados):
 *
 * - «Deshacer separación» (`deshacerSeparacion: true`): la pareja exacta, una vez y sólo si nada cambió. Se repone lo de antes tal cual
 *   (el %, el cargo, el canje y el uso); nada se recalcula.
 * - «Juntar cuentas» (sin el campo): las partes de una misma aplicación se funden en una fila con la suma por renglón. Lo que ya estaba al
 *   separar conserva sus centavos; lo agregado después se reparte como en una cuenta sin separar (con un tope en pesos puede moverse). La
 *   parte que llega a una cuenta que no la tenía guarda en 0 lo que esa cuenta ya tenía, que sigue a su precio; lo que llega a una cuenta
 *   con un descuento de cuenta o un cargo separado también lo lleva.
 */

/** Lo que piden las rutas de unir (POS, TPV) y su cola. */
export type PedidoDeUnir = { porCuenta: boolean; esperado?: EsperadoDeUnir; deshacerSeparacion?: true }

/** `deshacerSeparacion` del cuerpo: ausente ⇒ «Juntar»; `true` ⇒ «Deshacer»; otra cosa ⇒ 400 (nunca un «Juntar» que nadie pidió). */
export function leerDeshacerSeparacion(valor: unknown): true | undefined {
  if (valor === undefined || valor === true) return valor
  throw new BadRequestError('`deshacerSeparacion` mal formado', 'INVALID_PAYLOAD')
}

/**
 * El permiso de las cuatro puertas (el POS, la terminal, la cola sin red y el MCP): «Deshacer separación» lo hace quien puede separar;
 * juntar cuentas sigue pidiendo el suyo (founder, 22-dic-2026, «A»: hz:14c40593:D4). Sólo el `true` exacto lo baja.
 */
export const permisoDeUnir = (deshacerSeparacion: unknown) => (deshacerSeparacion === true ? 'orders:update' : 'orders:merge')

/** Los rechazos de «Deshacer» deciden una vez: su recibo queda guardado y la cola no los reintenta. */
export const RECHAZOS_DE_DESHACER: ReadonlySet<string> = new Set([
  'SEPARACION_NO_ES_ESTA_PAREJA',
  'SEPARACION_YA_DESHECHA',
  'SEPARACION_CAMBIO',
  'SEPARACION_COBRADA',
])

/** Lo que dicen leer la cuenta (`separadaDe`) y deshacer cuando una de las dos ya no está abierta; con las dos abiertas, nada. */
const YA_NO_SE_DESHACE = {
  ABIERTA: null,
  SALDADA: 'La otra cuenta ya se cobró: esta separación ya no se puede deshacer.',
  ANULADA: 'La otra cuenta ya se cerró: esta separación ya no se puede deshacer.', // cancelada o juntada con otra
}
/** Con las dos abiertas, si una tiene un abono. */
export const SEPARACION_CON_ABONO = 'Una de las dos cuentas ya tiene pagos: cobra lo que falte de cada una por separado.'

/** Bajo el candado de las dos cuentas: la separación que hizo nacer `origenId` de `destinoId`, si no se ha deshecho y las dos siguen abiertas. */
export async function laParejaSeparadaEnTx(
  tx: TxConReintento,
  venueId: string,
  destinoId: string,
  origenId: string,
): Promise<SeparacionDeCuenta> {
  const separacion = await tx.separacionDeCuenta.findFirst({ where: { newOrderId: origenId, venueId } })
  if (separacion?.sourceOrderId !== destinoId) {
    throw new ConflictError('Estas dos cuentas no salieron de la misma separación.', 'SEPARACION_NO_ES_ESTA_PAREJA')
  }
  if (separacion.deshechaAt) throw new ConflictError('Esta separación ya se deshizo.', 'SEPARACION_YA_DESHECHA')
  const cuentas = await tx.order.findMany({
    where: { id: { in: [destinoId, origenId] }, venueId },
    select: { status: true, paymentStatus: true },
    take: 2,
  })
  const porQueNo = cuentas.map(c => YA_NO_SE_DESHACE[estadoDeLaCuenta(c)]).find(Boolean)
  if (porQueNo) throw new ConflictError(porQueNo, 'SEPARACION_COBRADA')
  return separacion
}

/**
 * Al leer una cuenta abierta: de cuál salió, si esa separación no se ha deshecho, y por qué ya no se deshace si la original ya no está abierta
 * o una de las dos tiene un abono (el que la cabecera todavía no refleja, o lo que cambió después, lo contesta deshacer). La llave es para el
 * aparato que la separó y no recibió la respuesta: sabe que es la suya y no la cobra otra vez (hz:14c40593:D4).
 */
export async function separadaDe(
  db: Pick<Prisma.TransactionClient, 'separacionDeCuenta' | 'order'>,
  venueId: string,
  cuenta: Pick<Order, 'id' | 'status' | 'paymentStatus'>,
): Promise<{ orderId: string; orderNumber: string; newLocalOrderId: string | null; noSePuedeDeshacer: string | null } | null> {
  if (estadoDeLaCuenta(cuenta) !== 'ABIERTA') return null
  const suya = await db.separacionDeCuenta.findFirst({
    where: { newOrderId: cuenta.id, venueId, deshechaAt: null },
    select: { respuesta: true, newLocalOrderId: true },
  })
  if (!suya) return null
  const { id: orderId, orderNumber } = respuestaGuardada(suya).source
  const original = await db.order.findFirst({ where: { id: orderId, venueId }, select: { status: true, paymentStatus: true } })
  const conAbono = [original, cuenta].some(c => c?.paymentStatus === 'PARTIAL')
  const noSePuedeDeshacer = YA_NO_SE_DESHACE[original ? estadoDeLaCuenta(original) : 'ANULADA'] ?? (conAbono ? SEPARACION_CON_ABONO : null)
  return { orderId, orderNumber, newLocalOrderId: suya.newLocalOrderId, noSePuedeDeshacer }
}

type LoDeAntes = {
  cuenta: Record<'subtotal' | 'discountAmount' | 'serviceChargeAmount' | 'taxAmount' | 'total' | 'remainingBalance', string>
  descuentos: OrderDiscount[]
  cargos: OrderServiceCharge[]
  /** Las reglas de servicio (`serviceChargeId`) que a la cuenta ya le habían quitado (`reglasDeSusSeparacionesEnTx`). */
  retirados?: string[]
}
export const loDeAntes = (s: Pick<SeparacionDeCuenta, 'antes'>) => s.antes as unknown as LoDeAntes

/**
 * Las reglas de servicio automático que ya se decidieron en las separaciones (no deshechas) de esta cuenta: las que traía al separarse y las
 * que ya estaban quitadas. Si hoy no trae una, alguien se la quitó y no vuelve sola, ni en las cuentas que salgan de ella. Cada separación
 * repite lo de las anteriores: bastan las últimas.
 */
export async function reglasDeSusSeparacionesEnTx(
  tx: Pick<Prisma.TransactionClient, 'separacionDeCuenta'>,
  venueId: string,
  orderId: string,
): Promise<Set<string>> {
  const suyas = await tx.separacionDeCuenta.findMany({
    where: { venueId, deshechaAt: null, OR: [{ sourceOrderId: orderId }, { newOrderId: orderId }] },
    select: { antes: true },
    orderBy: { createdAt: 'desc' },
    take: 10,
  })
  return new Set(
    suyas.map(loDeAntes).flatMap(({ cargos, retirados = [] }) => [...cargos.flatMap(c => c.serviceChargeId ?? []), ...retirados]),
  )
}

/**
 * Las filas `Discount` de las dos cuentas en una sola pasada (cuentas → `Discount`, el orden de siempre), antes de leer sus filas: otra
 * mesa con una parte de la misma aplicación mueve su marca de uso bajo ese candado.
 */
async function tomarSusDescuentosEnTx(tx: TxConReintento, venueId: string, orderIds: string[]) {
  const filas = await tx.orderDiscount.findMany({
    where: { orderId: { in: orderIds }, discountId: { not: null } },
    select: { discountId: true },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  await tomarFilas(tx, venueId, [...new Set(filas.map(f => f.discountId as string))])
}

/** «Deshacer», antes de escribir nada: las dos cuentas siguen exactamente como quedaron al separar, y juntas son la de antes. */
export async function exigirQueNadaCambioEnTx(tx: TxConReintento, venueId: string, separacion: SeparacionDeCuenta) {
  const { sourceOrderId, newOrderId } = separacion
  await tomarSusDescuentosEnTx(tx, venueId, [sourceOrderId, newOrderId])
  const cuentas = await tx.order.findMany({ where: { id: { in: [sourceOrderId, newOrderId] }, venueId }, select: { total: true }, take: 2 })
  if (
    (await huellaDeLaCuentaEnTx(tx, sourceOrderId)) !== separacion.huellaOrigen ||
    (await huellaDeLaCuentaEnTx(tx, newOrderId)) !== separacion.huellaNueva ||
    cuentas.reduce((s, c) => s + aCentavos(c.total), 0) !== aCentavos(loDeAntes(separacion).cuenta.total)
  ) {
    throw new ConflictError(
      'La cuenta cambió después de separar. Para unirlas usa «Fusionar cuentas»: se quedan los importes de ahora.',
      'SEPARACION_CAMBIO',
    )
  }
}

/**
 * «Deshacer», con los productos ya de regreso: cada descuento y cada cargo vuelve a su fila de antes (las de la original son las mismas:
 * separar sólo les cambia estas columnas), las partes de la nueva se van y la cabecera es la de antes. El de un solo producto se había ido
 * entero con él: recupera su cuenta y no se borra nunca (hz:3d4be3d8:D3). El canje que ESTA separación ligó a la aplicación se suelta; el
 * que ya la tenía se queda.
 */
export async function reponerLoDeAntesEnTx(tx: TxConReintento, separacion: SeparacionDeCuenta) {
  const { sourceOrderId, newOrderId } = separacion
  const { cuenta, descuentos, cargos } = loDeAntes(separacion)
  await tx.orderDiscount.updateMany({
    where: { orderId: newOrderId, id: { in: descuentos.map(d => d.id) } },
    data: { orderId: sourceOrderId },
  })
  await tx.orderDiscount.deleteMany({ where: { orderId: newOrderId } }) // sólo lo que nació al separar; sus cargos ya se fueron con la unión
  for (const d of descuentos) {
    if (renglonDelEspejo(d) !== null) continue // separar no le cambió nada más
    await tx.orderDiscount.update({
      where: { id: d.id },
      data: {
        amount: d.amount,
        taxReduction: d.taxReduction,
        appliedToItemIds: d.appliedToItemIds,
        usoContado: d.usoContado,
        reparto: d.reparto ?? Prisma.DbNull,
        aplicacionId: d.aplicacionId,
        nacioEnOrderId: d.nacioEnOrderId,
        beneficiarioCustomerId: d.beneficiarioCustomerId,
      },
    })
    if (d.couponCodeId && !d.aplicacionId) {
      await tx.couponRedemption.updateMany({ where: { orderId: sourceOrderId, aplicacionId: d.id }, data: { aplicacionId: null } })
    }
  }
  for (const c of cargos) {
    await tx.orderServiceCharge.update({
      where: { id: c.id },
      data: { amount: c.amount, renglones: c.renglones ?? Prisma.DbNull, aplicacionId: c.aplicacionId },
    })
  }
  await tx.separacionDeCuenta.update({ where: { id: separacion.id }, data: { deshechaAt: new Date() } })
  const { total, version } = await tx.order.update({
    where: { id: sourceOrderId },
    data: {
      subtotal: cuenta.subtotal,
      discountAmount: cuenta.discountAmount,
      serviceChargeAmount: cuenta.serviceChargeAmount,
      taxAmount: cuenta.taxAmount,
      total: cuenta.total,
      remainingBalance: cuenta.remainingBalance,
      version: { increment: 1 },
    },
    select: { total: true, version: true },
  })
  return { total: Number(total), version }
}

type FilasDeLaCuenta = { descuentos: OrderDiscount[]; cargos: OrderServiceCharge[] }

/** ¿Esta fila de la cuenta que queda le daría algo a los productos que llegan? (lo dirigido a sus propios productos, no) */
const alcanzaALoQueLlega = (f: OrderDiscount) => {
  const reparto = leerReparto(f.reparto)
  return reparto?.alcance !== 'DIRIGIDO' || !!reparto.ambito || esParteDePorcentaje(f)
}

/** ¿`a` trae un descuento ya separado que `b` no tiene? */
const deOtra = (a: OrderDiscount[], b: OrderDiscount[]) =>
  a.some(f => f.aplicacionId !== null && !b.some(o => o.aplicacionId === f.aplicacionId))

/**
 * ¿Se pueden juntar? Todo descuento y cargo del origen es una parte de una aplicación (el cargo AUTOMÁTICO que nunca se separó no cuenta:
 * se va con el origen, como siempre), y el destino no trae, fuera de esas aplicaciones, otro descuento de cuenta ni otro cargo de la misma
 * regla (uno de otra regla o puesto a mano no lo impide: lo que llega también lo lleva). Tampoco si CADA cuenta trae un descuento ya
 * separado que la otra no tiene, aunque sean fijos: con dos cupones, al cobrar sólo se canjea uno. De un solo lado sí se juntan: al
 * separar, un fijo que no le tocó a nada de lo que se fue se queda completo en la original.
 */
export function compatibilidadDeLaUnion(origen: FilasDeLaCuenta, destino: FilasDeLaCuenta): boolean {
  const cargos = origen.cargos.filter(c => c.aplicacionId || !c.isAutomatic)
  if ([...origen.descuentos, ...cargos].some(f => !f.aplicacionId)) return false
  const aplicaciones = new Set([...origen.descuentos, ...cargos].map(f => f.aplicacionId))
  const suyas = (f: { aplicacionId: string | null }) => f.aplicacionId !== null && aplicaciones.has(f.aplicacionId)
  return (
    !destino.descuentos.some(f => !suyas(f) && alcanzaALoQueLlega(f)) &&
    !(deOtra(origen.descuentos, destino.descuentos) && deOtra(destino.descuentos, origen.descuentos)) &&
    !destino.cargos.some(f => !suyas(f) && f.serviceChargeId && cargos.some(c => c.serviceChargeId === f.serviceChargeId))
  )
}

/** «Juntar» con partes en el origen, bajo el candado de las dos cuentas: sus filas completas, o el rechazo si no son compatibles. */
export async function partesQueSeJuntanEnTx(tx: TxConReintento, venueId: string, destinoId: string, origenId: string) {
  await tomarSusDescuentosEnTx(tx, venueId, [destinoId, origenId])
  const where = { orderId: { in: [destinoId, origenId] } }
  const descuentos = await tx.orderDiscount.findMany({ where, orderBy: { id: 'asc' }, take: TOPE_DE_FILAS_AL_SEPARAR })
  const cargos = await tx.orderServiceCharge.findMany({ where, orderBy: { id: 'asc' }, take: TOPE_DE_FILAS_AL_SEPARAR })
  const yaTenia = await tx.orderItem.findMany({ where: { orderId: destinoId }, select: { id: true }, take: TOPE_DE_FILAS_AL_SEPARAR })
  // Leer de menos sin avisar dejaría productos del destino sin su 0 guardado: empezarían a llevar el % y el servicio.
  if (Math.max(descuentos.length, cargos.length, yaTenia.length) >= TOPE_DE_FILAS_AL_SEPARAR) {
    throw new BadRequestError('Estas cuentas son demasiado grandes para juntarlas.', 'CUENTA_DEMASIADO_GRANDE')
  }
  // Los de un solo producto no se comparan ni se funden: se van con él (`mergeOrdersInTransaction`).
  const de = (orderId: string) => ({
    descuentos: descuentos.filter(f => f.orderId === orderId && renglonDelEspejo(f) === null),
    cargos: cargos.filter(f => f.orderId === orderId),
  })
  const enCero: Centavos = Object.fromEntries(yaTenia.map(i => [i.id, 0] as const))
  const partes = { origen: de(origenId), destino: de(destinoId), enCero }
  if (!compatibilidadDeLaUnion(partes.origen, partes.destino)) {
    throw new BadRequestError('Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.')
  }
  return partes
}

type Centavos = Record<string, number>
/** Los dos mapas por renglón en uno (ningún renglón está en las dos cuentas); ausente en las dos = ausente. */
const unir = (a?: Centavos, b?: Centavos): Centavos | undefined => (a || b ? { ...a, ...b } : undefined)

/**
 * «Juntar»: las partes del origen pasan al destino ANTES que sus productos (`enCero` son los renglones que el destino ya tenía). Con su
 * pareja allá, se funden: Σ por renglón, el tope sumado y la marca del uso si cualquiera la tenía. Sin pareja, la fila cambia de cuenta y
 * lo que el destino ya tenía (también lo que está en cortesía) se guarda en 0 y sin base, así que vale siempre: sigue a su precio aunque
 * cambie, y sólo lo que se agregue después lleva el %. Lo agregado después de separar sigue sin guardarse: el recálculo le da lo suyo. El
 * origen se queda sin partes.
 */
export async function fundirPartesEnTx(
  tx: TxConReintento,
  destinoId: string,
  { origen, destino, enCero }: { origen: FilasDeLaCuenta; destino: FilasDeLaCuenta; enCero: Centavos },
) {
  for (const f of origen.descuentos) {
    const reparto = leerReparto(f.reparto)
    if (!reparto) throw new Error(`fundirPartesEnTx: el reparto de la parte ${f.id} no se puede leer`)
    const pareja = destino.descuentos.find(d => d.aplicacionId === f.aplicacionId)
    if (!pareja) {
      const suyo: RepartoDescuento = esParteDePorcentaje(f)
        ? {
            ...reparto,
            renglones: { ...enCero, ...reparto.renglones },
            guardadoPorRenglon: { ...enCero, ...reparto.guardadoPorRenglon },
          }
        : reparto
      await tx.orderDiscount.update({ where: { id: f.id }, data: { orderId: destinoId, reparto: comoJson(suyo) } })
      continue
    }
    const deAlla = leerReparto(pareja.reparto)
    if (!deAlla) throw new Error(`fundirPartesEnTx: el reparto de la parte ${pareja.id} no se puede leer`)
    const reduccionPorRenglon = unir(deAlla.reduccionPorRenglon, reparto.reduccionPorRenglon)
    const reduccionGuardadaPorRenglon = unir(deAlla.reduccionGuardadaPorRenglon, reparto.reduccionGuardadaPorRenglon)
    const usoContado = pareja.usoContado || f.usoContado
    await tx.orderDiscount.update({
      where: { id: pareja.id },
      data: {
        amount: pareja.amount.plus(f.amount),
        taxReduction: pareja.taxReduction.plus(f.taxReduction),
        appliedToItemIds: [...new Set([...pareja.appliedToItemIds, ...f.appliedToItemIds])],
        usoContado,
        usoDevueltoAlAnular: !usoContado && (pareja.usoDevueltoAlAnular || f.usoDevueltoAlAnular),
        reparto: comoJson({
          ...deAlla,
          renglones: { ...deAlla.renglones, ...reparto.renglones },
          guardadoPorRenglon: { ...deAlla.guardadoPorRenglon, ...reparto.guardadoPorRenglon },
          ...(deAlla.basePorRenglon || reparto.basePorRenglon
            ? { basePorRenglon: { ...deAlla.basePorRenglon, ...reparto.basePorRenglon } }
            : {}),
          ...(deAlla.tope === undefined ? {} : { tope: (aCentavos(deAlla.tope) + aCentavos(reparto.tope ?? 0)) / 100 }),
          ...(reduccionPorRenglon ? { reduccionPorRenglon } : {}),
          ...(reduccionGuardadaPorRenglon ? { reduccionGuardadaPorRenglon } : {}),
        }),
      },
    })
    await tx.orderDiscount.delete({ where: { id: f.id } })
  }

  for (const c of origen.cargos) {
    if (!c.aplicacionId) continue // el automático que nunca se separó: se va con el origen
    const suyos = c.renglones as CentavosDelCargo
    const pareja = destino.cargos.find(d => d.aplicacionId === c.aplicacionId)
    if (!pareja) {
      const ceros: CentavosDelCargo = Object.fromEntries(Object.keys(enCero).map(id => [id, { cents: 0, base: null }] as const))
      await tx.orderServiceCharge.update({ where: { id: c.id }, data: { orderId: destinoId, renglones: { ...ceros, ...suyos } } })
      continue
    }
    await tx.orderServiceCharge.update({
      where: { id: pareja.id },
      data: { amount: pareja.amount.plus(c.amount), renglones: { ...(pareja.renglones as CentavosDelCargo), ...suyos } },
    })
    await tx.orderServiceCharge.delete({ where: { id: c.id } })
  }
}
