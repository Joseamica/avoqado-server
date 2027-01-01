import { bloquearCuentaParaEditar, rechazarSiCuentaAnuladaEnTx } from '../shared/cuentaCancelada'
/**
 * Discount Engine Service
 *
 * Core logic for automatic discount application, BOGO, and discount calculation.
 * This service handles the "smart" discount logic that determines which discounts
 * apply to an order and calculates the amounts.
 *
 * @see CLAUDE.md - Layered Architecture section
 * @see docs/CUSTOMER_DISCOUNT_IMPLEMENTATION_PLAN.md - Phase 2 specifications
 */

import logger from '@/config/logger'
import { BadRequestError, ForbiddenError, NotFoundError, RegaloSinPermisoError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { DEFAULT_TIMEZONE, isWithinVenueSchedule } from '@/utils/datetime'
import { DiscountScope, DiscountType, Prisma } from '@prisma/client'
import { logAction, type LogActionParams } from './activity-log.service'
import { piezasDelExtra } from './lineRevenue'
import { computeStoredOrderTotal } from '../shared/orderBalance'
import { esOrdenImportada, esPedidoDePlataforma, rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiEsCuentaDeTarjetas, tieneRenglonDeTarjeta } from '../giftCards/cuentaDeTarjetas'
import { rechazarSiQuitaUnDescuentoDeVale } from '../shared/cuentaConVales'
import {
  aCentavos,
  comoJson,
  esFilaDeValeV7,
  estaRegalado,
  fueraDeLaBaseDeCuenta,
  ambitoDeLosRenglones,
  importesDeLasFilas,
  leerReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  porcentajeEnCentavos,
  reduccionDeImpuestoCobrado,
  regaladoPorRenglon,
  repartosDeLaOrden,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
  type AlcanceDeDescuento,
  type Ambito,
  type ExtrasPorRenglon,
  type FilaParaReparto,
  type RenglonParaReparto,
  type RepartoDescuento,
} from '../shared/repartoDescuento'
import {
  conservarDescuentoHistorico,
  filasDeLaOrden,
  renglonesParaReparto,
  revertirDescuentoDelRenglon,
  sincronizarRepartos,
} from '../shared/repartoDescuentoTx'
import { recordarQueSeQuitoEnTx } from '../mobile/separarCuenta/espejoDeUnRenglon'
import { repartirProporcional } from '../fiscal/ivaMath'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { MOTIVO_BENEFICIO_REGRESADO } from '../online-ordering/cortesiaDeFolio'
import { baseDeCargos, recalcularCargosPorServicio } from '../shared/serviceCharges'
import { reponerLoTapadoEnTx, tomarLaMesaEnTx } from '../shared/descuentoTapado'
import { devolverUsoDeLaFilaQueSeQuitaEnTx, usosOcupadosDelTope } from '../shared/usoDelDescuento'
import { usosSeparadosDeLaClienta } from '../shared/aplicacionDelDescuento'
import {
  alBajarElTotalEnTx,
  cobroDeTerminalEnCurso,
  rechazarSiHayCobroEnLaTerminal,
  rechazarSiTieneAbonoEnTx,
  tieneAbonoEnTx,
  totalSinPropinaDeLaCabecera,
} from '../shared/cuentaConAbono'
import { ACTOR_DE_LA_CORTESIA, endpointDeLaCortesiaDeMesa } from '../shared/llaveDelDescuentoDeMesa'
import { pagadoConPaquete } from '../credits/paqueteDelPedido'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { CON_PAQUETE, baseSinPaqueteDeLaCuenta, baseSinPaqueteDeLaCuentaEnTx, libreSinPaquete } from '../shared/baseSinPaqueteTx'

// ==========================================
// TYPES & INTERFACES
// ==========================================

interface OrderContext {
  orderId: string
  venueId: string
  customerId?: string
  subtotal: number
  items: OrderItemContext[]
  appliedDiscounts: AppliedDiscountInfo[]
  /** D16 (spec §4.8): sólo con `IVA_APARTE` un descuento baja impuesto. Ausente = desconocido (no lo baja). */
  contratoDePrecio?: 'IVA_INCLUIDO' | 'IVA_APARTE' | 'DESCONOCIDO' | null
  /** D16: el impuesto de la cabecera, tope de lo que un descuento puede bajar. Ausente = sin tope de cabecera. */
  taxAmount?: number
  /** R8: lo ya regalado dentro de `subtotal`; sólo la base de un % lo descuenta. Ausente = 0 (contextos armados a mano). */
  subtotalRegalado?: number
  /**
   * hz:feb65e93:D1: lo que la base de un % de CUENTA deja fuera de `subtotal` (descuento propio de cada renglón, lo regalado y todo lo
   * dirigido; `fueraDeLaBaseDeCuenta`). Ausente = `subtotalRegalado` (contextos armados a mano).
   */
  subtotalFueraDeCuenta?: number
}

interface OrderItemContext {
  id: string
  productId: string
  categoryId: string
  quantity: number
  unitPrice: number
  total: number
  /** Si viene de una promoción, ningún descuento automático la toca. */
  orderPromotionId?: string | null
  /** D16: el impuesto registrado del renglón (lo que se cobró aparte por él). Ausente = 0. */
  taxAmount?: number
  /** R8: ya regalado (`estaRegalado`). Sólo la base de un % lo deja fuera; lo demás lo sigue viendo. Ausente = no. */
  regalado?: boolean
  /** D1 (hz:6d7988af): lo ya regalado del renglón en pesos (R8 entero, o la pieza de un premio de sellos). Ausente = según `regalado`. */
  regaladoPesos?: number
  /** hz:feb65e93:D1: lo que la base de un % de cuenta deja fuera de este renglón, en pesos. Ausente = lo regalado. */
  fueraDeCuentaPesos?: number
  /** hz:a5bfc2b4:D1: lo pagó un paquete de la clienta (va en $0). Cuenta como comprado en un 2×1, pero nunca es lo regalado. Ausente = no. */
  pagadoConPaquete?: boolean
  modifiers: Array<{
    id: string
    modifierGroupId: string
    /** Lo que se cobró por el extra en TODO el renglón, no por pieza. */
    price: number
  }>
}

interface AppliedDiscountInfo {
  discountId: string
  amount: number
  isAutomatic: boolean
}

interface DiscountCandidate {
  discount: {
    id: string
    name: string
    type: DiscountType
    value: number
    scope: DiscountScope
    targetItemIds: string[]
    targetCategoryIds: string[]
    targetModifierIds: string[]
    targetModifierGroupIds: string[]
    customerGroupId: string | null
    isAutomatic: boolean
    priority: number
    minPurchaseAmount: number | null
    maxDiscountAmount: number | null
    minQuantity: number | null
    buyQuantity: number | null
    getQuantity: number | null
    getDiscountPercent: number | null
    buyItemIds: string[]
    getItemIds: string[]
    validFrom: Date | null
    validUntil: Date | null
    daysOfWeek: number[]
    timeFrom: string | null
    timeUntil: string | null
    maxTotalUses: number | null
    maxUsesPerCustomer: number | null
    currentUses: number
    isStackable: boolean
    stackPriority: number
    requiresApproval: boolean
    applyBeforeTax: boolean
  }
  applicableAmount: number
  applicableItems: string[] // Item IDs this discount applies to
  reason: string
}

interface DiscountCalculationResult {
  discountId: string
  name: string
  type: DiscountType
  value: number
  amount: number // Calculated discount amount
  taxReduction: number
  applicableItems: string[]
  isAutomatic: boolean
  requiresApproval: boolean
  // ── IVA por producto B2 (spec §4.1, D7): a qué renglones aplicó. Opcionales: los llamadores viejos arman el objeto a mano.
  /** CUENTA (ORDER, CUSTOMER_GROUP) o DIRIGIDO (artículo, categoría, extras, 2×1). */
  alcance?: AlcanceDeDescuento
  /** DIRIGIDO: la base de cada renglón (o lo regalado por renglón en un 2×1), en pesos. */
  pesosPorRenglon?: Record<string, number>
  /** CUENTA con promociones en la orden: los renglones de la base exacta del evaluador (C1). Sin promociones, null. */
  idsBase?: string[] | null
  /** Sólo un % por artículo o categoría: sus productos o categorías (P1 acotado, Codex r2 N1). */
  ambito?: Ambito | null
  /** D4: con `ambito`, si cada renglón de la cuenta coincidía con él en ESTA lectura (la de los pesos). */
  ambitoPorRenglon?: Record<string, boolean> | null
  /** R6: el `maxDiscountAmount` de un % (todo tope no nulo, incluido 0 — Codex r1). */
  tope?: number | null
  /** D16 (B2b): `applyBeforeTax` del catálogo — la fila participa en D16 aunque su reducción resulte 0. */
  reduceImpuesto?: boolean
  /** hz:a9657299:D2: sólo a un extra o a un grupo: cuánto se cobró por cada uno en cada renglón. El tope de cada extra lo pone el reparto. */
  extras?: ExtrasPorRenglon
  /** hz:2a215c44:D1 (Codex r3 #2): un 2×1 («compra X y lleva Y»), aunque su tipo sea «Monto fijo», no es un fijo de producto. */
  dosPorUno?: boolean
  /** hz:b269897f:D16: la «Compra mínima» del catálogo, sólo si la tiene; el lote la vuelve a medir antes de aplicar cada uno. */
  compraMinima?: number
}

interface ApplyDiscountResult {
  success: boolean
  orderDiscountId?: string
  amount: number
  newOrderTotal: number
  error?: string
}

// ==========================================
// DISCOUNT ELIGIBILITY
// ==========================================

/**
 * hz:6d7988af:D9: ¿ya no queda uso del tope? Con lo que `usosOcupadosDelTope` leyó en un solo instante (usos + apartados por cupón y el tope
 * de ese momento); si no lo leyó (ya estaba lleno en el catálogo, o sin tope), con la fila del catálogo.
 */
function agotado(
  ocupados: Map<string, { ocupados: number; tope: number | null }>,
  d: { id: string; currentUses: number; maxTotalUses: number | null },
): boolean {
  const leido = ocupados.get(d.id)
  if (leido) return leido.tope !== null && leido.ocupados >= leido.tope
  return d.maxTotalUses !== null && d.currentUses >= d.maxTotalUses
}

/**
 * hz:b269897f:D16: contra qué se mide la «Compra mínima» de un descuento en una cuenta abierta: lo que QUEDA después de los
 * descuentos ya puestos, nunca abajo de $0, en pesos. Founder (6-dic): «la base se queda DESPUÉS de los otros descuentos», la misma
 * que Mesas del POS (`applyOrderDiscountInTransaction`): Σ `total` de los renglones menos las filas con la regla de los recalculadores
 * (`importesDeLasFilas`, cortesía incluida). No la cabecera: el motor la escribe sumando sin re-derivar un % y puede diferir (Codex
 * r1 #1). `sinContar` deja fuera filas (el cupón que se vuelve a teclear no se mide contra sí mismo). Antes la TPV medía contra el
 * subtotal y dejaba pasar uno que Mesas rechazaba. Codex r2 #1: también cuenta lo que la cabecera trae fuera de toda fila (cuenta
 * vieja), que Mesas congela en su fila con `conservarDescuentoHistorico` antes de medir; aquí se suma sin escribir, con su misma cuenta.
 */
export function baseDeLaCompraMinima<F extends FilaParaReparto>(
  order: { items: RenglonParaReparto[]; orderDiscounts: F[]; discountAmount?: unknown },
  sinContar?: (fila: F) => boolean,
): number {
  const { montosRederivados } = importesDeLasFilas(order.items, order.orderDiscounts)
  // hz:433063d4:D18: el paquete no cuenta para la compra mínima (se cobra a su precio; ningún descuento lo toca).
  const renglones = order.items.reduce((s, r) => (esRenglonDePaquete(r) ? s : s + aCentavos(r.total)), 0)
  const puestos = order.orderDiscounts.reduce((s, f) => (sinContar?.(f) ? s : s + aCentavos(montosRederivados.get(f.id) ?? f.amount)), 0)
  const historico = Math.max(0, aCentavos(order.discountAmount) - order.orderDiscounts.reduce((s, f) => s + aCentavos(f.amount), 0))
  return Math.max(0, renglones - puestos - historico) / 100
}

/**
 * Get all discounts that could potentially apply to an order
 * Filters by venue, active status, time validity, and basic eligibility
 *
 * @param venueId - Venue ID
 * @param customerId - Customer ID (optional, for customer-specific discounts)
 * @param orderTotal - Current order subtotal
 * @param db - Previews use the global client; writers pass their locked transaction
 */
export async function getEligibleDiscounts(
  venueId: string,
  customerId?: string,
  orderTotal?: number,
  db: Prisma.TransactionClient = prisma,
): Promise<DiscountCandidate['discount'][]> {
  const now = new Date()
  // La vigencia se evalúa en la hora del NEGOCIO. El server corre en UTC; leer
  // la hora del proceso corría cualquier happy hour 6 horas en México.
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const timezone = venue?.timezone || DEFAULT_TIMEZONE

  // Get all active discounts for the venue
  const discounts = await db.discount.findMany({
    where: {
      venueId,
      active: true,
      AND: [
        // Date validity
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        // hz:3f9045b4:D1: un premio de referidos es de UNA clienta: aquí sólo entra si la clienta de la cuenta tiene su asignación
        // activa; se le ponía solo a cualquier cuenta (el permanente nace automático) y la lista de la TPV lo ofrecía a todas. A su
        // dueña le sigue entrando por aquí, con la misma prioridad de antes (Codex r4: excluirlo del todo lo dejaba sólo con la
        // prioridad de asignación, +100, y desplazaba otras promociones). El `OR` conserva lo sin origen (un `not` deja fuera el null).
        {
          OR: [
            { source: null },
            { source: { not: 'REFERRAL_TIER' } },
            ...(customerId ? [{ customerDiscounts: { some: { customerId, active: true } } }] : []),
          ],
        },
      ],
    },
    // hz:b269897f:D16 (Codex r1 #3): con la compra mínima medida tras los anteriores, el orden decide; `id` desempata igual siempre
    // (cotizar y confirmar un pedido en línea leen en el mismo orden).
    orderBy: [{ priority: 'desc' }, { stackPriority: 'desc' }, { id: 'asc' }],
  })

  // hz:6d7988af:D9: el tope cuenta también los usos que un cupón de ese descuento ya apartó en una venta sin pagar, como el cupón y
  // Mesas; si no, un automático daba el último uso que ya tenía un pedido con cupón y al pagarlo quedaban dos con tope 1.
  const ocupados = await usosOcupadosDelTope(
    db,
    venueId,
    discounts.filter(d => d.maxTotalUses !== null && d.currentUses < d.maxTotalUses).map(d => d.id),
  )

  // Filter by additional criteria
  const eligibleDiscounts: DiscountCandidate['discount'][] = []

  for (const discount of discounts) {
    // Día y ventana horaria, en la zona del venue y respetando la ventana que
    // cruza la medianoche (un "martes 22:00-02:00" sigue vivo a la 1 am).
    if (!isWithinVenueSchedule(discount, now, timezone)) {
      continue
    }

    // Check usage limits (con los apartados por cupón, hz:6d7988af:D9)
    if (agotado(ocupados, discount)) continue

    // Check minimum purchase amount
    if (discount.minPurchaseAmount !== null && orderTotal !== undefined) {
      if (orderTotal < Number(discount.minPurchaseAmount)) {
        continue
      }
    }

    // Check customer-specific usage limit. Tarjeta na24531d (fase 1): las filas que nacen al cobrar vales V7 (marcadas) son sólo
    // reporte y no cuentan como uso: el conteo es el de antes del arreglo (filas del descuento en las ventas de la clienta).
    // hz:b0c28cec:D17 v2 (Codex r4 #2): sin sus cuentas anuladas o borradas (anular sin cobrar no gasta), la misma regla que ya usa
    // `getCustomerDiscounts` para el descuento asignado. Codex r5 #3: cuenta CUENTAS, no filas (etiqueta + cupón del mismo descuento en
    // la misma cuenta = 1 uso), también como `getCustomerDiscounts`. D13-B (Codex de publicación r8 #3): la cortesía sin tope de Mesas
    // no deja fila; su constancia (`llaveDelDescuentoDeMesa`) cuenta igual, una vez por cuenta. Codex r11 #1/#4: la constancia se queda en
    // el origen de «Fusionar cuentas» (cancelada con `mergedIntoOrderId`), que sigue contando: el uso es de la clienta de ESA cuenta.
    if (discount.maxUsesPerCustomer !== null && customerId) {
      // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
      // Sus cuentas sin separar se leen como siempre; una aplicación separada es UN uso de su beneficiaria, en la cuenta donde nació.
      const [usos] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(DISTINCT o.id)::int AS n FROM (
          SELECT o.id FROM "OrderDiscount" od
          JOIN "Order" o ON o.id = od."orderId"
          WHERE od."discountId" = ${discount.id} AND od."aplicacionId" IS NULL AND o."customerId" = ${customerId}
            AND o.status::text NOT IN ('CANCELLED', 'DELETED')
            AND (od."reparto"->>'deValeV7') IS DISTINCT FROM 'true'
          UNION
          SELECT s.id FROM (${usosSeparadosDeLaClienta(venueId, customerId, Prisma.sql`od."discountId" = ${discount.id}`)}) s
          UNION
          SELECT o.id FROM "IdempotencyRequest" ir
          JOIN "Order" o ON o.id = ir."idempotencyKey"
          WHERE ir."organizationId" = ${venueId} AND ir."actorStaffId" = ${ACTOR_DE_LA_CORTESIA}
            AND ir.endpoint = ${endpointDeLaCortesiaDeMesa(discount.id)} AND o."customerId" = ${customerId}
            AND (o.status::text NOT IN ('CANCELLED', 'DELETED') OR o."mergedIntoOrderId" IS NOT NULL)
        ) o`
      const customerUses = usos?.n ?? 0
      if (customerUses >= discount.maxUsesPerCustomer) {
        continue
      }
    }

    // Check customer group eligibility
    if (discount.customerGroupId && customerId) {
      const customer = await db.customer.findUnique({
        where: { id: customerId },
        select: { customerGroupId: true },
      })
      if (!customer || customer.customerGroupId !== discount.customerGroupId) {
        continue
      }
    } else if (discount.customerGroupId && !customerId) {
      // Discount requires customer group but no customer provided
      continue
    }

    eligibleDiscounts.push({
      id: discount.id,
      name: discount.name,
      type: discount.type,
      value: Number(discount.value),
      scope: discount.scope,
      targetItemIds: discount.targetItemIds,
      targetCategoryIds: discount.targetCategoryIds,
      targetModifierIds: discount.targetModifierIds,
      targetModifierGroupIds: discount.targetModifierGroupIds,
      customerGroupId: discount.customerGroupId,
      isAutomatic: discount.isAutomatic,
      priority: discount.priority,
      minPurchaseAmount: discount.minPurchaseAmount ? Number(discount.minPurchaseAmount) : null,
      maxDiscountAmount: discount.maxDiscountAmount != null ? Number(discount.maxDiscountAmount) : null,
      minQuantity: discount.minQuantity,
      buyQuantity: discount.buyQuantity,
      getQuantity: discount.getQuantity,
      getDiscountPercent: discount.getDiscountPercent ? Number(discount.getDiscountPercent) : null,
      buyItemIds: discount.buyItemIds,
      getItemIds: discount.getItemIds,
      validFrom: discount.validFrom,
      validUntil: discount.validUntil,
      daysOfWeek: discount.daysOfWeek,
      timeFrom: discount.timeFrom,
      timeUntil: discount.timeUntil,
      maxTotalUses: discount.maxTotalUses,
      maxUsesPerCustomer: discount.maxUsesPerCustomer,
      currentUses: discount.currentUses,
      isStackable: discount.isStackable,
      stackPriority: discount.stackPriority,
      requiresApproval: discount.requiresApproval,
      applyBeforeTax: discount.applyBeforeTax,
    })
  }

  return eligibleDiscounts
}

/** hz:2a215c44:D4: lo que lee la cajera al tocar un descuento que sólo se da con su código. */
export const DESCUENTO_SOLO_CON_CODIGO = 'Este descuento es de un cupón: pide el código al cliente y ponlo en «Cupón».'

/** hz:9520ac8a:D4: lo que lee la cajera al poner en la cuenta de otra persona el premio de referidos de un cliente. */
export const PREMIO_DE_OTRO_CLIENTE =
  'Este descuento es el premio de referidos de un cliente: elige a ese cliente en la cuenta para aplicarlo.'

/**
 * hz:2a215c44:D4 (founder, 8-dic: «a», como Toast): un descuento con algún cupón activo sólo se da tecleando su código; la caja no
 * lo ofrece ni lo pone a mano, salvo el que la clienta de la cuenta puede usar hoy como asignado (premio de referidos, descuento de
 * su ficha: lo que devuelve `getCustomerDiscounts`, con vigencia y usos; Codex r1 #3). Devuelve, de `ids`, los que tienen cupón
 * activo. Una consulta, a lo más un grupo por id.
 */
export async function conCuponActivo(db: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const grupos = await db.couponCode.groupBy({ by: ['discountId'], where: { discountId: { in: ids }, active: true } })
  return new Set(grupos.map(g => g.discountId))
}

/**
 * Get customer-assigned discounts
 *
 * @param orderTotal - Subtotal de la cuenta. Con él, la «Compra mínima» del catálogo se mide igual que en `getEligibleDiscounts`
 *   (hz:a3cf9914:D22: antes el asignado se ofrecía y aplicaba en una cuenta que no llegaba). Sin cuenta (la ficha de la clienta),
 *   no se filtra.
 */
export async function getCustomerDiscounts(
  venueId: string,
  customerId: string,
  orderTotal?: number,
  db: Prisma.TransactionClient = prisma,
): Promise<DiscountCandidate['discount'][]> {
  const now = new Date()
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const timezone = venue?.timezone || DEFAULT_TIMEZONE
  // Instantes contra instantes (Prisma guarda UTC real), igual que `getEligibleDiscounts`.
  const vigenteAhora = () => ({
    AND: [{ OR: [{ validFrom: null }, { validFrom: { lte: now } }] }, { OR: [{ validUntil: null }, { validUntil: { gte: now } }] }],
  })

  const customerDiscounts = await db.customerDiscount.findMany({
    where: {
      customerId,
      active: true,
      // hz:dcc49fe5:D3 (1): vigentes la asignación Y el catálogo (la intersección, como «Mi cuenta»). Antes sólo se miraban las
      // fechas de la asignación, y una sin fechas propias seguía aplicando un descuento cuyo catálogo ya venció.
      discount: { venueId, active: true, ...vigenteAhora() },
      ...vigenteAhora(),
    },
    include: {
      discount: true,
    },
    // hz:b269897f:D16 (Codex r1 #3): orden fijo, para que dos con la misma prioridad salgan siempre igual.
    orderBy: [{ discountId: 'asc' }, { id: 'asc' }],
  })

  // D3 (3): el tope por clienta es el de la asignación (el esquema lo llama override) o, si no trae, el del catálogo. `usageCount`
  // no lo sube nadie desde que nació la tabla, así que sus usos se cuentan: las ventas suyas de esta sucursal con ese descuento,
  // una por venta (un descuento de artículo deja una fila por renglón; `currentUses` también sube una vez por venta) y sin las
  // anuladas o borradas (anular sin cobrar no gasta, como el cupón). `usageCount` queda como piso. Un agregado, sin N+1.
  // Parte de SUS órdenes (el `OFFSET 0` impide que Postgres recorra las aplicaciones del descuento, que son de todas), como S13.
  // D13-B (Codex de publicación r8 #3): la cortesía sin tope de Mesas no deja fila; su constancia cuenta como una venta con ese descuento.
  // ponytail: recorre el historial de UNA clienta; si alguna pasa de ~10,000 ventas, índice `Order(venueId, customerId)`.
  const topeDe = (cd: (typeof customerDiscounts)[number]) => cd.maxUses ?? cd.discount.maxUsesPerCustomer
  const conTope = customerDiscounts.filter(cd => topeDe(cd) !== null).map(cd => cd.discountId)
  const usos = new Map<string, number>()
  if (conTope.length > 0) {
    // Codex r12 / CI (miCuenta R5'): la constancia se busca desde las constancias del negocio (pocas), no una por cuenta × descuento.
    // Una cuenta fusionada sólo cuenta por su constancia (sus filas reales siguen fuera, como el motor).
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // Una aplicación separada es UN uso de su beneficiaria, en la cuenta donde nació, como el motor.
    const filas = await db.$queryRaw<Array<{ discountId: string; ventas: number }>>`
      SELECT o."discountId", count(DISTINCT o.id)::int AS ventas FROM (
        SELECT o.id, x."discountId"
        FROM "Order" o
        CROSS JOIN LATERAL (
          SELECT od."discountId" FROM "OrderDiscount" od
          WHERE od."orderId" = o.id AND od."aplicacionId" IS NULL AND od."discountId" = ANY(${conTope}::text[])
            AND (od."reparto"->>'deValeV7') IS DISTINCT FROM 'true' OFFSET 0
        ) x
        WHERE o."customerId" = ${customerId} AND o."venueId" = ${venueId} AND o.status::text NOT IN ('CANCELLED', 'DELETED')
        UNION ALL
        ${usosSeparadosDeLaClienta(venueId, customerId, Prisma.sql`od."discountId" = ANY(${conTope}::text[])`)}
        UNION ALL
        SELECT o.id, split_part(ir.endpoint, '/', 4)
        FROM "IdempotencyRequest" ir
        JOIN "Order" o ON o.id = ir."idempotencyKey"
        WHERE ir."organizationId" = ${venueId} AND ir."actorStaffId" = ${ACTOR_DE_LA_CORTESIA}
          AND ir.endpoint = ANY(${conTope.map(endpointDeLaCortesiaDeMesa)}::text[])
          AND o."customerId" = ${customerId} AND o."venueId" = ${venueId}
          AND (o.status::text NOT IN ('CANCELLED', 'DELETED') OR o."mergedIntoOrderId" IS NOT NULL)
      ) o
      GROUP BY o."discountId"`
    for (const f of filas) usos.set(f.discountId, f.ventas)
  }
  // hz:6d7988af:D9 (Codex r1 #1): el asignado cuenta los apartados por cupón igual que el automático; si no, volvía a entrar por aquí.
  const ocupados = await usosOcupadosDelTope(
    db,
    venueId,
    customerDiscounts
      .filter(cd => cd.discount.maxTotalUses !== null && cd.discount.currentUses < cd.discount.maxTotalUses)
      .map(cd => cd.discountId),
  )

  return customerDiscounts
    .filter(cd => {
      // D3 (2): agotado entre todas las clientas (con los apartados por cupón, D9).
      if (agotado(ocupados, cd.discount)) return false
      const tope = topeDe(cd)
      if (tope !== null && Math.max(cd.usageCount, usos.get(cd.discountId) ?? 0) >= tope) {
        return false
      }
      // 🔴 Esta ruta NO evaluaba día ni hora: un happy hour asignado a un
      // cliente aplicaba 24/7, mientras el mismo descuento por la ruta
      // automática sí respetaba su horario. Dos respuestas distintas para el
      // mismo descuento, según cómo llegara.
      if (!isWithinVenueSchedule(cd.discount, now, timezone)) {
        return false
      }
      // D22: la misma regla de compra mínima que `getEligibleDiscounts`.
      if (cd.discount.minPurchaseAmount !== null && orderTotal !== undefined && orderTotal < Number(cd.discount.minPurchaseAmount)) {
        return false
      }
      return true
    })
    .map(cd => ({
      id: cd.discount.id,
      name: cd.discount.name,
      type: cd.discount.type,
      value: Number(cd.discount.value),
      scope: cd.discount.scope,
      targetItemIds: cd.discount.targetItemIds,
      targetCategoryIds: cd.discount.targetCategoryIds,
      targetModifierIds: cd.discount.targetModifierIds,
      targetModifierGroupIds: cd.discount.targetModifierGroupIds,
      customerGroupId: cd.discount.customerGroupId,
      isAutomatic: true, // Customer discounts are auto-applied
      priority: cd.discount.priority + 100, // Customer discounts have higher priority
      minPurchaseAmount: cd.discount.minPurchaseAmount ? Number(cd.discount.minPurchaseAmount) : null,
      maxDiscountAmount: cd.discount.maxDiscountAmount != null ? Number(cd.discount.maxDiscountAmount) : null,
      minQuantity: cd.discount.minQuantity,
      buyQuantity: cd.discount.buyQuantity,
      getQuantity: cd.discount.getQuantity,
      getDiscountPercent: cd.discount.getDiscountPercent ? Number(cd.discount.getDiscountPercent) : null,
      buyItemIds: cd.discount.buyItemIds,
      getItemIds: cd.discount.getItemIds,
      validFrom: cd.discount.validFrom,
      validUntil: cd.discount.validUntil,
      daysOfWeek: cd.discount.daysOfWeek,
      timeFrom: cd.discount.timeFrom,
      timeUntil: cd.discount.timeUntil,
      maxTotalUses: cd.discount.maxTotalUses,
      maxUsesPerCustomer: cd.discount.maxUsesPerCustomer,
      currentUses: cd.discount.currentUses,
      isStackable: cd.discount.isStackable,
      stackPriority: cd.discount.stackPriority,
      requiresApproval: cd.discount.requiresApproval,
      applyBeforeTax: cd.discount.applyBeforeTax,
    }))
}

// ==========================================
// DISCOUNT CALCULATION
// ==========================================

/** B2 (spec §4.1, D7): los alcances que se reparten sobre la cuenta; los demás van DIRIGIDOS a sus renglones. */
export const ALCANCE_DE_CUENTA: ReadonlySet<DiscountScope> = new Set<DiscountScope>(['ORDER', 'CUSTOMER_GROUP'])
// D18: lo lee la cajera tal cual; ninguna app lo compara (grep del 9-nov en android, ios, tpv y dashboard).
const CUENTA_PAGADA_SIN_DESCUENTOS = 'Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.'

/**
 * Calculate the discount amount for a given discount and order context
 *
 * @param discount - The discount to calculate
 * @param context - Order context (items, subtotal, etc.)
 */
export function calculateDiscountAmount(discount: DiscountCandidate['discount'], context: OrderContext): DiscountCalculationResult {
  // 🔴 Las líneas nacidas de una promoción quedan FUERA de todo descuento
  // automático: la promo ya trae su precio negociado y nada se le encima solo.
  //
  // No basta con filtrar `items`: el subtotal es la base de los porcentajes de
  // orden, y al agregar artículos se recalcula sobre el subtotal NUEVO — así
  // que un 20% subía de $20 a $39.80 al meter un combo de $99.
  // Sólo se reconstruye el contexto cuando SÍ hay líneas de promoción: una
  // orden sin promos conserva su subtotal tal cual (que no siempre es la suma
  // de las líneas — órdenes legacy y contextos parciales dependen de eso).
  const renglonesDeLaCuenta = context.items // D4: el ámbito se anota sobre todos, también las líneas de promoción
  // hz:39c8d06e:D5 (founder, 11-dic: «B»): un FIJO de toda la cuenta sí cae en el combo, así que se topa con la cuenta completa.
  const subtotalDeLaCuenta = context.subtotal
  const conPromociones = context.items.some(i => i.orderPromotionId)
  // 🔴 hz:6bbbf4a8:D1: la cortesía de TODA la cuenta sí regala el combo (como «Cortesía en la cuenta» del POS, D13 «b» y la cola sin red):
  // su base es la cuenta entera y se reparte «con promociones» (`cuentaConLaFilaNueva`).
  // La AUTOMÁTICA no: nada automático se encima a un combo (invariante 7 de promociones; Codex r1 #3). Se decide por cómo está
  // configurada, la aplique el lote o la elija el gerente de la lista (Codex r2 #2): así guarda lo mismo que reparte en los dos.
  const regalaLaCuenta = discount.type === 'COMP' && ALCANCE_DE_CUENTA.has(discount.scope) && !discount.isAutomatic
  if (conPromociones && !regalaLaCuenta) {
    const elegibles = context.items.filter(i => !i.orderPromotionId)
    context = {
      ...context,
      items: elegibles,
      subtotal: elegibles.reduce((sum, i) => sum + i.total, 0),
      // R8: lo regalado que queda en esa base sin promociones.
      subtotalRegalado: elegibles.reduce((sum, i) => sum + pesosRegalados(i), 0),
      subtotalFueraDeCuenta: elegibles.reduce((sum, i) => sum + (i.fueraDeCuentaPesos ?? pesosRegalados(i)), 0),
    }
  }

  let amount = 0
  let applicableItems: string[] = []

  // Determine applicable base amount based on scope
  const applicableBase = getApplicableBase(discount, context)
  amount = applicableBase.amount
  applicableItems = applicableBase.itemIds

  // P1 acotado (Codex r2 N1): un % por artículo o categoría guarda su ámbito (y el tope del catálogo); con él, un recálculo
  // lo re-deriva DENTRO de su ámbito y una venta sana cobra igual que hoy. Extras y 2×1 no tienen ámbito: se congelan.
  const ambito: Ambito | null =
    discount.type === 'PERCENTAGE' && (discount.scope === 'ITEM' || discount.scope === 'CATEGORY')
      ? {
          productos: discount.scope === 'ITEM' ? [...discount.targetItemIds] : [],
          categorias: discount.scope === 'CATEGORY' ? [...discount.targetCategoryIds] : [],
          ...(sinProductosElegidos(discount) ? { todos: true as const } : {}),
        }
      : null
  // B2 (spec §4.1, D7): a qué renglones aplicó, para que el reparto use la MISMA base que el importe.
  const reparto = {
    alcance: (ALCANCE_DE_CUENTA.has(discount.scope) ? 'CUENTA' : 'DIRIGIDO') as AlcanceDeDescuento,
    pesosPorRenglon: applicableBase.pesos,
    ...(applicableBase.extras ? { extras: applicableBase.extras } : {}),
    // C1 (Codex r1 #4): con promociones, la base del % fueron los renglones con producto y sin promoción; el reparto usa ESA.
    idsBase: ALCANCE_DE_CUENTA.has(discount.scope) && conPromociones && !regalaLaCuenta ? context.items.map(i => i.id) : null,
    ambito,
    // D4 (hz:518a5782; Codex r1 #1): qué renglón entraba a su ámbito, con ESTA lectura (la de los pesos); el recálculo lo conserva.
    ambitoPorRenglon: ambito ? ambitoDeLosRenglones(renglonesDeLaCuenta, ambito) : null,
    // R6 (founder, 2-oct): el tope del catálogo viaja con el % para que un recálculo no lo pase. Todo tope no nulo cuenta,
    // incluido 0: al aplicar ya topaba en 0 (abajo, `!== null`); Codex r1 corrigió el ruling «0 = sin tope».
    tope: discount.type === 'PERCENTAGE' && discount.maxDiscountAmount != null ? discount.maxDiscountAmount : null,
  }

  // Handle BOGO separately
  if (discount.scope === 'QUANTITY' && discount.buyQuantity && discount.getQuantity) {
    const bogoResult = calculateBOGO(discount, context)
    return {
      discountId: discount.id,
      name: discount.name,
      type: discount.type,
      value: discount.value,
      amount: bogoResult.amount,
      taxReduction: discount.applyBeforeTax
        ? reduccionPrevia(context, { alcance: 'DIRIGIDO', pesosPorRenglon: bogoResult.pesosPorRenglon, idsBase: null }, bogoResult.amount)
        : 0,
      applicableItems: bogoResult.applicableItems,
      isAutomatic: discount.isAutomatic,
      requiresApproval: discount.requiresApproval,
      ...reparto,
      pesosPorRenglon: bogoResult.pesosPorRenglon,
      reduceImpuesto: discount.applyBeforeTax,
      dosPorUno: true,
    }
  }

  // Calculate discount based on type
  switch (discount.type) {
    case 'PERCENTAGE':
      // D2: en centavos enteros, mitad hacia arriba (en pesos flotantes 10 % de $21.35 daba $2.13).
      amount = porcentajeEnCentavos(aCentavos(baseDelPorcentaje(discount, context, applicableBase)), discount.value) / 100
      break
    case 'FIXED_AMOUNT':
      // Can't discount more than the base (la de toda la cuenta, con combos, si es de cuenta y no es automático: hz:39c8d06e:D5; un
      // automático nunca se le encima a un combo, ver arriba).
      amount = Math.min(
        discount.value,
        ALCANCE_DE_CUENTA.has(discount.scope) && !discount.isAutomatic ? subtotalDeLaCuenta : applicableBase.amount,
      )
      break
    case 'COMP':
      amount = applicableBase.amount // 100% off
      break
  }

  // Apply max discount cap
  if (discount.maxDiscountAmount !== null) {
    amount = Math.min(amount, discount.maxDiscountAmount)
  }

  // Round to 2 decimal places
  amount = Math.round(amount * 100) / 100

  return {
    discountId: discount.id,
    name: discount.name,
    type: discount.type,
    value: discount.value,
    amount,
    taxReduction: discount.applyBeforeTax ? reduccionPrevia(context, reparto, amount) : 0,
    applicableItems,
    isAutomatic: discount.isAutomatic,
    requiresApproval: discount.requiresApproval,
    ...reparto,
    reduceImpuesto: discount.applyBeforeTax,
  }
}

/**
 * R8 (founder, 2-oct; acotado por Codex r3 V6): la base de un % por artículo o categoría, sin lo ya regalado. Un % de CUENTA, desde
 * hz:feb65e93:D1 (founder: D6 27-oct, 6-dic), sobre lo ya rebajado de cada renglón: sin su descuento propio ni lo dirigido, la misma
 * regla que el recálculo (`importesDeLasFilas`). SÓLO la base del %: la elegibilidad, el mínimo de compra, el fijo, la cortesía, los
 * extras y el 2×1 siguen con la base de hoy.
 */
function baseDelPorcentaje(
  discount: DiscountCandidate['discount'],
  context: OrderContext,
  base: { amount: number; itemIds: string[] },
): number {
  if (discount.scope === 'ORDER' || discount.scope === 'CUSTOMER_GROUP')
    return Math.max(0, base.amount - (context.subtotalFueraDeCuenta ?? context.subtotalRegalado ?? 0))
  if (discount.scope === 'ITEM' || discount.scope === 'CATEGORY') {
    const regalado = context.items.filter(i => base.itemIds.includes(i.id)).reduce((s, i) => s + pesosRegalados(i), 0)
    return Math.max(0, base.amount - regalado)
  }
  return base.amount
}

/** R8 + D1: lo ya regalado de un renglón, en pesos (un contexto armado a mano sólo trae la marca `regalado`). */
const pesosRegalados = (i: OrderItemContext): number => i.regaladoPesos ?? (i.regalado ? i.total : 0)

/**
 * D16: VISTA PREVIA del impuesto que bajaría el descuento, con partes provisionales (no conoce las demás filas de la orden).
 * Lo que se guarda lo calcula `sincronizarRepartos` con el reparto final (su único escritor; Codex r3 V3).
 */
function reduccionPrevia(
  context: OrderContext,
  r: { alcance: AlcanceDeDescuento; pesosPorRenglon: Record<string, number>; idsBase: string[] | null },
  montoPesos: number,
): number {
  const candidatos: Array<[string, number]> =
    r.alcance === 'DIRIGIDO'
      ? Object.entries(r.pesosPorRenglon)
      : context.items.filter(i => !r.idsBase || r.idsBase.includes(i.id)).map(i => [i.id, i.total])
  const conPeso = candidatos.filter(([, p]) => aCentavos(p) > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const monto = aCentavos(montoPesos)
  if (monto <= 0 || conPeso.length === 0) return 0
  const partes = repartirProporcional(
    monto,
    conPeso.map(([, p]) => aCentavos(p)),
  )
  return reduccionDeImpuestoCobrado(
    context.contratoDePrecio,
    Object.fromEntries(conPeso.map(([id], i) => [id, partes[i]])),
    context.items,
    context.taxAmount,
  )
}

/**
 * hz:2eb4740a:D6: por producto y sin productos elegidos = TODOS, como lo dice el panel («Deja vacío para aplicar a todos los productos») y
 * lo lee la caja (`validateDiscountScopeForItem`). Una categoría vacía no: el panel exige al menos una.
 */
const sinProductosElegidos = (d: DiscountCandidate['discount']): boolean => d.scope === 'ITEM' && d.targetItemIds.length === 0

/**
 * Get the base amount that a discount applies to based on scope.
 * `pesos` (B2): la base de cada renglón, en pesos — vacía en los alcances de cuenta y en el 2×1 (que guarda lo regalado).
 */
function getApplicableBase(
  discount: DiscountCandidate['discount'],
  context: OrderContext,
): { amount: number; itemIds: string[]; pesos: Record<string, number>; extras?: ExtrasPorRenglon } {
  switch (discount.scope) {
    case 'ORDER':
      // Applies to entire order
      return {
        amount: context.subtotal,
        itemIds: context.items.map(i => i.id),
        pesos: {},
      }

    case 'ITEM':
      // Applies to specific items
      const targetItems = sinProductosElegidos(discount)
        ? context.items
        : context.items.filter(i => discount.targetItemIds.includes(i.productId))
      return {
        amount: targetItems.reduce((sum, i) => sum + i.total, 0),
        itemIds: targetItems.map(i => i.id),
        pesos: Object.fromEntries(targetItems.map(i => [i.id, i.total])),
      }

    case 'CATEGORY':
      // Applies to items in specific categories
      if (discount.targetCategoryIds.length === 0) {
        return { amount: 0, itemIds: [], pesos: {} }
      }
      const categoryItems = context.items.filter(i => discount.targetCategoryIds.includes(i.categoryId))
      return {
        amount: categoryItems.reduce((sum, i) => sum + i.total, 0),
        itemIds: categoryItems.map(i => i.id),
        pesos: Object.fromEntries(categoryItems.map(i => [i.id, i.total])),
      }

    case 'MODIFIER':
    case 'MODIFIER_GROUP':
      // Lo que se cobró por cada extra elegido, sin mirar los demás descuentos (hz:a9657299:D2: qué le cabe a cada uno lo decide el reparto).
      const extras: ExtrasPorRenglon = {}
      for (const item of context.items) {
        for (const m of item.modifiers) {
          const elegido =
            discount.scope === 'MODIFIER'
              ? discount.targetModifierIds.includes(m.id)
              : discount.targetModifierGroupIds.includes(m.modifierGroupId)
          if (!elegido) continue
          const suyos = (extras[item.id] ??= {})
          suyos[m.id] = { costo: (suyos[m.id]?.costo ?? 0) + aCentavos(m.price) } // el mismo extra repetido, sumado
        }
      }
      const cobrado = Object.entries(extras).map(([id, suyos]) => [id, Object.values(suyos).reduce((sum, x) => sum + x.costo, 0)] as const)
      return {
        amount: cobrado.reduce((sum, [, cents]) => sum + cents, 0) / 100,
        itemIds: Object.keys(extras),
        pesos: Object.fromEntries(cobrado.map(([id, cents]) => [id, cents / 100])),
        extras,
      }

    case 'CUSTOMER_GROUP':
      // Applies to entire order if customer is in group (already validated in eligibility)
      return {
        amount: context.subtotal,
        itemIds: context.items.map(i => i.id),
        pesos: {},
      }

    case 'QUANTITY':
      // BOGO - handled separately
      return { amount: 0, itemIds: [], pesos: {} }

    default:
      return { amount: 0, itemIds: [], pesos: {} }
  }
}

/**
 * Calculate BOGO (Buy X Get Y) discount
 */
function calculateBOGO(
  discount: DiscountCandidate['discount'],
  context: OrderContext,
): { amount: number; applicableItems: string[]; pesosPorRenglon: Record<string, number> } {
  if (!discount.buyQuantity || !discount.getQuantity) {
    return { amount: 0, applicableItems: [], pesosPorRenglon: {} }
  }

  const buyQty = discount.buyQuantity
  const getQty = discount.getQuantity
  const discountPercent = discount.getDiscountPercent ?? 100 // Default: free item

  // Determine which items qualify for "buy" and "get"
  let buyItems = context.items
  let getItems = context.items

  if (discount.buyItemIds.length > 0) {
    buyItems = context.items.filter(i => discount.buyItemIds.includes(i.productId))
  }
  if (discount.getItemIds.length > 0) {
    getItems = context.items.filter(i => discount.getItemIds.includes(i.productId))
  }

  // 🔴 Las unidades REGALADAS también ocupan lugar en el carrito.
  //
  // La cuenta vieja era `floor(totalBuyQty / buyQty)`, que trataba como
  // "compradas" TODAS las unidades del pool — incluidas las que estaba a punto
  // de regalar. Cuando los conjuntos se traslapan (el caso normal de un 2x1
  // sobre el mismo producto, y también el de dejar ambos filtros vacíos, que
  // hace que los dos pools sean TODO el carrito), eso regalaba la línea entera:
  // con buy=1/get=1 y 4 cervezas daba floor(4/1)=4 sets → las 4 gratis.
  //
  // Con conjuntos DISJUNTOS (compra pizzas, llevas refresco) la cuenta vieja sí
  // era correcta: el refresco nunca estuvo en el pool de compradas.
  const getItemIdSet = new Set(getItems.map(i => i.id))
  const poolsOverlap = buyItems.some(i => getItemIdSet.has(i.id))

  let freeItemCount: number
  if (poolsOverlap) {
    // Cada promoción completa consume buyQty pagadas MÁS getQty regaladas del
    // mismo montón, así que se cuenta sobre la unión de ambos pools.
    const unionById = new Map<string, number>()
    for (const item of [...buyItems, ...getItems]) unionById.set(item.id, item.quantity)
    const totalUnits = [...unionById.values()].reduce((sum, qty) => sum + qty, 0)
    freeItemCount = Math.floor(totalUnits / (buyQty + getQty)) * getQty
  } else {
    const totalBuyQty = buyItems.reduce((sum, i) => sum + i.quantity, 0)
    const totalGetQty = getItems.reduce((sum, i) => sum + i.quantity, 0)
    // Nunca se regalan más unidades de las que el cliente se está llevando.
    freeItemCount = Math.min(Math.floor(totalBuyQty / buyQty) * getQty, totalGetQty)
  }

  if (freeItemCount <= 0) {
    return { amount: 0, applicableItems: [], pesosPorRenglon: {} }
  }

  // Sort "get" items by price (cheapest first for standard BOGO)
  // hz:a5bfc2b4:D1: lo que ya pagó su paquete contó arriba como comprado, pero el regalo cae en lo que falta por pagar.
  const sortedGetItems = getItems.filter(i => !i.pagadoConPaquete).sort((a, b) => a.unitPrice - b.unitPrice)

  // Calculate discount for the cheapest qualifying items
  let remainingFree = freeItemCount
  // D2: en centavos y decimal exacto, con UN redondeo al final (en pesos flotantes, 50 % de $16.15 daba $8.07 y no $8.08).
  let totalCents = new Prisma.Decimal(0)
  const applicableItems: string[] = []
  // B2: lo regalado POR ARTÍCULO (antes del tope): los pesos de la fila DIRIGIDA.
  const pesosPorRenglon: Record<string, number> = {}

  for (const item of sortedGetItems) {
    if (remainingFree <= 0) break

    const itemsToDiscount = Math.min(item.quantity, remainingFree)
    const itemCents = new Prisma.Decimal(aCentavos(item.unitPrice)).mul(itemsToDiscount).mul(discountPercent).div(100)

    totalCents = totalCents.plus(itemCents)
    pesosPorRenglon[item.id] = (pesosPorRenglon[item.id] ?? 0) + itemCents.div(100).toNumber()
    remainingFree -= itemsToDiscount
    applicableItems.push(item.id)
  }

  // Round (mitad hacia arriba) and apply max discount cap
  let amountCents = totalCents.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
  if (discount.maxDiscountAmount !== null) {
    amountCents = Math.min(amountCents, aCentavos(discount.maxDiscountAmount))
  }

  return {
    amount: amountCents / 100,
    applicableItems,
    pesosPorRenglon,
  }
}

// ==========================================
// AUTOMATIC DISCOUNT APPLICATION
// ==========================================

/** Everything the evaluator reads from an Order: lines with product/category and modifiers, plus applied discounts. */
export const ORDER_EVALUATION_INCLUDE = {
  items: {
    include: {
      product: { select: { id: true, categoryId: true, taxRate: true } },
      modifiers: { include: { modifier: { select: { id: true, groupId: true } } } },
    },
  },
  orderDiscounts: true,
} satisfies Prisma.OrderInclude

type EvaluationOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_EVALUATION_INCLUDE }>

/**
 * Evaluate and return all automatic discounts that should be applied to an order
 *
 * @param orderId - Order ID
 * @param forceDiscountId - Evaluate THIS catalog discount too, even if it is not
 *   `isAutomatic`. Needed because a waiter picking a discount by hand is not an
 *   automatic rule: `applyPredefinedDiscount` used to call this function with no
 *   way to say so, so a hand-picked catalog discount never showed up in the result
 *   and every attempt died with "This discount cannot be applied to this order".
 *   Reproduced on hardware (NEXGO, 2026-08-06) — applying ANY catalog discount
 *   from the TPV picker always failed.
 *
 *   It only lifts the `isAutomatic` filter. Every other rule still applies: the
 *   discount must be active and eligible (dates, weekdays, minimum), it is skipped
 *   if already applied, and stacking rules are unchanged. Passing an id that is
 *   not eligible still yields nothing — the caller's rejection stays correct.
 * @param db - Previews use the global client; writers evaluate inside their locked transaction
 * @returns List of discounts to apply, sorted by priority
 */
export async function evaluateAutomaticDiscounts(
  orderId: string,
  forceDiscountId?: string,
  db: Prisma.TransactionClient = prisma,
): Promise<DiscountCalculationResult[]> {
  const order = await db.order.findUnique({ where: { id: orderId }, include: ORDER_EVALUATION_INCLUDE })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  return evaluateOrderDiscounts(order, forceDiscountId, db)
}

/** La foto de una cuenta con la que se calcula cualquier descuento: la usan el evaluador y la lista de la terminal. */
function contextoDeLaCuenta(order: EvaluationOrder): OrderContext {
  // Build order context
  // Note: productId and product can be null if the product was deleted (Toast/Square pattern)
  // R8 (founder, 2-oct; acotado por Codex r3 V6): se MARCA lo ya regalado, no se quita. Sólo la base de un % lo deja fuera
  // (`baseDelPorcentaje`); la elegibilidad, el mínimo de compra, el fijo, la cortesía y el 2×1 lo siguen viendo como hoy.
  // D1 (hz:6d7988af): la pieza que regaló un premio de sellos también está regalada (su fila no marca el renglón), con la MISMA regla
  // que el recálculo (`regaladoPorRenglon`): el premio va antes que los %.
  const regalado = regaladoPorRenglon(order.items, order.orderDiscounts)
  // hz:feb65e93:D1: y la base de un % de cuenta, sobre lo ya rebajado de cada renglón (la regla del recálculo).
  const fueraDeCuenta = fueraDeLaBaseDeCuenta(order.items, order.orderDiscounts)
  // hz:433063d4:D18: la cuenta que ve el motor es lo que no es paquete (sus renglones ya quedan fuera: no tienen producto). Sin paquete,
  // el subtotal de siempre.
  const paquetes = order.items.filter(esRenglonDePaquete)
  const sinPaquete = order.items.filter(item => !esRenglonDePaquete(item))
  return {
    orderId: order.id,
    venueId: order.venueId,
    customerId: order.customerId ?? undefined,
    subtotal:
      paquetes.length === 0
        ? Number(order.subtotal)
        : (aCentavos(order.subtotal) - paquetes.reduce((s, item) => s + aCentavos(item.total), 0)) / 100,
    subtotalRegalado: sinPaquete.reduce((s, item) => s + (regalado.get(item.id) ?? 0), 0) / 100,
    subtotalFueraDeCuenta: sinPaquete.reduce((s, item) => s + (fueraDeCuenta.get(item.id) ?? 0), 0) / 100,
    // D16 (spec §4.8): el contrato y el impuesto de la cabecera y de cada renglón (el `include` ya los trae).
    contratoDePrecio: order.contratoDePrecio ?? null,
    taxAmount: Number(order.taxAmount ?? 0),
    items: order.items
      .filter(item => item.productId && item.product) // Skip items with deleted products
      .map(item => ({
        id: item.id,
        productId: item.productId!,
        categoryId: item.product!.categoryId,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        // Sin esto, el guard anti doble-descuento de calculateDiscountAmount
        // era código muerto: el contexto de producción nunca traía la marca.
        orderPromotionId: item.orderPromotionId ?? null,
        taxAmount: Number(item.taxAmount ?? 0),
        regalado: estaRegalado(item),
        regaladoPesos: (regalado.get(item.id) ?? 0) / 100,
        fueraDeCuentaPesos: (fueraDeCuenta.get(item.id) ?? 0) / 100,
        pagadoConPaquete: pagadoConPaquete(order, item),
        modifiers: item.modifiers
          .filter(m => m.modifier) // Skip modifiers that were deleted
          .map(m => ({
            id: m.modifier!.id,
            modifierGroupId: m.modifier!.groupId,
            // Lo COBRADO por ese extra (guardado en la línea), no su precio de hoy: pudo respetarse el que vio el cliente.
            // hz:a9657299:D2: en todo el renglón, con sus veces y sus piezas (2 cafés con leche = 2 leches).
            // hz:dffff673:D1: sin `discountAmount`, como siempre: el arreglo del reporte con lo regalado no mueve el motor (deuda-encontrada.md).
            price: Number(m.price) * (m.quantity ?? 1) * piezasDelExtra({ ...item, discountAmount: 0 }),
          })),
      })),
    // Tarjeta na24531d (Codex r6 #1): una fila marcada de un cobro de vales es sólo reporte; no cuenta como «ya aplicado».
    appliedDiscounts: order.orderDiscounts
      .filter(od => !esFilaDeValeV7(od.reparto))
      .map(od => ({
        discountId: od.discountId ?? '',
        amount: Number(od.amount),
        isAutomatic: od.isAutomatic,
      })),
  }
}

const centavosQueReparte = (r?: RepartoDescuento): number => Object.values(r?.renglones ?? {}).reduce((s, c) => s + c, 0)

/** La fila que aplicar va a escribir y cómo queda la cuenta con ella: la usan aplicar y la lista de la terminal (D3). */
function cuentaConLaFilaNueva(
  order: { subtotal: Prisma.Decimal; discountAmount: Prisma.Decimal; contratoDePrecio: string | null },
  discount: DiscountCalculationResult,
  renglones: Parameters<typeof importesDeLasFilas>[0],
  filas: Parameters<typeof importesDeLasFilas>[1],
) {
  const alreadyDiscounted = Number(order.discountAmount)
  const libre = Math.round(Math.max(0, Number(order.subtotal) - alreadyDiscounted) * 100) / 100
  // hz:a9657299:D2: el de extras no se recorta aquí contra un % de cuenta que se re-deriva después; lo que le cabe se mide abajo.
  const pedido = discount.extras ? discount.amount : Math.min(discount.amount, libre)
  // B2 (spec §4.1, D7): el motor guarda a qué renglones aplicó, con SU base; la sincronización pone los centavos sin pasar la capacidad de
  // cada renglón. P1: un DIRIGIDO ya no se re-deriva sobre toda la cuenta; con ámbito, dentro de él.
  const repartoNuevo = {
    ...(discount.alcance === 'DIRIGIDO'
      ? nuevoRepartoDirigido(pedido, discount.pesosPorRenglon ?? {}, {
          espejo: false,
          descuentoId: discount.discountId,
          ambito: discount.ambito ?? null,
          ambitoPorRenglon: discount.ambitoPorRenglon ?? null,
          tope: discount.tope ?? null,
          // hz:2a215c44:D6: el fijo de D1 (abajo, `fijoDirigido`) lo declara, para que un recálculo lo baje si pierde lugar. El 2×1 no.
          guardaLoQueCabe: (discount.type === 'FIXED_AMOUNT' && !discount.dosPorUno) || !!discount.extras,
          extras: discount.extras,
        })
      : nuevoRepartoDeCuenta({
          // hz:39c8d06e:D5 (founder, 11-dic: «B»): el fijo de TODA la cuenta rebaja también el combo, como el POS y Square (visto): va a
          // todos los renglones de HOY, sin base. hz:6bbbf4a8:D1: la cortesía de toda la cuenta también va al combo (su importe ya lo
          // cuenta, `calculateDiscountAmount`, y su `idsBase` es nulo). El % de cuenta deja fuera las promociones (D5 de hz:518a5782) y un
          // AUTOMÁTICO también: nunca se le encima a un combo (`calculateDiscountAmount`).
          conPromociones: (discount.type === 'FIXED_AMOUNT' || discount.type === 'COMP') && !discount.isAutomatic,
          base: discount.type === 'FIXED_AMOUNT' && !discount.isAutomatic ? null : (discount.idsBase ?? null),
          tope: discount.tope ?? null,
        })),
    // Codex r2 N3: la fila PARTICIPA en D16 aunque su reducción resulte 0; así un re-reparto posterior la recalcula.
    ...(discount.reduceImpuesto && order.contratoDePrecio === 'IVA_APARTE' ? { reduceImpuesto: true } : {}),
  }
  // Una cuenta sin renglones (anterior a B2, un cobro sin productos) no tiene de dónde re-derivar: guarda lo evaluado, como antes.
  if (renglones.length === 0)
    return { pedido, repartoNuevo, descuento: alreadyDiscounted + pedido, noRebajaNada: false, fijoDirigido: false }
  const evaluado = {
    id: '~nueva',
    type: discount.type,
    value: discount.value,
    amount: pedido,
    appliedToItemIds: [] as string[],
    reparto: repartoNuevo,
    createdAt: new Date(),
  }
  // 🔴 hz:2a215c44:D1 (founder 8-dic: «A»): un FIJO dirigido (de producto, categoría o extras) no se re-deriva, así que guarda lo que el
  // reparto le pone como la fila más nueva, nunca más, y así se queda (quitar otro descuento después no lo agranda). Antes guardaba lo
  // evaluado aunque sus renglones ya estuvieran rebajados (100 % a A y $50 fijo a A ⇒ $50 guardados, $0 repartidos, la cuenta $50 abajo).
  // Lo que le cabe se mide con las demás filas como quedan SIN él (Codex r3 #1, r4 #1): con su importe, el tope de exceso recortaba otro %
  // y le abría un lugar que desaparecía al guardar menos. El 2×1 (también el de «Monto fijo»), las cortesías y el fijo de cuenta siguen
  // como hoy (R10: un 2×1 cuenta lo regalado para armar el par; ver la deuda de D1).
  // 🔴 hz:6bbbf4a8:D2: lo mismo para el fijo y la cortesía AUTOMÁTICOS de toda la cuenta: no tocan el combo, y topados contra TODA la
  // cuenta guardaban de más (50 % y $250 sobre A + B + combo: $200 guardados, $100 repartidos) y la cabecera se comía el combo. Al aplicarse
  // guardan lo que les cabe y así se quedan (como el fijo dirigido). Lo de después (anular, regalar) sigue como hoy: ver la deuda de D2.
  // hz:a9657299:D2: y lo mismo para el de extras, y para lo que no se re-deriva (2×1, cortesía) si la cuenta ya trae extras rebajados.
  const fijoDirigido =
    !!discount.extras ||
    (filas.some(f => leerReparto(f.reparto)?.extras) &&
      !seRecalculaComoPorcentajeDeCuenta(evaluado) &&
      !seRecalculaDentroDeSuAmbito(evaluado)) ||
    (discount.type === 'FIXED_AMOUNT' && repartoNuevo.alcance === 'DIRIGIDO' && !discount.dosPorUno) ||
    ((discount.type === 'FIXED_AMOUNT' || discount.type === 'COMP') && repartoNuevo.alcance === 'CUENTA' && !!discount.isAutomatic)
  let cabe = pedido
  if (fijoDirigido) {
    const { montosRederivados: sinEl } = importesDeLasFilas(renglones, [...filas, { ...evaluado, amount: 0 }])
    const conMontos = [...filas.map(f => (sinEl.has(f.id) ? { ...f, amount: sinEl.get(f.id)! } : f)), evaluado]
    const final = repartosDeLaOrden(renglones, conMontos, { rederivadas: new Set(sinEl.keys()) }).get(evaluado.id)
    cabe = Math.min(pedido, Object.values(final?.renglones ?? {}).reduce((suma, c) => suma + c, 0) / 100)
  }
  let reparto: RepartoDescuento = repartoNuevo
  if (discount.extras) {
    // hz:a9657299:D2: si le quitaría lugar a una fila que conserva su importe (un fijo o una cortesía de cuenta), cede: se queda con lo
    // más que deja a esa fila repartir lo mismo que sin él y a la cuenta en no menos de $0. Sin nada que ceder no busca.
    const cuentaCon = (cents: number) => {
      const todas = [...filas, { ...evaluado, amount: cents / 100 }]
      const { montosRederivados: m, descuento: suma } = importesDeLasFilas(renglones, todas)
      const conMontos = todas.map(f => (m.has(f.id) ? { ...f, amount: m.get(f.id)! } : f))
      return { m, suma, repartos: repartosDeLaOrden(renglones, conMontos, { rederivadas: new Set(m.keys()) }) }
    }
    const sinEl = cuentaCon(0).repartos
    const cuadra = (cents: number) => {
      const { m, suma, repartos } = cuentaCon(cents)
      return (
        aCentavos(suma) <= aCentavos(order.subtotal) &&
        filas.every(f => m.has(f.id) || centavosQueReparte(repartos.get(f.id)) >= centavosQueReparte(sinEl.get(f.id)))
      )
    }
    let cents = aCentavos(cabe)
    if (!cuadra(cents)) {
      let no = cents
      cents = 0
      while (no - cents > 1) {
        const medio = Math.floor((cents + no) / 2)
        if (cuadra(medio)) cents = medio
        else no = medio
      }
    }
    reparto = cuentaCon(cents).repartos.get(evaluado.id) ?? repartoNuevo
    cabe = centavosQueReparte(reparto) / 100
  }
  const provisional = { ...evaluado, amount: cabe, reparto }
  const enMemoria = [...filas, provisional]
  const { montosRederivados: montos, descuento } = importesDeLasFilas(renglones, enMemoria)
  // Lo que la fila nueva REPARTIRÍA tras el recálculo (no sólo su importe): un % de cuenta cuyos renglones ya están cubiertos guarda su
  // importe pero no rebaja ningún producto (Codex r8 #2). Un fijo dirigido que no cabe tampoco rebaja nada (D1).
  let noRebajaNada = fijoDirigido && aCentavos(cabe) <= 0
  if (montos.has(provisional.id)) {
    const conMontos = enMemoria.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))
    const final = repartosDeLaOrden(renglones, conMontos, { rederivadas: new Set(montos.keys()) }).get(provisional.id)
    noRebajaNada = Object.values(final?.renglones ?? {}).reduce((suma, c) => suma + c, 0) <= 0
  }
  return { pedido: cabe, repartoNuevo: reparto, descuento, noRebajaNada, fijoDirigido }
}

// 🔴 S9 (P2-5; Codex r1 P1, ruling del controlador): la cuenta de un folio anulado y revivido conserva el precio que vio la clienta.
// Su beneficio ya regresó y quedó como cortesía SIN `discountId`, así que «ya aplicado» (abajo) no lo reconoce: un automático o el
// de la clienta lo volvería a dar (dos rebajas de $85 sobre $219). Ahí sólo entra lo que el personal elige a mano (`forceDiscountId`).
// Tarjeta na24531d (Codex r7 #1): una fila marcada de un cobro de vales (sólo reporte) nunca es esa cortesía de folio, aunque su
// descuento del catálogo se llame igual.
function conservaElPrecioQueVio(order: EvaluationOrder): boolean {
  return order.orderDiscounts.some(od => od.isComp && od.compReason === MOTIVO_BENEFICIO_REGRESADO && !esFilaDeValeV7(od.reparto))
}

/**
 * D3 (hz:2a215c44): cuánto baja la cuenta HOY si se toca cada descuento de la lista, con las mismas reglas y la misma cuenta que
 * aplicar. Antes se calculaba sobre toda la cuenta. Es el renglón de descuento: no incluye el IVA aparte ni el cargo por servicio.
 * ponytail: recalcula la cuenta una vez por descuento, sin ceder el hilo (100 descuentos × 100 renglones ≈ 0.4 s); lo que una
 * cuenta anterior a B2 trae sólo en la cabecera entra como una fila fija.
 */
export function cotizarLaLista(
  order: EvaluationOrder,
  eligibleDiscounts: DiscountCandidate['discount'][],
  customerDiscounts: DiscountCandidate['discount'][],
): (discountId: string) => number {
  const context = contextoDeLaCuenta(order)
  const conserva = conservaElPrecioQueVio(order)
  const antes = aCentavos(order.discountAmount)
  const sinFila = antes - order.orderDiscounts.reduce((suma, f) => suma + aCentavos(f.amount), 0)
  const filas: Parameters<typeof importesDeLasFilas>[1] = [...order.orderDiscounts]
  if (sinFila > 0) {
    const fija = { type: 'FIXED_AMOUNT', value: sinFila / 100, amount: sinFila / 100, appliedToItemIds: [], reparto: null }
    filas.push({ ...fija, id: '~historico', createdAt: order.createdAt })
  }
  const delCliente = conserva ? [] : customerDiscounts

  return discountId => {
    const calculo = descuentosQueEntran(context, eligibleDiscounts, delCliente, conserva, discountId).find(d => d.discountId === discountId)
    if (!calculo || antes >= aCentavos(order.subtotal)) return 0
    const { descuento, noRebajaNada } = cuentaConLaFilaNueva(order, calculo, order.items, filas)
    return noRebajaNada ? 0 : Math.max(0, aCentavos(descuento) - antes) / 100
  }
}

/** The evaluator proper, over an Order already loaded through `db` (under the writer's lock when it writes). */
async function evaluateOrderDiscounts(
  order: EvaluationOrder,
  forceDiscountId: string | undefined,
  db: Prisma.TransactionClient,
): Promise<DiscountCalculationResult[]> {
  const context = contextoDeLaCuenta(order)

  const conservaSuPrecio = conservaElPrecioQueVio(order)

  // Get eligible automatic discounts. D16 (hz:b269897f): el mínimo contra lo que queda tras los descuentos ya puestos.
  const baseDelMinimo = baseDeLaCompraMinima(order)
  const eligibleDiscounts = await getEligibleDiscounts(order.venueId, order.customerId ?? undefined, baseDelMinimo, db)

  // Also get customer-specific discounts if customer is identified
  let customerDiscounts: DiscountCandidate['discount'][] = []
  if (order.customerId && !conservaSuPrecio) {
    customerDiscounts = await getCustomerDiscounts(order.venueId, order.customerId, baseDelMinimo, db)
  }

  return descuentosQueEntran(context, eligibleDiscounts, customerDiscounts, conservaSuPrecio, forceDiscountId)
}

/** Cuáles entran en la cuenta y cuánto vale cada uno (prioridad y acumulación): la usan el evaluador y la lista de la terminal (D3). */
function descuentosQueEntran(
  context: OrderContext,
  eligibleDiscounts: DiscountCandidate['discount'][],
  customerDiscounts: DiscountCandidate['discount'][],
  conservaSuPrecio: boolean,
  forceDiscountId: string | undefined,
): DiscountCalculationResult[] {
  // A hand-picked catalog discount is eligible but not automatic — keep it too when
  // the caller named it (see `forceDiscountId` in this function's doc).
  const automaticDiscounts = eligibleDiscounts.filter(d => (d.isAutomatic && !conservaSuPrecio) || d.id === forceDiscountId)

  // Combine and deduplicate
  const allDiscounts = [...automaticDiscounts, ...customerDiscounts]
  const uniqueDiscounts = allDiscounts.filter((d, i, arr) => arr.findIndex(x => x.id === d.id) === i)

  // Sort by priority (highest first)
  uniqueDiscounts.sort((a, b) => b.priority - a.priority)

  // Calculate discount amounts
  const results: DiscountCalculationResult[] = []
  let appliedNonStackable = false

  for (const discount of uniqueDiscounts) {
    // Skip if already applied
    if (context.appliedDiscounts.some(ad => ad.discountId === discount.id)) {
      continue
    }

    // Handle stacking rules
    if (!discount.isStackable && appliedNonStackable) {
      continue // Can't stack non-stackable discounts
    }
    if (!discount.isStackable && results.length > 0) {
      continue // Non-stackable discount but we already have discounts
    }

    const calculation = calculateDiscountAmount(discount, context)

    if (calculation.amount > 0) {
      results.push(discount.minPurchaseAmount != null ? { ...calculation, compraMinima: discount.minPurchaseAmount } : calculation)

      if (!discount.isStackable) {
        appliedNonStackable = true
      }
    }
  }

  return results
}

/**
 * Canonical Order lock for every discount writer — the same `SELECT … FOR UPDATE` that payments and fiscal
 * admission take, so a discount never interleaves with a capture that is reading the Order.
 *
 * TPV callers pass the authoritative `venueId`. A legacy caller without it may resolve ONLY this Order's tenant
 * inside the transaction; that pre-lock read is discarded and everything that decides money is reread after the lock.
 * Returns the locked tenant (and whether it is an online order), or null when the Order is missing or belongs to another venue.
 */
async function lockDiscountOrder(
  tx: Prisma.TransactionClient,
  orderId: string,
  venueId?: string,
): Promise<{ tenant: string; enLinea: boolean } | null> {
  const tenant = venueId ?? (await tx.order.findUnique({ where: { id: orderId }, select: { venueId: true } }))?.venueId
  if (!tenant) return null
  if (!(await bloquearCuentaParaEditar(tx, { venueId: tenant, orderId }))) return null
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo; ningún descuento lo toca.
  const enLinea = await assertCardOrderMoneyFrozenInTx(tx, { venueId: tenant, orderId }, { soloRebaja: true })
  return { tenant, enLinea }
}

/** TPV callers (authoritative venue) keep their 404; legacy callers keep the result object they always received. */
function orderNotFound(venueId?: string): ApplyDiscountResult {
  if (venueId) throw new NotFoundError('Order not found')
  return { success: false, amount: 0, newOrderTotal: 0, error: 'Order not found' }
}

/**
 * Apply a catalog discount to an order
 *
 * 🔴 The engine owns the transaction and the Order lock. `discount` is only INTENT (which catalog rule): a
 * precomputed calculation was read without this lock and discount writers never bump `Order.version`, so its
 * amount, tax and eligibility are recomputed here from the locked Order, the same transaction and the evaluator.
 *
 * @param orderId - Order ID
 * @param discount - The catalog discount id (TPV picker), or a previously calculated result (legacy callers)
 * @param appliedById - Staff ID applying the discount
 * @param authorizedById - Staff ID authorizing (for comps)
 * @param venueId - Authoritative tenant. With it, a missing Order THROWS instead of returning an error result (TPV contract).
 *   A catalog id (`discount` as a string) that is inactive or ineligible throws on its own, with or without `venueId`.
 * @param puedeRegalar - Quien aplica tiene `orders:comp`. Falla cerrado: sin él, un descuento COMP (regala la cuenta) es 403 (D1).
 */
export async function applyDiscountToOrder(
  orderId: string,
  discount: DiscountCalculationResult | string,
  appliedById?: string,
  authorizedById?: string,
  venueId?: string,
  puedeRegalar = false,
): Promise<ApplyDiscountResult> {
  // R65 b: las bitácoras nacen DENTRO de cada intento y salen en el retorno; un intento abortado por 40P01 no deja las suyas.
  const { result, audits } = await withDeadlockRetry(
    async tx => {
      const audits: LogActionParams[] = []
      const result = await applyDiscountToOrderInTx(tx, audits, orderId, discount, appliedById, authorizedById, venueId, puedeRegalar)
      return { result, audits }
    },
    { etiqueta: 'applyDiscountToOrder', ...ORDER_LOCK_WAIT_BUDGET },
  )
  anotarDescuentosAplicados(audits)
  return result
}

/** El log y la bitácora de lo que quedó: SÓLO después del commit. */
export function anotarDescuentosAplicados(audits: LogActionParams[]): void {
  anunciarDescuentosAplicados(audits)
  for (const audit of audits) void logAction(audit)
}

/** Lo mismo que `applyDiscountToOrder`, dentro de la transacción de quien llama, que emite `audits` después de su commit. */
export async function applyDiscountToOrderInTx(
  tx: TxConReintento,
  audits: LogActionParams[],
  orderId: string,
  discount: DiscountCalculationResult | string,
  appliedById?: string,
  authorizedById?: string,
  venueId?: string,
  puedeRegalar = false,
): Promise<ApplyDiscountResult> {
  const suya = await lockDiscountOrder(tx, orderId, venueId)
  const order = suya ? await tx.order.findUnique({ where: { id: orderId, venueId: suya.tenant }, include: ORDER_EVALUATION_INCLUDE }) : null
  if (!order) return orderNotFound(venueId)
  if (order.paymentStatus === 'PAID') throw new BadRequestError(CUENTA_PAGADA_SIN_DESCUENTOS)
  await rechazarSiTieneAbonoEnTx(tx, order.venueId, order) // D1
  await rechazarSiHayCobroEnLaTerminal(tx, { venueId: order.venueId, orderId }) // D1 · Codex r3 #3

  const picked = typeof discount === 'string'
  const discountId = picked ? discount : discount.discountId
  if (picked) {
    const catalog = await tx.discount.findFirst({
      where: { id: discountId, venueId: order.venueId, active: true },
      select: { id: true },
    })
    if (!catalog) throw new NotFoundError('Este descuento ya no está disponible')
    // D4: con cupón activo, sólo si es el asignado que esta clienta puede usar hoy (la misma regla que su lista).
    if ((await conCuponActivo(tx, [discountId])).size > 0) {
      const suyos = order.customerId ? await getCustomerDiscounts(order.venueId, order.customerId, Number(order.subtotal), tx) : []
      if (!suyos.some(d => d.id === discountId)) {
        return { success: false, amount: 0, newOrderTotal: Number(order.total), error: DESCUENTO_SOLO_CON_CODIGO }
      }
    }
  } else if (order.orderDiscounts.some(od => od.discountId === discountId && !esFilaDeValeV7(od.reparto))) {
    return { success: false, amount: 0, newOrderTotal: Number(order.total), error: 'Este descuento ya está en la cuenta' }
  }

  // `forceDiscountId`: a hand-picked rule is not automatic; every other eligibility and stacking rule still runs.
  const fresh = (await evaluateOrderDiscounts(order, discountId, tx)).find(d => d.discountId === discountId)
  if (!fresh) {
    if (picked) throw new BadRequestError('Este descuento no aplica a esta cuenta')
    return { success: false, amount: 0, newOrderTotal: Number(order.total), error: 'Este descuento no aplica a esta cuenta' }
  }

  // hz:a5bfc2b4:D1: la del catálogo que regala es una cortesía: la guarda del candado, ahora sin `soloRebaja`.
  if (fresh.type === 'COMP' && suya?.enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId: order.venueId, orderId })
  // D1 (hz:f34960c5:D1): el tipo se lee aquí, bajo el candado; regalar la cuenta pide el permiso de cortesía, como D14 y `/comp`.
  if (fresh.type === 'COMP' && !puedeRegalar) throw new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
  // D2 (hz:f34960c5:D2): «requiere aprobación» sólo lo cumple una cortesía, aprobada con `orders:comp`. Para otro tipo no hay
  // todavía permiso que apruebe: se rechaza aunque llegue un autorizador (antes valía cualquier id que mandara la app).
  if (fresh.requiresApproval && fresh.type !== 'COMP') {
    return {
      success: false,
      amount: 0,
      newOrderTotal: Number(order.total),
      error: 'Este descuento requiere aprobación: no se puede aplicar desde la terminal',
    }
  }
  // Aquí una COMP ya trae `orders:comp` verificado: ésa ES la aprobación, aunque no quede autorizador registrado (dueño de la
  // organización sin membresía en la sucursal, como la cortesía manual).
  const aprobada = fresh.type === 'COMP' && fresh.requiresApproval ? { ...fresh, requiresApproval: false } : fresh
  return applyEvaluatedDiscount(tx, order, aprobada, audits, appliedById, authorizedById)
}

/**
 * S10 (R4): el «Discount applied…» del log sale DESPUÉS del commit, de las bitácoras que el cuerpo devolvió; dentro de la transacción
 * (una cotización que se deshace, un intento abortado por 40P01) anunciaría un descuento que nunca quedó.
 */
function anunciarDescuentosAplicados(audits: LogActionParams[], nombres: ReadonlyMap<string, string> = new Map()): void {
  for (const a of audits) {
    if (a.action !== 'DISCOUNT_APPLIED') continue
    const data = (a.data ?? {}) as { discountId?: string; amount?: number }
    logger.info(`🎟️ Discount applied to order ${a.entityId}: ${nombres.get(data.discountId ?? '') ?? data.discountId} (-$${data.amount})`)
  }
}

/**
 * Tx-only application of a FRESH evaluation: the caller holds the Order lock and read `order` under it.
 * Audits are collected, never emitted here — the caller flushes them only after its commit.
 */
async function applyEvaluatedDiscount(
  tx: TxConReintento,
  order: Prisma.OrderGetPayload<{ include: { orderDiscounts: true } }> & { items: Array<{ creditPackId: string | null }> },
  discount: DiscountCalculationResult,
  audits: LogActionParams[],
  appliedById?: string,
  authorizedById?: string,
  deferredUses?: string[],
): Promise<ApplyDiscountResult> {
  const orderId = order.id
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId: order.venueId, orderId })
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo. (`order` ya viene releída bajo el candado del llamador.)
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'descuentos')
  // Check if discount is already applied (na24531d: la fila marcada de un cobro de vales es sólo reporte, no cuenta)
  if (order.orderDiscounts.some(od => od.discountId === discount.discountId && !esFilaDeValeV7(od.reparto))) {
    return {
      success: false,
      amount: 0,
      newOrderTotal: Number(order.total),
      error: 'Este descuento ya está en la cuenta',
    }
  }

  // Check if discount requires approval and we don't have authorization
  if (discount.requiresApproval && !authorizedById) {
    return {
      success: false,
      amount: 0,
      newOrderTotal: Number(order.total),
      error: 'Este descuento requiere aprobación: no se puede aplicar desde la terminal',
    }
  }

  // 🔴 MONEY: `discount.amount` viene calculado contra el subtotal COMPLETO (calculateDiscountAmount
  // no conoce los descuentos ya aplicados), así que al apilar varios stackables la suma podía
  // pasarse del subtotal y dejar `total` NEGATIVO — enmascarado como cuenta pagada por el
  // Math.max(0,…) de remainingBalance. Recortamos contra lo que queda por descontar.
  // Ver `applyManualDiscount` (misma defensa) y la memoria descuento-manual-acumula-sin-tope.
  // hz:433063d4:D18: con paquete, lo que queda es lo que no es paquete: con eso ya en $0, el lote guardaba una fila de $0 y gastaba un uso.
  const subtotal = Number(order.subtotal)
  const alreadyDiscounted = Number(order.discountAmount)
  const remainingDiscountable = libreSinPaquete(
    Math.round(Math.max(0, subtotal - alreadyDiscounted) * 100) / 100,
    order.items?.some(esRenglonDePaquete) ? await baseSinPaqueteDeLaCuentaEnTx(tx, orderId) : null,
  )

  if (remainingDiscountable <= 0) {
    return {
      success: false,
      amount: 0,
      newOrderTotal: Number(order.total),
      error: 'La cuenta ya está completamente descontada; no se puede aplicar otro descuento.',
    }
  }

  // 🔴 D5 (hz:518a5782, founder 8-dic: «A»): aplicar recalcula TODA la cuenta con la regla única de los recalculadores
  // (`importesDeLasFilas`), igual que quitar un descuento (B, 12-nov) y que el POS (`recalculateOrderTotals`). Antes el motor guardaba lo
  // evaluado topado sólo contra la cuenta y repartía las filas viejas con sus centavos guardados: 80 % + 80 % sobre A guardaba $80 y
  // repartía $20 (la cuenta $60 abajo hasta la ronda), y con varios % y un redondeo la ronda movía un centavo (Codex r5-r6 de D5). Ahora lo
  // que se ve al aplicar es lo que deja la ronda. Si la fila nueva no rebaja nada: a mano se rechaza antes de escribir (sin fila ni uso),
  // como el POS (D18, hz:a3cf9914); el lote automático la guarda en $0 para que un premio le haga lugar (la tienda la quita al final si
  // sigue en $0, D7; Mesas la conserva).
  // Codex r1 P1: lo que la cabecera trae fuera de toda fila (orden anterior a B2…) queda en su fila antes de crear ésta. Va ANTES de la
  // cuenta en memoria (Codex r7 #2 de D5): esa fila entra al recálculo y puede dejar la nueva en $0. Si se rechaza, queda congelada (no
  // cambia la cabecera), como al quitar.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  const renglones = await renglonesParaReparto(tx, orderId)
  const recalcula = renglones.length > 0
  // hz:2a215c44:D1: un FIJO dirigido ya viene con lo que le cabe (`pedido`, medido en `cuentaConLaFilaNueva`); si no le cabe nada, tampoco
  // se pone en el lote (un % en $0 sí, porque puede crecer, D5; un fijo nunca crecería).
  const { pedido, repartoNuevo, noRebajaNada, fijoDirigido } = cuentaConLaFilaNueva(
    order,
    discount,
    renglones,
    recalcula ? await filasDeLaOrden(tx, orderId) : [],
  )
  const guardar = pedido
  const enLote = deferredUses !== undefined // sólo el lote automático difiere sus contadores
  if (noRebajaNada && (!enLote || fijoDirigido)) {
    return {
      success: false,
      amount: 0,
      newOrderTotal: Number(order.total),
      error: `El descuento "${discount.name}" no rebaja nada en esta cuenta, así que no se aplicó`,
    }
  }

  // Create order discount record
  const orderDiscount = await tx.orderDiscount.create({
    data: {
      orderId,
      discountId: discount.discountId,
      type: discount.type,
      name: discount.name,
      value: discount.value,
      amount: guardar, // un % lo re-deriva el recálculo de abajo, en esta misma transacción; lo demás, lo que le cupo (D1)
      // D16: nace en 0 —la escribe la sincronización de abajo—; con la vista previa aquí, el tope de cabecera (impuesto +
      // Σ guardadas) se inflaba y el IVA se restaba dos veces.
      taxReduction: 0,
      isAutomatic: discount.isAutomatic,
      isComp: discount.type === 'COMP',
      appliedById,
      authorizedById,
      reparto: comoJson(repartoNuevo),
    },
  })
  // Bajo el candado y antes de escribir los totales: si esa escritura falla, el reparto también se revierte. La cabecera es Σ filas.
  const filas = await filasDeLaOrden(tx, orderId)
  const { montosRederivados, descuento } = recalcula
    ? importesDeLasFilas(renglones, filas)
    : { montosRederivados: new Map<string, number>(), descuento: alreadyDiscounted + guardar }
  // ponytail: el lote automático recalcula la cuenta una vez por descuento (filas × descuentos escrituras); con decenas de automáticos
  // acumulables en una cuenta, recalcular una sola vez al final del lote.
  const sincronizado = await sincronizarRepartos(tx, orderId, { renglones, filas, montosRederivados })
  // D1 (Codex r5 #1): medirlo sin él puede diferir del reparto final por un centavo de redondeo (el tope de exceso movió un % que reparte
  // por centavos). El fijo se queda con lo que de verdad repartió: bajarlo a eso no mueve el reparto de nadie (no cupo, así que sus
  // renglones ya están llenos), y la cabecera baja lo mismo. Si no repartió nada, a mano se deshace todo (sin fila ni uso).
  const repartio = Object.values(sincronizado.repartos.get(orderDiscount.id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
  const medido = recalcula && fijoDirigido ? Math.max(0, aCentavos(guardar) - repartio) : 0
  // hz:2a215c44:D6: la regla única (`importesDeLasFilas`) ya baja el fijo marcado a lo que reparte, y `descuento` ya lo trae; aquí sólo
  // se resta lo que ella no bajó (sin esto, la cabecera restaba dos veces ese centavo).
  const sobra = medido > 0 ? Math.max(0, aCentavos(montosRederivados.get(orderDiscount.id) ?? guardar) - repartio) : 0
  // Codex r6 #2: en el lote, un fijo que no repartió nada se quita (sin fila ni uso, como al tocarlo a mano); la cabecera de abajo ya lo
  // descuenta entero (`sobra`). El centavo que eso puede regresarle a otro % en la siguiente ronda es el límite aceptado de D1 (founder,
  // 9-dic: «lo que tú consideres»; docs/audit/huecos-extremadamente-raros.md): el aviso de abajo mide cuántas veces pasa.
  const fueraDelLote = medido > 0 && repartio <= 0 && enLote
  if (medido > 0) {
    if (repartio <= 0 && !enLote)
      throw new BadRequestError(`El descuento "${discount.name}" no rebaja nada en esta cuenta, así que no se aplicó`)
    if (fueraDelLote) await tx.orderDiscount.delete({ where: { id: orderDiscount.id } })
    else await tx.orderDiscount.update({ where: { id: orderDiscount.id }, data: { amount: repartio / 100 } })
    logger.warn('[D1] Un fijo de producto repartió menos de lo medido; se guardó lo repartido (centavo de redondeo)', {
      orderId,
      discountId: discount.discountId,
      medidoCentavos: aCentavos(guardar),
      repartidoCentavos: repartio,
      enLote,
    })
  }
  const appliedAmount = medido > 0 ? repartio / 100 : (montosRederivados.get(orderDiscount.id) ?? aCentavos(guardar) / 100)
  // D16 (spec §4.8; Codex r1 #1, #2, r3 V3): la reducción de la fila nueva la calcula y la escribe SÓLO la sincronización —con
  // el reparto FINAL, sobre el importe ya recortado, en Decimal, con un redondeo y topada al impuesto que la orden trae—, igual
  // que la de las filas anteriores, para CUENTA y DIRIGIDO. Aquí sólo se suma lo que movió: calcularla también aquí la restaba
  // dos veces ($100 + $16 con $10 de descuento quedaba en IVA $12.80).
  const newDiscountAmount = (aCentavos(descuento) - sobra) / 100
  const newTaxAmount = new Prisma.Decimal(order.taxAmount).plus(sincronizado.impuestoDevuelto)
  // 🔴 MONEY: el total sale de `computeStoredOrderTotal` —la ÚNICA definición de la regla—
  // y no de una suma escrita aquí. Escrita aquí OMITÍA `serviceChargeAmount`, que el schema
  // define como ingreso gravable que SUMA al total y entra al corte y al CFDI: descontar
  // borraba el cargo del total guardado hasta que un cobro posterior lo recalculaba.
  // 🔴 MONEY: un cargo por servicio PORCENTUAL se mueve CON la base (subtotal − descuentos),
  // y `order.serviceChargeAmount` es el snapshot CONGELADO. Regla compartida en
  // `shared/serviceCharges.ts`; se persiste abajo porque `computeOrderBalance` —lo que de
  // verdad se cobra— lee el snapshot y no las filas.
  const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(subtotal, newDiscountAmount))
  const newTotal = computeStoredOrderTotal({
    subtotal,
    discountAmount: newDiscountAmount,
    // P12: el IVA entra con la regla compartida (con IVA incluido ya no suma un impuesto escrito; una cancelada no lo debe).
    contratoDePrecio: order.contratoDePrecio,
    taxAmount: newTaxAmount,
    status: order.status,
    serviceChargeAmount: newServiceChargeAmount,
    tipAmount: order.tipAmount,
  }).toNumber()

  await tx.order.update({
    where: { id: orderId },
    data: {
      discountAmount: newDiscountAmount,
      taxAmount: newTaxAmount,
      serviceChargeAmount: newServiceChargeAmount,
      total: newTotal,
      remainingBalance: Math.max(0, newTotal - Number(order.paidAmount)),
    },
  })

  if (fueraDelLote)
    return {
      success: false,
      amount: 0,
      newOrderTotal: newTotal,
      error: `El descuento "${discount.name}" no rebaja nada en esta cuenta, así que no se aplicó`,
    }

  // Increment discount usage counter — the automatic batch defers it (see `applyAutomaticDiscounts`)
  if (deferredUses) deferredUses.push(discount.discountId)
  else
    await tx.discount.update({
      where: { id: discount.discountId },
      data: { currentUses: { increment: 1 } },
    })

  // Reportar SIEMPRE el monto realmente aplicado (recortado), no el solicitado — si no, la
  // bitácora y el retorno mienten cuando el recorte entra en juego. S10 (R4): el log lo emite quien confirma, tras el commit.

  // D3 (Codex D1 r3 #2): `appliedById`/`authorizedById` son `StaffVenue.id`; la bitácora (`ActivityLog.staffId`) quiere a la
  // PERSONA. Con el id de la membresía la inserción violaba la FK y quedaba «sin identificar».
  const actor = appliedById ?? authorizedById
  const staffId = actor ? ((await tx.staffVenue.findUnique({ where: { id: actor }, select: { staffId: true } }))?.staffId ?? null) : null
  audits.push({
    staffId,
    venueId: order.venueId,
    action: 'DISCOUNT_APPLIED',
    entity: 'Order',
    entityId: orderId,
    data: {
      discountId: discount.discountId,
      amount: appliedAmount,
      ...(appliedAmount < discount.amount ? { requestedAmount: discount.amount, cappedTo: appliedAmount } : {}),
      source: 'catalog',
    },
  })

  return {
    success: true,
    orderDiscountId: orderDiscount.id,
    amount: appliedAmount,
    newOrderTotal: newTotal,
  }
}

/**
 * Remove a discount from an order
 *
 * @param orderId - Order ID
 * @param orderDiscountId - OrderDiscount record ID
 * @param venueId - Authoritative tenant (TPV). With it, a missing Order THROWS instead of returning an error result
 */
export async function removeDiscountFromOrder(
  orderId: string,
  orderDiscountId: string,
  staffId?: string,
  venueId?: string,
): Promise<ApplyDiscountResult> {
  // P3 (founder, 1-oct): la terminal devuelve puntos y premio como el móvil, con sus mismas funciones. Se cargan antes de tomar
  // el candado (igual que `removeOrderDiscount`).
  const { refundLoyaltyForOrderDiscount } = await import('../mobile/loyalty.mobile.service')
  const { refundStampRewardForOrderDiscount } = await import('../wallet/redeemStampReward.service')
  // R65 b: las bitácoras nacen DENTRO de cada intento y salen en el retorno; un intento abortado por 40P01 no deja las suyas.
  const { result, audits } = await withDeadlockRetry(
    async tx => {
      const audits: LogActionParams[] = []
      const result = await (async () => {
        // Lock first: the status, totals and the child row that decide the removal are all read under it.
        const suya = await lockDiscountOrder(tx, orderId, venueId)
        const order = suya ? await tx.order.findUnique({ where: { id: orderId, venueId: suya.tenant } }) : null
        if (!order) return orderNotFound(venueId)
        // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
        // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
        rechazarSiEsImportada(order)
        await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cambios de descuento')
        if (order.paymentStatus === 'PAID') throw new BadRequestError('Esta cuenta ya está pagada: su descuento ya no se puede quitar.')

        const orderDiscount = await tx.orderDiscount.findFirst({
          where: { id: orderDiscountId, orderId },
        })

        if (!orderDiscount) {
          return { success: false, amount: 0, newOrderTotal: 0, error: 'Ese descuento ya no está en la cuenta' }
        }
        // Tarjeta na24531d: la fila que nació al cobrar vales V7 (marcada) no se quita desde la caja (cancelar y volver a armar).
        rechazarSiQuitaUnDescuentoDeVale(orderDiscount)

        // hz:2eb4740a:D16: el descuento que una cortesía tapó vuelve con «Quitar»; su catálogo se toma antes de escribir filas.
        const deLaMesa = await tomarLaMesaEnTx(tx, order.venueId, orderId)
        // W7 A1, rediseño B (founder, 12-nov): quitar en la TPV recalcula IGUAL que quitar en el móvil (`removeOrderDiscountInTransaction`
        // → `recalculateOrderTotals`): la cabecera es Σ filas, con los % re-derivados y el tope de la cuenta. R7-1, como el móvil: el
        // resto de cabecera sin fila (orden anterior a B2) se congela en la suya ANTES de quitar; si no, el recálculo lo perdería.
        await conservarDescuentoHistorico(tx, orderId, order.discountAmount)

        // P3: devoluciones en ESTA transacción, con el tenant ya bloqueado (Order → Customer/StampReward, el orden de siempre).
        // Hoy el premio quedaba REDEEMED apuntando a una fila borrada y los puntos no volvían.
        const puntos = await refundLoyaltyForOrderDiscount(tx, order.venueId, orderDiscount, staffId)
        const premio = await refundStampRewardForOrderDiscount(tx, order.venueId, orderDiscount)
        // R3-2: si la fila era espejo, su renglón deja de traer el descuento.
        await revertirDescuentoDelRenglon(tx, orderId, orderDiscount)
        await recordarQueSeQuitoEnTx(tx, orderDiscount)
        await tx.orderDiscount.delete({ where: { id: orderDiscountId } })
        const { regresaron } = await reponerLoTapadoEnTx(tx, {
          venueId: order.venueId,
          orderId,
          quitada: orderDiscount,
          ...deLaMesa,
          quien: staffId,
        })
        // Codex r2 N2: quitar CUALQUIER fila libera lugar (las no espejo también consumen capacidad): las demás se re-reparten
        // siempre, en esta misma transacción y antes de escribir los totales.
        // Codex r2 N2/N3: primero vuelve el impuesto de la fila quitada —así el re-reparto de las demás lo tiene disponible—, luego
        // se re-reparten (siempre) y al final se escriben los totales.
        const devueltoDeLaFila = new Prisma.Decimal(orderDiscount.taxReduction ?? 0)
        if (devueltoDeLaFila.gt(0)) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: devueltoDeLaFila } } })
        // B: la regla única de los recalculadores sobre lo que queda (un % que el tope dejó abajo de lo suyo vuelve con el lugar que
        // libera esta fila; uno que nació sobre lo que quedaba se re-deriva como en el móvil).
        const renglones = await renglonesParaReparto(tx, orderId)
        const filas = await filasDeLaOrden(tx, orderId)
        const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
        const sincronizado = await sincronizarRepartos(tx, orderId, { renglones, filas, montosRederivados })

        // Update order totals
        const newDiscountAmount = descuento
        const newTaxAmount = new Prisma.Decimal(order.taxAmount).plus(devueltoDeLaFila).plus(sincronizado.impuestoDevuelto)
        // 🔴 MONEY — `serviceChargeAmount` ADDS to the total (taxable business revenue,
        // not a tip and not a discount). It was omitted here, so removing a discount
        // from a check that ALSO carried a service charge DROPPED the charge from the
        // stored total and the customer underpaid.
        //
        // Reproduced on hardware against the real DB (NEXGO, 2026-08-06): should have
        // recalculated $35 -> $55 and landed at $35. `order.mobile.service.ts` already
        // included the charge; only this legacy path kept the old formula (since
        // Nov 2025). The bug was LATENT: nobody could remove a discount from the TPV
        // until that action was added, and that is what surfaced it.
        // Misma función que los caminos de APLICAR: era la última copia a mano de la regla, y
        // conservarla aparte es justo lo que dejó a los otros tres sin el cargo por servicio.
        // Gana además el clamp de la mercancía, que aquí faltaba.
        // 🔴 MONEY: aquí la base SUBE (se quita un descuento), así que un cargo PORCENTUAL sube
        // con ella y el error va en la dirección contraria a los demás caminos: con el snapshot
        // congelado el total sale BAJO y el NEGOCIO cobra de menos. Confirmado por Codex.
        const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(order.subtotal, newDiscountAmount))
        const newTotal = computeStoredOrderTotal({
          subtotal: order.subtotal,
          discountAmount: newDiscountAmount,
          // P12: misma regla compartida que al aplicar.
          contratoDePrecio: order.contratoDePrecio,
          taxAmount: newTaxAmount,
          status: order.status,
          serviceChargeAmount: newServiceChargeAmount,
          tipAmount: order.tipAmount,
        }).toNumber()

        // B (Codex r5 #1): re-derivar puede BAJAR la cuenta (dos % que nacieron sobre lo que quedaba vuelven a su % de la cuenta). La
        // TPV, a diferencia del móvil, deja quitar con un abono. D3 «D»: la puerta de todo lo que baja el total, con lo cobrado de los
        // cobros registrados (no sólo la cabecera, Codex r6 #1) y sin propina. Antes de guardar: la transacción revierte todo.
        await alBajarElTotalEnTx(tx, {
          venueId: order.venueId,
          orderId,
          cabecera: order,
          antesSinPropina: totalSinPropinaDeLaCabecera(order),
          nuevoSinPropina: new Prisma.Decimal(newTotal).minus(order.tipAmount ?? 0),
        })

        await tx.order.update({
          where: { id: orderId },
          data: {
            discountAmount: newDiscountAmount,
            taxAmount: newTaxAmount,
            serviceChargeAmount: newServiceChargeAmount,
            total: newTotal,
            remainingBalance: Math.max(0, newTotal - Number(order.paidAmount)),
          },
        })

        // Decrement discount usage counter (if it was a tracked discount). Un cupón no: su uso se cuenta al quedar pagada la venta
        // (`finalizeCouponsForOrder`), y aquí la venta todavía no se paga: bajarlo dejaba el contador abajo de lo real (D5).
        // D24 (Codex r1 #1): la fila que ya devolvió su uso al anular la cuenta (que después revivió por dinero tardío) no resta otro.
        // hz:e82938e1:D31 (nae1cfa6 #1): nunca abajo de 0 (`devolverUsoDelDescuentoEnTx`, el mismo piso de Mesas y de la anulación). Un
        // `decrement` sin piso dejaba el contador en −1 y la promoción daba un uso de más. Restar sólo lo que la fila ocupa (la marca en
        // todos los escritores) es el proyecto «contador de usos con un solo dueño» (docs/proyectos/contador-de-usos-un-solo-dueno.md).
        // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
        // Una parte de una aplicación separada sólo devuelve el uso si ninguna otra parte sigue descontando en otra cuenta.
        if (orderDiscount.discountId && !orderDiscount.couponCodeId && !orderDiscount.usoDevueltoAlAnular) {
          await devolverUsoDeLaFilaQueSeQuitaEnTx(tx, order.venueId, orderDiscount, 'siempre')
        }

        logger.info(`🗑️ Discount removed from order ${orderId}: ${orderDiscount.name} (+$${orderDiscount.amount})`)

        audits.push({
          staffId: staffId ?? null,
          venueId: order.venueId,
          action: 'DISCOUNT_REMOVED',
          entity: 'Order',
          entityId: orderId,
          data: {
            discountId: orderDiscount.discountId,
            pointsRefunded: puntos?.pointsRefunded ?? 0,
            stampRewardReturned: premio?.rewardId ?? null,
            ...(regresaron.length ? { descuentosQueRegresan: regresaron } : {}),
          },
        })

        return {
          success: true,
          amount: Number(orderDiscount.amount),
          newOrderTotal: newTotal,
        }
      })()
      return { result, audits }
    },
    { etiqueta: 'removeDiscountFromOrder', ...ORDER_LOCK_WAIT_BUDGET },
  )
  for (const audit of audits) void logAction(audit)
  return result
}

/**
 * Tienda híbrida (S9; S10 la reusa): las filas `Discount` que una transacción va a tocar, tomadas en UNA pasada por id ascendente
 * (rango 6 de «Orden de candados de la parte 2»). `FOR NO KEY UPDATE` es el modo que toma el `UPDATE` de un contador, así que bloquear
 * antes y escribir después no sube de modo. Devuelve lo leído bajo el candado, en ese orden; un id de otro negocio no sale.
 */
export async function bloquearDescuentosEnOrdenEnTx(
  tx: TxConReintento,
  venueId: string,
  discountIds: Iterable<string>,
): Promise<Array<{ id: string; currentUses: number; maxTotalUses: number | null }>> {
  const unicos = [...new Set(discountIds)].sort()
  if (unicos.length === 0) return []
  return tx.$queryRaw<Array<{ id: string; currentUses: number; maxTotalUses: number | null }>>`
    SELECT id, "currentUses", "maxTotalUses" FROM "Discount"
    WHERE "venueId" = ${venueId} AND id = ANY(${unicos}::text[])
    ORDER BY id
    FOR NO KEY UPDATE`
}

/**
 * Apply all eligible automatic discounts to an order
 *
 * ONE transaction and ONE Order lock for the whole batch: the eligible list is evaluated from the locked Order, each
 * application reads the totals the previous one left, and a failure rolls back every child, charge and total.
 *
 * ⚠️ Known limitation (preserved on purpose): `total` adds each rule's evaluated amount even when the stored
 * amount was capped against the remaining base; the persisted discounts are the capped ones.
 *
 * @param orderId - Order ID
 * @param appliedById - Staff ID applying the discounts
 * @param venueId - Authoritative tenant (TPV)
 */
export async function applyAutomaticDiscounts(
  orderId: string,
  appliedById?: string,
  venueId?: string,
): Promise<{ applied: DiscountCalculationResult[]; total: number }> {
  // R65 b: las bitácoras nacen DENTRO de cada intento y salen en el retorno; un intento abortado por 40P01 no deja las suyas.
  const { applied, audits } = await withDeadlockRetry(
    async tx => {
      const suya = await lockDiscountOrder(tx, orderId, venueId)
      if (!suya) throw new NotFoundError('Order not found')
      return aplicarDescuentosDelMotorEnTx(tx, { venueId: suya.tenant, orderId, appliedById })
    },
    { etiqueta: 'applyAutomaticDiscounts', ...ORDER_LOCK_WAIT_BUDGET },
  )
  anunciarDescuentosAplicados(audits, new Map(applied.map(d => [d.discountId, d.name])))
  for (const audit of audits) void logAction(audit)
  // La misma suma de siempre: los importes evaluados de los que sí se aplicaron, en su orden.
  return { applied, total: applied.reduce((suma, d) => suma + d.amount, 0) }
}

/**
 * Tienda híbrida (S10, P2-4): el cuerpo de `applyAutomaticDiscounts` SIN el candado de la cuenta, para correr dentro de la transacción
 * de quien ya la tiene (o la acaba de crear: la cotización y el folio). Las bitácoras nacen aquí y salen en el retorno (R65 b): quien
 * confirma las publica; dentro no se emite nada (R4).
 *
 * La pasada de contadores va al final y toma las filas `Discount` en UNA pasada ascendente (`bloquearDescuentosEnOrdenEnTx`, rango 6)
 * con las usadas MÁS `bloquearTambien` (el descuento del cupón que esa transacción va a apartar: sólo se bloquea, su contador sube al
 * pagar). `simulacion` (cotizar, R9): sin pasada de contadores, así cotizar no bloquea ni escribe ninguna fila `Discount`; quien llama
 * cuenta en memoria los usos propios (`applied`) para los límites que valida después (R9').
 */
export async function aplicarDescuentosDelMotorEnTx(
  tx: TxConReintento,
  o: { venueId: string; orderId: string; bloquearTambien?: string[]; appliedById?: string; simulacion?: boolean },
): Promise<{ applied: DiscountCalculationResult[]; audits: LogActionParams[] }> {
  const { venueId, orderId } = o
  const audits: LogActionParams[] = []
  const applied: DiscountCalculationResult[] = []
  const order = await tx.order.findUnique({ where: { id: orderId, venueId }, include: ORDER_EVALUATION_INCLUDE })
  if (!order) throw new NotFoundError('Order not found')
  if (order.paymentStatus === 'PAID') throw new BadRequestError(CUENTA_PAGADA_SIN_DESCUENTOS)
  // D1: con un abono no se pone nada nuevo, y lo automático no truena (nadie lo pidió a mano).
  if (await tieneAbonoEnTx(tx, order.venueId, order)) return { applied, audits }
  // D1 (Codex r3 #3): con un cobro de tarjeta en curso en la terminal, lo automático tampoco pone nada (espera a que termine).
  if (await cobroDeTerminalEnCurso(tx, { venueId, orderId })) return { applied, audits }
  // R11 (Codex r5): lo automático no truena sobre una importada de SoftRestaurant, pero tampoco la rearma (su cabecera manda y
  // sus renglones traen el IVA dentro): el resultado vacío, antes de evaluar.
  // Rappi 2b (T10): tampoco un pedido de plataforma.
  // Tarjetas de regalo (R11): basta UN renglón de tarjeta para no rearmar la cuenta (como las demás guardias).
  const seSalta = esOrdenImportada(order) || esPedidoDePlataforma(order) || tieneRenglonDeTarjeta(order.items)
  const discounts = seSalta ? [] : await evaluateOrderDiscounts(order, undefined, tx)
  const usedDiscountIds: string[] = []
  const filaDeCadaUno: (string | undefined)[] = [] // la fila que creó cada uno de `applied`, en el mismo orden

  for (const discount of discounts) {
    // Skip discounts requiring approval in automatic mode
    if (discount.requiresApproval) {
      continue
    }

    const current = await tx.order.findUnique({ where: { id: orderId, venueId: order.venueId }, include: { orderDiscounts: true } })
    if (!current) throw new NotFoundError('Order not found')
    // hz:b269897f:D16: cada uno con mínimo se mide contra lo que dejó el anterior del lote (la cuenta releída bajo el mismo candado),
    // como si la CAJERA los pusiera uno por uno; si ya no llega, no se pone.
    if (
      discount.compraMinima != null &&
      baseDeLaCompraMinima({
        items: await renglonesParaReparto(tx, orderId),
        orderDiscounts: current.orderDiscounts,
        discountAmount: current.discountAmount,
      }) < discount.compraMinima
    )
      continue
    // hz:433063d4:D18: los renglones de arriba dicen si trae paquete (el lote no agrega ni quita renglones, y la cuenta está bloqueada).
    const outcome = await applyEvaluatedDiscount(
      tx,
      { ...current, items: order.items },
      discount,
      audits,
      o.appliedById,
      undefined,
      usedDiscountIds,
    )

    if (outcome.success) {
      applied.push(discount)
      filaDeCadaUno.push(outcome.orderDiscountId)
    }
  }
  // hz:feb65e93:D1 (Codex r3 #1): cada uno informa lo que su fila guardó al terminar el lote, no lo evaluado antes de aplicarlo: en
  // cascada, el segundo % va sobre lo que dejó el primero (50 % y 20 % de $100 guardan $50 y $10, no $50 y $20), y uno dirigido que entra
  // después baja la base de un % de cuenta anterior.
  if (applied.length > 0) {
    const guardadas = await tx.order.findUnique({
      where: { id: orderId, venueId },
      select: { orderDiscounts: { select: { id: true, amount: true } } },
    })
    const importe = new Map(guardadas?.orderDiscounts.map(f => [f.id, Number(f.amount)]))
    applied.forEach((d, i) => {
      const guardado = importe.get(filaDeCadaUno[i] ?? '')
      if (guardado !== undefined) applied[i] = { ...d, amount: guardado }
    })
  }

  // Usage counters go LAST and in ascending id order, so two batches never lock the same Discount rows in opposite
  // orders (ABBA deadlock). Only when/in which order the counter rows are written changes — application order,
  // amounts, caps and stacking above are untouched. S10: with the coupon's Discount to lock too, every row is first taken in ONE
  // ascending pass; without it (applyAutomaticDiscounts) the ascending UPDATEs below already are that pass, exactly as before.
  if (!o.simulacion) {
    if (o.bloquearTambien?.length) await bloquearDescuentosEnOrdenEnTx(tx, venueId, [...usedDiscountIds, ...o.bloquearTambien])
    for (const id of usedDiscountIds.sort()) {
      await tx.discount.update({ where: { id }, data: { currentUses: { increment: 1 } } })
    }
  }

  return { applied, audits }
}

// ==========================================
// MANUAL DISCOUNT APPLICATION
// ==========================================

/**
 * Apply a manual (on-the-fly) discount to an order
 * This creates a transient discount that's not saved to the Discount table
 *
 * @param orderId - Order ID
 * @param type - Discount type (PERCENTAGE, FIXED_AMOUNT, COMP)
 * @param value - Discount value
 * @param name - Motivo que escribió el personal (se guarda en `reason`, nunca en el nombre público)
 * @param appliedById - Staff ID applying
 * @param authorizedById - Manager ID if comp
 * @param compReason - Reason for comp
 * @param venueId - Authoritative tenant (TPV). With it, a missing Order THROWS instead of returning an error result
 * @param puedeRegalar - Quien aplica tiene `orders:comp` (D1). Falla cerrado: sin él, una cortesía (COMP) es 403. El
 *   `authorizedById` ya no decide: es sólo quién quedó registrado (puede faltar, p. ej. dueño sin membresía en la sucursal).
 *   hz:e0b12f00:D1: un % o fijo que deja en $0 lo que queda de los productos también es cortesía y también lo exige.
 * @param autorizadorSiRegala - Con `puedeRegalar`, quién queda como `authorizedById` si el descuento resulta ser un regalo (el
 *   gerente del PIN o quien lo aplicó con su permiso). En un descuento que no regala no cambia nada.
 */
export async function applyManualDiscount(
  orderId: string,
  type: DiscountType,
  value: number,
  name: string,
  appliedById: string | undefined,
  authorizedById?: string,
  compReason?: string,
  venueId?: string,
  puedeRegalar = false,
  autorizadorSiRegala?: string,
): Promise<ApplyDiscountResult> {
  return prisma.$transaction(async tx => {
    // The remaining base below comes from THIS read, under the canonical Order lock.
    const suya = await lockDiscountOrder(tx, orderId, venueId)
    // hz:433063d4:D18: en la misma consulta de la cuenta se lee si trae un renglón de paquete (sin él, ninguna lectura más).
    const order = suya
      ? await tx.order.findUnique({ where: { id: orderId, venueId: suya.tenant }, include: { _count: CON_PAQUETE } })
      : null
    if (!order) return orderNotFound(venueId)
    // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
    // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
    rechazarSiEsImportada(order)
    await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'descuentos')
    if (order.paymentStatus === 'PAID') throw new BadRequestError(CUENTA_PAGADA_SIN_DESCUENTOS)
    await rechazarSiTieneAbonoEnTx(tx, order.venueId, order) // D1
    await rechazarSiHayCobroEnLaTerminal(tx, { venueId: order.venueId, orderId }) // D1 · Codex r3 #3

    // 🔴 MONEY: cada descuento se calcula contra lo que QUEDA por descontar, nunca contra el
    // subtotal completo. Aplicar 100% dos veces descontaba 200% del subtotal y dejaba `total`
    // NEGATIVO — con `remainingBalance` en Math.max(0,…) la cuenta se veía PAGADA sin cobrar.
    // (Bug real en prod 2026-07-30: 100% + 100% + $888 fijo sobre una cuenta de $888 → total
    // −$1,776. Misma clase que Odoo #69807 / #20432.) La rama COMP ya lo hacía bien; ahora las
    // tres comparten la misma base.
    const subtotal = Number(order.subtotal)
    const alreadyDiscounted = Number(order.discountAmount)
    // hz:433063d4:D18: con un paquete en la cuenta, lo que queda por descontar es a lo más lo que no es paquete (`null` sin paquete).
    const sinPaquete = order._count?.items ? await baseSinPaqueteDeLaCuentaEnTx(tx, orderId) : null
    const remainingDiscountable = libreSinPaquete(Math.round(Math.max(0, subtotal - alreadyDiscounted) * 100) / 100, sinPaquete)

    if (remainingDiscountable <= 0) {
      return {
        success: false,
        amount: 0,
        newOrderTotal: Number(order.total),
        error: 'La cuenta ya está completamente descontada; no se puede aplicar otro descuento.',
      }
    }

    // hz:f0b1dac7:D3 (Codex r1 #1): el 100 % de toda la cuenta es la cortesía de toda la cuenta. Así la manda el botón «Cortesía» de
    // «Órdenes» en las TPV 2.12–2.20; se guarda como cortesía (esas TPV la pintan como 100 %) y regala también el combo (hz:6bbbf4a8:D1).
    const cortesia = type === 'COMP' || (type === 'PERCENTAGE' && value === 100)
    let amount = 0
    switch (type) {
      case 'PERCENTAGE':
        if (value < 0 || value > 100) {
          return { success: false, amount: 0, newOrderTotal: Number(order.total), error: 'El porcentaje debe estar entre 0 y 100' }
        }
        // D2: en centavos enteros, mitad hacia arriba (antes $2.13 por 10 % de $21.35).
        amount = porcentajeEnCentavos(aCentavos(remainingDiscountable), value) / 100
        break
      case 'FIXED_AMOUNT':
        amount = Math.min(value, remainingDiscountable)
        break
      case 'COMP':
        amount = remainingDiscountable // Full remaining amount
        // D1 (Codex r2 #2): decide el permiso verificado, no que venga un `authorizedById`.
        if (!puedeRegalar) throw new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
        break
    }

    // Defensa final: el monto nunca puede exceder lo que queda por descontar.
    amount = Math.min(Math.round(amount * 100) / 100, remainingDiscountable)

    // Codex r1 P1: lo que la cabecera trae fuera de toda fila (orden anterior a B2…) queda en su fila antes de crear ésta.
    await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
    // Create order discount record (no discountId since it's manual)
    const orderDiscount = await tx.orderDiscount.create({
      data: {
        orderId,
        type: cortesia ? 'COMP' : type,
        // hz:a029cb6b:D28: el nombre sale en el ticket del cliente; lo que escribió el personal va en su columna, para el reporte.
        name: cortesia ? 'Cortesía' : 'Descuento',
        // Lo que las TPV 2.12–2.20 mandan cuando dejan vacía «Razón» no es un motivo (Codex r3): el reporte dice «Sin motivo».
        reason: /^(descuento manual|cortes[ií]a)$/i.test(name.trim()) ? null : name || null,
        value,
        amount,
        taxReduction: 0, // Manual discounts don't adjust tax by default
        isAutomatic: false,
        isManual: true,
        isComp: cortesia,
        compReason,
        appliedById,
        // `authorizedById` se escribe abajo, cuando el recálculo dice si es un regalo (el del cliente nunca queda en un regalo).
        // hz:f0b1dac7:D3: el % de toda la cuenta deja fuera los combos (founder 8-dic «A», D5 de hz:518a5782), como el cupón y el POS;
        // el fijo y la cortesía de toda la cuenta sí los rebajan (founder 11-dic «B», hz:6bbbf4a8:D1).
        reparto: comoJson(nuevoRepartoDeCuenta({ conPromociones: cortesia || type !== 'PERCENTAGE' })),
      },
    })
    // hz:f0b1dac7:D3: el importe del % sale de la MISMA regla que la siguiente ronda (`importesDeLasFilas`), como el cupón
    // (hz:9520ac8a:D2). Antes guardaba el % con el combo y el siguiente recálculo lo bajaba: la cuenta subía después. El fijo no
    // recalcula las demás filas, como siempre (Codex r1 #2).
    const renglones = type === 'FIXED_AMOUNT' ? [] : await renglonesParaReparto(tx, orderId)
    const recalcula = renglones.length > 0
    let filas = recalcula ? await filasDeLaOrden(tx, orderId) : []
    const { montosRederivados, descuento: rederivado } = recalcula
      ? importesDeLasFilas(renglones, filas)
      : { montosRederivados: new Map<string, number>(), descuento: alreadyDiscounted + amount }
    let descuento = rederivado
    if (montosRederivados.has(orderDiscount.id)) amount = montosRederivados.get(orderDiscount.id)!
    // hz:433063d4:D18: con paquete, lo que no es paquete que queda tras este descuento (el fijo no recalcula: lo de antes menos él).
    // Ahí se mide «regala» y lo que completa la cortesía: el paquete se sigue debiendo.
    const quedaSinPaquete =
      sinPaquete === null
        ? null
        : recalcula
          ? baseSinPaqueteDeLaCuenta(renglones, filas, montosRederivados)
          : Math.max(0, sinPaquete - aCentavos(amount))
    // Codex r1 #2: la cortesía completa lo que la ronda deja: un % guardado antes del arreglo (con el combo) baja en la ronda, y la
    // cuenta debe seguir en $0 ahora y después.
    const falta = cortesia && recalcula ? (quedaSinPaquete ?? aCentavos(subtotal) - aCentavos(descuento)) : 0
    if (falta > 0) {
      amount = (aCentavos(amount) + falta) / 100
      descuento = (aCentavos(descuento) + falta) / 100
      await tx.orderDiscount.update({ where: { id: orderDiscount.id }, data: { amount } })
      filas = filas.map(f => (f.id === orderDiscount.id ? { ...f, amount: new Prisma.Decimal(amount) } : f))
    }
    // Codex r1 #3: lo que no rebaja ni un centavo no se guarda (un % que la columna redondea a 0, un fijo de $0.001). Rechazar deshace
    // la transacción: no queda la fila.
    if (aCentavos(amount) <= 0) throw new BadRequestError('El descuento no rebaja nada en esta cuenta, así que no se aplicó.')
    // hz:e0b12f00:D1 (founder, 6-nov): dejar en $0 lo que queda de los productos es regalar la cuenta, aunque sea un % o un fijo.
    // Se decide con el resultado del recálculo, no con una predicción (como el POS): un 99 % con un combo no regala la cuenta. La
    // propina y el cargo por servicio no cuentan (Codex r1 #2).
    const regala =
      (quedaSinPaquete === null ? aCentavos(subtotal) - aCentavos(descuento) : quedaSinPaquete - Math.max(0, falta)) <= 0 && type !== 'COMP'
    // hz:a5bfc2b4:D1: y una cortesía se frena si el pedido trae algo del paquete.
    if ((regala || cortesia) && suya?.enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId: order.venueId, orderId })
    if (regala && !puedeRegalar) throw new RegaloSinPermisoError()
    // Codex r2 #2: en un regalo nunca queda el `authorizedById` del cliente; sin autorizador verificado, queda vacío.
    const autorizo = regala ? autorizadorSiRegala : authorizedById
    if (autorizo) await tx.orderDiscount.update({ where: { id: orderDiscount.id }, data: { authorizedById: autorizo } })
    // B2b (D16): la sincronización ya escribió en `Order.taxAmount` lo que devolvió al re-repartir las filas marcadas.
    const sincronizado = await sincronizarRepartos(tx, orderId, recalcula ? { renglones, filas, montosRederivados } : undefined)

    // Update order totals. El recálculo topa el exceso y `amount <= remainingDiscountable`, así que el total no queda
    // negativo; el clamp de la mercancía que hace `computeStoredOrderTotal` es cinturón-y-tirantes.
    const newDiscountAmount = descuento
    // 🔴 MONEY: misma regla compartida — sin ella este camino omitía `serviceChargeAmount`.
    // 🔴 MONEY: un cargo por servicio PORCENTUAL se mueve CON la base (subtotal − descuentos),
    // y `order.serviceChargeAmount` es el snapshot CONGELADO. Regla compartida en
    // `shared/serviceCharges.ts`; se persiste abajo porque `computeOrderBalance` —lo que de
    // verdad se cobra— lee el snapshot y no las filas.
    const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(subtotal, newDiscountAmount))
    const newTotal = computeStoredOrderTotal({
      subtotal,
      discountAmount: newDiscountAmount,
      // P12: misma regla compartida que el motor.
      contratoDePrecio: order.contratoDePrecio,
      taxAmount: new Prisma.Decimal(order.taxAmount).plus(sincronizado.impuestoDevuelto),
      status: order.status,
      serviceChargeAmount: newServiceChargeAmount,
      tipAmount: order.tipAmount,
    }).toNumber()

    await tx.order.update({
      where: { id: orderId },
      data: {
        discountAmount: newDiscountAmount,
        serviceChargeAmount: newServiceChargeAmount,
        total: newTotal,
        remainingBalance: Math.max(0, newTotal - Number(order.paidAmount)),
      },
    })

    logger.info(`🎟️ Manual discount applied to order ${orderId}: ${name} (-$${amount})`)

    return {
      success: true,
      orderDiscountId: orderDiscount.id,
      amount,
      newOrderTotal: newTotal,
    }
  }, ORDER_LOCK_WAIT_BUDGET)
}

// ==========================================
// UTILITY FUNCTIONS
// ==========================================

/**
 * Get order discounts summary
 */
export async function getOrderDiscountsSummary(orderId: string) {
  const orderDiscounts = await prisma.orderDiscount.findMany({
    where: { orderId },
    include: {
      discount: {
        select: {
          id: true,
          name: true,
          type: true,
          scope: true,
        },
      },
      couponCode: {
        select: {
          id: true,
          code: true,
        },
      },
      appliedBy: {
        select: {
          staff: {
            select: {
              firstName: true,
              lastName: true,
            },
          },
        },
      },
      authorizedBy: {
        select: {
          staff: {
            select: {
              firstName: true,
              lastName: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  })

  return orderDiscounts.map(od => ({
    id: od.id,
    name: od.name,
    type: od.type,
    value: Number(od.value),
    amount: Number(od.amount),
    taxReduction: Number(od.taxReduction),
    isAutomatic: od.isAutomatic,
    isManual: od.isManual,
    isComp: od.isComp,
    compReason: od.compReason,
    discount: od.discount,
    couponCode: od.couponCode,
    appliedBy: od.appliedBy?.staff ? `${od.appliedBy.staff.firstName} ${od.appliedBy.staff.lastName}` : null,
    authorizedBy: od.authorizedBy?.staff ? `${od.authorizedBy.staff.firstName} ${od.authorizedBy.staff.lastName}` : null,
    createdAt: od.createdAt,
  }))
}
