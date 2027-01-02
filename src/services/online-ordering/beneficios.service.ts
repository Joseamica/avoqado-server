// src/services/online-ordering/beneficios.service.ts
/**
 * Tienda híbrida, parte 2 (S10, P2-4): el cotizador conoce a la clienta. Con sesión, la cotización aplica lo que la caja ya aplica
 * (descuentos automáticos, de grupo y asignados) y lo que ella elige usar (cupón, premio de sellos, puntos), en el orden fijo de la
 * parte 2: motor → cupón → premio → puntos.
 *
 * Una sola cadena, `aplicarBeneficiosEnTx`, en dos modos:
 * - **estricto** (crear el folio, S11): cualquier canje elegido que falle lanza `BENEFIT_UNAVAILABLE`; toma los candados como la caja
 *   (asesor del cupón → una pasada ascendente de `Discount` → premio → `Customer`, «Orden de candados de la parte 2»).
 * - **tolerante** (cotizar): cada canje en su `SAVEPOINT`; lo que ya no está sale en `descartados`. Es una SIMULACIÓN que se deshace:
 *   no aparta ni bloquea nada compartido (R9). Ni asesor del cupón, ni pasada de contadores de `Discount`; los límites de uso se leen
 *   sin candado y la memoria de usos propios del motor reemplaza el contador que no escribe (R9''). Sólo bloquea filas nuevas (la cuenta
 *   provisional) y de la propia clienta (su premio, su `Customer`). Los `FOR KEY SHARE` implícitos de las llaves foráneas sobre filas
 *   compartidas (`Venue`, `Product`, `Modifier`, `Discount`, `CouponCode`) son compatibles con los incrementos y candados de la caja.
 *
 * Garantía (R1'''): cotización = modo estricto, por construcción: el mismo código, el mismo orden y los mismos helpers de la caja con
 * su default (sin aritmética propia). Sus imprecisiones de centavo o de punto son deuda de BASE (`hz:dcc49fe5:D2`), no de aquí.
 */
import cuid from 'cuid'
import { Prisma, StampRewardStatus, StampRewardType } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { buildDatasourceUrl } from '@/utils/datasourceUrl'
import { isDeadlockError, isModelLockTimeoutError, withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { aplicarDescuentosDelMotorEnTx } from '@/services/dashboard/discountEngine.service'
import { apartarCupon, bloquearDescuentoDelCupon, cuponDeLaVenta, ligarCupon, montoDelCupon } from '@/services/shared/cuponDeLaVenta'
import { canjearPremioEnTx, premiosEnLaCuentaEnTx } from '@/services/wallet/redeemStampReward.service'
import { tieneVariasPartes } from '@/services/wallet/partesDelPremio'
import { utcTs } from '@/utils/sqlDates'
import { puntosQueSeCanjean, redeemPointsToOrderInTransaction } from '@/services/mobile/loyalty.mobile.service'
import { comoJson, leerReparto, nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { conservarDescuentoHistorico, sincronizarRepartos } from '@/services/shared/repartoDescuentoTx'
import { CON_PAQUETE, baseDelCanjeDePuntos, baseSinPaqueteDeLaCuentaEnTx } from '@/services/shared/baseSinPaqueteTx'
import { baseDeCargos, recalcularCargosPorServicio } from '@/services/shared/serviceCharges'
import { computeStoredOrderTotal } from '@/services/shared/orderBalance'
import { devolverUsoDelDescuentoEnTx } from '@/services/shared/usoDelDescuento'
import type { LogActionParams } from '@/services/dashboard/activity-log.service'
import { cubreElProducto } from '@/services/credits/coberturaDelSaldo'
import { premiosParaLaTienda } from '@/services/loyalty/loGanado.service'
import { repartir, saldosParaPedir } from '@/services/credits/paqueteDelPedido'
import { crearCuentaDelPedidoEnTx, toQuoteSnapshot } from './order.service'
import { cubrir, quoteCart, type CartItemInput, type CreditosDelRenglon, type QuoteResult } from './quote.service'

export type BeneficioElegido = 'CUPON' | 'PREMIO' | 'PUNTOS'
export interface EleccionDeBeneficios {
  premioId?: string
  puntos?: number
  cupon?: string
}
export interface BeneficioAplicado {
  tipo: 'DESCUENTO' | 'CUPON' | 'PREMIO' | 'PUNTOS'
  nombre: string
  monto: Prisma.Decimal
  orderDiscountId: string
  /** D8: sólo PREMIO de producto gratis: el índice (desde 0) del renglón del carrito donde cae, como `lineIndex` de los avisos. */
  lineIndex?: number
  /** hz:8095744c:D14: sólo PREMIO de varias partes, en lugar de `lineIndex`: cada renglón que regala y cuánto. */
  renglones?: Array<{ lineIndex: number; monto: Prisma.Decimal }>
}
/** Un premio por cobrar de la clienta, tal como lo lee la oferta (la simulación decide cuál aplica a la cuenta). */
export interface PremioOfrecible {
  id: string
  etiqueta: string
  rewardType: StampRewardType
}
export interface OfertaDeBeneficios {
  /**
   * D8: `lineIndex` = el renglón del carrito donde caería si lo usa («Va en tu Latte»); sólo de producto gratis, y sólo al cotizar.
   * Codex código r1 · H7: al cotizar, sólo un premio que APLICA a esta cuenta (el elegido ya aplicado, o el más viejo que aplica): la
   * tienda publicada invita a usar lo que viene aquí. Sin cuenta con qué comparar (`ofertaDeBeneficios`), el más viejo.
   */
  premio: { id: string; etiqueta: string; lineIndex?: number } | null
  /**
   * Codex código r1 · H7 (aditivo, opcional, sólo al cotizar): el premio que se usaría si la clienta agrega su pieza («Agrega Café para
   * usar el premio»): el ELEGIDO al que le falta (que sigue en `descartados`, como siempre) o, si ninguno aplica, el más viejo incompleto.
   * Nunca uno con partes ilegibles ni uno de % o monto fijo (esos no tienen pieza que agregar). Para un widget futuro; el publicado no lo lee.
   */
  premioPorCompletar?: { premioId: string; nombre: string; faltante: string }
  /**
   * `maxPuntos` = lo que alcanza su saldo, sin mirar el pedido. `usables` (sólo al cotizar, opcional) = lo que el canje de verdad
   * usaría y descontaría si pide `maxPuntos`, en el punto de la cadena de los puntos (tras motor, cupón y premio elegidos), con la
   * regla del canje (`puntosQueSeCanjean`). `monto` 0 = ya no cabe: el canje lo rechazaría.
   */
  puntos: {
    saldo: number
    minimo: number
    valorPorPunto: number
    maxPuntos: number
    usables?: { puntos: number; monto: number }
  } | null
  cupon: boolean
}
/** La cotización de hoy y, con sesión, lo de los beneficios. Sin sesión, ningún campo nuevo (como hoy). */
export interface QuoteConBeneficios extends QuoteResult {
  totalConBeneficios?: Prisma.Decimal
  aplicados?: BeneficioAplicado[]
  oferta?: OfertaDeBeneficios
  descartados?: BeneficioElegido[]
  /** `false` = no se simuló (sin lugar, candado o tiempo agotado, o pool desconocido): la tienda dice que se calculan al pedir. */
  beneficios?: { calculados: boolean }
  /** S11 (Codex r8): `false` = `aplicados` llegó al tope (`MAX_APLICADOS`): `toPublicQuote` nunca lo publica (sale degradada). */
  aplicadosCompletos?: false
  /** hz:a5bfc2b4:D1: por el lugar del renglón en el carrito, lo que la tienda le dice de sus paquetes. */
  creditos?: Map<number, CreditosDelRenglon>
}

export const BENEFIT_UNAVAILABLE = 'BENEFIT_UNAVAILABLE'

/**
 * Tope del desglose `aplicados` (r5 #2, r6). Nada se trunca en silencio: si la cuenta trae más filas, la cadena lo dice
 * (`aplicadosCompletos: false` y el conteo) y la cotización entera degrada a `calculados:false` (o todo o nada). ponytail: 500 filas
 * de una cuenta nueva (el motor apila automáticos sin máximo); si un negocio llega a tantas, paginar el desglose.
 */
export const MAX_APLICADOS = 500

/**
 * R8''': ⌊pool / 6⌋ simulaciones a la vez en todo el servidor, con el `connection_limit` EXPLÍCITO de la URL que recibió el mismo
 * Prisma (`buildDatasourceUrl`). Sin él (p. ej. `pgbouncer=true` sin límite) no se sabe cuántas conexiones hay: cero.
 */
export function topeGlobalDeSimulaciones(url: string | undefined): number {
  const limite = Number(url?.match(/[?&]connection_limit=(\d+)/)?.[1] ?? 0)
  return Number.isInteger(limite) && limite > 0 ? Math.floor(limite / 6) : 0
}

/**
 * Los techos de la simulación (R5'', R8'''). Mutables sólo para las pruebas, como `REINTENTO_POR_INTERBLOQUEO`.
 * ponytail: 2 por negocio y ⌊pool / 6⌋ en todo el servidor, semáforo en memoria (una sola instancia, sin Redis) y espera de 300 ms; al
 * llenarse, la cotización sale sin beneficios (`calculados:false`). Subirlos sólo midiendo la espera de conexión de los cobros (P2024 y
 * el `[query-guard]` del log) con la tienda cotizando. La MISMA clienta que cobra en caja en ese instante puede esperar lo que dure su
 * cotización (su premio y su `Customer`): a lo más `transaccion.timeout`.
 */
export const SIMULACION = {
  porNegocio: 2,
  global: topeGlobalDeSimulaciones(buildDatasourceUrl()),
  esperaPorLugarMs: 300,
  /** Higiene, no garantía (R5''): la garantía para la caja de otra clienta es que la simulación no toma sus candados (R9). */
  transaccion: { maxWait: 300, timeout: 800 },
}
if (SIMULACION.global === 0) {
  logger.warn(
    '⚠️ [OnlineOrdering] la tienda NO cotiza beneficios: la URL de la base no declara un connection_limit de 6 o más (o no se puede saber el pool, p. ej. pgbouncer sin límite); se calculan al pedir',
    { tope: SIMULACION.global },
  )
}

// ── canjes ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Un rechazo de NEGOCIO del canje (un 4xx con el texto de la caja) pasa a `BENEFIT_UNAVAILABLE`; cualquier otro error sube tal cual. */
function comoNoDisponible(error: unknown, cual: BeneficioElegido): AppError {
  if (error instanceof AppError && error.code === BENEFIT_UNAVAILABLE) return error
  if (error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500) {
    return new AppError(error.message, 409, true, BENEFIT_UNAVAILABLE, { cual })
  }
  throw error
}

/** Lo que devuelve un canje tolerante que la caja rechazó (queda en `descartados`). */
const DESCARTADO = Symbol('descartado')

/**
 * Un canje elegido. Estricto: su rechazo de negocio es `BENEFIT_UNAVAILABLE`. Tolerante: corre en su `SAVEPOINT` (el patrón de
 * `paymentEffects.service.ts`); si la caja lo rechaza, `ROLLBACK TO SAVEPOINT` y devuelve `DESCARTADO`. 🔴 Una traba (40P01), un
 * candado o tiempo vencidos (55P03, 57014, P2028) NO se atrapan aquí: suben y abortan la simulación entera; `withDeadlockRetry` repite
 * sólo la traba. Seguir tras un `ROLLBACK TO SAVEPOINT` de una víctima mostraría como «descartado» un beneficio que sí estaba (R63).
 * S11 (R7): devuelve lo que devolvió el canje, para su bitácora.
 */
async function canjear<T>(
  tx: TxConReintento,
  cual: BeneficioElegido,
  tolerante: boolean,
  fn: () => Promise<T>,
): Promise<T | typeof DESCARTADO> {
  if (!tolerante) {
    try {
      return await fn()
    } catch (error) {
      throw comoNoDisponible(error, cual)
    }
  }
  const punto = `beneficio_${cual.toLowerCase()}`
  await tx.$executeRawUnsafe(`SAVEPOINT ${punto}`)
  let resultado: T | typeof DESCARTADO
  try {
    resultado = await fn()
  } catch (error) {
    comoNoDisponible(error, cual)
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${punto}`)
    resultado = DESCARTADO
  }
  await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${punto}`)
  return resultado
}

/**
 * El cupón sobre la cuenta ya armada: se valida y se aparta con las piezas de la caja (`cuponDeLaVenta`, `apartarCupon`, `ligarCupon`)
 * y se monta como en una cuenta abierta (`applyCouponCode` de la TPV): sobre lo que queda tras el motor, con su tope en el reparto, y
 * los totales con la regla compartida. En la simulación `apartarCupon` va sin candado y con los usos propios del motor (R9'').
 */
async function aplicarCuponEnTx(
  tx: TxConReintento,
  c: {
    venueId: string
    orderId: string
    customerId: string
    codigo: string
    simulacion: boolean
    usosPropios: ReadonlyMap<string, number>
    yaPuesto?: boolean
  },
): Promise<{ discountId: string; couponCodeId: string; monto: number }> {
  const order = await tx.order.findFirst({
    where: { id: c.orderId, venueId: c.venueId },
    select: {
      subtotal: true,
      discountAmount: true,
      taxAmount: true,
      tipAmount: true,
      paidAmount: true,
      contratoDePrecio: true,
      status: true,
      // hz:433063d4:D18: ¿trae paquete? En esta misma consulta: sin paquete, el cupón no lee nada más.
      _count: CON_PAQUETE,
    },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')
  // Con paquete en el folio, el cupón (su mínimo y su monto) se mide sobre lo que no es paquete.
  const sinPaquete = order._count?.items ? await baseSinPaqueteDeLaCuentaEnTx(tx, c.orderId) : null
  const hoy = Math.round(Math.max(0, Number(order.subtotal) - Number(order.discountAmount)) * 100) / 100
  const queda = sinPaquete === null ? hoy : Math.min(hoy, sinPaquete / 100)
  const cupon = await cuponDeLaVenta(tx, c.venueId, c.codigo, queda, c.customerId, { yaPuesto: c.yaPuesto })
  // R2: lo que en caja pide autorización (aprobación de gerente o el permiso de cortesía) no se aplica desde la tienda: nadie lo autoriza.
  if (cupon.discount.requiresApproval || cupon.discount.type === 'COMP') {
    throw new BadRequestError('Este cupón se aplica en caja con autorización del negocio.')
  }
  await apartarCupon(tx, c.venueId, cupon, c.customerId, {
    conCandado: !c.simulacion,
    usosPropios: c.simulacion ? (c.usosPropios.get(cupon.discount.id) ?? 0) : 0,
  })
  const monto = montoDelCupon(cupon.discount, queda)
  if (monto <= 0) throw new BadRequestError('La cuenta ya está completamente descontada; no se puede aplicar otro descuento.')

  await conservarDescuentoHistorico(tx, c.orderId, order.discountAmount)
  await tx.orderDiscount.create({
    data: ligarCupon(
      {
        orderId: c.orderId,
        type: cupon.discount.type,
        value: cupon.discount.value,
        name: cupon.discount.name,
        amount: monto,
        taxReduction: 0,
        isAutomatic: false,
        // Como la TPV: % de lo que queda ⇒ fila de CUENTA; el tope del catálogo viaja en el reparto (R6, también 0).
        reparto: comoJson(
          nuevoRepartoDeCuenta({
            conPromociones: true,
            tope:
              cupon.discount.type === 'PERCENTAGE' && cupon.discount.maxDiscountAmount != null
                ? Number(cupon.discount.maxDiscountAmount)
                : null,
          }),
        ),
      },
      cupon,
    ),
  })
  const sincronizado = await sincronizarRepartos(tx, c.orderId)
  const descuento = Number(order.discountAmount) + monto
  const cargos = await recalcularCargosPorServicio(tx, c.orderId, baseDeCargos(order.subtotal, descuento))
  const total = computeStoredOrderTotal({
    subtotal: order.subtotal,
    discountAmount: descuento,
    contratoDePrecio: order.contratoDePrecio,
    taxAmount: new Prisma.Decimal(order.taxAmount).plus(sincronizado.impuestoDevuelto),
    status: order.status,
    serviceChargeAmount: cargos,
    tipAmount: order.tipAmount,
  }).toNumber()
  await tx.order.update({
    where: { id: c.orderId },
    data: {
      discountAmount: descuento,
      serviceChargeAmount: cargos,
      total,
      remainingBalance: Math.max(0, total - Number(order.paidAmount)),
    },
  })
  return { discountId: cupon.discount.id, couponCodeId: cupon.id, monto }
}

/**
 * La cadena de beneficios sobre una cuenta NUEVA de la clienta, en la transacción de quien la crea (EN_TX: no abre otra). Orden fijo:
 * (asesor del cupón, sólo estricto) → motor → cupón → premio → puntos. `total` y `aplicados` se LEEN de la cuenta al final (R1): son los
 * que dejó el último recálculo de la caja, nunca una suma de pasos. Nunca escribe ni bloquea `WalletPass` (R55 a): la fila de la bandeja
 * del premio la deja `canjearPremioEnTx` y se deshace con lo demás.
 */
export async function aplicarBeneficiosEnTx(
  tx: TxConReintento,
  i: {
    venueId: string
    orderId: string
    customerId: string
    eleccion: EleccionDeBeneficios
    /** hz:2eb4740a:D4: el pedido ya se hizo con este cupón (tarjeta autorizada o «Ya llegó») y ahí se miró su horario: aquí ya no lo rechaza. */
    cuponYaPuesto?: true
  },
  opciones: { tolerante?: true; premiosOfrecidos?: PremioOfrecible[]; puntosOfrecidos?: number } = {},
): Promise<{
  total: Prisma.Decimal
  aplicados: BeneficioAplicado[]
  descartados: BeneficioElegido[]
  /** Sólo si la cuenta trae más de `MAX_APLICADOS` filas: el desglose llega hasta el tope y aquí va el conteo real (r5 #2). */
  aplicadosCompletos?: false
  aplicadosTotal?: number
  /** S11 (Codex r8): el premio elegido quedó canjeado en esta cuenta. Se sabe por su fila, no por el desglose (que puede ir recortado). */
  premio: boolean
  /** D8: sólo al cotizar con `premiosOfrecidos` y sin premio elegido aplicado: el renglón del carrito donde caería el premio ofrecido. */
  premioOfrecidoEn?: number
  /**
   * Sólo al cotizar con `premiosOfrecidos` y sin premio elegido aplicado: el más viejo que APLICA a la cuenta (H7: nunca uno que no
   * aplica; si ninguno aplica, no viene).
   */
  premioOfrecido?: { id: string }
  /**
   * H7, sólo al cotizar: el premio que aplicaría con su pieza: el ELEGIDO al que le falta (además de salir en `descartados`) o, si ninguno
   * aplica, el más viejo incompleto.
   */
  premioPorCompletar?: { id: string; faltante: string }
  /** Sólo al cotizar con `puntosOfrecidos`: lo que el canje usaría de esos puntos en este punto de la cadena (`puntosQueSeCanjean`). */
  puntosUsables?: { puntos: number; monto: number }
  /**
   * S11 (R7): sólo en estricto, la bitácora de cada canje real (la del motor y las de los envoltorios públicos del cupón, el premio y
   * los puntos). Quien crea el folio la escribe con su `tx`: un intento revertido se lleva sus filas.
   */
  auditorias?: LogActionParams[]
  /** hz:6d7988af:D8, sólo al cotizar: el cupón quedó en $0 y la cuenta se regresó a antes del motor; hay que cotizar otra vez sin él. */
  cuponEnCero?: true
}> {
  const { venueId, orderId, customerId, eleccion } = i
  const simulacion = opciones.tolerante === true
  const descartados: BeneficioElegido[] = []
  // R3 y R4: el programa se lee SIN crearlo (nunca `getOrCreateLoyaltyConfig`).
  const config = await tx.loyaltyConfig.findUnique({ where: { venueId } })
  const codigo = eleccion.cupon?.trim().toUpperCase() || null

  // Codex plan2-r2 #1: en estricto, el asesor del cupón va ANTES que toda fila `Discount`, como su canje (`canjearCuponEnTx`); el
  // código se resuelve sólo leyendo. R9: cotizar no lo toma.
  const descuentoDelCupon =
    codigo && !simulacion
      ? ((await tx.couponCode.findFirst({ where: { code: codigo, discount: { venueId } }, select: { discountId: true } }))?.discountId ??
        null)
      : null
  if (descuentoDelCupon) await bloquearDescuentoDelCupon(tx, descuentoDelCupon)
  // hz:6d7988af:D8: al cotizar con cupón, un punto de regreso por si al final queda en $0 (abajo): entonces se cotiza otra vez SIN él.
  const regresoSinCupon = simulacion && codigo !== null
  if (regresoSinCupon) await tx.$executeRawUnsafe('SAVEPOINT beneficios_sin_cupon')

  const motor = await aplicarDescuentosDelMotorEnTx(tx, {
    venueId,
    orderId,
    bloquearTambien: descuentoDelCupon ? [descuentoDelCupon] : [],
    simulacion,
  })
  // R9'': sólo los incrementos de `Discount.currentUses` que el motor NO escribió en la simulación (nacen en cada intento).
  const usosPropios = new Map<string, number>()
  if (simulacion) for (const d of motor.applied) usosPropios.set(d.discountId, (usosPropios.get(d.discountId) ?? 0) + 1)

  const auditorias: LogActionParams[] = [...motor.audits]
  const auditoria = (action: string, entity: string, entityId: string, data: Prisma.InputJsonValue): LogActionParams => ({
    staffId: null,
    venueId,
    action,
    entity,
    entityId,
    data,
  })

  if (codigo) {
    const r = await canjear(tx, 'CUPON', simulacion, () =>
      aplicarCuponEnTx(tx, { venueId, orderId, customerId, codigo, simulacion, usosPropios, yaPuesto: i.cuponYaPuesto }),
    )
    if (r === DESCARTADO) descartados.push('CUPON')
    else {
      const data = { discountId: r.discountId, couponCodeId: r.couponCodeId, amount: r.monto, source: 'coupon' }
      auditorias.push(auditoria('DISCOUNT_APPLIED', 'Order', orderId, data))
    }
  }
  // D8: el renglón donde cae el premio (el que P11 eligió al canjearlo) o, al cotizar sin elegirlo, donde caería: en ESTE punto de la
  // cadena (tras motor y cupón, antes de los puntos), sólo leyendo.
  let renglonDelPremio: string | null = null
  let premioDeVariasPartes = false
  let renglonOfrecido: string | null = null
  let premioOfrecido: { id: string } | undefined
  let premioPorCompletar: { id: string; faltante: string } | undefined
  // Tarjeta de sellos fase 1: el premio ELEGIDO al que le falta su pieza dice qué agregar (H7: `premioPorCompletar`) y, para no cambiarle
  // nada al widget publicado, SIGUE apuntándose en `descartados` (objeto, no `let`: lo asigna un cierre y TypeScript no lo sigue).
  const sinPieza: { texto?: string } = {}
  if (eleccion.premioId) {
    const premioId = eleccion.premioId
    const r = await canjear(tx, 'PREMIO', simulacion, async () => {
      // hz:be99f328:D42: sólo la tarjeta de sellos; el interruptor de PUNTOS (`active`) no la apaga.
      if (!(await premiosParaLaTienda(venueId, config))) throw new BadRequestError('La tarjeta de sellos no está activa en este negocio.')
      try {
        return await canjearPremioEnTx(tx, venueId, orderId, premioId, { origen: { tipo: 'TIENDA' } })
      } catch (error) {
        if (error instanceof AppError && error.code === 'STAMP_REWARD_MISSING_PARTS') sinPieza.texto = error.message
        throw error
      }
    })
    if (r === DESCARTADO) {
      // 🔴 Compatibilidad: el widget publicado pinta «premio aplicado» con `elegido && !descartados.includes('PREMIO')`; sin esta marca
      // enseñaría el premio puesto con un total que no lo trae. El texto de qué agregar viaja aparte, en un campo nuevo y opcional.
      descartados.push('PREMIO')
    } else {
      premioDeVariasPartes = tieneVariasPartes(r.reward?.parts)
      renglonDelPremio = premioDeVariasPartes ? null : (r.renglonPremiadoId ?? null)
      // La misma de `avisarPremioCanjeado` (redeemStampReward.service.ts).
      const data = {
        orderId,
        customerId,
        rewardType: r.reward?.rewardType ?? null,
        rewardLabel: r.reward?.rewardLabel ?? null,
        discountAmount: r.discountAmount,
      }
      auditorias.push(auditoria('STAMP_REWARD_REDEEMED', 'StampReward', premioId, data))
    }
  }
  // Codex código r1 · H7: al cotizar sin un premio elegido APLICADO (no eligió, o el elegido se descartó), cuál de los demás SÍ aplica a la
  // cuenta, sólo leyendo; el elegido no se vuelve a ofrecer. El que aplicaría con su pieza: el elegido sin pieza o el más viejo incompleto.
  if (simulacion && (!eleccion.premioId || descartados.includes('PREMIO'))) {
    const candidatos = (opciones.premiosOfrecidos ?? []).filter(p => p.id !== eleccion.premioId)
    const elegido =
      candidatos.length > 0 ? await elegirPremioQueAplica(tx, venueId, orderId, candidatos) : { aplica: null, porCompletar: null }
    if (elegido.aplica) {
      premioOfrecido = { id: elegido.aplica.id }
      renglonOfrecido = elegido.aplica.renglonId
    }
    const porCompletar = sinPieza.texto !== undefined && eleccion.premioId ? { id: eleccion.premioId, faltante: sinPieza.texto } : null
    premioPorCompletar = porCompletar ?? (elegido.aplica ? undefined : (elegido.porCompletar ?? undefined))
  }
  // W7 (puntos usables): en ESTE punto de la cadena (tras motor, cupón y premio; antes de los puntos), sólo leyendo, cuántos de los
  // puntos ofrecidos usaría el canje y cuánto bajarían, con su misma regla y la misma base que él lee.
  let puntosUsables: { puntos: number; monto: number } | undefined
  if (simulacion && opciones.puntosOfrecidos && config?.active) {
    const cuenta = await tx.order.findFirst({
      where: { id: orderId, venueId },
      select: { id: true, subtotal: true, discountAmount: true, _count: CON_PAQUETE },
    })
    if (cuenta) {
      // hz:433063d4:D18: la misma base que el canje (con paquete en el folio, lo que no es paquete).
      const base = await baseDelCanjeDePuntos(tx, cuenta)
      puntosUsables = puntosQueSeCanjean(opciones.puntosOfrecidos, config.redemptionRate.toNumber(), base)
    }
  }
  if (eleccion.puntos) {
    const puntos = eleccion.puntos
    const r = await canjear(tx, 'PUNTOS', simulacion, async () => {
      if (!config?.active) throw new BadRequestError('El programa de lealtad no está activo en esta sucursal')
      const programa = { ...config, pointsPerDollar: config.pointsPerDollar.toNumber(), redemptionRate: config.redemptionRate.toNumber() }
      return redeemPointsToOrderInTransaction(tx, venueId, orderId, customerId, puntos, undefined, programa)
    })
    if (r === DESCARTADO) descartados.push('PUNTOS')
    else {
      // La misma de `redeemPointsToOrder` (loyalty.mobile.service.ts).
      const data = { customerId, points: r.pointsToBurn, discountAmount: r.discountAmount }
      auditorias.push(auditoria('LOYALTY_POINTS_REDEEMED', 'Order', orderId, data))
    }
  }

  // 🔴 D7 (hz:6d7988af:D7, Codex compat r5 #1 y D7 r1 #1): una rebaja AUTOMÁTICA (del motor) que al terminar la cadena quedó en $0 —el
  // premio regaló su pieza, o los puntos y el tope por producto la dejaron sin base— no rebajó nada: se quita y, en estricto, devuelve
  // el uso que el motor ya le contó (si no, una promoción de «primeros N» pierde un lugar con alguien que no la recibió; la misma regla
  // que el cupón en $0 de abajo). El contador de esa fila ya está tomado por esta transacción: no abre candados nuevos. La simulación
  // se deshace entera, así que al cotizar basta con no enseñarla. Una fila en $0 y sin reducción de impuesto no mueve la cabecera ni el
  // IVA: los totales quedan igual. Mesas la conserva a propósito (quitar el premio la revive); el folio, una vez creado, no la revive.
  const delMotor = [...new Set(motor.applied.map(d => d.discountId))]
  const sinImporte = delMotor.length
    ? await tx.orderDiscount.findMany({
        where: { orderId, discountId: { in: delMotor }, couponCodeId: null, amount: { lte: 0 }, taxReduction: 0 },
        select: { id: true, discountId: true },
        take: delMotor.length,
      })
    : []
  const quitados = new Set<string>()
  for (const f of sinImporte) {
    await tx.orderDiscount.delete({ where: { id: f.id } })
    if (!simulacion) await devolverUsoDelDescuentoEnTx(tx, venueId, f.discountId!)
    quitados.add(f.discountId!)
  }
  // Su «DISCOUNT_APPLIED» del motor tampoco va a la bitácora: esa rebaja no quedó en el folio.
  const delMotorQuitado = (a: LogActionParams) => {
    const d = a.data as { discountId?: string; source?: string } | undefined
    return a.action === 'DISCOUNT_APPLIED' && d?.source === 'catalog' && quitados.has(d.discountId ?? '')
  }
  if (quitados.size) auditorias.splice(0, auditorias.length, ...auditorias.filter(a => !delMotorQuitado(a)))

  // 🔴 D1 dirección A (hz:6d7988af:D1, Codex r3 #4): el % del cupón ya no cuenta la pieza que regala el premio, así que puede terminar en
  // $0. Como la guarda DESCUENTO_SIN_IMPORTE de D18, decide el importe FINAL (al terminar la cadena): un cupón que no rebaja nada no se
  // aplica, ni aparta ni gasta su uso. Al cotizar va a `descartados` (la tienda dice «Ese cupón no se puede usar en este pedido» y ya no
  // lo manda) y su fila de $0 no se enseña (la simulación se deshace entera); en estricto, el rechazo de siempre y nada se escribe.
  // 🔴 hz:6d7988af:D8: al cotizar no basta con esconder su fila: el cupón ya movió lo que el premio eligió (con centavos sobrantes, la pieza
  // gratis caía en el café y el folio, sin el cupón, la guardaba en el té). Se regresa al punto de antes del motor y se cotiza la cadena
  // entera sin el cupón: lo mismo que guardará el folio cuando la tienda ya no lo mande.
  // ponytail: la simulación corre dos veces en este caso (extremadamente raro, dentro del mismo tope de tiempo); si no le alcanza, la
  // cotización sale sin beneficios como siempre. La segunda vuelta la hace quien cotiza, no esta función (sin llamarse a sí misma: la
  // guardia de cuentas anuladas no acepta ciclos).
  if (codigo && !descartados.includes('CUPON')) {
    const fila = await tx.orderDiscount.findFirst({ where: { orderId, couponCodeId: { not: null } }, select: { id: true, amount: true } })
    if (fila && new Prisma.Decimal(fila.amount).lte(0)) {
      if (!simulacion) throw comoNoDisponible(new BadRequestError('Este cupón no rebaja nada en este pedido.'), 'CUPON')
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT beneficios_sin_cupon')
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT beneficios_sin_cupon')
      // La cuenta quedó como antes del motor: quien cotiza (`simularLaCadena`) vuelve a correr la cadena sin el cupón.
      return { total: new Prisma.Decimal(0), aplicados: [], descartados: ['CUPON'], premio: false, cuponEnCero: true }
    }
  }
  if (regresoSinCupon) await tx.$executeRawUnsafe('RELEASE SAVEPOINT beneficios_sin_cupon')
  const deLaCuenta: Prisma.OrderDiscountWhereInput = { orderId }

  const cuenta = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { total: true } })
  if (!cuenta) throw new NotFoundError('Orden no encontrada')
  // r5 #2: nada se trunca en silencio. Una de más dice si el tope se alcanzó; entonces se cuentan todas y la respuesta lo avisa.
  const leidas = await tx.orderDiscount.findMany({
    where: deLaCuenta,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_APLICADOS + 1,
    select: { id: true, name: true, amount: true, couponCodeId: true, loyaltyTransactionId: true, reparto: true },
  })
  const filas = leidas.slice(0, MAX_APLICADOS)
  const incompleto =
    leidas.length > MAX_APLICADOS
      ? { aplicadosCompletos: false as const, aplicadosTotal: await tx.orderDiscount.count({ where: deLaCuenta }) }
      : {}
  const filaDelPremio =
    eleccion.premioId && !descartados.includes('PREMIO')
      ? ((await tx.stampReward.findFirst({ where: { id: eleccion.premioId, venueId }, select: { orderDiscountId: true } }))
          ?.orderDiscountId ?? null)
      : null
  const lineaDelPremio = filaDelPremio ? await indiceEnElCarrito(tx, orderId, renglonDelPremio) : undefined
  const renglonesDelCombo = premioDeVariasPartes
    ? await renglonesEnElCarrito(tx, orderId, filas.find(f => f.id === filaDelPremio)?.reparto)
    : undefined
  const premioOfrecidoEn = await indiceEnElCarrito(tx, orderId, renglonOfrecido)
  const aplicados = filas.map(f => ({
    tipo: (f.couponCodeId
      ? 'CUPON'
      : f.loyaltyTransactionId
        ? 'PUNTOS'
        : f.id === filaDelPremio
          ? 'PREMIO'
          : 'DESCUENTO') as BeneficioAplicado['tipo'],
    nombre: f.name ?? '',
    monto: new Prisma.Decimal(f.amount),
    orderDiscountId: f.id,
    ...(f.id === filaDelPremio && lineaDelPremio !== undefined ? { lineIndex: lineaDelPremio } : {}),
    ...(f.id === filaDelPremio && renglonesDelCombo ? { renglones: renglonesDelCombo } : {}),
  }))
  return {
    total: new Prisma.Decimal(cuenta.total),
    aplicados,
    descartados,
    premio: filaDelPremio !== null,
    ...(premioOfrecidoEn !== undefined ? { premioOfrecidoEn } : {}),
    ...(premioOfrecido ? { premioOfrecido } : {}),
    ...(premioPorCompletar ? { premioPorCompletar } : {}),
    ...(puntosUsables ? { puntosUsables } : {}),
    ...incompleto,
    ...(simulacion ? {} : { auditorias }),
  }
}

/**
 * Tarjeta de sellos fase 1 (spec §5.4): de los premios por cobrar, del más viejo al más nuevo, el primero que SÍ aplica a esta cuenta:
 * lo que el canje descontaría es más de $0 (producto gratis con su pieza, o % y monto fijo con base). Y el más viejo al que sólo le falta
 * su pieza (`porCompletar`), para que la tienda diga qué agregar.
 * Codex código r1 · H7: nunca se ofrece uno que no aplica, ni de respaldo: ni partes ilegibles ni % o monto fijo con base $0 (ésos no
 * tienen pieza que agregar, así que tampoco van en `porCompletar`).
 * Codex código r1 · H8: UNA lectura por lote para todos (`premiosEnLaCuentaEnTx`: los premios, la cuenta y sus renglones una vez) y la
 * elección en memoria; antes eran unas 4 lecturas por premio dentro de la simulación acotada (800 ms).
 */
async function elegirPremioQueAplica(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  premios: PremioOfrecible[],
): Promise<{ aplica: { id: string; renglonId: string | null } | null; porCompletar: { id: string; faltante: string } | null }> {
  const vistos = await premiosEnLaCuentaEnTx(
    tx,
    venueId,
    orderId,
    premios.map(p => p.id),
  )
  let porCompletar: { id: string; faltante: string } | null = null
  for (const premio of premios) {
    const visto = vistos.get(premio.id)
    if (!visto || visto.ilegible) continue
    if (visto.faltante === null && visto.monto > 0) return { aplica: { id: premio.id, renglonId: visto.renglonId }, porCompletar }
    if (visto.faltante !== null) porCompletar ??= { id: premio.id, faltante: visto.faltante }
  }
  return { aplica: null, porCompletar }
}

/**
 * D8: el índice del renglón en el carrito que mandó la tienda. La cuenta de un pedido en línea nace con `sequence` = índice de la línea
 * cotizada (`crearCuentaDelPedidoEnTx`), y una cotización con `ok` tiene una línea por cada artículo de `items`, en su orden.
 */
async function indiceEnElCarrito(tx: TxConReintento, orderId: string, renglonId: string | null): Promise<number | undefined> {
  if (!renglonId) return undefined
  return (await tx.orderItem.findFirst({ where: { id: renglonId, orderId }, select: { sequence: true } }))?.sequence
}

/** hz:8095744c:D14: lo que un premio de varias partes regala en cada renglón (el reparto ya recalculado de su fila), en el orden del carrito. */
async function renglonesEnElCarrito(tx: TxConReintento, orderId: string, reparto: unknown): Promise<BeneficioAplicado['renglones']> {
  const regalado = Object.entries(leerReparto(reparto)?.renglones ?? {}).filter(([, centavos]) => centavos > 0)
  const items = await tx.orderItem.findMany({
    where: { orderId, id: { in: regalado.map(([id]) => id) } },
    select: { id: true, sequence: true },
    take: regalado.length,
  })
  const lugar = new Map(items.map(i => [i.id, i.sequence]))
  return regalado
    .flatMap(([id, centavos]) => {
      const lineIndex = lugar.get(id)
      return lineIndex === undefined ? [] : [{ lineIndex, monto: new Prisma.Decimal(centavos).div(100) }]
    })
    .sort((a, b) => a.lineIndex - b.lineIndex)
}

// ── oferta ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Lo que la tienda le ofrece elegir, sólo leyendo (R4: nunca crea la configuración de lealtad) y sólo si su función está prendida:
 * los premios de sellos PENDING y vigentes (hasta 100, del más viejo al más nuevo: el primero que aplica a la cuenta lo decide la
 * simulación, `elegirPremioQueAplica`); los puntos como `getCustomerLoyalty` (`loyalty.mobile.service.ts`) cuando ya alcanzan el mínimo;
 * el campo de cupón si el negocio tiene uno vigente que la tienda puede aplicar (R2: sin aprobación ni cortesía).
 */
async function leerOferta(
  venueId: string,
  customerId: string,
  /** Ronda 3 · R7: el premio que eligió la clienta entra en el lote aunque no esté entre los 100 más viejos. */
  premioElegidoId?: string | null,
): Promise<{ oferta: OfertaDeBeneficios; premios: PremioOfrecible[] }> {
  const ahora = new Date()
  const config = await prisma.loyaltyConfig.findUnique({ where: { venueId } })
  const pendienteYVigente = {
    venueId,
    customerId,
    status: StampRewardStatus.PENDING,
    OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }],
  }
  const ofrecePremios = await premiosParaLaTienda(venueId, config)
  // H8 (Codex código r1): hasta 100 candidatos, evaluados con una sola lectura por lote: con 20, el único que aplicaba podía quedar
  // fuera. ponytail: tope de 100 (el mismo del escaneo); pasado 100, los más nuevos no se OFRECEN hasta cobrar los viejos, pero el
  // ELEGIDO siempre entra (abajo). Para subirlo, paginar con un cursor (createdAt, id) en vez de crecer el tope.
  // hz:be99f328:D42: el premio de sellos sólo depende de la tarjeta de sellos, no del interruptor de PUNTOS.
  const filas: Array<{ id: string; rewardLabel: string; rewardType: StampRewardType }> = ofrecePremios
    ? await prisma.$queryRaw<Array<{ id: string; rewardLabel: string; rewardType: StampRewardType }>>`
        SELECT sr.id, sr."rewardLabel", sr."rewardType" FROM "StampReward" sr
        WHERE sr."venueId" = ${venueId} AND sr."customerId" = ${customerId} AND sr.status = 'PENDING'
          AND (sr."expiresAt" IS NULL OR sr."expiresAt" > ${utcTs(ahora)})
        ORDER BY sr."createdAt" ASC, sr.id ASC
        LIMIT 100`
    : []
  // Ronda 3 · R7: si quedaba fuera, la simulación sí lo canjeaba (el total traía el descuento) y `oferta.premio` salía vacío.
  if (ofrecePremios && premioElegidoId && !filas.some(f => f.id === premioElegidoId)) {
    const elegido = await prisma.stampReward.findFirst({
      where: { ...pendienteYVigente, id: premioElegidoId },
      select: { id: true, rewardLabel: true, rewardType: true },
    })
    if (elegido) filas.push(elegido)
  }
  const premios: PremioOfrecible[] = filas.map(p => ({ id: p.id, etiqueta: p.rewardLabel, rewardType: p.rewardType }))

  let puntos: OfertaDeBeneficios['puntos'] = null
  if (config?.active) {
    const cliente = await prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { loyaltyPoints: true } })
    const saldo = cliente?.loyaltyPoints ?? 0
    const valorPorPunto = Number(config.redemptionRate)
    const valor = Math.round(saldo * valorPorPunto * 100) / 100
    const maxPuntos = valorPorPunto > 0 ? Math.min(saldo, Math.floor(valor / valorPorPunto)) : 0
    if (saldo >= config.minPointsRedeem && maxPuntos >= config.minPointsRedeem) {
      puntos = { saldo, minimo: config.minPointsRedeem, valorPorPunto, maxPuntos }
    }
  }

  const cupon = await prisma.couponCode.findFirst({
    where: {
      active: true,
      AND: [
        {
          OR: [{ validFrom: { lte: ahora } }, { validFrom: null, discount: { OR: [{ validFrom: null }, { validFrom: { lte: ahora } }] } }],
        },
        {
          OR: [
            { validUntil: { gte: ahora } },
            { validUntil: null, discount: { OR: [{ validUntil: null }, { validUntil: { gte: ahora } }] } },
          ],
        },
      ],
      discount: { venueId, active: true, scope: { in: ['ORDER', 'CUSTOMER_GROUP'] }, requiresApproval: false, type: { not: 'COMP' } },
    },
    select: { id: true },
  })

  // Sin cuenta con qué comparar, el que se ofrece es el más viejo; al cotizar, la simulación elige el que aplica.
  const [masViejo] = premios
  return {
    oferta: { premio: masViejo ? { id: masViejo.id, etiqueta: masViejo.etiqueta } : null, puntos, cupon: !!cupon },
    premios,
  }
}

/** La oferta de la clienta: lo mismo que `leerOferta`, sin la lista de premios que sólo usa la cotización. */
export async function ofertaDeBeneficios(venueId: string, customerId: string): Promise<OfertaDeBeneficios> {
  return (await leerOferta(venueId, customerId)).oferta
}

// ── cotizar ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Un lugar de simulación: `tomar` espera a lo más `ms`; el lugar que se suelta pasa directo al primero que espera. */
class Lugares {
  private ocupados = 0
  private readonly fila: Array<() => void> = []
  constructor(private readonly tope: () => number) {}
  get libre(): boolean {
    return this.ocupados === 0 && this.fila.length === 0
  }
  tomar(ms: number): Promise<boolean> {
    if (this.ocupados < this.tope()) {
      this.ocupados++
      return Promise.resolve(true)
    }
    if (ms <= 0 || this.tope() <= 0) return Promise.resolve(false)
    return new Promise(resolve => {
      const turno = () => {
        clearTimeout(reloj)
        resolve(true)
      }
      const reloj = setTimeout(() => {
        this.fila.splice(this.fila.indexOf(turno), 1)
        resolve(false)
      }, ms)
      this.fila.push(turno)
    })
  }
  soltar(): void {
    const siguiente = this.fila.shift()
    if (siguiente) siguiente()
    else this.ocupados--
  }
}
const lugaresGlobales = new Lugares(() => SIMULACION.global)
const lugaresPorNegocio = new Map<string, Lugares>()

/**
 * Un lugar del negocio y uno global, con UNA espera total de `esperaPorLugarMs`; `null` si no alcanzó (R5'', R8'''). También lo toma la
 * cotización del combo de la caja (hz:ca384958:D3): el mismo cupo para las dos.
 */
export async function tomarLugar(venueId: string): Promise<(() => void) | null> {
  if (SIMULACION.global <= 0) return null
  const limite = Date.now() + SIMULACION.esperaPorLugarMs
  let delNegocio = lugaresPorNegocio.get(venueId)
  if (!delNegocio) {
    delNegocio = new Lugares(() => SIMULACION.porNegocio)
    lugaresPorNegocio.set(venueId, delNegocio)
  }
  const negocio = delNegocio
  const soltarNegocio = () => {
    negocio.soltar()
    if (negocio.libre && lugaresPorNegocio.get(venueId) === negocio) lugaresPorNegocio.delete(venueId)
  }
  if (!(await negocio.tomar(limite - Date.now()))) {
    if (negocio.libre) lugaresPorNegocio.delete(venueId)
    return null
  }
  if (!(await lugaresGlobales.tomar(limite - Date.now()))) {
    soltarNegocio()
    return null
  }
  return () => {
    lugaresGlobales.soltar()
    soltarNegocio()
  }
}

/** El código de Postgres o de Prisma de un error, directo o envuelto (P2010). */
function codigoDe(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const e = error as { code?: unknown; errorCode?: unknown; meta?: { code?: unknown; sqlState?: unknown }; cause?: { code?: unknown } }
  // `PrismaClientInitializationError` trae su código en `errorCode` (P1001, P1017…), no en `code`.
  const anidado = [e.meta?.code, e.meta?.sqlState, e.cause?.code, e.errorCode].find(v => typeof v === 'string') as string | undefined
  return e.code === 'P2010' ? anidado : typeof e.code === 'string' ? e.code : anidado
}

/**
 * R5'' y r5 #1: con la cotización base ya hecha, un error de INFRAESTRUCTURA al leer la oferta o al simular no es un 500: la cotización
 * sale sin beneficios (nunca con un «descartado» falso). Candado vencido (55P03), sentencia o transacción agotadas (57014, P2028), la
 * traba que se repitió hasta agotarse (40P01), el pool sin conexión libre (P2024) y la base inalcanzable o que cerró la conexión
 * (P1001, P1002, P1008, P1017). Un error de negocio o de programación sube tal cual.
 */
const CEDE_POR_INFRAESTRUCTURA = new Set(['55P03', '57014', 'P2028', 'P2024', 'P1001', 'P1002', 'P1008', 'P1017'])
export function cedeLaSimulacion(error: unknown): boolean {
  if (isDeadlockError(error) || isModelLockTimeoutError(error)) return true
  if (CEDE_POR_INFRAESTRUCTURA.has(codigoDe(error) ?? '')) return true
  return error instanceof Prisma.PrismaClientUnknownRequestError && /code: "(55P03|57014)"/.test(error.message)
}

/** Cede la simulación, nunca la caja: espera poco un candado y nunca deja una sentencia larga. También la usa la cotización del combo. */
export async function techosDeLaSimulacionEnTx(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`
  await tx.$executeRaw`SET LOCAL statement_timeout = '500ms'`
}

/** El resultado de la simulación viaja como error para que la transacción se deshaga; no es una traba: sale al primer intento. */
class Simulada extends Error {
  constructor(readonly resultado: Awaited<ReturnType<typeof aplicarBeneficiosEnTx>>) {
    super('simulación de la cotización: se deshace a propósito')
  }
}

/**
 * hz:433063d4:D18: con `packs`, la cuenta provisional lleva también el renglón del paquete (el mismo `crearCuentaDelPedidoEnTx`, con
 * `sequence` = `lineIndex`): el total simulado es el real y `aplicados[].lineIndex` apunta al renglón correcto del carrito. Opcional:
 * la foto de un borrador de tarjeta (`fromQuoteSnapshot`) no lo trae, y un borrador nunca lleva paquete.
 */
type CarritoCotizado = Pick<QuoteResult, 'subtotal' | 'total' | 'lines'> & Partial<Pick<QuoteResult, 'packs'>>

/**
 * La SIMULACIÓN (R5'', R9): en una transacción acotada, la cuenta provisional `COTIZACION-<cuid>` (su `FOR KEY SHARE` de la clienta va
 * primero, R6) + `aplicarBeneficiosEnTx` tolerante, y se deshace lanzando `Simulada`. El lugar del semáforo lo toma quien llama.
 * ponytail: una escritura deshecha por simulación (≈ 20–40 sentencias); si pesa, una por clienta cada N s.
 */
async function simularLaCadena(
  venueId: string,
  quote: CarritoCotizado,
  customerId: string,
  eleccion: EleccionDeBeneficios,
  premiosOfrecidos?: PremioOfrecible[],
  puntosOfrecidos?: number,
) {
  const folio = `COTIZACION-${cuid()}`
  return withDeadlockRetry(
    async tx => {
      await techosDeLaSimulacionEnTx(tx)
      const { orderId } = await crearCuentaDelPedidoEnTx(tx, {
        venueId,
        externalId: folio,
        orderNumber: folio,
        quote: toQuoteSnapshot(quote),
        customer: { name: 'Cotización', phone: null, email: null },
        customerId,
        note: null,
        paymentMode: 'PAY_AT_PICKUP',
      })
      const opciones = { tolerante: true, premiosOfrecidos, puntosOfrecidos } as const
      const conCupon = await aplicarBeneficiosEnTx(tx, { venueId, orderId, customerId, eleccion }, opciones)
      if (!conCupon.cuponEnCero) throw new Simulada(conCupon)
      // hz:6d7988af:D8: el cupón quedó en $0: se cotiza sin él (lo que guardará el folio) y va al final de los descartados, donde iba
      // antes (Codex D8 r1 #4: el WIDGET enseña el motivo del primero).
      const sinCupon = await aplicarBeneficiosEnTx(
        tx,
        { venueId, orderId, customerId, eleccion: { ...eleccion, cupon: undefined } },
        opciones,
      )
      throw new Simulada({ ...sinCupon, descartados: [...sinCupon.descartados, 'CUPON'] })
    },
    { etiqueta: 'simularLaCadena', ...SIMULACION.transaccion },
  ).catch((error: unknown) => {
    if (error instanceof Simulada) return error.resultado
    throw error
  })
}

/**
 * S11 (R2'', R2'''): el total del borrador de tarjeta, sin crear nada: la MISMA simulación que cotizar, con un lugar del MISMO semáforo
 * (global y por negocio, contado junto con las cotizaciones) tomado ANTES de pedir conexión, pero sin la degradación de S10. `null` = no
 * hubo lugar (el borrador responde 503, sin decisión bajo la llave); un error de infraestructura sube (`cedeLaSimulacion` lo
 * reconoce). Termina, con su rollback, antes de que el borrador abra su transacción.
 */
export async function simularBeneficios(
  venueId: string,
  quote: CarritoCotizado,
  customerId: string,
  eleccion: EleccionDeBeneficios,
): Promise<Awaited<ReturnType<typeof aplicarBeneficiosEnTx>> | null> {
  const soltar = await tomarLugar(venueId)
  if (!soltar) {
    logger.info('[OnlineOrdering] simulación de beneficios sin lugar', { venueId, tope: SIMULACION.global })
    return null
  }
  try {
    return await simularLaCadena(venueId, quote, customerId, eleccion)
  } finally {
    soltar()
  }
}

/**
 * hz:a5bfc2b4:D1 · la cotización con lo que sus paquetes ya pagaron. Sólo lee: se gasta al pedir (`gastarPaqueteEnTx`), con el mismo filtro
 * y el mismo reparto. Por eso los créditos se miran con el reloj de AHORA, aunque el carrito sea para la hora de su salida.
 */
async function cubrirConSusPaquetes(
  venueId: string,
  customerId: string,
  items: CartItemInput[],
  quote: QuoteResult,
): Promise<QuoteConBeneficios> {
  const renglones = quote.lines.map((l, i) => ({ lineIndex: l.lineIndex ?? i, productId: l.productId, unidades: l.quantity }))
  const productIds = [...new Set(renglones.map(r => r.productId))]
  const { saldos, aceptan } = await saldosParaPedir(prisma, { venueId, customerId, productIds, ahora: new Date() })
  // Un saldo de «shake o jugo» sale aunque el jugo tenga sus créditos apagados: ese renglón no entra al reparto.
  const pagables = renglones.filter(r => aceptan.has(r.productId))
  /** El reparto del carrito en su orden, sin los «aparte»; con `incluye`, ese renglón entra como si no lo fuera. */
  const reparto = (incluye?: number) =>
    repartir(
      pagables.filter(r => r.lineIndex === incluye || !items[r.lineIndex].aparte),
      saldos,
    )
  const gastos = reparto()
  const suma = (de: typeof gastos) => de.reduce((s, g) => s + g.unidades, 0)
  const delRenglon = (de: typeof gastos, lineIndex: number) => suma(de.filter(g => g.lineIndex === lineIndex))
  const quedan = (productId: string) =>
    saldos
      .filter(s => cubreElProducto(s, productId))
      .reduce((n, s) => n + s.remainingQuantity - suma(gastos.filter(g => g.balanceId === s.id)), 0)

  const cubiertas = new Map<number, number>()
  const creditos = new Map<number, CreditosDelRenglon>()
  for (const { lineIndex, productId } of pagables) {
    const pagadas = delRenglon(gastos, lineIndex)
    const podrias = items[lineIndex].aparte ? delRenglon(reparto(lineIndex), lineIndex) : 0
    if (pagadas > 0) {
      cubiertas.set(lineIndex, pagadas)
      creditos.set(lineIndex, { conPaquete: { unidades: pagadas, quedan: quedan(productId) } })
    } else if (podrias > 0) creditos.set(lineIndex, { podrias })
  }
  return { ...cubrir(quote, cubiertas), creditos }
}

/**
 * La cotización de la tienda. Sin sesión, la de hoy (`quoteCart`). Con sesión, además, la SIMULACIÓN (`simularLaCadena`), con su lugar
 * del semáforo. Nunca lanza `BENEFIT_UNAVAILABLE`: lo que ya no está sale en `descartados`.
 * `usarPaquetes` (hz:a5bfc2b4:D1): la tienda sabe enseñar lo que cubren sus paquetes; sin él, contesta como siempre. Va antes de los
 * beneficios, que así sólo ven lo que falta por pagar.
 */
export async function cotizarConBeneficios(
  venueId: string,
  items: CartItemInput[],
  o: { customerId: string | null; eleccion: EleccionDeBeneficios | null; now?: Date; usarPaquetes?: boolean },
): Promise<QuoteConBeneficios> {
  // Paquete en el folio: la sesión decide si un paquete se puede cotizar (`PACK_NEEDS_SESSION`).
  const deLista = await quoteCart(venueId, items, { now: o.now, customerId: o.customerId })
  const quote = o.usarPaquetes && o.customerId ? await cubrirConSusPaquetes(venueId, o.customerId, items, deLista) : deLista
  if (!o.customerId || !quote.ok) return quote
  const customerId = o.customerId

  const soltar = await tomarLugar(venueId)
  if (!soltar) {
    logger.info('[OnlineOrdering] cotización sin beneficios: no hubo lugar para simular', { venueId, tope: SIMULACION.global })
    return { ...quote, beneficios: { calculados: false } }
  }
  const inicio = Date.now()
  let calculados = false
  try {
    const { oferta, premios } = await leerOferta(venueId, customerId, o.eleccion?.premioId)
    const r = await simularLaCadena(venueId, quote, customerId, o.eleccion ?? {}, premios, oferta.puntos?.maxPuntos)
    // r6: o se calcula todo o no se calcula. Con más filas que el tope del desglose, no se anuncian beneficios con detalle incompleto.
    if (r.aplicadosCompletos === false) {
      logger.warn('[OnlineOrdering] la cotización sale sin beneficios: el desglose pasa del tope', {
        venueId,
        filas: r.aplicadosTotal,
        tope: MAX_APLICADOS,
      })
      return { ...quote, beneficios: { calculados: false } }
    }
    calculados = true
    // Codex código r1 · H7: el premio que se ofrece es uno que APLICA a esta cuenta: el que la clienta ELIGIÓ si quedó aplicado; si no,
    // el más viejo que aplica (lo eligió la simulación). Si ninguno aplica, ninguno: nunca el más viejo a secas.
    const etiquetaDe = (id: string) => premios.find(p => p.id === id)?.etiqueta ?? ''
    const elegido = o.eleccion?.premioId ? premios.find(p => p.id === o.eleccion?.premioId) : undefined
    const elegidoAplicado = elegido && r.premio
    const ofrecido = elegidoAplicado
      ? { id: elegido.id, etiqueta: elegido.etiqueta }
      : r.premioOfrecido
        ? { id: r.premioOfrecido.id, etiqueta: etiquetaDe(r.premioOfrecido.id) }
        : null
    const premioPorCompletar = r.premioPorCompletar
      ? { premioId: r.premioPorCompletar.id, nombre: etiquetaDe(r.premioPorCompletar.id), faltante: r.premioPorCompletar.faltante }
      : undefined
    // D8: donde cae el premio ofrecido: el de lo aplicado si es el que eligió; si no, donde caería.
    const lineIndex = elegidoAplicado ? r.aplicados.find(a => a.tipo === 'PREMIO')?.lineIndex : r.premioOfrecidoEn
    // W7: los puntos que de verdad se usarían (la regla del canje en su punto de la cadena), además del máximo de su saldo.
    const puntos = oferta.puntos && r.puntosUsables ? { ...oferta.puntos, usables: r.puntosUsables } : oferta.puntos
    return {
      ...quote,
      totalConBeneficios: r.total,
      aplicados: r.aplicados,
      oferta: {
        ...oferta,
        puntos,
        premio: ofrecido ? { id: ofrecido.id, etiqueta: ofrecido.etiqueta, ...(lineIndex !== undefined ? { lineIndex } : {}) } : null,
        ...(premioPorCompletar ? { premioPorCompletar } : {}),
      },
      descartados: r.descartados,
      beneficios: { calculados: true },
    }
  } catch (error) {
    if (!cedeLaSimulacion(error)) throw error
    logger.warn('[OnlineOrdering] la simulación de beneficios cedió: la cotización sale sin beneficios', {
      venueId,
      codigo: codigoDe(error),
    })
    return { ...quote, beneficios: { calculados: false } }
  } finally {
    // Ya terminó la transacción (confirmada nunca: deshecha o abortada) cuando se suelta el lugar.
    soltar()
    logger.info('[OnlineOrdering] cotización con beneficios', { venueId, ms: Date.now() - inicio, calculados })
  }
}
