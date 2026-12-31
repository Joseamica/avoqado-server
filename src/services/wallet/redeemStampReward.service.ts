import { bloquearCuentaParaEditar, textoDeCuentaAnulada } from '../shared/cuentaCancelada'
import cuid from 'cuid'
import prisma from '../../utils/prismaClient'
import { Prisma, StampRewardStatus, StampRewardType, type StampReward } from '@prisma/client'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import { recalculateOrderTotals } from '../mobile/comp-item.mobile.service'
import { logAction } from '../dashboard/activity-log.service'
import { notifyCustomerPassUpdated } from './notifyPassUpdated.service'
import { encolarAvisoDeTarjetaEnTx } from './walletPassOutbox.service'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import {
  aCentavos,
  capacidadRestante,
  comoJson,
  esParteDePorcentaje,
  leerReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
} from '../shared/repartoDescuento'
import { RENGLON_PARA_REPARTO_SELECT, conservarDescuentoHistorico, filasDeLaOrden } from '../shared/repartoDescuentoTx'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { CON_PAQUETE, baseSinPaqueteDeLaCuentaLeidaEnTx } from '../shared/baseSinPaqueteTx'
import { calculateDiscountCents } from '../shared/discount.service'
import logger from '../../config/logger'
import {
  elegirPiezas,
  esCombo,
  leerPartes,
  quitarPartes,
  textoDeFaltantes,
  tieneVariasPartes,
  type ParteDelPremio,
  type ParteSinUsar,
  type PiezaDelPremio,
} from './partesDelPremio'
import { rechazarSiHayCobroEnLaTerminal, rechazarSiTieneAbonoEnTx } from '../shared/cuentaConAbono'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'

const PREMIO_CON_ABONO =
  'Esta cuenta ya tiene un pago: el premio se canjea antes de cobrar. Para canjearlo ahora, primero devuelve el pago.'
const PREMIO_CON_COBRO_EN_LA_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para canjear el premio.'

/**
 * Canjear el premio de una cartilla llena.
 *
 * 🔴 DINERO: esto baja lo que el cliente paga.
 */

export interface RedeemStampRewardResult {
  discountAmount: number
  rewardLabel: string
  /** La orden con sus totales ya recalculados. */
  order: unknown
}

/** Pesos con dos decimales. Un flotante suelto en dinero acaba en un centavo que no cuadra. */
function money(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * Cómo se elige lo que regala un premio de producto. `PARTES` (panel, MCP, tienda en línea y la caja que lo entiende): la parte que
 * el premio congeló al nacer (`StampReward.parts`). `COMO_HOY`: «lo más caro de la cuenta», que es lo que estima la caja vieja; ahí
 * `parts` ni se lee, así la caja y el SERVIDOR dan siempre el mismo número (spec 2026-12-02 §5.4).
 */
export type CalculoDelPremio = 'PARTES' | 'COMO_HOY'

/** Lo que baja la cuenta, o por qué no se puede canjear (sin la pieza de la parte; partes ilegibles). */
/**
 * `pesos` sólo en un combo (S3, hz:ca384958:D3): el regalo de cada renglón, en pesos, para que su UNA fila dirigida reparta el monto ya
 * topado en proporción a lo que regala cada uno. Sin `pesos`, todo cae en `renglonPremiadoId` (la fila de siempre).
 */
type Descuento =
  | { monto: number; renglonPremiadoId: string | null; pesos?: Record<string, number>; piezas?: PiezaDelPremio[] }
  | { faltante: string; faltantes: number[] }
  | { ilegible: true }

/**
 * Cuánto baja la cuenta este premio.
 *
 * 🔴 La BASE es `subtotal − descuentos ya aplicados`, no el total. El total incluye
 * cobros por servicio que un descuento no puede compensar: calcular contra él
 * quemaría el premio sin bajar la cuenta en la misma medida. Es la misma corrección
 * que ya se hizo en el canje de puntos (auditoría 2026-07-18).
 */
async function calcularDescuento(
  db: Prisma.TransactionClient,
  venueId: string,
  order: CuentaParaLaBase,
  reward: PremioParaCalcular,
  calculo: CalculoDelPremio,
  restantes?: number[],
): Promise<{ descuento: Descuento; base: number; cuenta: CuentaDelPremio | null }> {
  const cuenta = reward.rewardType === StampRewardType.FREE_PRODUCT ? await leerCuentaDelPremio(db, order.id) : null
  const base = baseDelCanje(order, reward, cuenta, await baseSinPaqueteDeLaCuentaLeidaEnTx(db, order))
  return { descuento: descuentoDelPremio(base, reward, calculo, cuenta, restantes), base, cuenta }
}

type CuentaParaLaBase = {
  id: string
  subtotal: Prisma.Decimal | number
  discountAmount: Prisma.Decimal | number | null
  /** `CON_PAQUETE` */
  _count: { items: number }
}

/**
 * El tope del canje: `subtotal − descuentos ya aplicados`. D1 (hz:6d7988af, Codex r1 #1): para el producto gratis, sin lo que ocupan
 * los % que se re-derivan. El recálculo del canje los vuelve a calcular sin la pieza regalada, así que el premio va antes que ellos:
 * si lo que hoy ocupan le quitara lugar, un % dado antes recortaría el regalo y la cuenta cobraría distinto según el orden (60 % antes
 * de un café gratis de $100 en $200 ⇒ $48; después ⇒ $40).
 */
function baseDelCanje(
  order: CuentaParaLaBase,
  reward: { rewardType: StampRewardType },
  cuenta: CuentaDelPremio | null,
  /** hz:433063d4:D18: lo que no es paquete (`baseSinPaqueteDeLaCuentaLeidaEnTx`), o `null` si la cuenta no trae paquete (lo de siempre). */
  sinPaqueteCents: number | null,
): number {
  const libres = reward.rewardType === StampRewardType.FREE_PRODUCT && cuenta ? cuenta.rederivables : 0
  const hoy = aCentavos(order.subtotal) - aCentavos(order.discountAmount ?? 0)
  return Math.max(0, (sinPaqueteCents === null ? hoy : Math.min(hoy, sinPaqueteCents)) + libres) / 100
}

type PremioParaCalcular = {
  id: string
  rewardType: StampRewardType
  rewardValue: Prisma.Decimal | number | null
  parts: Prisma.JsonValue | null
}

/**
 * Lo que un premio de producto gratis necesita de la cuenta: sus renglones y lo que todavía cobra cada uno. UNA lectura, que la tienda
 * comparte entre todos los premios que evalúa (Codex código r1 · H8).
 */
async function leerCuentaDelPremio(db: Prisma.TransactionClient, orderId: string) {
  // Renglones y filas se leen bajo el candado de la orden (en el canje), con la MISMA transacción: un artículo agregado mientras el
  // canje esperaba también cuenta. Todo en centavos enteros.
  const renglones = await db.orderItem.findMany({
    where: { orderId },
    select: { ...RENGLON_PARA_REPARTO_SELECT, unitPrice: true, quantity: true, weightQuantity: true },
    // ponytail: tope de 2,000 renglones por cuenta (ninguna llega a cientos); pasado eso, la pieza se elige entre los mismos
    // leídos de siempre (por id), nunca entre unos distintos en cada lectura.
    orderBy: { id: 'asc' },
    take: 2000,
  })
  // Las filas de CUENTA no restan: el cálculo canónico las re-reparte DESPUÉS de las dirigidas (pasos 3-4), así que no le
  // quitan lugar al premio. Restarlas hacía depender el premio del orden (cuenta de $10 antes ⇒ $95 en vez de $100). El tope
  // `min(monto, base)` del canje sigue protegiendo el total.
  // D1 (Codex r1 #1): tampoco un % dirigido que se re-deriva dentro de su ámbito (10 % al café): sin la pieza regalada vuelve a lo suyo.
  const filas = await filasDeLaOrden(db, orderId)
  const seRederiva = (f: (typeof filas)[number]) => seRecalculaComoPorcentajeDeCuenta(f) || seRecalculaDentroDeSuAmbito(f)
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Ni las partes de una cuenta separada: van después de lo dirigido, como cuando la fila era de cuenta. La de un % se vuelve a calcular sin
  // la pieza regalada; la de un fijo conserva su importe y sigue contando en el tope.
  const dirigidas = filas.filter(f => !f.aplicacionId && leerReparto(f.reparto)?.alcance === 'DIRIGIDO')
  const rederivables = filas.filter(f => seRederiva(f) || esParteDePorcentaje(f)).reduce((s, f) => s + aCentavos(f.amount), 0)
  return {
    renglones,
    capacidad: capacidadRestante(
      renglones,
      dirigidas.filter(f => !seRederiva(f)),
    ),
    // D1 (dirección A, Codex r2 #3 y r4 #1): lo que cada renglón cobra con TODO lo dirigido (también un % de artículo que se re-deriva):
    // ORDENA, como develop y la caja. Las filas de cuenta no ordenan: se reparten por renglón, y un renglón de 2 × $80 quedaba con más
    // «por cobrar» que el café de $100 y le ganaba (Codex r4 #1).
    cobra: capacidadRestante(renglones, dirigidas),
    // D1 (Codex r3 #2 y #5): lo que cada renglón cobra tras TODAS las filas. Sólo descarta: una pieza en $0 (un 100 % de cuenta o un
    // cupón que ya la cubre) no baja la cuenta, así que no se regala ni se quema.
    quedan: capacidadRestante(renglones, filas),
    rederivables,
  }
}
type CuentaDelPremio = Awaited<ReturnType<typeof leerCuentaDelPremio>>

/** Cuánto baja la cuenta este premio, con la cuenta ya leída (`cuenta` sólo la necesita el producto gratis). Sin base de datos. */
function descuentoDelPremio(
  base: number,
  reward: PremioParaCalcular,
  calculo: CalculoDelPremio,
  cuenta: CuentaDelPremio | null,
  /** S5 («Usar sin …»): los índices de las partes que quedan; sin él, todas. */
  restantes?: number[],
): Descuento {
  if (reward.rewardType === StampRewardType.PERCENTAGE) {
    // 🔴 El porcentaje se aplica a la cuenta. Tratar el 20 como pesos cobra de menos
    // en una cuenta grande y de MÁS en una chica, y pasa desapercibido hasta el corte.
    // D2 (12-nov): en centavos enteros con la regla con la que ANDROID e iOS lo estiman (`premioEstimadoCents`, doble precisión):
    // en pesos flotantes 10 % de $21.35 daba $2.13 y la tablet avisaba «se aplicó por $2.13».
    const pct = { type: 'PERCENTAGE', value: Number(reward.rewardValue ?? 0) }
    return { monto: calculateDiscountCents(pct, aCentavos(base)) / 100, renglonPremiadoId: null }
  }

  if (reward.rewardType === StampRewardType.FREE_PRODUCT) {
    // Tarjeta de sellos fase 1: con `parts` (y el cálculo nuevo) se regala la parte. Unas partes que no se pueden leer NO caen a
    // «lo más caro»: eso regalaría algo distinto de lo prometido. Se rechaza antes de quemar; quien llama avisa (el canje con
    // `error`, que es a lo que soporte responde; la lectura de la cotización sólo con `warn`).
    const partes = calculo === 'PARTES' && reward.parts != null ? leerPartes(reward.parts) : null
    if (calculo === 'PARTES' && reward.parts != null && partes === null) return { ilegible: true }
    // 🔴 P11 (founder, 2-oct; Square: «maximize the reward value in the buyer's favor»): UNA pieza del artículo que más le
    // regala al cliente, sólo entre los renglones que todavía cobran algo, y nunca más de lo que ese renglón tiene disponible
    // (su aportación —que ya descuenta lo que vive en el renglón, el mismo importe que duplica una fila espejo: el espejo no
    // vuelve a consumir lugar— menos lo que ya le dieron las filas DIRIGIDAS). Antes tomaba el `unitPrice` más alto aunque fuera una cortesía
    // ($0) o un artículo por peso que vale menos que su precio por kilo. Empate ⇒ el de mayor precio, luego el de id menor.
    const { renglones, capacidad, cobra, quedan } = cuenta ?? {
      renglones: [],
      capacidad: new Map<string, number>(),
      cobra: new Map<string, number>(),
      quedan: new Map<string, number>(),
    }
    // Lo que ordena cada renglón: lo que cobra con lo dirigido, o 0 si tras todas las filas ya no cobra nada (va al final, Codex r3 #5).
    const ordena = (id: string) => ((quedan.get(id) ?? 0) > 0 ? (cobra.get(id) ?? 0) : 0)
    // hz:433063d4:D18: el renglón de un paquete nunca es la pieza que se regala (tampoco tiene lugar en el reparto).
    const candidatos = renglones.filter(r => !esRenglonDePaquete(r))

    if (partes) {
      // S5: con «Usar sin …» se elige sobre las partes que quedan y cada pieza conserva el índice de SU parte en el premio.
      const indices = restantes ?? partes.map((_, i) => i)
      // La misma regla para todo canje (`elegirPiezas`): entre los renglones de la parte, el que más regala; sin pieza, no se canjea.
      const elegidas = elegirPiezas(
        indices.map(i => partes[i]),
        candidatos.map(r => ({
          id: r.id,
          productId: r.productId,
          categoryIdActual: r.product?.categoryId ?? null,
          unitPriceCents: aCentavos(r.unitPrice),
          cantidad: r.quantity,
          capacidadCents: capacidad.get(r.id) ?? 0,
          cobraCents: ordena(r.id),
          porPeso: r.weightQuantity != null,
        })),
      )
      const piezas = elegidas.piezas.map(p => ({ ...p, parte: indices[p.parte] }))
      const faltantes = elegidas.faltantes.map(i => indices[i])
      const { totalCents } = elegidas
      if (faltantes.length > 0) return { faltante: textoDeFaltantes(partes, faltantes), faltantes }
      // D1 (Codex r3 #5): la pieza está, pero otra rebaja ya la deja en $0: no baja la cuenta, así que no se ofrece ni se quema.
      if (piezas.every(p => (quedan.get(p.renglonId) ?? 0) <= 0)) return { monto: 0, renglonPremiadoId: null }
      // Una parte: todo el monto cae en su renglón (la fila de hoy). Un combo dirige a TODOS sus renglones, cada uno con su regalo.
      if (!esCombo(partes)) return { monto: totalCents / 100, renglonPremiadoId: piezas[0]?.renglonId ?? null }
      const pesos: Record<string, number> = {}
      for (const p of piezas) pesos[p.renglonId] = ((pesos[p.renglonId] ?? 0) * 100 + p.centavos) / 100
      return { monto: totalCents / 100, renglonPremiadoId: piezas[0]?.renglonId ?? null, pesos, piezas }
    }

    // D1 (Codex r3 #2 y r4 #1): como `elegirPiezas`, gana la pieza que más BAJA la cuenta (lo que cobra con lo dirigido: un café cubierto
    // por un 100 % de su categoría no baja nada; la taza de $80 sí), no la que más vale, y nunca una que ya no cobra nada.
    const [elegido] = candidatos
      .map(r => {
        const precio = aCentavos(r.unitPrice)
        const premio = Math.min(precio, capacidad.get(r.id) ?? 0)
        return { id: r.id, precio, premio, baja: Math.min(premio, ordena(r.id)) }
      })
      .filter(c => c.baja > 0)
      .sort((a, b) => b.baja - a.baja || b.premio - a.premio || b.precio - a.precio || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // Sin renglón que todavía cobre, 0: la guarda del canje rechaza y el premio NO se quema.
    return { monto: elegido ? elegido.premio / 100 : 0, renglonPremiadoId: elegido?.id ?? null }
  }

  return { monto: money(Number(reward.rewardValue ?? 0)), renglonPremiadoId: null }
}

/**
 * S4 (hz:ca384958:D3): quién canjea. Obligatorio (sin default): el compilador obliga a cada llamador a decirlo. Un combo se canjea en
 * la CAJA que lo declara, con red y al crear la venta con un cobro del momento, y en la TIENDA (hz:8095744c:D14): su pedido nace con el
 * premio adentro y con plazo, y vencer, rechazar o cancelar lo devuelve. Panel y MCP lo rechazan.
 */
export type OrigenDelCanje =
  | {
      tipo: 'CAJA'
      /** La caja declara `stampRewardPartsAware` (fase 1): sin ella, un premio de una parte regala lo más caro, como antes. */
      partesAware: boolean
      /** La caja declara `stampRewardComboAware`: sabe enseñar y cobrar un combo. */
      comboAware: boolean
      /** La venta llega de la cola sin red (`isOfflineReplay`). */
      replica: boolean
      /** Se crea la venta con un método inmediato (CASH/CARD) o por `pay-new-order`. */
      cobroDelMomento: boolean
      /** Partes del combo que la clienta deja (S5). `'INVALIDA'`: la caja mandó una forma mala; el premio no se aplica. */
      sinPartes?: ParteSinUsar[] | typeof SIN_PARTES_INVALIDA
    }
  | { tipo: 'PANEL' }
  | { tipo: 'MCP' }
  | { tipo: 'TIENDA' }

export interface OpcionesDelCanje {
  origen: OrigenDelCanje
  /** Pesos: lo que quien canjea ya calculó (la caja nueva, la vista previa del MCP). Si el canje da otro monto, 409 sin escribir nada. */
  descuentoEsperado?: number
  /**
   * Pesos: cuánto dijo la vista previa del MCP que BAJARÍA la cuenta (D1, Codex r2 #8: con un % re-derivado la baja es menor que el premio).
   * Se compara con la baja del recálculo real; otra ⇒ 409 y la transacción se deshace.
   */
  bajaEsperada?: number
  /** El renglón donde la vista previa del MCP dijo que caía el premio (Codex r2 · R6). Si hoy cae en otro, 409 sin escribir nada. */
  renglonEsperado?: string
  /**
   * La versión del premio que vio la vista previa del MCP (su `updatedAt`, Codex r3 · R6b): una devolución lo cancela y una compra lo
   * REACTIVA con el mismo id y quizá otra regla. Si cambió (o es ilegible), 409 sin escribir nada.
   */
  versionEsperada?: Date
  /**
   * S4: la generación del combo que escaneó la caja (`stampRewardVersion` = su `createdAt`, que sólo cambia al volver a ganarse). Si
   * viene, el premio de HOY tiene que ser ese combo; si no coincide (o hoy es de una parte), `STAMP_REWARD_CHANGED`.
   */
  generacionEsperada?: Date
}

export interface RedeemStampRewardOptions extends OpcionesDelCanje {
  /** Staff.id de quien lo aplicó. Sólo para la bitácora. */
  staffId?: string
}

export const MENSAJE_PREMIO_CAMBIO = 'El premio cambió: vuelve a leer la tarjeta'
/** S5: la forma mala de `stampRewardSkipParts` (la lee el controlador): el premio no se aplica y la venta sigue. */
export const SIN_PARTES_INVALIDA = 'INVALIDA' as const
export const MENSAJE_SIN_PARTES_INVALIDA = 'Este premio no se puede usar sin una parte'

/**
 * S5 («Usar sin …»): las partes que quedan, o por qué no. Sólo la caja que entiende combos, en un combo y con el importe que la cajera
 * confirmó (`descuentoEsperado`). Lo que no cuadra no quema: lanza antes de tocar el premio. Sin `sinPartes`, `undefined` (todas).
 */
function partesQueQuedan(reward: Pick<StampReward, 'parts'>, combo: boolean, opciones: OpcionesDelCanje): number[] | undefined {
  const sinPartes = (opciones.origen as { sinPartes?: ParteSinUsar[] | typeof SIN_PARTES_INVALIDA }).sinPartes
  if (sinPartes === undefined || (Array.isArray(sinPartes) && sinPartes.length === 0)) return undefined
  const invalida = () => new BadRequestError(MENSAJE_SIN_PARTES_INVALIDA, 'STAMP_REWARD_SKIP_INVALID')
  const partes = leerPartes(reward.parts)
  if (
    sinPartes === SIN_PARTES_INVALIDA ||
    opciones.origen.tipo !== 'CAJA' ||
    !opciones.origen.comboAware ||
    !combo ||
    !partes ||
    opciones.descuentoEsperado === undefined
  ) {
    throw invalida()
  }
  const quitadas = quitarPartes(partes, sinPartes)
  if ('cambio' in quitadas) throw new ConflictError(MENSAJE_PREMIO_CAMBIO, 'STAMP_REWARD_CHANGED')
  if (quitadas.restantes.length === 0) throw invalida()
  return quitadas.restantes
}

/**
 * S4 del rumbo A (hz:ca384958:D3): «Usar sin …» sólo deja las partes que de verdad faltan. Se valora el combo COMPLETO sobre la cuenta de
 * ahora; si faltan otras (o ninguna: ya cabe entero), la clienta perdería lo que sí trae. Rechaza antes de escribir con el código de
 * siempre y el importe de hoy (el combo completo, o «Usar sin» con las que faltan): la caja relee y vuelve a pedir el cobro.
 */
function revisarQueFaltanEsas(base: number, reward: PremioParaCalcular, cuenta: CuentaDelPremio | null, sinPartes: ParteSinUsar[]): void {
  const partes = leerPartes(reward.parts) ?? []
  const v = valorarCombo(base, reward, cuenta, partes)
  const deLaParte = (p: ParteDelPremio) => (p.tipo === 'PRODUCTO' ? `p:${p.productId}` : `c:${p.categoryId}`)
  const deLaCaja = (s: ParteSinUsar) => ('productId' in s ? `p:${s.productId}` : `c:${s.categoryId}`)
  const faltan = v.faltantes.map(i => deLaParte(partes[i])).sort()
  const dejadas = sinPartes.map(deLaCaja).sort()
  if (faltan.length === dejadas.length && faltan.every((k, i) => k === dejadas[i])) return
  const ahora = v.completo?.monto ?? v.sinLasFaltantes?.monto ?? 0
  throw new ConflictError(`El premio ahora descuenta $${ahora.toFixed(2)}: revisa el cobro`, 'STAMP_REWARD_AMOUNT_CHANGED', {
    discount: ahora,
  })
}

/** S5: las partes que la caja dejó, para la bitácora (sólo una lista válida). */
export function partesSinUsarDe(origen: OrigenDelCanje): ParteSinUsar[] | undefined {
  return origen.tipo === 'CAJA' && Array.isArray(origen.sinPartes) && origen.sinPartes.length > 0 ? origen.sinPartes : undefined
}

/** «Pan y café (sin Café)»: el nombre de la fila con las partes que la clienta dejó. */
function nombreDeLaFila(rewardLabel: string, parts: unknown, restantes: number[] | undefined): string {
  // hz:a029cb6b:D28: «Premio: …», como lo lee el cliente en la pantalla y en el ticket; antes el papel sólo decía «Descuento».
  const premio = /premio/i.test(rewardLabel) ? rewardLabel : `Premio: ${rewardLabel}`
  if (!restantes) return premio
  const partes = leerPartes(parts) ?? []
  const nombres = partes.filter((_, i) => !restantes.includes(i)).map(p => p.nombre)
  const lista = nombres.length <= 1 ? nombres.join('') : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`
  return `${premio} (sin ${lista})`
}
export const MENSAJE_SOLO_EN_LA_CAJA = 'Este premio se canjea en la caja al cobrar'

/**
 * S4: las reglas del combo, antes de quemar y en este orden. Un premio de una parte sin `generacionEsperada` sigue su contrato de hoy.
 * 🔴 La generación se coteja ANTES de elegir camino: la caja que escaneó un combo y hoy encuentra un premio de una parte (reactivado
 * con otra regla) no lo canjea como premio simple.
 */
function revisarOrigenDelCanje(reward: Pick<StampReward, 'createdAt'>, combo: boolean, opciones: OpcionesDelCanje): void {
  const { origen, generacionEsperada } = opciones
  if (generacionEsperada !== undefined && (!combo || reward.createdAt.getTime() !== generacionEsperada.getTime())) {
    throw new ConflictError(MENSAJE_PREMIO_CAMBIO, 'STAMP_REWARD_CHANGED')
  }
  if (!combo || origen.tipo === 'TIENDA') return
  if (origen.tipo !== 'CAJA') throw new BadRequestError(MENSAJE_SOLO_EN_LA_CAJA, 'STAMP_REWARD_ONLY_AT_CHECKOUT')
  if (!origen.comboAware || !origen.partesAware) {
    throw new BadRequestError('Actualiza la app para canjear este premio', 'STAMP_REWARD_UPDATE_APP')
  }
  if (origen.replica) throw new BadRequestError('El premio necesita internet: quítalo o cóbralo con red', 'STAMP_REWARD_NEEDS_NETWORK')
  if (!origen.cobroDelMomento) {
    throw new BadRequestError(
      'El premio combo se usa al cobrar: cóbralo ahora o guárdalo para otra visita',
      'STAMP_REWARD_ONLY_AT_CHECKOUT',
    )
  }
  if (generacionEsperada === undefined) throw new ConflictError(MENSAJE_PREMIO_CAMBIO, 'STAMP_REWARD_CHANGED')
}

/** El premio tal como quedó quemado (la fila del canje). */
export type StampRewardCanjeado = StampReward
/** Lo que devuelve el recálculo de la cuenta tras el descuento del premio. */
export type TotalesDeOrden = Awaited<ReturnType<typeof recalculateOrderTotals>>

/**
 * Lo que el canje y su valoración leen y revisan antes de calcular (extraído de `canjearPremioEnTx` sin cambiarlo, S3 del rumbo A): candado
 * de la cuenta, sus guardas, el premio con su versión y las reglas del combo.
 */
async function leerElCanjeEnTx(tx: TxConReintento, venueId: string, orderId: string, rewardId: string, opciones: OpcionesDelCanje) {
  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      customerId: true,
      subtotal: true,
      discountAmount: true,
      paymentStatus: true,
      paidAmount: true,
      originSystem: true,
      status: true,
      _count: CON_PAQUETE,
    },
  })

  if (!order) throw new NotFoundError('Orden no encontrada')
  rechazarSiCuentaCancelada(order)
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'premios de sellos')
  const customerId = clienteDeLaCuentaParaPremio(order)
  await rechazarPremioConAbonoOCobro(tx, venueId, orderId)

  // 🔴 Filtrado por venue: sin eso, el premio de una sucursal bajaría la cuenta de
  // otra. Un premio ajeno simplemente no existe para este negocio.
  const reward = await tx.stampReward.findFirst({ where: { id: rewardId, venueId, customerId } })
  revisarPremio(reward)
  // hz:575c6f3a:D1 (Codex código r3 #4): los premios de una ficha eliminada se pierden con ella.
  await exigirClienteVivo(tx, venueId, customerId)
  // Codex código r3 · R6b: el premio que se VIO, no otro con el mismo id (reactivado tras una devolución). `updatedAt` es la misma versión
  // que exige el quemado condicional de abajo; todo escritor del premio pasa por Prisma, que la mueve.
  if (opciones.versionEsperada !== undefined && reward.updatedAt.getTime() !== opciones.versionEsperada.getTime()) {
    throw new ConflictError('El premio cambió desde la vista previa: pide la vista previa otra vez.', 'STAMP_REWARD_AMOUNT_CHANGED')
  }
  const combo = tieneVariasPartes(reward.parts)
  revisarOrigenDelCanje(reward, combo, opciones)
  return { order, reward, combo, customerId }
}

/**
 * Lo que el canje decide bajo el candado de la cuenta, antes de escribir (extraído de `canjearPremioEnTx` sin cambiarlo, S2d del rumbo
 * A): partes que quedan, monto topado por la base y los importes que quien canjea ya confirmó. Lo comparten el canje y su simulacro.
 */
async function calcularElCanjeEnTx(tx: TxConReintento, venueId: string, orderId: string, rewardId: string, opciones: OpcionesDelCanje) {
  const { order, reward, combo, customerId } = await leerElCanjeEnTx(tx, venueId, orderId, rewardId, opciones)
  const restantes = partesQueQuedan(reward, combo, opciones)

  // COMO_HOY sólo para la caja que no declara partes, en un premio de una parte (un combo ya se rechazó arriba).
  const modo: CalculoDelPremio = opciones.origen.tipo === 'CAJA' && !opciones.origen.partesAware && !combo ? 'COMO_HOY' : 'PARTES'
  const { descuento: calculo, base, cuenta } = await calcularDescuento(tx, venueId, order, reward, modo, restantes)
  if ('ilegible' in calculo) logger.error('Premio de sellos con partes ilegibles: no se canjea', { venueId, rewardId })
  const { discountAmount, renglonPremiadoId, pesos } = montoDelCanje(calculo, base)
  if (restantes) revisarQueFaltanEsas(base, reward, cuenta, partesSinUsarDe(opciones.origen) ?? [])
  // 🔴 Codex código r1 · H2: quien canjea ya cobró (o enseñó) un monto. Si la cuenta cambió entre su cálculo y este canje, el premio
  // NO se quema por otro número: la caja confirmaría un saldo que ya no cuadra y la cuenta quedaría debiendo la diferencia. Va antes
  // de escribir nada; la caja relee `discount` y vuelve a pedir el cobro.
  if (opciones.descuentoEsperado !== undefined && Math.abs(discountAmount - opciones.descuentoEsperado) > 0.005) {
    throw new ConflictError(`El premio ahora descuenta $${discountAmount.toFixed(2)}: revisa el cobro`, 'STAMP_REWARD_AMOUNT_CHANGED', {
      discount: discountAmount,
    })
  }
  // Codex código r2 · R6: el MCP enseñó «regalará Café» y firmó ESE renglón. Si otra caja lo quitó y quedó otro del mismo precio, el
  // monto empata pero la pieza no: el reparto por renglón (y lo que devuelve un reembolso por artículo) cambiaría. Mismo trato y código.
  if (opciones.renglonEsperado !== undefined && renglonPremiadoId !== opciones.renglonEsperado) {
    throw new ConflictError(
      `El premio ahora cae en otro producto de la cuenta (descuenta $${discountAmount.toFixed(2)}): revisa el cobro`,
      'STAMP_REWARD_AMOUNT_CHANGED',
      { discount: discountAmount },
    )
  }
  const piezas = 'piezas' in calculo ? (calculo.piezas ?? []) : []
  return { order, reward, customerId, restantes, discountAmount, renglonPremiadoId, pesos, piezas }
}

/** La fila del descuento del premio y el recálculo (extraído de `canjearPremioEnTx` sin cambiarlo): igual en el canje y su simulacro. */
async function escribirLaFilaDelPremioEnTx(
  tx: TxConReintento,
  orderId: string,
  descuentoId: string,
  c: Awaited<ReturnType<typeof calcularElCanjeEnTx>>,
  opciones: OpcionesDelCanje,
): Promise<{ totals: TotalesDeOrden; baja: number }> {
  const { order, reward, restantes, discountAmount, renglonPremiadoId, pesos } = c
  // Codex r1 P1: lo que la cabecera trae fuera de toda fila (orden anterior a B2…) queda en su fila antes de crear ésta.
  await conservarDescuentoHistorico(tx, order.id, order.discountAmount)
  await tx.orderDiscount.create({
    data: {
      id: descuentoId,
      orderId: order.id,
      type: 'FIXED_AMOUNT',
      name: nombreDeLaFila(reward.rewardLabel, reward.parts, restantes),
      value: new Prisma.Decimal(discountAmount),
      amount: new Prisma.Decimal(discountAmount),
      isManual: true,
      // B2: FREE_PRODUCT dirigido al renglón premiado (cabe por construcción: P11 ya lo topó a lo disponible); % y fijo,
      // de CUENTA. Los centavos finales los pone el recálculo de abajo. D1 (hz:6d7988af): la pieza va marcada como REGALO, así
      // la base de un % de cuenta ya no la cuenta (antes un 10 % sobre $100 regalados + $100 rebajaba $20).
      reparto: comoJson(
        renglonPremiadoId
          ? // S3: el combo, UNA fila a todos sus renglones; `discountAmount` ya viene topado por la base y se reparte en proporción.
            nuevoRepartoDirigido(discountAmount, pesos ?? { [renglonPremiadoId]: discountAmount }, { espejo: false, regalo: true })
          : // hz:39c8d06e:D4: un premio en % es un % de la cuenta guardado en pesos: los % que vengan después van sobre lo que dejó.
            nuevoRepartoDeCuenta({ conPromociones: true, naceDePorcentaje: reward.rewardType === 'PERCENTAGE' }),
      ),
    },
  })

  // 🔴 Crear la fila del descuento NO baja la cuenta: `total` y `discountAmount` de
  // la orden son campos calculados. Sin este recálculo el premio queda quemado y el
  // cliente paga completo — que es la peor combinación posible. Va DENTRO de la
  // transacción: quemar sin recalcular (o al revés) nunca puede quedar escrito.
  const totals = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount ?? 0), tx)
  // 🔴 D1 (dirección A, Codex r2 #2 y #6): el premio va antes que los % que se re-derivan, así que el recálculo los baja. La baja se mide
  // con ESE recálculo, aquí dentro, sin predicción aparte: si la cuenta no baja (un % o fijo ya la cubría), se lanza y la transacción
  // de quien llama deshace todo: el premio no se quema. Y la vista previa del MCP (un simulacro de este mismo canje) ata ESTA baja.
  const queda = (subtotal: unknown, descuento: unknown) => Math.max(0, aCentavos(subtotal) - aCentavos(descuento ?? 0))
  const bajaCents = queda(order.subtotal, order.discountAmount) - queda(totals.subtotal, totals.discountAmount)
  if (bajaCents <= 0) throw new BadRequestError('Esta cuenta no tiene nada sobre lo que aplicar el premio.')
  if (opciones.bajaEsperada !== undefined && Math.abs(bajaCents / 100 - opciones.bajaEsperada) > 0.005) {
    throw new ConflictError(
      `El premio ahora baja la cuenta $${(bajaCents / 100).toFixed(2)}: revisa el cobro`,
      'STAMP_REWARD_AMOUNT_CHANGED',
      {
        discount: bajaCents / 100,
      },
    )
  }
  return { totals, baja: bajaCents / 100 }
}

/**
 * El canje de un premio con la transacción de quien llama (extraído de `redeemStampReward` SIN cambiarlo, S2b): candado de la
 * orden, todo lo que decide el canje bajo ese candado, quemar el premio, su fila de descuento y el recálculo. No abre otra
 * transacción ni escribe bitácora (eso va después del commit, `avisarPremioCanjeado`).
 */
export async function canjearPremioEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  rewardId: string,
  opciones: OpcionesDelCanje,
): Promise<{
  reward: StampRewardCanjeado
  discountAmount: number
  /** D1: cuánto bajó de verdad lo que la cuenta cobra por su mercancía (el premio menos lo que dejaron de descontar los % re-derivados). */
  baja: number
  totals: TotalesDeOrden
  renglonPremiadoId: string | null
}> {
  const c = await calcularElCanjeEnTx(tx, venueId, orderId, rewardId, opciones)
  const { reward, customerId, discountAmount, renglonPremiadoId } = c

  // 🔴 Quemar de forma CONDICIONAL. El mismo premio puede estar canjeándose sobre OTRA
  // cuenta (otro candado de orden): lo único que separa un café regalado de dos es que
  // este UPDATE exija el estado anterior. Si no encuentra la fila en PENDING, alguien
  // más ganó la carrera y aquí no se crea ningún descuento.
  // Y exige la MISMA versión que se leyó (D1, Codex r1 #2): una devolución puede cancelar este premio y una compra
  // reactivarlo con las condiciones de hoy mientras este canje calculaba el descuento con las de antes.
  // 🔴 D4 (21-oct): quemar y dejar el rastro al descuento en UNA sola escritura. Antes eran dos, y Postgres vuelve a comprobar
  // las llaves foráneas de una fila que la misma transacción ya actualizó: la segunda pedía el cliente y cerraba un círculo
  // con la liquidación de varias cuentas y las métricas del cobro (Codex D3-r5 #2). El id del descuento se genera aquí
  // (cuid v1, como `@default(cuid())`) y el descuento nace abajo sólo si el premio sí se quemó.
  // Tarjetas 1b (Cierre B): esta función también corre DENTRO de la transacción de `pay-new-order`; la fila del premio se sigue
  // escribiendo UNA sola vez en toda esa transacción (nada más la toca después).
  const descuentoId = cuid()
  const quemado = await tx.stampReward.updateMany({
    where: { id: rewardId, venueId, customerId, status: StampRewardStatus.PENDING, updatedAt: reward.updatedAt },
    data: { status: StampRewardStatus.REDEEMED, redeemedAt: new Date(), orderDiscountId: descuentoId },
  })
  if (quemado.count === 0) {
    throw new BadRequestError('Este premio ya fue canjeado.')
  }

  await encolarAvisoDeTarjetaEnTx(tx, { venueId, customerId, motivo: 'PREMIO_CANJEADO' })

  const { totals, baja } = await escribirLaFilaDelPremioEnTx(tx, orderId, descuentoId, c, opciones)
  // D8: el renglón que P11 premió (sólo FREE_PRODUCT), para que la tienda diga «Café gratis en tu Latte».
  return { reward, discountAmount, baja, totals, renglonPremiadoId }
}

/**
 * S2d del rumbo A (hz:ca384958:D3): el canje de la cotización del combo. Mismo cálculo y guardas que `canjearPremioEnTx` y la misma fila
 * con su recálculo real, pero SIN quemar el premio ni escribir su aviso de Wallet: la cotización no toca la fila del premio, así no hace
 * esperar al canje real de otra caja. Sólo para una transacción que se deshace (`cotizarComboEnVentaNueva`).
 */
export async function simularCanjeEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  rewardId: string,
  opciones: OpcionesDelCanje,
): Promise<{ filaId: string; discountAmount: number; piezas: PiezaDelPremio[]; totals: TotalesDeOrden }> {
  const c = await calcularElCanjeEnTx(tx, venueId, orderId, rewardId, opciones)
  const filaId = cuid()
  const { totals } = await escribirLaFilaDelPremioEnTx(tx, orderId, filaId, c, opciones)
  return { filaId, discountAmount: c.discountAmount, piezas: c.piezas, totals }
}

/** S3 del rumbo A: lo que regalaría un combo, con el importe ya topado por la base y la pieza de cada parte. */
export interface ComboValorado {
  monto: number
  piezas: PiezaDelPremio[]
}

export interface ValoracionDelCombo {
  partes: ParteDelPremio[]
  /** Índices (en `partes`) de las que no tienen pieza en la cuenta. */
  faltantes: number[]
  completo: ComboValorado | null
  sinLasFaltantes: (ComboValorado & { sinPartes: ParteSinUsar[] }) | null
}

/**
 * S3 del rumbo A (PURA): el combo COMPLETO sobre la cuenta de ahora, con el mismo cálculo del canje. Si faltan partes, también lo que
 * regalaría «Usar sin …» con las partes que la caja mandaría (`sinPartes`, que el canje vuelve a quitar con `quitarPartes`) y su importe
 * YA topado: el `descuentoEsperado` que el canje exige. `null` = no hay con qué (ninguna pieza, o nada que bajar).
 */
function valorarCombo(
  base: number,
  reward: PremioParaCalcular,
  cuenta: CuentaDelPremio | null,
  partes: ParteDelPremio[],
): ValoracionDelCombo {
  const valorado = (restantes?: number[]): ComboValorado | null => {
    const d = descuentoDelPremio(base, reward, 'PARTES', cuenta, restantes)
    const monto = 'monto' in d ? Math.min(d.monto, base) : 0
    return 'monto' in d && monto > 0 ? { monto, piezas: d.piezas ?? [] } : null
  }
  const todo = descuentoDelPremio(base, reward, 'PARTES', cuenta)
  if (!('faltante' in todo)) return { partes, faltantes: [], completo: valorado(), sinLasFaltantes: null }
  const sinPartes: ParteSinUsar[] = todo.faltantes.map(i => {
    const p = partes[i]
    return p.tipo === 'PRODUCTO' ? { productId: p.productId } : { categoryId: p.categoryId }
  })
  const quitadas = quitarPartes(partes, sinPartes)
  const parcial = 'restantes' in quitadas && quitadas.restantes.length > 0 ? valorado(quitadas.restantes) : null
  return { partes, faltantes: todo.faltantes, completo: null, sinLasFaltantes: parcial ? { ...parcial, sinPartes } : null }
}

/**
 * S3 del rumbo A (hz:ca384958:D3): valora un combo SIN confirmar nada ni escribir, con las MISMAS lecturas y guardas que el canje
 * (`leerElCanjeEnTx`) y el mismo cálculo (`valorarCombo`). La escritura sigue siendo `canjearPremioEnTx`, que exige lo de siempre.
 */
export async function valorarComboEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  rewardId: string,
  opciones: OpcionesDelCanje,
): Promise<ValoracionDelCombo & { reward: StampReward }> {
  const { order, reward, combo } = await leerElCanjeEnTx(tx, venueId, orderId, rewardId, opciones)
  if (!combo) throw new BadRequestError('Este premio no es un combo', 'STAMP_REWARD_NOT_COMBO')
  const partes = leerPartes(reward.parts)
  if (!partes) throw new BadRequestError('No se pudo leer el premio; avisa a soporte', 'STAMP_REWARD_PARTS_UNREADABLE')
  const cuenta = await leerCuentaDelPremio(tx, order.id)
  const base = baseDelCanje(order, reward, cuenta, await baseSinPaqueteDeLaCuentaLeidaEnTx(tx, order))
  return { reward, ...valorarCombo(base, reward, cuenta, partes) }
}

/** 🔴 LEALTAD (hz:a8104ac8:D1, Codex r1 #2): anular una venta le devuelve al cliente su premio; repetir la creación de esa venta (misma
 * `externalId`) no puede volver a quemarlo. Una venta anulada es final (founder 3-oct, «como Square y Toast»). */
function rechazarSiCuentaCancelada(order: { status: string; mergedIntoOrderId?: string | null }): void {
  // Codex código r2 · R6: el MISMO texto y código que la guarda del candado (`rechazarSiCuentaAnuladaEnTx`): la vista previa y el canje
  // dicen lo mismo.
  if (order.status === 'CANCELLED' || order.status === 'DELETED') {
    throw new BadRequestError(textoDeCuentaAnulada(order.mergedIntoOrderId), 'ORDER_CANCELLED_NO_EDIT')
  }
}

/** El cliente dueño del premio, o por qué la cuenta no admite premio. Las guardas de la cuenta del canje y de su vista previa. */
function clienteDeLaCuentaParaPremio(order: { paymentStatus: string; customerId: string | null }): string {
  // 🔴 El dinero ya entró: meter un descuento después deja el cobro y la cuenta
  // discrepando, y el corte no cuadra al cerrar el turno.
  // D1 (Codex r6 #2): el abono se decide con los cobros (`rechazarPremioConAbonoOCobro`), no con PARTIAL: devolverlo todo vuelve a dejar.
  if (order.paymentStatus === 'PAID') {
    throw new BadRequestError('No se puede aplicar un premio a una cuenta ya pagada.')
  }
  if (!order.customerId) {
    throw new BadRequestError('La cuenta debe estar vinculada al cliente dueño del premio.')
  }
  return order.customerId
}

/**
 * D1 (Codex r5 #1, r6 #2 y #6): el premio es un descuento de cuenta. Con dinero cobrado (la lectura del saldo, aunque la cabecera vaya
 * atrás) o con la terminal cobrando esa cuenta, ni se canjea ni se ofrece. En el canje va bajo el candado de la cuenta, el mismo de la
 * admisión del cobro; en la vista previa sólo es lectura.
 */
async function rechazarPremioConAbonoOCobro(db: Prisma.TransactionClient, venueId: string, orderId: string): Promise<void> {
  await rechazarSiTieneAbonoEnTx(db, venueId, { id: orderId }, PREMIO_CON_ABONO)
  await rechazarSiHayCobroEnLaTerminal(db, { venueId, orderId }, PREMIO_CON_COBRO_EN_LA_TERMINAL)
}

/** Las guardas del premio (canje y vista previa), con sus textos. */
function revisarPremio(reward: StampReward | null): asserts reward is StampReward {
  if (!reward) throw new NotFoundError('Premio no encontrado')
  // Aviso claro para el caso normal; la garantía de verdad contra el doble canje es
  // el UPDATE condicional del canje (el candado es de la ORDEN, no del premio).
  if (reward.status !== StampRewardStatus.PENDING) {
    throw new BadRequestError('Este premio ya fue canjeado.')
  }
  // Si caduca y aun así se canjea, la fecha de vencimiento es decorativa — y el
  // negocio que puso un plazo descubre que nunca se respetó.
  if (reward.expiresAt && reward.expiresAt.getTime() < Date.now()) {
    throw new BadRequestError('Este premio ya venció.')
  }
}

/**
 * Lo que de verdad baja la cuenta (canje y vista previa), o por qué no. Sin la pieza de la parte, o con partes ilegibles, no se quema
 * nada: el premio sigue por cobrar.
 */
function montoDelCanje(
  calculo: Descuento,
  base: number,
): { discountAmount: number; renglonPremiadoId: string | null; pesos?: Record<string, number> } {
  if ('ilegible' in calculo) throw new BadRequestError('No se pudo leer el premio; avisa a soporte', 'STAMP_REWARD_PARTS_UNREADABLE')
  if ('faltante' in calculo) throw new BadRequestError(calculo.faltante, 'STAMP_REWARD_MISSING_PARTS')
  // 🔴 Tope contra la BASE. Sin él, un premio de $500 sobre una cuenta de $250 deja
  // la orden en negativo: el negocio no sólo regala el consumo, queda debiendo.
  const discountAmount = Math.min(calculo.monto, base)
  // 🔴 Y sobre una cuenta en cero NO se quema. Canjear ahí gastaría el premio sin
  // darle nada al cliente: se pierde un café gratis ya ganado, y sin forma de
  // devolverlo desde el mostrador.
  if (discountAmount <= 0) {
    throw new BadRequestError('Esta cuenta no tiene nada sobre lo que aplicar el premio.')
  }
  return { discountAmount, renglonPremiadoId: calculo.renglonPremiadoId, ...(calculo.pesos ? { pesos: calculo.pesos } : {}) }
}

/**
 * Codex código r1 · H6: la vista previa de un canje (la del MCP). EXACTAMENTE lo que haría `canjearPremioEnTx` ahora mismo, con su cálculo
 * (`PARTES`), su tope y sus guardas, sólo leyendo: ni candado, ni quemar, ni descuento, ni recálculo. Con cualquier guarda, `ok:false`
 * con el texto del canje: nunca se ofrece confirmar algo que el canje rechazaría.
 */
export async function vistaPreviaDelCanjeEnTx(
  db: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  rewardId: string,
): Promise<
  | {
      ok: true
      discountAmount: number
      renglonPremiadoId: string | null
      reward: StampReward
      order: { orderNumber: string; total: Prisma.Decimal; paymentStatus: string }
    }
  /** S6: con un combo, `partes` trae el nombre de cada parte, para enseñarlas sin ofrecer confirmar. */
  | { ok: false; error: string; partes?: string[] }
> {
  try {
    // Ronda 2 de Codex r1: la misma guarda que el canje, en el mismo orden: un pedido en línea con la tarjeta apartada tiene un total fijo.
    await assertCardOrderMoneyFrozenInTx(db, { venueId, orderId }, { soloRebaja: true })
    const order = await db.order.findFirst({
      where: { id: orderId, venueId },
      select: {
        id: true,
        orderNumber: true,
        total: true,
        customerId: true,
        subtotal: true,
        discountAmount: true,
        paymentStatus: true,
        originSystem: true,
        status: true,
        mergedIntoOrderId: true,
        _count: CON_PAQUETE,
      },
    })
    if (!order) throw new NotFoundError('Orden no encontrada')
    rechazarSiCuentaCancelada(order)
    rechazarSiEsImportada(order)
    await rechazarSiEsCuentaDeTarjetas(db, orderId, 'premios de sellos')
    const customerId = clienteDeLaCuentaParaPremio(order)
    // D1 (Codex r6 #6): la vista previa no ofrece lo que el canje va a rechazar.
    await rechazarPremioConAbonoOCobro(db, venueId, orderId)
    const reward = await db.stampReward.findFirst({ where: { id: rewardId, venueId, customerId } })
    revisarPremio(reward)
    // S4: el MCP no canjea un combo; la vista previa tampoco lo ofrece. S6: pero sí enseña sus partes (un combo ilegible, sin ellas).
    if (tieneVariasPartes(reward.parts)) {
      const partes = leerPartes(reward.parts)?.map(p => p.nombre)
      return { ok: false, error: MENSAJE_SOLO_EN_LA_CAJA, ...(partes ? { partes } : {}) }
    }
    const { descuento, base } = await calcularDescuento(db, venueId, order, reward, 'PARTES')
    const { discountAmount, renglonPremiadoId } = montoDelCanje(descuento, base)
    return {
      ok: true,
      discountAmount,
      renglonPremiadoId,
      reward,
      order: { orderNumber: order.orderNumber, total: order.total, paymentStatus: order.paymentStatus },
    }
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500) return { ok: false, error: error.message }
    throw error
  }
}

/** Señal interna del simulacro de `vistaPreviaDelCanje`: lleva lo que hizo el canje y deshace su transacción. */
class SimulacroDelCanje extends Error {
  constructor(
    readonly hecho: Pick<Awaited<ReturnType<typeof canjearPremioEnTx>>, 'reward' | 'discountAmount' | 'baja' | 'renglonPremiadoId'>,
  ) {
    super('simulacro del canje')
  }
}

/**
 * D1 (dirección A, Codex r2 #8): la vista previa del MCP. Primero las guardas de siempre (`vistaPreviaDelCanjeEnTx`, sólo leyendo, con sus
 * textos); luego el MISMO canje dentro de una transacción que se deshace siempre, para enseñar lo que de verdad hará: la pieza, el premio
 * y cuánto BAJA la cuenta tras el recálculo (con un 10 % de cuenta, «Pay $70» baja $63). Sin predicción aparte: es el canje. El canje no
 * escribe nada fuera de la base (su bitácora y su aviso van después del commit), así que deshacerlo no deja rastro.
 */
export async function vistaPreviaDelCanje(
  venueId: string,
  orderId: string,
  rewardId: string,
): Promise<
  | (Extract<Awaited<ReturnType<typeof vistaPreviaDelCanjeEnTx>>, { ok: true }> & { baja: number })
  | { ok: false; error: string; partes?: string[] }
> {
  const vista = await vistaPreviaDelCanjeEnTx(prisma, venueId, orderId, rewardId)
  if (!vista.ok) return vista
  try {
    await withDeadlockRetry(
      async tx => {
        throw new SimulacroDelCanje(await canjearPremioEnTx(tx, venueId, orderId, rewardId, { origen: { tipo: 'MCP' } }))
      },
      { etiqueta: 'vistaPreviaDelCanje', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    if (error instanceof SimulacroDelCanje) {
      // Codex r3 #7: la versión del premio (nombre, `updatedAt`) es la que leyó ESTE simulacro, la misma de su pieza y su baja.
      const { reward, discountAmount, baja, renglonPremiadoId } = error.hecho
      return { ...vista, reward, discountAmount, renglonPremiadoId, baja }
    }
    if (error instanceof AppError && error.statusCode < 500) return { ok: false, error: error.message }
    throw error
  }
  throw new Error('El simulacro del canje no se deshizo')
}

/** Lo que un premio haría en una cuenta si se canjeara AHORA (`premiosEnLaCuentaEnTx`). */
export interface PremioEnLaCuenta {
  /** Pesos: lo que el canje descontaría, con su mismo tope a lo que le queda a la cuenta. 0 = el canje lo rechazaría. */
  monto: number
  /** El renglón donde cae (sólo producto gratis de una parte: un combo cae en varios). */
  renglonId: string | null
  /** «Agrega … para usar el premio» cuando falta la pieza de su parte. */
  faltante: string | null
  /** Partes que no se pueden leer: el canje lo rechaza (`STAMP_REWARD_PARTS_UNREADABLE`). */
  ilegible: boolean
}

/**
 * D8 + Codex código r1 · H8 (tienda híbrida): qué haría cada premio si se canjeara AHORA en esta cuenta, sin canjearlo: el MISMO cálculo
 * del canje con `PARTES` y su tope, sólo leyendo (ni candado, ni quemar, ni descuento, ni recálculo). Una sola lectura de los premios,
 * de la cuenta y de sus renglones para TODOS (antes, unas 4 lecturas por premio dentro de la simulación de 800 ms). Un premio que no es
 * de este negocio, o una cuenta que no existe, no sale en el mapa.
 */
export async function premiosEnLaCuentaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  rewardIds: string[],
): Promise<Map<string, PremioEnLaCuenta>> {
  const vistos = new Map<string, PremioEnLaCuenta>()
  if (rewardIds.length === 0) return vistos
  const premios = await tx.stampReward.findMany({
    where: { id: { in: rewardIds }, venueId },
    select: { id: true, rewardType: true, rewardValue: true, parts: true },
    take: rewardIds.length,
  })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { id: true, subtotal: true, discountAmount: true, _count: CON_PAQUETE },
  })
  if (!order) return vistos
  const cuenta = premios.some(p => p.rewardType === StampRewardType.FREE_PRODUCT) ? await leerCuentaDelPremio(tx, order.id) : null
  const sinPaquete = await baseSinPaqueteDeLaCuentaLeidaEnTx(tx, order)
  for (const premio of premios) {
    const base = baseDelCanje(order, premio, cuenta, sinPaquete)
    const calculo = descuentoDelPremio(base, premio, 'PARTES', cuenta)
    if ('ilegible' in calculo) {
      // Sólo leer: la cotización de la tienda pasa por aquí en cada carrito. El canje, que es el que de verdad se rechaza, grita con `error`.
      logger.warn('Premio de sellos con partes ilegibles: la lectura lo deja sin pieza (el canje lo rechaza)', {
        venueId,
        rewardId: premio.id,
      })
      vistos.set(premio.id, { monto: 0, renglonId: null, faltante: null, ilegible: true })
    } else if ('faltante' in calculo) {
      vistos.set(premio.id, { monto: 0, renglonId: null, faltante: calculo.faltante, ilegible: false })
    } else {
      const monto = Math.max(0, Math.min(calculo.monto, base))
      // Un combo cae en varios renglones: no se nombra uno solo («Va en tu …»).
      const renglonId = monto > 0 && !tieneVariasPartes(premio.parts) ? calculo.renglonPremiadoId : null
      vistos.set(premio.id, { monto, renglonId, faltante: null, ilegible: false })
    }
  }
  return vistos
}

/**
 * Lo de después del commit de un canje: su bitácora y el aviso a la tarjeta del cliente. Fire-and-forget: un fallo de auditoría
 * no puede deshacer un canje que ya ocurrió.
 */
export function avisarPremioCanjeado(
  venueId: string,
  orderId: string,
  rewardId: string,
  reward: Pick<StampRewardCanjeado, 'customerId' | 'rewardType' | 'rewardLabel'>,
  discountAmount: number,
  staffId?: string,
  /** S5: las partes que la clienta dejó («Usar sin …»), para la bitácora. */
  partesSinUsar?: ParteSinUsar[],
): void {
  // Un premio es producto que sale sin cobrarse. Sin registro no hay forma de
  // revisar por qué el inventario no cuadra al cierre. Fire-and-forget: un fallo de
  // auditoría no puede deshacer un canje que ya ocurrió.
  void logAction({
    action: 'STAMP_REWARD_REDEEMED',
    entity: 'StampReward',
    entityId: rewardId,
    staffId,
    venueId,
    data: {
      orderId,
      customerId: reward.customerId,
      rewardType: reward.rewardType,
      rewardLabel: reward.rewardLabel,
      discountAmount,
      ...(partesSinUsar?.length ? { partesSinUsar } : {}),
    },
  })

  // El premio se fue de su cartilla: su tarjeta tiene que dejar de ofrecerlo.
  void notifyCustomerPassUpdated(venueId, reward.customerId)
}

export async function redeemStampReward(
  venueId: string,
  orderId: string,
  rewardId: string,
  options: RedeemStampRewardOptions,
): Promise<RedeemStampRewardResult> {
  // 🔴 La ORDEN se bloquea antes que el premio (Order → StampReward, el mismo orden que el cobro y la lealtad), todo
  // lo que decide el canje —estado, cliente, base, tope y el artículo gratis— se lee bajo ese candado con la MISMA
  // transacción, y quemar + descontar + recalcular van juntos: si algo falla después de quemar, el rollback devuelve
  // el premio a PENDING y la cuenta queda como estaba.
  const { reward, discountAmount, totals } = await withDeadlockRetry(
    tx =>
      canjearPremioEnTx(tx, venueId, orderId, rewardId, {
        origen: options.origen,
        descuentoEsperado: options.descuentoEsperado,
        bajaEsperada: options.bajaEsperada,
        renglonEsperado: options.renglonEsperado,
        versionEsperada: options.versionEsperada,
        generacionEsperada: options.generacionEsperada,
      }),
    {
      etiqueta: 'redeemStampReward',
      ...ORDER_LOCK_WAIT_BUDGET,
    },
  )

  avisarPremioCanjeado(venueId, orderId, rewardId, reward, discountAmount, options.staffId, partesSinUsarDe(options.origen))

  return { discountAmount, rewardLabel: reward.rewardLabel, order: totals }
}

/**
 * Devuelve el premio detrás de un `OrderDiscount` cuando ese descuento se quita de la
 * cuenta.
 *
 * 🔴 DINERO en la dirección contraria. Sin esto, el cliente pagó su cartilla completa
 * —siete visitas— por un descuento que ya no existe, y desde el mostrador no hay forma
 * de devolvérselo. Es el espejo exacto de `refundLoyaltyForOrderDiscount`, que ya hace
 * lo mismo con los puntos.
 *
 * Corre DENTRO de la transacción de quien llama, para que la fila del descuento y el
 * premio se muevan juntos: si se separan, un fallo a medias deja al cliente sin
 * descuento y sin premio.
 *
 * Es un no-op silencioso para los descuentos normales, que son la inmensa mayoría.
 */
export async function refundStampRewardForOrderDiscount(
  tx: TxConReintento,
  venueId: string,
  row: { id: string },
): Promise<{ rewardId: string; customerId: string; rewardLabel: string } | null> {
  const reward = await tx.stampReward.findFirst({
    where: { orderDiscountId: row.id, venueId },
    select: { id: true, customerId: true, rewardLabel: true, stampCardId: true },
  })
  if (!reward) return null

  // 🔴 D3 (21-oct, «A, como Square»): mientras estuvo canjeado, una devolución pudo quitarle un sello a su cartilla (lo
  // cobrado no se quita). Si ya no está llena, el premio NO vuelve a estar por cobrar sin sus sellos: se cancela y la
  // cartilla se reabre; al volver a llenarla, el mismo premio se reactiva (D1).
  // Y se decide con la FILA del PREMIO bloqueada (Codex D3-r2 #1, r3 y r4): la devolución toma esa misma fila antes de
  // restarle el sello a una cartilla llena y vuelve a mirar el premio, así que las dos van en fila. Sin esto, una devolución
  // simultánea restaba el sello entre esta lectura y esta escritura y el premio quedaba por cobrar sin respaldo. Ni el
  // candado del cliente ni la fila de la cartilla: con la fila de la cuenta en la mano, los dos cerraban un círculo.
  await tx.$queryRaw`SELECT id FROM "StampReward" WHERE id = ${reward.id} FOR UPDATE`
  const cartilla = await tx.stampCard.findUnique({
    where: { id: reward.stampCardId },
    select: { id: true, stampsEarned: true, stampsRequired: true },
  })
  const respaldado = !!cartilla && cartilla.stampsEarned >= cartilla.stampsRequired

  // 🔴 Los tres campos JUNTOS. Dejar `redeemedAt` o el vínculo al descuento haría que
  // el premio se vea disponible pero arrastrando el rastro de un canje que ya no
  // ocurrió — y `orderDiscountId` es único, así que el rastro viejo impediría
  // canjearlo otra vez sobre una cuenta distinta.
  await tx.stampReward.update({
    where: { id: reward.id },
    data: { status: respaldado ? StampRewardStatus.PENDING : StampRewardStatus.CANCELLED, redeemedAt: null, orderDiscountId: null },
  })
  if (!respaldado && cartilla) {
    await tx.stampCard.update({ where: { id: cartilla.id }, data: { completedAt: null } })
  }

  await encolarAvisoDeTarjetaEnTx(tx, { venueId, customerId: reward.customerId, motivo: 'PREMIO_DEVUELTO' })
  return { rewardId: reward.id, customerId: reward.customerId, rewardLabel: reward.rewardLabel }
}
