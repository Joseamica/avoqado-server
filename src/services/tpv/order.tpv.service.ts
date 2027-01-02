import { corregirElTipoDeCobrar, dejarComoPagarDespues } from '../shared/ventaDeCobrar'
import { bloquearCuentaParaEditar, rechazarSiCuentaAnuladaEnTx } from '../shared/cuentaCancelada'
import { declararVersionPropia, marcarLaCuenta } from '../shared/versionDeLaCuenta'
import { lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { cobradoQueCubreEnTx } from '@/services/shared/saldoReabiertoAlReembolsar'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { decirCuantosSonEnTx } from '@/services/reservation/cuantosSon'
import { errorSinProductosPorRegalar } from '../mobile/comp-item.mobile.service'
import { referenciasDeLoRetirado } from '../mobile/descuentoConRecibo.mobile.service'
import { executeHttpOperation, type HttpOperation, type OperationReply } from '../mobile/http-operation.mobile.service'
import { esLlaveDeRonda } from '../mobile/llaveDeRonda'
import { noRebajarDosVecesEnTx, renglonDelEspejo } from '../mobile/separarCuenta/espejoDeUnRenglon'
import { noSePuedeSeparar } from '../mobile/separarCuenta/noSePuedeSeparar'
import { partesDeLosRenglones } from '../mobile/separarCuenta/parteDelRenglon'
import { separadaDe } from '../mobile/separarCuenta/unirPartes'
import { juntadaCon } from '../shared/cuentaUnida'
import {
  CODIGO_PRECIO_CAMBIADO,
  cambiosDeOrdenExistente,
  decidirPrecios,
  rastroDePreciosRespetados,
  renglonesPorLlave,
  seVendioPorPeso,
  type CambioDePrecio,
  type PrecioDecidido,
} from '../mobile/precioQueVioElCliente'
import { getContext } from '../../observability/executionContext'
import prisma from '../../utils/prismaClient'
import { findCustomerIdByPhone } from '../public/customerPhoneLookup'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import { AreaTicketInventoryReservationStatus, Order, OrderDiscount, OrderStatus, PaymentStatus, Prisma } from '@prisma/client'
import {
  NotFoundError,
  BadRequestError,
  ConflictError,
  ValidationError,
  ForbiddenError,
  RegaloSinPermisoError,
} from '../../errors/AppError'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import { NO_ES_FOLIO_POR_PAGAR } from '../online-ordering/constants'
import { retenidaHastaSuHora } from '../online-ordering/salida/enEspera'
import { SocketEventType } from '../../communication/sockets/types'
import { articuloDanado, serializedInventoryService } from '../serialized-inventory/serializedInventory.service'
import { simRegistrationService } from '../serialized-inventory/simRegistration.service'
import { moduleService, MODULE_CODES } from '../modules/module.service'
import { applySalePosting, createSalePostingInTx } from '../inventory/inventoryPosting.service'
import type { ValesSoltados } from '../mobile/areaTicketV7.mobile.service'
import { logAction } from '../dashboard/activity-log.service'
import { membresiaDeQuienLlama } from './discount.tpv.service'
import type { CustomerAttributionActor } from '../shared/customerAttributionPolicy'
import { assertCustomerAttributionUnderLock } from '../shared/ligaDeClienteEnVenta'
import { importePorPesoDeLaPeticionCents } from '../shared/importePorPeso'
import {
  accionDeCortesia,
  buildItemDiscountRow,
  calcularDescuentoExactoCents,
  calculateDiscountPesos,
  filaDeCortesias,
  filaDeDescuentoDeCatalogoEnCuenta,
  filaDeDescuentoDeCuenta,
  validateDiscountActive,
  validateDiscountScopeForItem,
} from '../shared/discount.service'
import {
  anotarAutomaticosSinComprobarEnTx,
  AUTO_DISCOUNT_INVALIDO,
  conHoraDeLaVenta,
  decidirAutomaticos,
  desligarBorradosEnTx,
  filaDelAutomatico,
  grupoDelCliente,
  idsDeAutomaticos,
  loQueRecuerda,
  type AutoDiscountDelRenglon,
  type AutomaticoDelRenglon,
  type DecisionAutomatica,
  type LoQueDiceElRenglon,
} from '../shared/decidirAutomatico'
import { reponerLoTapadoEnTx, tomarLaMesaEnTx } from '../shared/descuentoTapado'
import { sumarUsosDeVentaEnTx } from '../shared/usoDelDescuento'
import { rebajaDelAutomaticoCents } from '../shared/descuentoSoloEnLaCaja'
import { zonaDelNegocio } from '../exports/horaDelNegocio'
import { descuentosDeLosClientes } from '../shared/descuentoDelCliente.service'
import { autorizadorDelDescuentoDelCliente, cubreElImporte, reclamarPinDeCuentaEnTx } from '../mobile/permission-override.mobile.service'
import { CUPON_CAMBIO_DE_VALOR, apartarCupon, canjearCuponEnTx, cuponDeLaVenta, ligarCupon, montoDelCupon } from '../shared/cuponDeLaVenta'
import { computeStoredOrderTotal, diferenciaEnCentavos, impuestoQueSeCobraAparte, summarizeRefunds } from '../shared/orderBalance'
import { chargedTotalDe, leerCobradoDeLaOrden, type CobradoDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { SE_LEE_COMO_AUTOMATICO } from '../shared/cargoPorRenglones'
import { restanteDeLaMesa } from './restanteDeLaMesa'
import { esRenglonDeVale } from '../shared/renglonDeVale'
import { assertNoLiveTerminalCharge, devolverCanjesDeVentaAnuladaEnTx, rechazarCancelacionLocalDeRappi } from '../shared/orderCancelGuard'
import { exigirQueNoSeaDeEncargo, NO_ESTA_EN_CURSO } from '../shared/cuentaDeEncargo'
import { rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { baseSinPaqueteDeLaCuentaEnTx, libreSinPaquete } from '../shared/baseSinPaqueteTx'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { alQuedarPagadaEnTx } from '../creditPacks/entregaDelFolio'
import {
  aCentavos,
  comoJson,
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  porcentajeEnCentavos,
} from '../shared/repartoDescuento'
import { conMarcaDeVales } from '../shared/cuentaConVales'
import { tarjetaDeLaCuenta, type TarjetaDeLaCuenta } from './tarjetaDeLaCuenta'
import { origenesDeRondaTardia } from './table.tpv.service'
import {
  conservarDescuentoHistorico,
  esconderLoRetirado,
  filasDeLaOrden,
  guardarLaMesaEnTx,
  recortarDescuentosDeRenglones,
  renglonesParaReparto,
  retirarImpuestoDeRenglones,
  sincronizarRepartos,
} from '../shared/repartoDescuentoTx'
import { baseDeCargos, recalcularCargosPorServicio } from '../shared/serviceCharges'
import { turnoAbiertoDeLaCaja } from '../shared/turnoDeCaja'
import { cajaDeLaPeticion } from '../shared/cajaDelAparato'
import {
  clienteYaLigadoALaVenta,
  esChoqueDeUnico,
  etiquetaDeReintento,
  motivoDeReintentoDeLiga,
  ventaYaCobradaBajoCandado,
} from '../shared/ligaDeClienteEnVenta'
import { assertVenueSalesEnabled } from '../venueSalesGuard'
import { debeMarcarCocina, assertPreparationAuthoringAccess, esperaAlCobroEnLaCita } from '../kds/kitchenDisplayStations'
import { notasDeLasPartes } from '../kds/kdsModifierLabels'
import {
  CODIGO_EXTRAS_FUERA_DE_REGLA,
  faltasDeLosExtrasDeLaVenta,
  marcarExtrasFueraDeReglaEnTx,
  mensajeDeExtrasFueraDeRegla,
  TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS,
} from '../menus/extrasDeLaVenta'
import {
  armarComandasTrasCommit,
  cuentasDeComandasDeRenglones,
  cuentasDeSusComandas,
  marcarRenglonesAnuladosEnComandas,
  retirarComandasDeVentaAnulada,
  tomarCandadoDeComandas,
} from '../kds/kitchenTicketAuthoring.service'
import { parseServiceCourseSnapshot, legacyCourseForSnapshot, type ServiceCourseSnapshot } from '../service-courses/serviceCourseContract'
import { applyPromotionToOrder, rechazarSiLaCuentaNoAceptaCombos, type PromotionSelection } from '../promotions/promotion.service'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import type { SaleStampOutcome } from '../shared/loyaltyOnLateCustomer'
import { NO_ES_COBRO_DEL_MOMENTO } from '../shared/porCobrar'
import { rechazarLlaveDeCambio, WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO } from '../exchanges/exchangeMarks'
import {
  FOLIO_SE_CANCELA_COMO_PEDIDO,
  MENSAJE_FOLIO_SE_CANCELA_COMO_PEDIDO,
  assertCardOrderMoneyFrozenInTx,
  assertNotCardOnlineOrderInTx,
  esCuentaDeFolioEnTx,
} from '../online-ordering/card/guards'
import { candadoDeLaLlave, rechazarLlaveDePagarDespues, rechazarSiLaLlaveSeCerroEnTx } from '../mobile/pagarDespuesLlave'
import { comensalesParaLaApp, FICHA_SOLO_SE_ABRE, rechazarSiEsFicha } from './fichas.service'
import { etiquetaDeCuenta } from '../../utils/etiquetaDeCuenta'
import {
  abonoDeLaCuentaEnTx,
  PESADA_CON_ABONO,
  PESADA_CON_ABONO_TEXTO,
  alBajarElTotalEnTx,
  cobradoDeLaCabecera,
  rechazarQuitarConAbonoEnTx,
  totalSinPropinaDeLaCabecera,
  rechazarSiHayCobroEnLaTerminal,
  rechazarSiTieneAbonoEnTx,
} from '../shared/cuentaConAbono'

/**
 * Helper function to flatten OrderItemModifier structure for Android compatibility
 *
 * Backend Prisma returns nested structure:
 * { modifiers: [{ id: "oim_123", modifier: { id, name, price } }] }
 *
 * Android DTOs expect flat structure:
 * { modifiers: [{ id, name, price }] }
 *
 * @param order Order with nested modifiers structure
 * @returns Order with flattened modifiers
 */
function flattenOrderModifiers(order: any): any {
  if (!order) return order

  return {
    ...order,
    ...(order.covers === 0 ? { covers: null } : {}), // «Sin comensales» (`comensalesParaLaApp`)
    items:
      order.items?.map((item: any) => ({
        ...item,
        modifiers:
          item.modifiers?.map((om: any) => ({
            id: om.modifier?.id || om.id,
            name: om.modifier?.name || om.name,
            // Lo COBRADO (guardado en la línea), no el precio vivo del extra: pudo cambiar, o cobrarse el que vio el cliente.
            price: om.price ?? om.modifier?.price,
            type: om.modifier?.type || om.type,
            required: om.modifier?.required || om.required,
            displayOrder: om.modifier?.displayOrder || om.displayOrder,
            // D40: la nota de esta parte, sólo si la tiene (sin nota la respuesta queda idéntica a la de antes).
            ...(om.notes ? { notes: om.notes } : {}),
          })) || [],
      })) || [],
  }
}

/**
 * Get all open orders (orders) for a venue
 * @param orgId Organization ID (for future authorization)
 * @param venueId Venue ID
 * @param options Optional filtering options for pay-later orders
 * @returns Array of orders with payment status PENDING or PARTIAL
 */
export async function getOrders(
  venueId: string,
  _orgId?: string,
  options?: {
    includePayLater?: boolean // If true, include pay-later orders
    onlyPayLater?: boolean // If true, ONLY return pay-later orders
    includeKiosk?: boolean // If true, include KIOSK orders (default: exclude)
  },
): Promise<(Order & { tableName: string | null })[]> {
  const where: any = {
    venueId,
    paymentStatus: {
      in: ['PENDING', 'PARTIAL'], // Equivalent to legacy 'OPEN' status
    },
    // 🔴 hz:e82938e1:D36 (riesgo 2 de Codex, 21-nov-2026): anular deja `paymentStatus` como estaba (PENDING), así que una cuenta
    // anulada —por la limpieza de Cobrar, por el «atrás» de la TPV o por una persona— seguía en «Para Llevar sin Pagar» de las TPV
    // viejas con el botón de cobrar. Una anulada ya no es una cuenta abierta: no se ofrece.
    status: { notIn: ['CANCELLED', 'DELETED'] },
    // Rappi 2b: un pedido de plataforma con efectivo por cobrar se cobra en «Pedidos en línea» del POS, que reparte lo recibido
    // (terceros → propina → venta). Esta lista legacy no tiene ese reparto, así que no lo ofrece.
    thirdPartyCashDue: null,
    // Cambio de producto: la cuenta apartada de un cambio se cobra sólo por la diferencia, desde el cambio (exchangeMarks.ts).
    // Pedidos en línea fase 2 (Codex r2 #1): un pedido pagado con tarjeta en línea no se le ofrece a la terminal para cobrarlo
    // (sí los de pagar al recoger y las cuentas sin pedido en línea).
    AND: [
      WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO,
      { onlineOrder: { isNot: { paymentMode: 'CARD_ONLINE' } } },
      NO_ES_FOLIO_POR_PAGAR,
      NO_ESTA_EN_CURSO,
    ],
  }

  // 🥝 KIOSK filtering: Exclude abandoned KIOSK orders from regular TPV order list
  // KIOSK orders are self-service and if abandoned, should NOT clutter the TPV order list.
  // The kiosk mode retrieves its own order by ID (getOrder), not from this list.
  if (!options?.includeKiosk) {
    where.source = { not: 'KIOSK' }
  }

  // Pay-later filtering logic
  // Pay-later orders = orders with customer linkage (OrderCustomer relationship) que no se crearon para cobrarse en el
  // momento (`porCobrar.ts`): un cobro con tarjeta que falló es una cuenta abierta normal, no un fiado.
  if (options?.onlyPayLater) {
    // Only return pay-later orders (has OrderCustomer)
    where.orderCustomers = { some: {} }
    Object.assign(where, NO_ES_COBRO_DEL_MOMENTO)
  } else if (!options?.includePayLater) {
    // Default behavior: EXCLUDE pay-later orders (no OrderCustomer, o con cliente pero creada para cobrarse en el momento)
    where.OR = [{ orderCustomers: { none: {} } }, { payLater: false }]
  }
  // If includePayLater is true, no filter is added (returns all)

  const orders = await prisma.order.findMany({
    where,
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
            },
          },
          modifiers: {
            include: {
              modifier: true,
            },
          },
        },
      },
      payments: {
        include: {
          allocations: true,
        },
      },
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      servedBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      table: {
        select: {
          id: true,
          number: true,
          isTabSlot: true,
        },
      },
      orderCustomers: {
        include: {
          customer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              phone: true,
              email: true,
            },
          },
        },
      },
    },
    orderBy: {
      createdAt: 'desc',
    },
  })

  // Add computed tableName for Android app + flatten modifiers
  return orders.map(order => ({
    ...flattenOrderModifiers(order),
    tableName: etiquetaDeCuenta(order),
  }))
}

// Lo que la TPV lee de cada descuento de la cuenta (`OrderDiscountDto`: `type` obligatorio). Recortado a { id, name, amount }
// (29-jul) la TPV tronaba al releer la venta tras cobrar y la pantalla final decía «Queda por pagar» con lo ya pagado
// (QA del descuento del cliente en la PAX, 11-nov). Sólo agrega campos: lo que ya iba sigue igual.
export const SELECT_DESCUENTO_DE_LA_CUENTA = {
  id: true,
  name: true,
  amount: true,
  orderId: true,
  discountId: true,
  couponCodeId: true,
  type: true,
  value: true,
  appliedById: true,
} as const

/**
 * Get a specific order (order) by ID
 * @param orgId Organization ID (for future authorization)
 * @param venueId Venue ID
 * @param orderId Order ID (Order ID)
 * @returns Order with detailed payment information
 *
 * NOTE: Does NOT filter by paymentStatus (unlike getOrders list).
 * This allows fetching paid orders for receipt display after payment.
 */
export async function getOrder(
  venueId: string,
  orderId: string,
  _orgId?: string,
): Promise<
  Order & {
    amount_left: number
    tableName: string | null
    lastSplitType: string | null
    noSePuedeSeparar?: string | null
    separadaDe?: Awaited<ReturnType<typeof separadaDe>>
    juntadaCon?: Awaited<ReturnType<typeof juntadaCon>>
    /** hz:2eb4740a:D14: el grupo de la clienta de la cuenta. null sin clienta, sin grupo o con el grupo eliminado. */
    customerGroup?: { id: string; name: string } | null
  }
> {
  const order = await prisma.order.findUnique({
    where: {
      id: orderId,
      venueId,
      // ✅ NO paymentStatus filter - allow fetching paid orders for receipt display
    },
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
            },
          },
          modifiers: {
            include: {
              modifier: true,
            },
          },
          paymentAllocations: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      },
      payments: {
        include: {
          allocations: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      },
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      servedBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      table: {
        select: {
          id: true,
          number: true,
          isTabSlot: true,
        },
      },
      // 🆕 Itemized check breakdown (Plan B gap fix, 2026-07-29): the TPV "Mesas"
      // module needs to show discounts/service charges, not just the flat
      // `discountAmount`/`serviceChargeAmount` totals. Mirrors the exact include
      // shape `order.mobile.service.ts::getOrder` already uses (same Prisma
      // relation names, same field selection) — additive only, no existing
      // field removed or renamed.
      // D15: también el reparto, sólo para decir qué fila quedó fija al cobrar vales (`congeladoPorVales`); no viaja.
      orderDiscounts: {
        select: {
          ...SELECT_DESCUENTO_DE_LA_CUENTA,
          reparto: true,
          createdAt: true,
          // hz:14c40593:D4: éstos y las dos relaciones de abajo, sólo para saber si la cuenta se puede separar y de qué renglón es cada
          // descuento; no viajan.
          taxReduction: true,
          isComp: true,
          loyaltyTransactionId: true,
          aplicacionId: true,
        },
      },
      serviceCharges: true,
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      areaTicketCheckoutSession: { select: { id: true } },
      // hz:2eb4740a:D14: sólo para decir su grupo; la ficha no viaja.
      customer: { select: { customerGroup: { where: { active: true }, select: { id: true, name: true } } } },
    },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }
  // Pedidos en línea fase 2 (Codex r2 #1): la terminal no empieza un cobro local de un pedido pagado con tarjeta en línea. Esta es la
  // lectura con la que cobra (también en las versiones viejas): 409, sin cambiar la forma de la respuesta de las demás cuentas.
  await assertNotCardOnlineOrderInTx(prisma, { venueId, orderId })

  // 🐛 DEBUG: Log raw Prisma response to see if modifiers are included
  logger.info(`🔍 [GET ORDER] Order ${orderId} - Items count: ${order.items.length}`)
  order.items.forEach((item, idx) => {
    logger.info(`   Item ${idx + 1}: ${item.productName || item.product?.name || 'DELETED'}`)
    logger.info(`      Modifiers count: ${item.modifiers?.length || 0}`)
    if (item.modifiers && item.modifiers.length > 0) {
      item.modifiers.forEach((om: any) => {
        logger.info(`         - OrderItemModifier ID: ${om.id}`)
        logger.info(`         - Modifier: ${om.modifier?.name || om.name || 'NULL'} (${om.price ?? 'NULL'})`)
      })
    }
  })

  // 🔴 D4 (hz:72be07e6:D4): antes `order.total − Σ payment.amount`, que volvía a pedir la propina en la mesa dividida. Ahora es el
  // mismo saldo que el POS y que el cierre del cobro (`restanteDeLaMesa`). La forma no cambia: un número en pesos.
  const amount_left = restanteDeLaMesa(order, order.payments)

  // Construct table name for display in Android app
  const tableName = etiquetaDeCuenta(order)

  // `orderCustomers` y `customer` no pueden viajar así: una terminal instalada espera ahí la ficha de cada cliente y, sin ella, no abre la
  // cuenta.
  const { orderCustomers, areaTicketCheckoutSession, customer, ...flattenedOrder } = flattenOrderModifiers(order)

  // 🐛 DEBUG: Log flattened response to verify flattening worked
  logger.info(`🔍 [GET ORDER] After flattening - Items count: ${flattenedOrder.items.length}`)
  flattenedOrder.items.forEach((item: any, idx: number) => {
    logger.info(`   Item ${idx + 1}: ${item.productName || item.product?.name || 'DELETED'}`)
    logger.info(`      Flattened modifiers count: ${item.modifiers?.length || 0}`)
    if (item.modifiers && item.modifiers.length > 0) {
      item.modifiers.forEach((mod: any) => {
        logger.info(`         - ${mod.name} (${mod.price})`)
      })
    }
  })

  // Compute lastSplitType from most recent payment or order's splitType
  // Used by Android to restrict incompatible split options (prevents EQUALPARTS → PERPRODUCT)
  const lastSplitType = order.payments?.[0]?.splitType || order.splitType || null

  // ✅ Compute paidItemIds - items that have at least one payment allocation
  // Used by Android SplitByProductScreen to show paid items as disabled
  const paidItemIds = order.items
    .filter((item: any) => item.paymentAllocations && item.paymentAllocations.length > 0)
    .map((item: any) => item.id)

  logger.info(`🔍 [GET ORDER] paidItemIds: ${paidItemIds.length > 0 ? paidItemIds.join(', ') : 'none'}`)

  // hz:14c40593:D4: lo que vale cada producto en una cuenta aparte, por qué ésta no se puede separar, de cuál salió y con cuál se juntó, como en
  // el POS. Si se puede separar es un cálculo: si falla, no se dice nada (como un SERVIDOR anterior) y la cuenta abre. Las otras dos no se
  // callan: sin eso, el aparato no reconoce su propia cuenta y la podría cobrar otra vez.
  const [tarjeta, cobrado, porQueNo, salioDe, quedoEn, retenida] = await Promise.all([
    conOrigenes(tarjetaParaLaTerminal(order), venueId, order),
    cobradoParaLaTerminal(order),
    noSePuedeSeparar(prisma, order, order.orderDiscounts ?? [], order.serviceCharges ?? [], () =>
      summarizeRefunds(order.payments.filter(p => p.status === 'COMPLETED')).netPaidAmount.greaterThan(0),
    ).catch(error => {
      logger.error(`⚠️ [GET ORDER] No se pudo saber si ${orderId} se puede separar; va sin decirlo`, { venueId, error })
      return undefined
    }),
    separadaDe(prisma, venueId, order),
    juntadaCon(prisma, venueId, order.mergedIntoOrderId),
    retenidaHastaSuHora(prisma, order, new Date()),
  ])
  const partes = porQueNo === undefined ? null : partesDeLosRenglones(order)

  return {
    ...flattenedOrder,
    items: flattenedOrder.items.map((item: { id: string }) => {
      const chargedTotal = chargedTotalDe(cobrado, item.id)
      const conParte = { ...item, parteCents: partes?.get(item.id) ?? null }
      return chargedTotal === undefined ? conParte : { ...conParte, chargedTotal }
    }),
    noSePuedeSeparar: porQueNo,
    separadaDe: salioDe,
    juntadaCon: quedoEn,
    customerGroup: customer?.customerGroup ?? null,
    // D15: cada descuento dice si quedó fijo al cobrar vales (Mesas pinta su «Quitar» en gris); el reparto no viaja.
    // hz:2eb4740a:D13: y de qué renglón es, como en el POS: el que se puso solo sale junto a su producto.
    orderDiscounts: (order.orderDiscounts ?? []).map(fila => {
      const { taxReduction, isComp, loyaltyTransactionId, aplicacionId, ...descuento } = fila
      return { ...conMarcaDeVales(descuento), itemId: renglonDelEspejo(fila) }
    }),
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    serviceCharges: (order.serviceCharges ?? []).map(sc => ({ ...sc, isAutomatic: SE_LEE_COMO_AUTOMATICO })),
    amount_left,
    // Pagada con un centavo de menos (la tolerancia del cobro): la TPV pinta «Continuar pagando $0.01» con este campo, sin mirar si la
    // cuenta ya está pagada (hz:nube0000:na386bd5). Sólo cambia la respuesta: lo guardado conserva el centavo (`computeOrderBalance`).
    ...(order.paymentStatus === 'PAID' && diferenciaEnCentavos(Number(order.remainingBalance), 0) === 1
      ? { remainingBalance: new Prisma.Decimal(0) }
      : {}),
    tableName, // 🆕 Add computed tableName for Android MenuScreen title
    lastSplitType, // 🆕 For split type restriction in Android UI
    paidItemIds, // 🆕 For SplitByProduct screen to show paid items as disabled
    tarjeta,
    // Aditivo, como en el POS: su comanda todavía no se ofrece. Aquí sólo puede ser de salida: con tarjeta en línea ya se negó arriba.
    ...(retenida ? { retenidaHastaLlegada: true as const } : {}),
  }
}

/**
 * hz:80ad6cb1:D2 (Codex c-plan-b #1, c-r4 #5 y #6): la tarjeta dice de qué cuentas nació esta cuenta aparte y qué aparato la abrió,
 * aunque a la TPV todavía no le llegue el acuse de la ronda. Si buscarlas falla, la cuenta se lee igual (las apps que no usan el campo
 * no se enteran) con `origenesIncompletos: true`: la TPV no cobra con tarjeta lo que no pudo confirmar (un campo aparte, para que
 * una TPV nueva contra un SERVIDOR viejo, que no manda ninguno de los dos, siga cobrando). Sin tarjeta (no se pudo armar), nada.
 */
async function conOrigenes(
  tarjeta: TarjetaDeLaCuenta | null,
  venueId: string,
  cuenta: { id: string; rondaTardiaDeId?: string | null; rondaTardiaAparato?: string | null },
): Promise<TarjetaDeLaCuenta | null> {
  if (!tarjeta) return null
  try {
    const { origenes, aparato } = await origenesDeRondaTardia(prisma, venueId, cuenta)
    return { ...tarjeta, origenes, aparatoDeOrigen: aparato }
  } catch (error) {
    logger.warn(`⚠️ [GET ORDER] No se pudieron leer las cuentas de origen de ${cuenta.id}; la tarjeta va sin ellas`, { error })
    return { ...tarjeta, origenes: null, aparatoDeOrigen: null, origenesIncompletos: true }
  }
}

/**
 * hz:80ad6cb1:D2 (paso B): la tarjeta de la cuenta para Mesas de la TPV (campo nuevo y opcional: las versiones viejas lo ignoran).
 * Es sólo para pintar: si algo falla, `null` y la TPV enseña la de antes; nunca tumba la lectura con la que se cobra.
 */
function tarjetaParaLaTerminal(
  order: Parameters<typeof tarjetaDeLaCuenta>[0] & {
    id: string
    orderDiscounts: Parameters<typeof tarjetaDeLaCuenta>[1]
    serviceCharges: Parameters<typeof tarjetaDeLaCuenta>[2]
    payments: Parameters<typeof tarjetaDeLaCuenta>[3]
  },
): TarjetaDeLaCuenta | null {
  try {
    return tarjetaDeLaCuenta(order, order.orderDiscounts, order.serviceCharges, order.payments)
  } catch (error) {
    logger.error('[GET ORDER] No se pudo armar la tarjeta de la cuenta', { orderId: order.id, error })
    return null
  }
}

/**
 * hz:2c97a6ba:D1 (founder, 27-oct: cada producto lleva su parte del descuento): lo que cobra cada renglón ya con su descuento, para
 * «Por producto» de Mesas. Es el mismo número que usan las devoluciones y viaja como `items[].chargedTotal` (nuevo y opcional: las versiones
 * viejas lo ignoran). Sin descuentos, si no se puede repartir o si falla, no viaja y la terminal reparte en proporción al precio; nunca
 * tumba la lectura con la que se cobra.
 */
async function cobradoParaLaTerminal(order: Pick<Order, 'id' | 'discountAmount'>): Promise<CobradoDeLaOrden | null> {
  if (Number(order.discountAmount ?? 0) <= 0) return null
  try {
    return await leerCobradoDeLaOrden(prisma, order.id)
  } catch (error) {
    logger.warn(`⚠️ [GET ORDER] No se pudo leer lo que cobra cada renglón de ${order.id}; va sin chargedTotal`, { error })
    return null
  }
}

interface CreateOrderInput {
  tableId?: string | null
  covers?: number
  waiterId?: string
  orderType?: 'DINE_IN' | 'TAKEOUT' | 'DELIVERY' | 'PICKUP'
  terminalId?: string | null // Terminal that created this order (for sales attribution)
  deviceSerialNumber?: string // Auto-resolve terminalId from serial if terminalId not provided
  source?: 'TPV' | 'KIOSK' | 'QR' | 'WEB' | 'APP' | 'PHONE' | 'POS' // Order source - KIOSK orders are excluded from pay-later lists
  externalId?: string | null // Idempotency key (client order ID)
}

/**
 * Create a new order (for quick orders, counter service, delivery, etc.)
 * Generates CUID orderId and sequential orderNumber.
 * @param venueId Venue ID (tenant isolation)
 * @param input Order creation parameters
 * @returns Newly created order
 */
export async function createOrder(venueId: string, input: CreateOrderInput): Promise<Order & { tableName: string | null }> {
  logger.info(
    `🆕 [ORDER SERVICE] Creating new order | venue=${venueId} | type=${input.orderType || 'DINE_IN'} | table=${input.tableId || 'none'} | source=${input.source || 'TPV'}`,
  )

  rechazarLlaveDeCambio(input.externalId)
  rechazarLlaveDePagarDespues(input.externalId)
  if (input.externalId) {
    const existingOrder = await prisma.order.findUnique({
      where: {
        venueId_externalId: {
          venueId,
          externalId: input.externalId,
        },
      },
      include: {
        items: {
          include: {
            product: true,
            modifiers: {
              include: {
                modifier: true,
              },
            },
          },
        },
        payments: true,
        table: {
          select: {
            id: true,
            number: true,
            isTabSlot: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        servedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    if (existingOrder) {
      logger.warn(`🔄 [ORDER SERVICE] Duplicate createOrder detected (externalId=${input.externalId}) - returning existing order`)
      const tableName = etiquetaDeCuenta(existingOrder)
      return {
        ...flattenOrderModifiers(existingOrder),
        tableName,
      }
    }
  }

  await rechazarSiEsFicha(prisma, venueId, input.tableId, FICHA_SOLO_SE_ABRE)
  await assertVenueSalesEnabled(venueId)

  // Validate staff if provided
  if (input.waiterId) {
    const staff = await prisma.staff.findUnique({
      where: { id: input.waiterId },
    })
    if (!staff) {
      throw new NotFoundError('Staff member not found')
    }
  }

  // D30: el folio lo pone la base al insertar (`order_number_next()`), nunca el reloj.

  // Resolve terminalId: use explicit terminalId, or auto-resolve from deviceSerialNumber (JWT)
  let resolvedTerminalId = input.terminalId || null
  if (!resolvedTerminalId && input.deviceSerialNumber) {
    const terminal = await prisma.terminal.findFirst({
      where: { serialNumber: input.deviceSerialNumber, venueId },
      select: { id: true },
    })
    if (terminal) {
      resolvedTerminalId = terminal.id
      logger.debug(`✅ [ORDER] Auto-resolved deviceSerialNumber ${input.deviceSerialNumber} → terminalId ${terminal.id}`)
    }
  }

  // 🔴 La orden abierta en el mostrador pertenece al turno de caja abierto AHORA
  // (`../shared/turnoDeCaja.ts`): `getActiveShifts` cuenta las órdenes del turno agrupando por
  // `Order.shiftId`, y sin esto un turno enseña el dinero correcto y «0 órdenes».
  // Opcional a propósito — un negocio que no abrió caja sigue vendiendo.
  const create = async (tx: Prisma.TransactionClient) => {
    const currentShift = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))

    // Create order
    return tx.order.create({
      data: {
        venueId,
        shiftId: currentShift?.id ?? null,
        tableId: input.tableId || null,
        covers: input.covers || 1,
        servedById: input.waiterId || null,
        createdById: input.waiterId || null,
        terminalId: resolvedTerminalId, // Track which terminal created this order
        status: 'PENDING',
        paymentStatus: 'PENDING',
        kitchenStatus: 'PENDING',
        type: input.orderType || 'DINE_IN',
        source: input.source || 'TPV', // KIOSK orders are excluded from pay-later/open orders lists
        externalId: input.externalId || null,
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        total: 0,
        contratoDePrecio: 'IVA_INCLUIDO', // nace vacía; todo renglón que entra después trae IVA incluido (plan 2)
        version: 1,
      },
      include: {
        items: true,
        payments: true,
        table: {
          select: {
            id: true,
            number: true,
            isTabSlot: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        servedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })
  }
  const order = input.tableId
    ? await prisma.$transaction(async tx => {
        await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [input.tableId!] })
        return create(tx)
      }, ORDER_LOCK_WAIT_BUDGET)
    : await create(prisma)

  logger.info(`✅ [ORDER SERVICE] Order created | id=${order.id} | number=${order.orderNumber} | type=${order.type}`)

  // Emit Socket.IO event for real-time order creation notification
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: order.id,
      orderNumber: order.orderNumber,
      orderType: order.type,
      tableId: order.tableId,
      covers: comensalesParaLaApp(order.covers),
    })
  }

  // Construct table name for display in Android app
  const tableName = etiquetaDeCuenta(order)

  return {
    ...flattenOrderModifiers(order),
    tableName,
  }
}

interface AddOrderItemInput extends LoQueDiceElRenglon {
  /** Catalog product — omit for a custom-amount line (customName + customUnitPriceCents). */
  productId?: string | null
  quantity: number
  notes?: string | null
  modifierIds?: string[] // Array of modifier IDs to add to the order item
  /** D40: la nota de cada parte, `{ modifierId: nota }`. Opcional; lo que no cuadre se ignora (`notasDeLasPartes`), nunca un 400. */
  modifierNotes?: Record<string, unknown> | null
  externalId?: string | null
  /** TABLE_SERVICE course/tiempo ("Aperitivos"...). Null = prepare immediately. */
  course?: string | null
  serviceCourse?: ServiceCourseSnapshot | null
  promotionRef?: { promotionId: string; promotionInstanceId: string; selections: PromotionSelection[]; addedAt?: string }
  /** Custom-amount line (no catalog product): label + unit price in cents. */
  customName?: string | null
  customUnitPriceCents?: number | null
  /** Venta por peso: kilos pesados (0.001–99.999). REQUIRED when the product is
   *  soldByWeight (quantity must be 1), REJECTED otherwise. Server computes the
   *  total; weighted lines NEVER merge (D9 in the spec). */
  weightQuantity?: number | null
  /** TABLE_SERVICE: the line lands ALREADY comped (Square's cortesía picked in
   *  the product detail before sending). total=0, discountAmount=list price. */
  isCortesia?: boolean | null
  cortesiaReason?: string | null
  /** TABLE_SERVICE: asiento/comensal de la línea (Square's seats). */
  seat?: number | null
  /**
   * «Se cobra el precio que vio el cliente»: lo que mostró la tableta en este renglón (producto y cada extra, en centavos) y la hora
   * que el servidor le puso a ESE catálogo. Sólo cuentan en una ronda del POS (`opciones.precioMostrado`); lo que no cuadre se ignora
   * (`decidirPrecios`), nunca un 400.
   */
  displayedUnitPrice?: number | null
  displayedModifierPrices?: Record<string, number> | null
  catalogAt?: string | null
  /**
   * El descuento que la caja puso sola en este producto (hz:3d4be3d8:D3). Cuenta en una ronda y, en el carrito de la terminal, sólo en el
   * renglón con llave que todavía no está en la cuenta (hz:2eb4740a:D13). Su forma la revisa `decidirAutomaticos`.
   */
  autoDiscount?: AutoDiscountDelRenglon | null
}

interface NormalizedAddOrderItemInput extends AddOrderItemInput {
  _count: number
  /** hz:2eb4740a:D14: las columnas que guarda el renglón si nace en esta ronda. Al que ya estaba no se las cambia. */
  recuerda: ReturnType<typeof loQueRecuerda>
}

function normalizeNotes(notes?: string | null): string | null {
  if (!notes) return null
  const trimmed = notes.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Lo lee la CAJERA (o el MESERO): el menú de su aparato iba atrás. Cuáles faltan va al log. */
const PRODUCTO_FUERA_DEL_MENU = 'Uno de los productos ya no está en el menú. Quítalo y vuelve a intentar.'

function normalizeExternalId(externalId?: string | null): string | null {
  if (!externalId) return null
  const trimmed = externalId.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Crea un renglón con llave de ronda (`externalId`). Si OTRA petición de la MISMA ronda lo creó un instante antes
 * (la ronda en línea que expiró y su réplica de la cola se cruzaron), el UNIQUE (orderId, externalId) responde
 * P2002: es un conflicto TRANSITORIO, no un rechazo de negocio. Como VERSION_CONFLICT la cola lo reintenta (RETRY)
 * y, al reintentar, encuentra el renglón por su llave: una sola ronda (spec 2026-09-27 §5).
 */
/**
 * Las llaves de renglón que una anulación dejó como lápida (`OrderAction` VOID, `metadata.externalIds`, escrita en la misma
 * transacción que la anulación) en CUALQUIER cuenta del negocio. Sólo trabaja con llaves de RONDA (`sync:<ronda>:<n>`, decisión 1
 * de D7): llevan la llave de su ronda y no se repiten entre cuentas; las de Mostrador (UUID) y otras etiquetas sí se repiten (cobro
 * dividido) y no protegen nada aquí. Sólo devuelve las que se piden.
 *
 * D29 (hz:0555ee15:D29): en todo el negocio, no sólo en la cuenta que recibe la ronda. Separar o juntar cuentas mueve el renglón
 * con su llave; si otra caja lo movió a la cuenta B y lo anuló ahí, la lápida vive en B y el reenvío de la ronda a A lo volvía a
 * crear y a cobrar. Es la misma búsqueda por negocio que ya hace `rondaYaEnAlgunaCuenta` con los renglones vivos.
 */
export async function llavesAnuladasEnElNegocio(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  llaves: string[],
): Promise<Set<string>> {
  const pedidas = [...new Set(llaves.filter(esLlaveDeRonda))]
  if (pedidas.length === 0) return new Set()
  // Cada anulación encontrada trae su arreglo; se cruza aquí con las pedidas en tiempo lineal (Codex r2 #1 de D29: cruzarlas en la
  // consulta, cada llave contra cada arreglo, crecía con el producto de los dos mientras la cuenta está bloqueada).
  const buscadas = new Set(pedidas)
  const anuladas = new Set<string>()
  for (const { llaves: deLaAnulacion } of await tx.$queryRaw<{ llaves: unknown }[]>(consultaDeLapidasDelNegocio(venueId, pedidas))) {
    if (!Array.isArray(deLaAnulacion)) continue
    for (const llave of deLaAnulacion) if (typeof llave === 'string' && buscadas.has(llave)) anuladas.add(llave)
  }
  return anuladas
}

/**
 * La lectura de `llavesAnuladasEnElNegocio`, aparte para que la prueba de capacidad lea el plan de ESTA consulta: las anulaciones del
 * negocio que nombran ALGUNA de las llaves pedidas, con su arreglo de llaves.
 * - Entra por el índice GIN PARCIAL `OrderAction_void_externalIds_idx` (`metadata -> 'externalIds'` de las VOID; migración
 *   `20261121000000_…_concurrently`) con todas las llaves pedidas a la vez (`?|`). Una llave correlacionada por fila no se estima y,
 *   en una tabla chica, el planificador prefería recorrer todas las VOID (medido en la prueba de capacidad).
 * - El tipo va LITERAL, igual que el predicado del índice: con un parámetro Postgres no puede probar la implicación y no lo usaría.
 * - `OFFSET 0` es la barrera: primero las anulaciones que nombran alguna llave (por el índice), luego su negocio. Sin ella el
 *   planificador podía entrar por las cuentas del negocio y recorrer todas sus anulaciones.
 * - Devuelve sólo las anulaciones que nombran una llave pedida (en la práctica, a lo más una por llave: una llave de ronda se anula
 *   una vez); el cruce con las pedidas lo hace quien llama, lineal.
 */
export function consultaDeLapidasDelNegocio(venueId: string, pedidas: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT anulada.llaves, anulada."orderId"
    FROM (
      SELECT oa."orderId", oa."metadata" -> 'externalIds' AS llaves
      FROM "OrderAction" oa
      WHERE oa."actionType" = 'VOID'
        AND (oa."metadata" -> 'externalIds') ?| ${pedidas}::text[]
      OFFSET 0
    ) anulada
    JOIN "Order" o ON o."id" = anulada."orderId"
    WHERE o."venueId" = ${venueId}`
}

/**
 * D29: las llaves de RONDA pedidas que viven en OTRA cuenta del negocio (otra caja separó o juntó ese renglón: mover conserva la
 * llave). Las de Mostrador (UUID) no entran: se repiten entre cuentas a propósito (cobro dividido).
 */
export async function llavesEnOtraCuentaDelNegocio(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  orderId: string,
  llaves: string[],
): Promise<Set<string>> {
  const pedidas = [...new Set(llaves.filter(esLlaveDeRonda))]
  if (pedidas.length === 0) return new Set()
  const filas = await tx.$queryRaw<{ llave: string }[]>(consultaDeLlavesEnOtraCuenta(venueId, orderId, pedidas))
  return new Set(filas.map(fila => fila.llave))
}

/**
 * La lectura de `llavesEnOtraCuentaDelNegocio` (aparte para la prueba de capacidad). Por cada llave, un `EXISTS` que entra por el
 * índice de `OrderItem.externalId` y se detiene en la primera copia del negocio (trabajo acotado por llave aunque una llave se repita
 * en muchas cuentas, Codex r1 #3); a lo más una fila por llave. `OFFSET 0`: primero la llave por su índice, luego el negocio.
 */
export function consultaDeLlavesEnOtraCuenta(venueId: string, orderId: string, pedidas: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT k.llave
    FROM unnest(${pedidas}::text[]) AS k(llave)
    WHERE EXISTS (
      SELECT 1
      FROM (
        SELECT oi."orderId"
        FROM "OrderItem" oi
        WHERE oi."externalId" = k.llave
          AND oi."orderId" <> ${orderId}
        OFFSET 0
      ) copia
      JOIN "Order" o ON o."id" = copia."orderId"
      WHERE o."venueId" = ${venueId}
    )`
}

/**
 * D34: las INSTANCIAS de combo pedidas que viven en OTRA cuenta del negocio. Separar mueve la instancia (`OrderPromotion`) con sus
 * renglones, y juntar la lleva con ellos al destino (hz:cf2c4372:D4). La instancia es el UUID de UNA venta
 * del POS y no se repite entre cuentas (D7 ya se apoya en eso en `rondaYaEnAlgunaCuenta`). Misma regla que
 * `llavesEnOtraCuentaDelNegocio` (D29) para los productos sueltos.
 */
export async function instanciasEnOtraCuentaDelNegocio(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  orderId: string,
  instancias: string[],
): Promise<Set<string>> {
  const pedidas = [...new Set(instancias.filter(instancia => typeof instancia === 'string' && instancia.length > 0))]
  if (pedidas.length === 0) return new Set()
  const filas = await tx.$queryRaw<{ instancia: string }[]>(consultaDeInstanciasEnOtraCuenta(venueId, orderId, pedidas))
  return new Set(filas.map(fila => fila.instancia))
}

/**
 * La lectura de `instanciasEnOtraCuentaDelNegocio`, con la forma de `consultaDeLlavesEnOtraCuenta`: un `EXISTS` por instancia que
 * entra por `OrderPromotion_instanceId_idx` y se detiene en la primera copia del negocio; a lo más una fila por instancia.
 */
export function consultaDeInstanciasEnOtraCuenta(venueId: string, orderId: string, pedidas: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT k.instancia
    FROM unnest(${pedidas}::text[]) AS k(instancia)
    WHERE EXISTS (
      SELECT 1
      FROM (
        SELECT op."orderId"
        FROM "OrderPromotion" op
        WHERE op."instanceId" = k.instancia
          AND op."orderId" <> ${orderId}
        OFFSET 0
      ) copia
      JOIN "Order" o ON o."id" = copia."orderId"
      WHERE o."venueId" = ${venueId}
    )`
}

export async function conLlaveDeRonda<T>(crear: () => Promise<T>): Promise<T> {
  try {
    return await crear()
  } catch (err: any) {
    if (err?.code === 'P2002') {
      throw new ConflictError('La ronda ya se estaba guardando en otro intento — vuelve a intentar', 'VERSION_CONFLICT')
    }
    throw err
  }
}

function normalizeModifierIds(modifierIds?: string[]): string[] {
  return (modifierIds || []).filter(Boolean).sort()
}

function buildAddItemKey(productId: string, modifierIds: string[], notes: string | null, externalId: string | null): string {
  const notesKey = notes ?? ''
  const modifiersKey = modifierIds.join('|')
  const externalKey = externalId ?? ''
  return `${productId}|${notesKey}|${modifiersKey}|${externalKey}`
}

// Exported for unit tests (D9: weighted lines must never merge).
export function normalizeAddItems(items: AddOrderItemInput[], llegada = new Date()): NormalizedAddOrderItemInput[] {
  const map = new Map<string, NormalizedAddOrderItemInput>()

  for (const [index, item] of items.entries()) {
    const normalizedNotes = normalizeNotes(item.notes)
    const normalizedModifiers = normalizeModifierIds(item.modifierIds)
    const normalizedExternalId = normalizeExternalId(item.externalId)
    const serviceCourse = parseServiceCourseSnapshot(item.serviceCourse)
    const normalizedCourse = serviceCourse ? legacyCourseForSnapshot(serviceCourse) : item.course?.trim() || null
    // Custom-amount lines never merge with catalog lines (distinct key space).
    // D40: la nota de cada parte. Dos renglones iguales salvo por ella son DOS renglones (no se suman); sin notas la llave no cambia.
    const notasDeLasPartesDelRenglon = notasDeLasPartes(item.modifierNotes, normalizedModifiers)
    const keyBase = item.productId
      ? buildAddItemKey(item.productId, normalizedModifiers, normalizedNotes, normalizedExternalId)
      : `custom:${item.customName ?? ''}:${item.customUnitPriceCents ?? 0}:${normalizedNotes ?? ''}`
    let key = keyBase + `|c:${normalizedCourse ?? ''}`
    if (notasDeLasPartesDelRenglon.size > 0) key += `|mn:${JSON.stringify([...notasDeLasPartesDelRenglon].sort())}`
    if (serviceCourse) key += `|sc:${JSON.stringify(serviceCourse)}`
    // D9 (venta por peso): each weighing is its own line — weighted lines get a
    // per-index key so two weighings of the same product NEVER merge here.
    if (item.weightQuantity != null) key += `|w#${index}`
    // Cortesía: comped lines never merge (a merge would swallow the $0 line
    // into a paid one — money bug), so they also get a per-index key.
    if (item.isCortesia === true) key += `|comp#${index}`
    // Asientos: lines for different seats never merge.
    key += `|s:${item.seat ?? ''}`
    // hz:3d4be3d8:D3: sólo se juntan los que traen la misma regla firmada; sin automático la llave no cambia.
    if (item.autoDiscount != null) key += `|ad:${item.autoDiscount.firma}`
    // hz:2eb4740a:D14: ni los que recuerdan haber quitado algo distinto (la misma llave es el mismo renglón: ésa se suma como siempre). Al
    // juntarse queda la hora más vieja.
    const recuerda = loQueRecuerda(item, llegada)
    if (recuerda.automaticosQuitados && !normalizedExternalId) key += `|q:${recuerda.automaticosQuitados}`

    const existing = map.get(key)
    if (existing) {
      const { agregadoEn } = existing.recuerda
      if (!agregadoEn || (recuerda.agregadoEn && recuerda.agregadoEn < agregadoEn)) existing.recuerda.agregadoEn = recuerda.agregadoEn
      existing.quantity += item.quantity
      existing._count += 1
    } else {
      map.set(key, {
        productId: item.productId,
        quantity: item.quantity,
        notes: normalizedNotes,
        modifierIds: normalizedModifiers,
        ...(notasDeLasPartesDelRenglon.size > 0 ? { modifierNotes: Object.fromEntries(notasDeLasPartesDelRenglon) } : {}),
        externalId: normalizedExternalId,
        course: normalizedCourse,
        ...(serviceCourse ? { serviceCourse } : {}),
        customName: item.customName ?? null,
        customUnitPriceCents: item.customUnitPriceCents ?? null,
        weightQuantity: item.weightQuantity ?? null,
        isCortesia: item.isCortesia ?? null,
        cortesiaReason: item.cortesiaReason ?? null,
        seat: item.seat ?? null,
        displayedUnitPrice: item.displayedUnitPrice,
        displayedModifierPrices: item.displayedModifierPrices,
        catalogAt: item.catalogAt,
        ...(item.autoDiscount != null ? { autoDiscount: item.autoDiscount } : {}),
        recuerda,
        _count: 1,
      })
    }
  }

  return Array.from(map.values())
}

// All monetary fields are pesos (decimals), matching the rest of the /tpv/* API.
// E.g. $25.45 is 25.45, NOT 2545 cents. The service rounds intermediate math
// to 2 decimal places and validates client-sent totals with ±$0.01 tolerance.
type TpvCreateOrderWithItemsInput = {
  /**
   * hz:5fad4f26:D13: el `X-App-Version-Code` de la TPV (lo pone el controlador). Desde la 2.14.0 (123) la TPV pide los extras también
   * en el atajo del mosaico; antes no (Codex r2 #1): con una versión vieja o sin versión, los extras fuera de regla no se rechazan.
   */
  appVersionCode?: number | null
  items: Array<{
    productId?: string | null
    name?: string | null
    quantity: number
    unitPrice?: number | null // pesos for custom line items
    modifierIds?: string[]
    notes?: string | null
    isCortesia?: boolean
    cortesiaReason?: string | null
    itemDiscountId?: string | null
    /** hz:2790c379:D3: lo que mostró la terminal (centavos) y la hora de su menú. Una TPV vieja no lo manda: se compara el total, como antes. */
    displayedUnitPrice?: number | null
    displayedModifierPrices?: Record<string, number> | null
    catalogAt?: string | null
    /** hz:2eb4740a:D13: el descuento que la terminal puso sola. Lo ignora una cortesía, un descuento elegido a mano y un importe libre. */
    autoDiscount?: AutoDiscountDelRenglon | null
    /** hz:2eb4740a:D14: qué automáticos le quitaron a mano y cuándo se agregó (`loQueRecuerda`). */
    removedAutoDiscounts?: string[] | null
    addedAt?: string | null
  }>
  staffId: string
  /** Server-owned: permiso y actor de la sesión, nunca del body ni del vendedor elegido. */
  canCompItems?: boolean
  performedBy?: string
  /** Server-owned (hz:e0b12f00:D1): quien autorizó un descuento libre que deja la cuenta en $0 (el gerente del PIN o la membresía de quien cobra). */
  regaloAutorizadoPor?: string
  orderType?: 'DINE_IN' | 'TAKEOUT' | 'DELIVERY' | 'PICKUP'
  source?: 'TPV' | 'KIOSK' | 'QR' | 'WEB' | 'APP' | 'PHONE' | 'POS'
  tableId?: string | null
  customerId?: string | null
  discount?: number // pesos
  orderDiscountId?: string | null
  /**
   * Descuento del cliente: el token del PIN de gerente para ese cliente y su descuento. Se lee sin gastar y nunca rechaza.
   * 4d (hz:a3cf9914:D28): en un descuento A MANO o un CUPÓN es el PIN atado a esta venta (su `externalId`) y a su importe
   * (`descuento-venta:manual|cupon:<externalId>:m<centavos>`), y la venta lo gasta en su transacción.
   */
  autorizacionDelDescuento?: string | null
  /** Server-owned (4d): lo que ESTE request acreditó del descuento a mano o del cupón: el permiso propio o el gerente del PIN del encabezado. */
  descuentoDeCuenta?: { conPermisoPropio?: true; autorizadoPor?: string }
  /** D5: el cupón que la terminal validó. El servidor lo revalida y calcula; `discount` sólo tiene que coincidir. */
  couponCode?: string | null
  taxAmount: number // pesos (must be 0 in V1)
  tip?: number // pesos (must be 0 in V1)
  subtotal: number // pesos (gross)
  total: number // pesos (net = subtotal - discountAmount)
  note?: string | null
  terminalId?: string | null
  deviceSerialNumber?: string | null
  /** Llave de idempotencia del cliente (retry-safety): repetir venueId+externalId
   *  devuelve la orden original en vez de crear otra — mismo contrato que el
   *  createOrderWithItems del mobile. Crítico en free-cart ($0): sin esto un
   *  retry creaba segunda orden Y segunda deducción de inventario. */
  externalId?: string | null
  /**
   * hz:e82938e1:D36: la intención que declara «Cobrar» de la TPV nueva (`porCobrar.ts`): false = para cobrarse en el momento,
   * true = «Pagar después». Sin el campo (TPV vieja) queda `null`, como hoy.
   */
  payLater?: boolean | null
}

type PreparedCheckoutLine = {
  input: TpvCreateOrderWithItemsInput['items'][number]
  product: any | null
  /** Los del catálogo de hoy o los que vio el cliente (`decidirPrecios`). */
  unitPricePesos: number
  modifierRows: any[]
  modifierGrossPesos: number
  lineGrossPesos: number
  lineDiscountPesos: number
  appliedDiscount: any | null
  /** El que la terminal puso sola, si rebaja algo (hz:2eb4740a:D13). */
  automatico: Extract<DecisionAutomatica, { entra: true }> | null
}

const PESOS_TOLERANCE = 0.01

function roundPesos(value: number): number {
  return Math.round(value * 100) / 100
}

function decimalFromPesos(value: number): Prisma.Decimal {
  return new Prisma.Decimal(roundPesos(value))
}

/** Lo que manda la TPV contra lo que calcula el servidor, con un centavo de tolerancia. */
function difiere(enviado: number, delServidor: number): boolean {
  return Math.abs(diferenciaEnCentavos(enviado, delServidor)) > 1
}

/**
 * Entre $0.00 y $0.01 no hay tolerancia: sin cupón, la TPV decide con SU total si la venta es cortesía (no cobra) o se cobra, y la
 * cuenta quedaría pendiente sin que nadie lo vea, o cobrada después de cerrada.
 */
function cambiaSiSeCobra(enviado: number, delServidor: number): boolean {
  return (roundPesos(enviado) === 0) !== (roundPesos(delServidor) === 0)
}

function noCuadra(importe: 'subtotal' | 'descuento' | 'total', enviado: number, delServidor: number): BadRequestError {
  return new BadRequestError(
    `La cuenta no cuadra con la terminal: el ${importe} es $${delServidor.toFixed(2)} y llegó $${enviado.toFixed(2)}. Vuelve a armarla.`,
  )
}

function assertClosePesos(importe: 'subtotal' | 'descuento' | 'total', enviado: number, delServidor: number): void {
  if (difiere(enviado, delServidor)) throw noCuadra(importe, enviado, delServidor)
}

async function fetchOrderForTpvResponse(orderId: string) {
  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
            },
          },
          modifiers: {
            include: {
              modifier: true,
            },
          },
          paymentAllocations: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      },
      payments: {
        include: {
          allocations: true,
        },
      },
      table: {
        select: {
          id: true,
          number: true,
          isTabSlot: true,
        },
      },
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      servedBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
      orderCustomers: {
        include: {
          customer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              phone: true,
              email: true,
            },
          },
        },
      },
      orderDiscounts: true,
    },
  })
}

/** Los renglones de vale por área cuya reserva (ACTIVE o CONSUMED) ya cubre su descuento: el cobro de la terminal no los repite. */
export async function getAreaTicketLineIdsCoveredByInventoryReservations(
  venueId: string,
  items: Array<{ areaTicketLineId?: string | null }>,
): Promise<Set<string>> {
  const areaTicketLineIds = [
    ...new Set(
      items
        .map((item: any) => item.areaTicketLineId)
        .filter((lineId: unknown): lineId is string => typeof lineId === 'string' && lineId.length > 0),
    ),
  ]
  if (areaTicketLineIds.length === 0) return new Set<string>()

  const reservations = await prisma.areaTicketInventoryReservation.findMany({
    where: {
      venueId,
      areaTicketLineId: { in: areaTicketLineIds },
      status: {
        in: [AreaTicketInventoryReservationStatus.ACTIVE, AreaTicketInventoryReservationStatus.CONSUMED],
      },
    },
    select: { areaTicketLineId: true },
  })
  return new Set(reservations.map(reservation => reservation.areaTicketLineId))
}

/**
 * Forma canónica de respuesta de createOrderWithItems: la orden completa
 * (items, modificadores aplanados, pagos, staff) + tableName. Los caminos
 * idempotentes (duplicado por pre-check, perdedor de la carrera P2002) DEBEN
 * devolver esta misma forma — la TPV lee los items de la respuesta.
 */
async function buildCreateOrderResponse(orderId: string): Promise<Order & { tableName: string | null }> {
  const fullOrder = await fetchOrderForTpvResponse(orderId)
  const tableName = etiquetaDeCuenta(fullOrder)
  return {
    ...flattenOrderModifiers(fullOrder),
    tableName,
  }
}

const MENSAJE_PIDE_APROBACION = 'Este descuento requiere aprobación de un gerente y todavía no se puede aplicar en la terminal.'
const descuentoDeCatalogoCambio = (nombre: string) =>
  `El descuento «${nombre}» cambió desde que se puso en la cuenta. Vuelve a elegir al cliente para actualizarlo.`
/** D2: un % o fijo que pide aprobación no tiene aprobador (decisión pendiente del founder); una cortesía sí (`orders:comp`). */
const pideAprobacionSinAprobador = (discount: { requiresApproval?: boolean | null; type: string }) =>
  discount.requiresApproval === true && discount.type !== 'COMP'

/**
 * La venta que ya existía con esta llave, con lo último que eligió la cajera (el tipo y si es «Pagar después»).
 *
 * D36: si ahora pide «Pagar después», queda como fiado sólo si sigue abierta y sin ningún cobro (ni pago ni asignación). Si no quedó como
 * fiado abierto (ya se cobró, se anuló, o la tocó un cobro), NUNCA contesta éxito: la terminal diría «guardada como Pagar después» de una
 * venta que no lo es (Codex D36 r2 #2). Se juzga la misma lectura que se contesta, no una anterior (hz:ec8ddb18:D3).
 */
async function recuperarPorSuLlave(venueId: string, orderId: string, input: Pick<TpvCreateOrderWithItemsInput, 'orderType' | 'payLater'>) {
  if (input.orderType) await corregirElTipoDeCobrar(venueId, orderId, input.orderType)
  if (input.payLater === true && (await dejarComoPagarDespues(prisma, venueId, orderId)))
    logger.info('🧾 [WITH ITEMS] la venta recuperada por su llave queda como «Pagar después» (D36)', { venueId, orderId })
  const orden = await buildCreateOrderResponse(orderId)
  const esFiadoAbierto = orden.payLater === true && orden.status === 'PENDING' && orden.paymentStatus === 'PENDING'
  if (input.payLater === true && !esFiadoAbierto) {
    throw new ConflictError(
      'Esta venta ya se había mandado a cobrar y no se puede dejar para pagar después. Revisa la venta antes de volver a intentarlo.',
      'VENTA_NO_ES_PAGAR_DESPUES',
    )
  }
  return orden
}

/** El mismo código que el descuento de cuenta del POS: la TPV lee el texto tal cual. */
const DESCUENTO_SIN_AUTORIZACION = 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION'

/** 4d: el descuento de la cuenta que un gerente autoriza con su PIN: el escrito a mano o el cupón. */
const DESCUENTO_A_MANO = { permiso: 'discounts:apply', etiqueta: 'manual', nombre: 'descuento' } as const
const CUPON_CON_PIN = { permiso: 'coupons:redeem', etiqueta: 'cupon', nombre: 'cupón' } as const

/**
 * 🔴 DINERO (Permisos como Square 4d, hz:a3cf9914:D28). Quién autorizó el descuento A MANO o el CUPÓN de una venta de «Cobrar», juzgado
 * DENTRO de su transacción: el permiso propio o el PIN del encabezado ya los acreditó la ruta; si no, el PIN del cuerpo se gasta aquí,
 * sólo si es de ESTA venta (su `externalId`), de ESE permiso y su importe cubre la rebaja (el D21 del POS). Si no sirve, no nace la
 * venta y la cajera lee por qué. Sin nada, como antes: la ruta ya exigió el permiso.
 */
async function autorizadorDelDescuentoEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  input: Pick<TpvCreateOrderWithItemsInput, 'descuentoDeCuenta' | 'autorizacionDelDescuento' | 'externalId'>,
  importe: { descuentoCents: number; subtotalCents: number },
  que: typeof DESCUENTO_A_MANO | typeof CUPON_CON_PIN,
): Promise<string | undefined> {
  if (input.descuentoDeCuenta?.conPermisoPropio) return undefined
  if (input.descuentoDeCuenta?.autorizadoPor) return input.descuentoDeCuenta.autorizadoPor
  const token = input.autorizacionDelDescuento?.trim()
  if (!token) return undefined
  const pin = await reclamarPinDeCuentaEnTx(
    tx,
    venueId,
    token,
    que.etiqueta,
    orderId,
    undefined,
    {
      venta: input.externalId?.trim() || null,
      cuadra: valor => cubreElImporte(valor, importe.descuentoCents, importe.subtotalCents),
      soloAtada: true,
    },
    que.permiso,
  )
  if (pin.reclamado) return pin.autorizadoPor
  const otraVez = `Quita el ${que.nombre} y vuelve a ponerlo para que el gerente lo autorice otra vez.`
  if (pin.gerenteNoActivo) {
    throw new ForbiddenError(
      `El gerente que autorizó este ${que.nombre} ya no está activo en el negocio. ${otraVez}`,
      DESCUENTO_SIN_AUTORIZACION,
    )
  }
  if (pin.yaUsado) {
    throw new ForbiddenError(
      `El código del gerente para este ${que.nombre} ya se usó en otra venta. ${otraVez}`,
      DESCUENTO_SIN_AUTORIZACION,
    )
  }
  throw new ForbiddenError(
    `El ${que.nombre} cambió o es de otra venta: el código del gerente no lo cubre. ${otraVez}`,
    DESCUENTO_SIN_AUTORIZACION,
  )
}

/** 4d: el descuento a mano o el cupón que autorizó un gerente con su PIN, para la bitácora (quién autorizó la fila y, si fue otro, el PIN). */
type AutorizadoConPin = { cupon?: string; por: string; pin?: string }

export async function createOrderWithItems(
  venueId: string,
  input: TpvCreateOrderWithItemsInput,
): Promise<Order & { tableName: string | null }> {
  logger.info(`🧾 [WITH ITEMS] Creating TPV order with ${input.items.length} item(s) | venue=${venueId}`)

  // Idempotencia ANTES de cualquier validación/creación (auditoría 2026-08-12):
  // un cliente que reintenta tras perder la respuesta debe recuperar SU orden,
  // no crear otra (que en free-cart significaba segunda deducción de stock).
  const externalId = input.externalId?.trim() || null
  rechazarLlaveDeCambio(externalId)
  rechazarLlaveDePagarDespues(externalId)
  if (externalId) {
    const existingOrder = await prisma.order.findUnique({
      where: { venueId_externalId: { venueId, externalId } },
      select: { id: true },
    })
    if (existingOrder) {
      logger.warn(`🔄 [WITH ITEMS] Duplicate createOrderWithItems detected (externalId=${externalId}) — returning existing order`)
      // hz:e82938e1:D36 (Codex r1 #3): «Cobrar» perdió la respuesta (la venta SÍ se creó, `payLater=false`) y la cajera mandó el mismo
      // carrito a «Pagar después» con la misma llave: se recupera esa venta y la intención más nueva, explícita, gana — si sigue
      // abierta y sin cobrar. Una sola sentencia condicional: nada se cruza con un cobro o una anulación. Al revés (un fiado que
      // después se cobra) no se toca: se cobra y deja de deber.
      // 🔴 MISMA forma que el camino normal (items/modifiers/pagos aplanados):
      // devolver solo los escalares de Order rompía a la TPV que lee los items
      // de la respuesta — un retry tras perder la respuesta cambiaba el shape.
      return recuperarPorSuLlave(venueId, existingOrder.id, input)
    }
  }

  await rechazarSiEsFicha(prisma, venueId, input.tableId, FICHA_SOLO_SE_ABRE)
  await assertVenueSalesEnabled(venueId)

  if (Math.abs(input.taxAmount) > PESOS_TOLERANCE) {
    throw new BadRequestError('taxAmount must be 0 in V1 of the new TPV Cobrar flow')
  }

  if (Math.abs(input.tip || 0) > PESOS_TOLERANCE) {
    throw new BadRequestError('tip must be added through the payment flow, not the create-order-with-items endpoint')
  }

  const staffVenue = await prisma.staffVenue.findUnique({
    where: {
      staffId_venueId: {
        staffId: input.staffId,
        venueId,
      },
    },
    include: {
      staff: true,
    },
  })
  if (!staffVenue?.staff || !staffVenue.active || !staffVenue.staff.active) {
    throw new NotFoundError('Active staff member not found for this venue')
  }
  // Referencia ya validada: el narrowing del guard de arriba no entra a la
  // función interna de la transacción (TS no propaga narrowings a closures).
  const activeStaffVenue = staffVenue
  // hz:f34960c5:D5: quien firma un descuento o cortesía es la SESIÓN, no el vendedor elegido en la terminal (`staffId`, que
  // sigue siendo el de la venta). Sin membresía activa (dueño de la organización) queda sin autor; sin sesión, como antes.
  const autorDelDescuento =
    !input.performedBy || input.performedBy === input.staffId
      ? activeStaffVenue.id
      : ((await membresiaDeQuienLlama(venueId, input.performedBy)) ?? null)

  const productIds = [...new Set(input.items.map(item => item.productId).filter((id): id is string => !!id))]
  const products = productIds.length
    ? await prisma.product.findMany({
        where: {
          id: { in: productIds },
          venueId,
          deletedAt: null,
        },
        include: {
          category: {
            select: {
              name: true,
            },
          },
        },
      })
    : []

  if (products.length !== productIds.length) {
    const foundIds = products.map(product => product.id)
    const missingIds = productIds.filter(id => !foundIds.includes(id))
    logger.warn('🛒 [ORDER SERVICE] Piden productos que ya no están en el menú', { venueId, missingIds })
    throw new BadRequestError(PRODUCTO_FUERA_DEL_MENU)
  }

  const allModifierIds = [...new Set(input.items.flatMap(item => item.modifierIds || []))]
  const modifiers = allModifierIds.length
    ? await prisma.modifier.findMany({
        where: {
          id: { in: allModifierIds },
          group: {
            venueId,
          },
        },
      })
    : []

  if (modifiers.length !== allModifierIds.length) {
    const foundIds = modifiers.map(modifier => modifier.id)
    const missingIds = allModifierIds.filter(id => !foundIds.includes(id))
    throw new BadRequestError(`Modifiers not found or do not belong to this venue: ${missingIds.join(', ')}`)
  }

  // hz:5fad4f26:D13: los límites de cada grupo de extras (máximo, obligatorio, tope por opción). La TPV crea la orden ANTES de cobrar
  // (`CheckoutViewModel.cobrarEnLinea`): un 400 aquí no deja dinero cobrado y el carrito se queda en la terminal. Su venta sin red entra
  // por /mobile, donde nunca se rechaza. Sólo se rechaza a la TPV que ENTIENDE el código (desde la 2.23.0: founder, 2-dic, «A»); las
  // demás, o sin versión, registran la venta y la marcan en la bitácora, como la del POS.
  const faltasDeExtras = await faltasDeLosExtrasDeLaVenta(
    prisma,
    venueId,
    input.items.flatMap(item => {
      const product = item.productId ? products.find(p => p.id === item.productId) : null
      return product ? [{ productId: product.id, productName: product.name, modifierIds: item.modifierIds || [] }] : []
    }),
    modifiers,
  )
  const rechazaExtras = (input.appVersionCode ?? 0) >= TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS
  // Codex r1 #7 y r2 #4: un reintento con la MISMA llave no recibe un rechazo por el menú si su venta ya existe (el dueño pudo cambiarlo
  // entre los dos). Espera el candado de la llave, que el alta toma al empezar su transacción: si el primer intento sigue en vuelo, éste
  // espera a que confirme y devuelve esa orden, como el reintento de arriba.
  const laQueYaSeCreo = async () => {
    if (!externalId) return null
    // Codex r3 #1: con más tiempo que el alta (que tiene 15 s, `ORDER_LOCK_WAIT_BUDGET`): si no, este reintento moría con P2028.
    const yaCreada = await prisma.$transaction(
      async tx => {
        await tx.$queryRaw(candadoDeLaLlave(venueId, externalId))
        return tx.order.findUnique({ where: { venueId_externalId: { venueId, externalId } }, select: { id: true } })
      },
      { timeout: 20_000, maxWait: 5_000 },
    )
    return yaCreada && recuperarPorSuLlave(venueId, yaCreada.id, input)
  }
  if (faltasDeExtras.length > 0 && rechazaExtras) {
    const yaCreada = await laQueYaSeCreo()
    if (yaCreada) return yaCreada
    throw new BadRequestError(mensajeDeExtrasFueraDeRegla(faltasDeExtras), CODIGO_EXTRAS_FUERA_DE_REGLA, { faltas: faltasDeExtras })
  }

  const discountIds = [
    ...new Set([input.orderDiscountId || null, ...input.items.map(item => item.itemDiscountId || null)].filter((id): id is string => !!id)),
  ]
  const discounts = discountIds.length
    ? await prisma.discount.findMany({
        where: {
          id: { in: discountIds },
          venueId,
        },
      })
    : []

  if (discounts.length !== discountIds.length) {
    const foundIds = discounts.map(discount => discount.id)
    const missingIds = discountIds.filter(id => !foundIds.includes(id))
    throw new BadRequestError(`Discounts not found or do not belong to this venue: ${missingIds.join(', ')}`)
  }

  discounts.forEach(discount => validateDiscountActive(discount))
  // Se autoriza el tipo que realmente calcula esta creación, aunque haya cambiado después del precheck HTTP.
  if (discounts.some(discount => discount.type === 'COMP') && (input.canCompItems !== true || !input.performedBy)) {
    throw new ForbiddenError('No tienes permiso para dar cortesías')
  }
  // D2 (Codex D1 r4 #1): «requiere aprobación de gerente» tampoco se salta al crear la venta. Una cortesía la aprueba `orders:comp`
  // (arriba); un % o fijo que la pide no tiene aprobador todavía y se rechaza, como en `/discounts/apply` y `/discounts/coupon`.
  if (discounts.some(pideAprobacionSinAprobador)) throw new BadRequestError(MENSAJE_PIDE_APROBACION)

  // Venta por peso: this PAX/TPV checkout flow has no weight capture yet (the client asserts its own totals via assertClosePesos), so
  // weighted products are rejected loudly instead of silently charging price × 1. Antes que el precio: por pieza y por kilo no se comparan.
  const porKilo = products.find(product => product.soldByWeight)
  if (porKilo) {
    throw new BadRequestError(`El producto "${porKilo.name}" se vende por peso; véndelo desde un punto de venta con captura de peso.`)
  }

  // 🔴 «Se cobra el precio que vio el cliente» (hz:2790c379:D3), como el Cobrar del POS: si el dueño lo subió con el producto ya en la cuenta,
  // se cobra el que vio. Si lo bajó, o lo que mostró nunca fue real, 409 con el precio de hoy y sin crear nada: la terminal lo pone en la
  // cuenta y la cajera ve el total nuevo antes de cobrar.
  const deCatalogo = input.items.filter((item): item is typeof item & { productId: string } => !!item.productId)
  const horaDeLaVenta = new Date()
  // 🔴 DINERO (hz:2eb4740a:D13): con firma nuestra entra el descuento que vio el cliente; con una ajena, 400 sin crear nada, como en /mobile.
  const conAutomatico = input.items.flatMap(({ autoDiscount: a, isCortesia, itemDiscountId, productId }, k) =>
    a != null && productId && !isCortesia && !itemDiscountId
      ? [{ llave: String(k), autoDiscount: conHoraDeLaVenta(a, horaDeLaVenta), producto: products.find(p => p.id === productId)! }]
      : [],
  )
  const decisiones =
    conAutomatico.length > 0
      ? await decidirAutomaticos(
          prisma,
          venueId,
          await zonaDelNegocio(venueId),
          conAutomatico,
          horaDeLaVenta,
          await grupoDelCliente(prisma, venueId, input.customerId),
        )
      : null
  if ([...(decisiones?.values() ?? [])].some(d => !d.entra)) {
    const yaCreada = await laQueYaSeCreo()
    if (yaCreada) return yaCreada
    throw new BadRequestError('Un descuento de esta venta no se pudo comprobar. Quítalo y vuelve a cobrar.', AUTO_DISCOUNT_INVALIDO)
  }
  const { decididas, cambios } = await decidirPrecios(venueId, deCatalogo, { products, modifiers }, { horaDeLaVenta })
  if (cambios.length > 0) {
    const yaCreada = await laQueYaSeCreo()
    if (yaCreada) return yaCreada
    throw new ConflictError('El precio de algunos productos cambió. Revisa el total antes de cobrar.', CODIGO_PRECIO_CAMBIADO, {
      priceChanges: cambios,
    })
  }
  const decididoDe = new Map(deCatalogo.map((item, k): [(typeof input.items)[number], PrecioDecidido] => [item, decididas[k]]))
  const preciosRespetados = rastroDePreciosRespetados(deCatalogo, decididas, { products, modifiers })

  const preparedLines: PreparedCheckoutLine[] = input.items.map((item, k) => {
    if (item.isCortesia && item.itemDiscountId) {
      throw new BadRequestError('An item cannot be both cortesía and discounted')
    }

    const product = item.productId ? products.find(p => p.id === item.productId)! : null
    const itemModifiers = item.modifierIds || []
    const decidido = decididoDe.get(item)
    const modifierRows = itemModifiers.map(modifierId => {
      const modifier = modifiers.find(m => m.id === modifierId)!
      return { ...modifier, price: decidido?.extras.get(modifierId) ?? modifier.price }
    })
    const modifierGrossPesos = modifierRows.reduce((sum, modifier) => sum + Number(modifier.price), 0)

    const unitPricePesos = product ? Number(decidido?.producto ?? product.price) : Number(item.unitPrice || 0)
    const lineGrossPesos = roundPesos((unitPricePesos + modifierGrossPesos) * item.quantity)
    const appliedDiscount = item.itemDiscountId ? discounts.find(discount => discount.id === item.itemDiscountId)! : null
    if (appliedDiscount) {
      validateDiscountScopeForItem(appliedDiscount, { productId: product?.id ?? null, categoryId: product?.categoryId ?? null })
    }
    const decision = decisiones?.get(String(k))
    const automatico = decision?.entra ? decision : null
    const lineDiscountPesos = item.isCortesia
      ? lineGrossPesos
      : appliedDiscount
        ? calculateDiscountPesos(appliedDiscount, lineGrossPesos)
        : automatico
          ? rebajaDelAutomaticoCents(automatico.rebaja, aCentavos(lineGrossPesos), { piezas: item.quantity }) / 100
          : 0

    return {
      input: item,
      product,
      unitPricePesos,
      modifierRows,
      modifierGrossPesos,
      lineGrossPesos,
      lineDiscountPesos,
      appliedDiscount,
      automatico: lineDiscountPesos > 0 ? automatico : null,
    }
  })

  const grossSubtotalPesos = roundPesos(preparedLines.reduce((sum, line) => sum + line.lineGrossPesos, 0))
  const itemDiscountPesos = roundPesos(preparedLines.reduce((sum, line) => sum + line.lineDiscountPesos, 0))
  const baseDeLaCuentaPesos = roundPesos(grossSubtotalPesos - itemDiscountPesos)
  let cupon: Awaited<ReturnType<typeof cuponDeLaVenta>> | null = null
  if (input.couponCode) {
    try {
      cupon = await cuponDeLaVenta(prisma, venueId, input.couponCode, baseDeLaCuentaPesos, input.customerId, { yaPuesto: true })
    } catch (error) {
      // Una venta que quedó en $0 canjea su cupón al nacer: el reintento de ESA venta chocaba con su propio último uso.
      const yaCreada = await laQueYaSeCreo()
      if (yaCreada) return yaCreada
      throw error
    }
  }
  if (cupon?.discount.type === 'COMP' && (input.canCompItems !== true || !input.performedBy)) {
    throw new ForbiddenError('No tienes permiso para dar cortesías')
  }
  if (cupon && pideAprobacionSinAprobador(cupon.discount)) throw new BadRequestError(MENSAJE_PIDE_APROBACION)
  const orderDiscount =
    cupon?.discount ?? (input.orderDiscountId ? discounts.find(discount => discount.id === input.orderDiscountId)! : null)
  // El de catálogo sin cupón, al centavo exacto con la regla de la TPV (Decimal, «medio hacia arriba»): en pesos flotantes 2135 ¢
  // al 10 % daban 2.13 y la terminal muestra 2.14.
  const orderDiscountPesos = cupon
    ? montoDelCupon(cupon.discount, baseDeLaCuentaPesos)
    : orderDiscount
      ? calcularDescuentoExactoCents(orderDiscount, Math.round(baseDeLaCuentaPesos * 100)) / 100
      : roundPesos(input.discount || 0)
  const discountAmountPesos = roundPesos(itemDiscountPesos + orderDiscountPesos)
  const totalPesos = roundPesos(grossSubtotalPesos - discountAmountPesos)

  assertClosePesos('subtotal', input.subtotal, grossSubtotalPesos)
  if (cupon) {
    // D5: si el cupón cambió entre validarlo y cobrar, la cajera lo tiene que ver: el total de pantalla ya no es el de la cuenta.
    if (difiere(input.discount || 0, orderDiscountPesos) || difiere(input.total, totalPesos))
      throw new BadRequestError(CUPON_CAMBIO_DE_VALOR)
  } else if (orderDiscount) {
    // Descuento del catálogo (del cliente o no): contra lo que la terminal mostró; más de un centavo ⇒ cambió en el catálogo. El
    // centavo de tolerancia es el de producción: las TPV 2.7.1–2.16.0 mandan `discount: 0` y un descuento de $0.01 debe pasar
    // (revisión de apps viejas, 12-nov). La fila guarda siempre el monto exacto del servidor.
    if (difiere(input.discount || 0, orderDiscountPesos)) throw new BadRequestError(descuentoDeCatalogoCambio(orderDiscount.name))
    assertClosePesos('total', input.total, totalPesos)
  } else {
    assertClosePesos('descuento', input.discount || 0, orderDiscountPesos)
    assertClosePesos('total', input.total, totalPesos)
  }

  if (totalPesos < 0) {
    throw new BadRequestError('Order total cannot be negative')
  }
  // hz:e0b12f00:D1 (founder, 6-nov): un descuento libre (sin catálogo ni cupón) que deja en $0 lo que queda de los productos es
  // una cortesía. Con el importe y la base del SERVIDOR, en centavos: el `total` del cliente tolera un centavo (Codex r1 #1). Va
  // después de la búsqueda idempotente, así que un reintento de una venta ya creada recibe su orden (r1 #5).
  const descuentoLibreRegala =
    !orderDiscount &&
    orderDiscountPesos > 0 &&
    baseDeLaCuentaPesos > 0 &&
    Math.round(orderDiscountPesos * 100) >= Math.round(baseDeLaCuentaPesos * 100)
  if (descuentoLibreRegala && (input.canCompItems !== true || !input.performedBy)) throw new RegaloSinPermisoError()
  // Después del permiso: a quien no puede regalar se le dice eso (403), no que la cuenta no cuadra. Con cupón, la TPV ya usa el total del servidor.
  if (!cupon && cambiaSiSeCobra(input.total, totalPesos)) throw noCuadra('total', input.total, totalPesos)

  // Descuento del cliente: el de catálogo sin cupón que el negocio le asignó a ESTE cliente se marca automático y guarda al
  // gerente del PIN (leído sin gastar; si no sirve, `null`). Fuera de la transacción: dos lecturas, sólo si hay fila que marcar.
  let filaDelCliente: { isAutomatic: true; isManual: false; authorizedById: string | null } | null = null
  if (orderDiscount && !cupon && orderDiscountPesos > 0 && input.customerId) {
    const suyo = (await descuentosDeLosClientes(venueId, [input.customerId])).get(input.customerId)
    if (suyo?.discountId === orderDiscount.id) {
      const authorizedById = await autorizadorDelDescuentoDelCliente({
        venueId,
        token: input.autorizacionDelDescuento,
        customerId: input.customerId,
        discountId: orderDiscount.id,
      })
      filaDelCliente = { isAutomatic: true, isManual: false, authorizedById }
    }
  }

  let resolvedTerminalId = input.terminalId || null
  if (!resolvedTerminalId && input.deviceSerialNumber) {
    const terminal = await prisma.terminal.findFirst({
      where: { serialNumber: input.deviceSerialNumber, venueId },
      select: { id: true },
    })
    resolvedTerminalId = terminal?.id || null
  }

  // Etapa 3 del KDS: un carrito GRATIS nace pagado en esta transacción ⇒ lleva la marca de cocina. FUERA de la tx.
  const marcarCocina = totalPesos === 0 ? await debeMarcarCocina(venueId) : false
  // 4d: lo que un gerente autorizó con su PIN (descuento a mano o cupón) se anota en la bitácora tras crear la venta. Sale al retorno de
  // la transacción (R65 b): un reintento por bloqueo no deja la anotación de un intento que no quedó. La venta que gana una carrera de
  // la misma llave (P2002, abajo) ya anotó la suya: aquí queda en null.
  let autorizadoConPin: AutorizadoConPin | null = null
  let createdOrder
  let valeId: string | null = null
  try {
    ;({ order: createdOrder, autorizadoConPin, valeId } = await runCreateOrderTransaction())
  } catch (err: any) {
    // 🛡️ Carrera idempotente (espejo del sibling /mobile, payCashOrder): dos
    // retries con el MISMO externalId pueden pasar ambos el pre-check de arriba
    // (ninguno había commiteado aún); el perdedor choca con el UNIQUE
    // (venueId, externalId) → P2002. Antes se propagaba como 500 a la terminal
    // y la app reintentaba OTRA vez — justo el loop que la llave vino a matar.
    // Se devuelve la orden ganadora con la misma forma que el camino normal.
    // D5 (Codex r3 #7): con cupón, el perdedor puede chocar ANTES, con el apartado de la venta ganadora (su propio último uso).
    if ((err?.code === 'P2002' || (cupon && err instanceof BadRequestError)) && externalId) {
      const winner = await prisma.order.findUnique({
        where: { venueId_externalId: { venueId, externalId } },
        select: { id: true },
      })
      if (winner) {
        logger.warn(`🔄 [WITH ITEMS] Carrera idempotente (P2002, externalId=${externalId}) — devuelvo la orden ganadora ${winner.id}`)
        // D36 (Codex r2 #2): la ganadora pudo ser la de «Cobrar» (`payLater=false`); un «Pagar después» perdedor la marca o falla.
        return recuperarPorSuLlave(venueId, winner.id, input)
      }
    }
    throw err
  }

  // El descuento del cliente (automático, o con el PIN del gerente) deja su renglón en la auditoría, como el descuento y la
  // cortesía de Mesas. Fuera de la transacción y sin esperar: una auditoría que falla no tumba la venta. Una venta repetida
  // (misma llave) regresa arriba y no vuelve a anotarse.
  if (filaDelCliente && orderDiscount && orderDiscountPesos > 0) {
    void logAction({
      staffId: input.performedBy ?? input.staffId ?? null,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: createdOrder.id,
      data: {
        amount: orderDiscountPesos,
        discountId: orderDiscount.id,
        name: orderDiscount.name,
        customerId: input.customerId,
        descuentoDelCliente: true,
        ...(filaDelCliente.authorizedById ? { autorizadoPor: filaDelCliente.authorizedById } : {}),
        ...vendedorSiNoEsLaSesion(input),
      },
    })
  }

  // 4d: el descuento a mano o el cupón que autorizó un gerente con su PIN queda en la bitácora del dueño, con quién lo autorizó (también
  // queda en la fila del descuento). Fuera de la transacción y sin esperar, como el descuento del cliente de arriba.
  const conPin = autorizadoConPin
  if (conPin) {
    void logAction({
      staffId: input.performedBy ?? input.staffId ?? null,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: createdOrder.id,
      data: {
        amount: orderDiscountPesos,
        ...(conPin.cupon ? { cupon: conPin.cupon } : { descuentoAMano: true }),
        autorizadoPor: conPin.por,
        ...(conPin.pin ? { pinDelDescuento: conPin.pin } : {}),
        ...vendedorSiNoEsLaSesion(input),
      },
    })
  }

  async function runCreateOrderTransaction() {
    return withDeadlockRetry(
      async tx => {
        let anotacion: AutorizadoConPin | null = null
        // D13 (Codex r2 #4): el candado de la llave, primero (como el mostrador de /mobile): un reintento que revisa sus extras lo espera.
        if (externalId) {
          await tx.$queryRaw(candadoDeLaLlave(venueId, externalId))
          // hz:ec8ddb18:D3: la terminal ya regresó esta venta a «Cobrar» (cerró su llave): el envío que llega tarde no crea la cuenta.
          await rechazarSiLaLlaveSeCerroEnTx(tx, venueId, externalId)
        }
        if (input.tableId) await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [input.tableId] })
        // D5 (Codex r1 #1): bajo el candado del cupón, contra los canjes y las ventas sin cobrar que ya lo traen.
        if (cupon) await apartarCupon(tx, venueId, cupon, input.customerId)
        // El turno de caja es del NEGOCIO, no de quien abre la orden (`../shared/turnoDeCaja.ts`).
        const currentShift = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))

        // New Cobrar V1 keeps total/subtotal gross-net semantics explicit:
        // OrderItem.total and Order.subtotal are gross, reductions live in discountAmount.
        const isFreeCart = totalPesos === 0
        // Un carrito gratis termina y crea su Payment en esta misma transacción, así que su
        // pertenencia debe GANARSE antes de estampar ambas filas. Si el cierre tomó OPEN → CLOSING
        // entre la lectura y este CAS, el carrito sigue siendo válido pero queda sin turno: monto
        // cero, sin falsa anomalía monetaria y, sobre todo, sin mover `updatedAt=claimedAt`.
        let freeCartShiftId: string | null = null
        if (isFreeCart && currentShift) {
          const claimed = await tx.shift.updateMany({
            where: { id: currentShift.id, venueId, status: 'OPEN', endTime: null },
            data: { totalOrders: { increment: 1 } },
          })
          if (claimed.count === 1) freeCartShiftId = currentShift.id
        }
        const orderShiftId = isFreeCart ? freeCartShiftId : (currentShift?.id ?? null)
        const order = await tx.order.create({
          data: {
            venueId,
            tableId: input.tableId || null,
            customerId: input.customerId || null,
            covers: 1,
            // D30: sin `orderNumber` — el folio lo pone la base (`order_number_next()`), nunca el reloj.
            // Estampar la llave de idempotencia: sin esto el dedup del retry
            // nunca encontraría la orden original.
            externalId,
            servedById: input.staffId,
            createdById: input.staffId,
            terminalId: resolvedTerminalId,
            // D36: la intención de la venta (sólo la TPV nueva la manda); sin ella, `null` como hoy.
            payLater: typeof input.payLater === 'boolean' ? input.payLater : null,
            // 🔴 La orden nace en el turno de caja abierto AHORA: se toma en el mostrador, con
            // el cajero enfrente. Para una orden pendiente se reusa el `currentShift`; para el
            // carrito gratis se usa el id que GANÓ el CAS de arriba, que es el mismo que se estampa
            // en el Payment. Nunca una segunda consulta: si el turno cerrara entre las dos lecturas,
            // la orden y su cobro podrían caer en turnos distintos.
            // Opcional a propósito — un negocio que no abrió caja sigue vendiendo.
            shiftId: orderShiftId,
            status: isFreeCart ? 'COMPLETED' : 'PENDING',
            paymentStatus: isFreeCart ? 'PAID' : 'PENDING',
            kitchenStatus: 'PENDING',
            ...(isFreeCart && marcarCocina ? { kitchenPendingAt: new Date() } : {}),
            type: input.orderType || 'TAKEOUT',
            source: input.source || 'TPV',
            subtotal: decimalFromPesos(grossSubtotalPesos),
            discountAmount: decimalFromPesos(discountAmountPesos),
            taxAmount: 0,
            contratoDePrecio: 'IVA_INCLUIDO',
            tipAmount: 0,
            total: decimalFromPesos(totalPesos),
            paidAmount: 0,
            remainingBalance: decimalFromPesos(totalPesos),
            completedAt: isFreeCart ? new Date() : null,
            specialRequests: normalizeNotes(input.note),
            version: 1,
          },
        })
        // D13: la TPV vieja (sin rechazo) deja su venta marcada en la bitácora, en esta misma transacción.
        if (faltasDeExtras.length > 0)
          await marcarExtrasFueraDeReglaEnTx(tx, venueId, order.id, faltasDeExtras, {
            externalId,
            quien: input.performedBy ?? input.staffId ?? null,
            appVersionCode: input.appVersionCode ?? null,
          })
        if (preciosRespetados.length > 0)
          await writeLegacyActivityAuditTx(tx, {
            staffId: input.performedBy ?? input.staffId ?? null,
            venueId,
            action: 'ORDER_PREVIOUS_PRICE_HONORED',
            entity: 'Order',
            entityId: order.id,
            data: {
              orderNumber: order.orderNumber,
              source: order.source,
              enLaCola: false,
              horaDeLaVenta: horaDeLaVenta.toISOString(),
              lineas: preciosRespetados,
            },
          })

        const createdItems: Array<{ id: string; line: PreparedCheckoutLine }> = []
        // Antes del primer renglón: el dueño pudo borrar el descuento hace un instante, y entonces entra sin liga.
        const conRebaja = preparedLines.flatMap(line => (line.automatico ? [{ line, decision: line.automatico }] : []))
        const automaticoDe = new Map((await desligarBorradosEnTx(tx, venueId, conRebaja)).map(a => [a.line, a.decision]))

        for (const line of preparedLines) {
          const item = await tx.orderItem.create({
            data: {
              orderId: order.id,
              productId: line.product?.id || null,
              productName: line.product?.name || line.input.name || 'Otro importe',
              productSku: line.product?.sku || null,
              categoryName: line.product?.category?.name || null,
              quantity: line.input.quantity,
              unitPrice: decimalFromPesos(line.unitPricePesos),
              discountAmount: decimalFromPesos(line.lineDiscountPesos),
              taxAmount: 0,
              total: decimalFromPesos(line.lineGrossPesos),
              isCortesia: !!line.input.isCortesia,
              cortesiaReason: line.input.isCortesia ? normalizeNotes(line.input.cortesiaReason) : null,
              appliedDiscountId: line.appliedDiscount?.id || automaticoDe.get(line)?.discountId || null,
              ...loQueRecuerda(line.input, horaDeLaVenta),
              notes: normalizeNotes(line.input.notes),
              modifiers: {
                create: line.modifierRows.map(modifier => ({
                  modifierId: modifier.id,
                  name: modifier.name,
                  quantity: 1,
                  price: modifier.price,
                })),
              },
            },
          })

          createdItems.push({ id: item.id, line })
        }

        const cortesiaItems = createdItems.filter(item => item.line.input.isCortesia)
        // La misma fila, la misma acción y el mismo descuento de cuenta que la orden de mobile (`../shared/discount.service`).
        const enCortesia = (item: (typeof createdItems)[number]) => ({
          id: item.id,
          brutoPesos: item.line.lineGrossPesos,
          motivo: item.line.input.cortesiaReason,
        })
        if (cortesiaItems.length > 0) {
          await tx.orderDiscount.create({
            data: filaDeCortesias({ orderId: order.id, renglones: cortesiaItems.map(enCortesia), appliedById: autorDelDescuento }),
          })
        }

        for (const item of createdItems.filter(item => item.line.appliedDiscount)) {
          await tx.orderDiscount.create({
            data: buildItemDiscountRow({
              orderId: order.id,
              itemId: item.id,
              discount: item.line.appliedDiscount!,
              discountAmountPesos: item.line.lineDiscountPesos,
              appliedById: autorDelDescuento,
            }),
          })
        }
        // Una fila por renglón que la terminal rebajó sola, con lo que vio el cliente: ni pide aprobación ni dice quién la puso.
        const automaticos = createdItems.flatMap(({ id: itemId, line }) => {
          const decision = automaticoDe.get(line)
          return decision ? [{ itemId, producto: line.product.name, decision, pesos: line.lineDiscountPesos }] : []
        })
        for (const { itemId, decision, pesos } of automaticos)
          await tx.orderDiscount.create({ data: filaDelAutomatico({ orderId: order.id, itemId, decision, pesos }) })
        await anotarAutomaticosSinComprobarEnTx(tx, {
          venueId,
          orderId: order.id,
          staffId: input.performedBy ?? input.staffId ?? null,
          automaticos,
          data: { orderNumber: order.orderNumber, source: order.source, enLaCola: false, terminalId: resolvedTerminalId },
        })

        // 4d: el cupón de quien no tiene «Canjear cupones» lo autoriza el PIN del gerente, también si no rebaja nada (cuenta un uso).
        const autorizoElCupon = cupon
          ? await autorizadorDelDescuentoEnTx(
              tx,
              venueId,
              order.id,
              input,
              { descuentoCents: Math.round(orderDiscountPesos * 100), subtotalCents: Math.round(grossSubtotalPesos * 100) },
              CUPON_CON_PIN,
            )
          : undefined
        if (orderDiscount && orderDiscountPesos > 0) {
          // Codex código r7 #2: se anota sólo el cupón que sí quedó en la venta (uno que no rebaja nada no tiene fila).
          if (cupon && autorizoElCupon) anotacion = { cupon: cupon.code, por: autorizoElCupon }
          const fila = filaDeDescuentoDeCatalogoEnCuenta({
            orderId: order.id,
            discount: orderDiscount,
            montoPesos: orderDiscountPesos,
            appliedById: autorDelDescuento,
            renglonesSinCortesia: createdItems.filter(item => !item.line.input.isCortesia).map(item => item.id),
            tope:
              cupon && orderDiscount.type === 'PERCENTAGE' && orderDiscount.maxDiscountAmount != null
                ? Number(orderDiscount.maxDiscountAmount)
                : null,
          })
          await tx.orderDiscount.create({
            data: cupon
              ? { ...ligarCupon(fila, cupon), ...(autorizoElCupon ? { authorizedById: autorizoElCupon } : {}) }
              : filaDelCliente
                ? { ...fila, ...filaDelCliente }
                : fila,
          })
        }
        if (!orderDiscount && orderDiscountPesos > 0) {
          const autorizoElDescuento = await autorizadorDelDescuentoEnTx(
            tx,
            venueId,
            order.id,
            input,
            { descuentoCents: Math.round(orderDiscountPesos * 100), subtotalCents: Math.round(grossSubtotalPesos * 100) },
            DESCUENTO_A_MANO,
          )
          // Codex r2 #1: el autorizador lo resuelve el controlador (gerente del PIN o quien cobra), nunca el vendedor del cuerpo.
          const autorizadorDeLaFila = descuentoLibreRegala ? (input.regaloAutorizadoPor ?? autorizoElDescuento) : autorizoElDescuento
          // Codex código r7 #1: la bitácora dice el mismo autorizador que la fila y, si el PIN fue de otro gerente, también a ése.
          if (autorizoElDescuento)
            anotacion = {
              por: autorizadorDeLaFila ?? autorizoElDescuento,
              ...(autorizadorDeLaFila && autorizadorDeLaFila !== autorizoElDescuento ? { pin: autorizoElDescuento } : {}),
            }
          // P2 (founder, 1-oct): el descuento libre de la terminal tiene su fila; sólo en la cabecera, un recálculo lo borraba.
          await tx.orderDiscount.create({
            data: filaDeDescuentoDeCuenta({
              orderId: order.id,
              montoPesos: orderDiscountPesos,
              appliedById: autorDelDescuento,
              ...(autorizadorDeLaFila ? { authorizedById: autorizadorDeLaFila } : {}),
            }),
          })
        }
        const algunRenglonRebajado = createdItems.some(({ line }) => line.appliedDiscount || line.automatico)
        if (cortesiaItems.length > 0 || algunRenglonRebajado || orderDiscountPesos > 0) {
          await sincronizarRepartos(tx, order.id)
        }

        const usedDiscountIds = [
          ...(createdItems.map(item => item.line.appliedDiscount?.id).filter(Boolean) as string[]),
          ...idsDeAutomaticos(automaticos),
        ]
        // El cupón sube sus contadores al canjearse (`finalizeCouponsForOrder`): aquí contaría dos veces.
        if (orderDiscount?.id && !cupon) usedDiscountIds.push(orderDiscount.id)
        if (usedDiscountIds.length > 0) {
          await tx.discount.updateMany({
            where: { id: { in: [...new Set(usedDiscountIds)] } },
            data: { currentUses: { increment: 1 } },
          })
        }

        for (const item of cortesiaItems) {
          await tx.orderAction.create({
            data: accionDeCortesia({
              orderId: order.id,
              performedById: input.performedBy ?? input.staffId,
              renglon: enCortesia(item),
              productId: item.line.product?.id || null,
              productName: item.line.product?.name || item.line.input.name || 'Otro importe',
            }),
          })
        }

        if (input.customerId) {
          await tx.orderCustomer.create({
            data: {
              orderId: order.id,
              customerId: input.customerId,
              isPrimary: true,
            },
          })
        }

        let valeId: string | null = null
        if (isFreeCart) {
          // A $0 cortesía cart still needs a Payment row so financial views can
          // distinguish a completed free cart from an abandoned pending order.
          const payment = await tx.payment.create({
            data: {
              venueId,
              orderId: order.id,
              shiftId: freeCartShiftId,
              processedById: input.staffId,
              amount: 0,
              tipAmount: 0,
              method: 'OTHER',
              source: 'TPV',
              status: 'COMPLETED',
              splitType: 'FULLPAYMENT',
              type: 'REGULAR',
              processor: 'AVOQADO',
              processorData: {
                type: 'FREE_CART',
                reason: 'total_zero_cortesia_or_discount',
              },
              feePercentage: 0,
              feeAmount: 0,
              netAmount: 0,
              posRawData: {
                source: 'TPV_COBRAR_WITH_ITEMS',
              },
            },
          })

          await tx.paymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: order.id,
              amount: 0,
            },
          })
          // D5 (Codex r2 #3): nace pagada sin pasar por ningún cobro: su cupón se canjea AQUÍ, con la venta, o no se cuenta nunca.
          if (cupon) {
            await canjearCuponEnTx(tx, {
              orderId: order.id,
              couponCodeId: cupon.id,
              discountId: cupon.discount.id,
              customerId: input.customerId || null,
              amountSaved: decimalFromPesos(orderDiscountPesos),
            })
          }
          // hz:99e60f58:D1: y por lo mismo su vale de inventario nace AQUÍ, como en cualquier cobro: si el proceso muere antes de
          // descontar, el barredor lo termina. Con las filas ya leídas arriba, sin otra consulta de renglones.
          const vale = await createSalePostingInTx(tx, {
            venueId,
            orderId: order.id,
            staffId: input.staffId,
            items: createdItems.map(({ id, line }) => ({
              id,
              productId: line.product?.id ?? null,
              quantity: line.input.quantity,
              modifiers: line.modifierRows.map(modifier => ({ quantity: 1, modifier })),
            })),
          })
          valeId = vale.id
          // R8: como cada vale de una venta saldada (la terminal hoy no vende tarjetas de regalo ni paquetes aquí: no encuentra nada).
          await alQuedarPagadaEnTx(tx, { venueId, orderId: order.id, staffId: input.staffId })
        }

        return { order, autorizadoConPin: anotacion, valeId }
      },
      { etiqueta: 'createOrderWithItems', ...ORDER_LOCK_WAIT_BUDGET },
    )
  }

  const fullOrder = await fetchOrderForTpvResponse(createdOrder.id)

  // Tras el commit: la venta ya existe, así que un fallo aquí nunca la tumba; el barredor retoma su vale.
  if (valeId) {
    await applySalePosting(valeId, input.staffId).catch(error =>
      logger.error('❌ [WITH ITEMS] No se aplicó el vale de la venta en $0; lo retoma el barredor', {
        orderId: createdOrder.id,
        valeId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }

  // D5: la cortesía de «Cobrar» también va a la bitácora del dueño (antes sólo a `OrderAction`), tras el commit.
  const cortesias = fullOrder.items.filter(item => item.isCortesia)
  if (cortesias.length > 0) {
    void logAction({
      staffId: input.performedBy ?? input.staffId,
      venueId,
      action: 'ITEM_COMPED',
      entity: 'Order',
      entityId: fullOrder.id,
      data: {
        itemIds: cortesias.map(item => item.id),
        amount: roundPesos(cortesias.reduce((suma, item) => suma + Number(item.total), 0)),
        ...vendedorSiNoEsLaSesion(input),
      },
    })
  }

  if (marcarCocina) {
    await armarComandasTrasCommit(venueId, createdOrder.id, 'PAID')
  }

  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: fullOrder.id,
      orderNumber: fullOrder.orderNumber,
      orderType: fullOrder.type,
      tableId: fullOrder.tableId,
      subtotal: Number(fullOrder.subtotal),
      discountAmount: Number(fullOrder.discountAmount),
      total: Number(fullOrder.total),
    })
  }

  const tableName = etiquetaDeCuenta(fullOrder)
  return {
    ...flattenOrderModifiers(fullOrder),
    tableName,
  }
}

/**
 * Add items to an existing order with optimistic concurrency control
 * Uses version field to prevent concurrent updates (lost update problem)
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param items Array of items to add
 * @param expectedVersion Expected version number for optimistic locking
 * @returns Updated order with new items
 */
/** Lo que devuelve una ronda (`addItemsToOrder`): la cuenta con sus renglones, cobros, mesa y personal. */
const CUENTA_DE_LA_RONDA = {
  items: {
    include: {
      product: { select: { id: true, name: true, price: true } },
      modifiers: { include: { modifier: true } },
    },
  },
  payments: { include: { allocations: true } },
  table: { select: { id: true, number: true, isTabSlot: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  servedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.OrderInclude

export async function addItemsToOrder(
  venueId: string,
  orderId: string,
  items: AddOrderItemInput[],
  expectedVersion: number,
  /**
   * 🔴 MONEY — semántica cuando la línea ya existe en la orden:
   * - false (TPV register): el cliente re-manda el CARRITO COMPLETO, así que
   *   una línea igual se FUSIONA reemplazando la cantidad (estado absoluto —
   *   comportamiento histórico intacto).
   * - true (mesas /mobile): el request es UNA RONDA nueva (delta). Modelo
   *   Square verificado contra el POS real: cada Enviar crea SUS PROPIAS
   *   filas — nunca se fusiona con lo ya enviado — y todas comparten un
   *   sentToKitchenAt para que el panel las agrupe como "tiempo + hora de
   *   envío" repetible. Sin esto, pedir una segunda Clásica se interpretaba
   *   como "que quede 1": la cocina la preparaba y la cuenta no la cobraba
   *   (cazado en smoke de hardware 2026-07-19).
   */
  asNewRound: boolean = false,
  /** Huella del reducer offline: corre DENTRO de la transacción de la ronda (plan 2026-10-13-sync-retoma-por-llave). */
  dentroDeLaTx?: (tx: Prisma.TransactionClient, ronda: { orderId: string }) => Promise<void>,
  /**
   * Cola sin red (hz:5bda0b30:D3): cuándo se VENDIERON los combos de la ronda, ya acotado (`clampSoldAt`). Su vigencia y su envío a
   * cocina se cuentan desde ahí, como cuando la cola los guardaba aparte. Sin él, la hora de esta ronda (la venta con red).
   */
  combosVendidosEn?: Date,
  opciones?: {
    /**
     * D3 (Codex r8 #2): la ronda del POS sincroniza los cargos automáticos por comensales DENTRO de su transacción y la puerta compara
     * UNA vez el total final (ya con el cargo sincronizado) contra el de antes de la ronda. Si baja con la terminal cobrando o con un
     * abono, el rechazo llega a quien llamó (antes el controlador sincronizaba aparte y se tragaba el 409: el cargo viejo se quedaba).
     */
    sincronizarCargosAutomaticos?: boolean
    /**
     * «Se cobra el precio que vio el cliente» (hz:nube0000:na04be1d): cada producto y cada extra NUEVO de la ronda va al más bajo entre
     * lo que mostró el aparato, si fue real en su ventana, y lo de hoy. Nunca rechaza la ronda por precio: lo pedido ya se prepara.
     * `llegada`, sólo de la cola. En la terminal (`asNewRound` = false, hz:nube0000:na9926fa) cuenta sólo para los renglones con llave
     * que todavía no están en la cuenta. Sin esto, el precio de hoy.
     */
    precioMostrado?: { horaDeLaVenta: Date; llegada?: Date; staffId?: string | null }
  },
): Promise<Order & { tableName: string | null; priceChanges?: CambioDePrecio[] }> {
  logger.info(`📝 [ORDER SERVICE] Adding ${items.length} items to order ${orderId} (expected version: ${expectedVersion})`)
  await assertPreparationAuthoringAccess(venueId, items)

  // Una ronda = un timestamp de envío compartido por todas sus filas (los
  // create corren en loop y sus createdAt difieren por ms — agrupar por
  // createdAt partiría la ronda).
  const roundSentAt = asNewRound ? new Date() : null
  // Y la hora en que se tocó en el aparato, si llegó por la cola: la lleva cada renglón, para cualquiera que arme su comanda.
  const sentAt = asNewRound ? (getContext()?.toque?.hora ?? null) : null

  // A package is ONE sale reference, never a custom-price/catalog product.
  // Existing TPV carts keep their original path; only table rounds carry refs.
  const promotionItems = items.filter(item => item.promotionRef)
  if (promotionItems.length > 0) {
    if (!asNewRound) throw new BadRequestError('Los combos se envían como una ronda de mesa')
    for (const item of promotionItems) {
      const ref = item.promotionRef!
      if (item.productId || item.customName || item.customUnitPriceCents != null || (item.quantity != null && item.quantity !== 1)) {
        throw new BadRequestError('Manda cada combo en su propia línea, con una instancia y sin precio o producto sueltos')
      }
      if (!ref.promotionId || !ref.promotionInstanceId || !Array.isArray(ref.selections)) {
        throw new BadRequestError('El combo requiere promotionId, promotionInstanceId y selections')
      }
    }
    const [tables, promotions] = await Promise.all([
      venueHasFeatureAccess(venueId, 'TABLE_SERVICE'),
      venueHasFeatureAccess(venueId, 'PROMOTIONS'),
    ])
    if (!tables || !promotions)
      throw new ForbiddenError('El pedido de combos por tiempos requiere acceso a Mesas y Combos', 'FEATURE_ACCESS_REQUIRED')
    items = items.filter(item => !item.promotionRef)
  }

  // En el carrito de la terminal, un renglón sin llave no lleva descuento automático ni recuerda cuál le quitaron: van fuera ANTES de juntar. Dos
  // iguales con distinta regla quedarían aparte, y sobre el que ya está en la cuenta cada uno reemplaza la cantidad del otro: se cobraría de menos.
  const normalizedItems = normalizeAddItems(
    asNewRound
      ? items
      : items.map(item => (normalizeExternalId(item.externalId) ? item : { ...item, autoDiscount: null, removedAutoDiscounts: null })),
    opciones?.precioMostrado?.llegada,
  )
  // Qué terminal mandó la ronda, para el rastro de un descuento que no cuadra: `source` es de la CUENTA, y una mesa de la tableta dice «TPV».
  const serie = normalizedItems.some(item => item.autoDiscount != null) ? getContext()?.terminalSerial : undefined
  const terminal = serie ? await prisma.terminal.findFirst({ where: { serialNumber: serie, venueId }, select: { id: true } }) : null
  const precioMostrado = opciones?.precioMostrado
  if (normalizedItems.length !== items.length) {
    logger.warn(
      `⚠️ [ADD ITEMS] Normalized ${items.length} items → ${normalizedItems.length} unique (duplicates merged by product+modifiers+notes)`,
    )
  }

  const uniqueProductIds = [...new Set(items.map(item => item.productId).filter((id): id is string => !!id))]

  // ¿El negocio tiene pantalla de cocina? Se pregunta FUERA de la transacción de dinero (nunca lanza): hacerlo con la orden
  // bloqueada deja esperando a cualquier escritura de la misma orden que llegue en ese momento. Se decide abajo, con la
  // orden ya releída bajo el candado, si es de mesa.
  const negocioConPantalla = await debeMarcarCocina(venueId, {
    hasPreparation:
      items.some(item => item.serviceCourse?.preparationVersion === 1) ||
      promotionItems.some(item => item.promotionRef!.selections.some(selection => selection.serviceCourse?.preparationVersion === 1)),
  })

  // hz:nube0000:na59c6c6: en la cuenta de una cita, lo de pantalla queda sin sello y sale al cobrar; lo demás va sellado y en papel.
  const esperaAlCobro = roundSentAt && negocioConPantalla ? await esperaAlCobroEnLaCita(venueId, orderId, roundSentAt) : null

  /** El MISMO 409 que las apps ya manejan cuando otra escritura movió la orden (reducer offline ⇒ RETRY). */
  const conflictoDeVersion = () =>
    Object.assign(new Error('La orden cambió en otro dispositivo — vuelve a intentar'), { code: 'VERSION_CONFLICT', statusCode: 409 })

  // Con reintento por traba: la ronda suma usos de `Discount` (hz:3d4be3d8:D3). Nada de adentro sale de la base.
  const { updatedOrder, newOrderItems, marcarCocina, llavesEnOtraCuenta } = await withDeadlockRetry(
    async tx => {
      // hz:e313e873:D1: esta operación compara la versión y la sube ella misma; el disparador de la cuenta no la toca aquí.
      await declararVersionPropia(tx, orderId)
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      // Fetch order with version check
      const order = await tx.order.findUnique({
        where: { id: orderId, venueId },
        include: {
          items: {
            include: {
              product: true,
            },
          },
        },
      })

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
      // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
      rechazarSiEsImportada(order)
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cambios de productos')

      // Optimistic concurrency check
      // ✅ P1 FIX: Use 409 Conflict instead of 400 Bad Request for version mismatch
      // This allows the Android client to detect conflicts and refresh automatically
      if (order.version !== expectedVersion) {
        logger.warn(
          `⚠️ [ORDER SERVICE] Version mismatch! Expected: ${expectedVersion}, Got: ${order.version}. Order was modified by another request.`,
        )
        // 🔴 Con code: el reducer offline clasifica VERSION_CONFLICT como
        // TRANSITORIO (RETRY). Sin code, este mismatch caía al fallback
        // BUSINESS_RULE y el intent se iba a cuarentena — un conflicto de
        // concurrencia convertido en pérdida permanente.
        throw new ConflictError(
          `Order was modified by another request. Please refresh and try again. (Expected version: ${expectedVersion}, Current: ${order.version})`,
          'VERSION_CONFLICT',
        )
      }

      // D3 (Codex r2 #1): con un abono, el carrito completo no vuelve a cotizar un renglón que se reenvía igual (`totalDelRenglon`).
      // Codex r7 #2: el abono, con el criterio de la puerta: filas de cobro o, en una cuenta vieja, el resumen sin propina.
      const conAbono =
        !asNewRound &&
        order.items.length > 0 &&
        ((await abonoDeLaCuentaEnTx(tx, venueId, { id: order.id })) !== null || cobradoDeLaCabecera(order).greaterThan(0))
      const reabrePorRonda = order.status === OrderStatus.COMPLETED
      // Etapa 3 del KDS: sólo una ronda de MESA manda su comanda a la pantalla (en mostrador nace al pagar). La marca viaja
      // en el CAS de versión de abajo.
      const marcarCocina = negocioConPantalla && Boolean(order.tableId)

      const createdPromotionIds: string[] = []
      // D34: el combo de la ronda que otra caja SEPARÓ (o juntó) a otra cuenta del negocio ya está guardado ahí: no se vuelve a aplicar
      // en ésta (se cobraría dos veces e iría otra vez a cocina). La instancia sólo se reconocía dentro de la cuenta. Se lee con la
      // cuenta ya bloqueada: separar también la bloquea, así que esta lectura ve la instancia donde quedó.
      const instanciasEnOtraCuenta = await instanciasEnOtraCuentaDelNegocio(
        tx,
        venueId,
        orderId,
        promotionItems.map(item => item.promotionRef!.promotionInstanceId),
      )
      for (const item of promotionItems) {
        const ref = item.promotionRef!
        if (instanciasEnOtraCuenta.has(ref.promotionInstanceId)) {
          // La misma guarda de estado que habría aplicado el combo: una cuenta cerrada o pagada se rechaza como antes (sin reabrirla).
          rechazarSiLaCuentaNoAceptaCombos(order)
          logger.warn(
            `⏭️ [ADD ITEMS] Combo en otra cuenta del negocio: su instancia no se vuelve a crear (instanceId=${ref.promotionInstanceId})`,
          )
          continue
        }
        const applied = await applyPromotionToOrder(
          {
            venueId,
            orderId,
            promotionId: ref.promotionId,
            instanceId: ref.promotionInstanceId,
            selections: ref.selections,
            // De la cola, la hora del aparato sin el piso de 24 h de la cocina: con él, la marca «por revisar» saldría de una hora inventada.
            soldAt: (combosVendidosEn && precioMostrado?.horaDeLaVenta) ?? combosVendidosEn ?? roundSentAt!,
            deLaCola: combosVendidosEn !== undefined, // sólo la cola la manda
            addedAt: ref.addedAt,
          },
          tx,
          {
            deferTotalsToCaller: true,
            sentToKitchenAt: combosVendidosEn ?? roundSentAt!,
            sentAt,
            ...(item.externalId && /^sync:[^:]+:\d+$/.test(item.externalId) ? { componentExternalIdPrefix: item.externalId } : {}),
          },
        )
        if (applied.created) createdPromotionIds.push(applied.orderPromotionId)
      }

      // Validate order is not paid. Después de los combos (hz:5bda0b30:D3): un combo NUEVO sobre una cuenta pagada (o reembolsada)
      // lo rechaza la promoción con su mensaje en español, el que la cola sin red mostraba cuando guardaba cada combo aparte.
      if (order.paymentStatus === 'PAID') {
        throw new BadRequestError('Cannot add items to a paid order')
      }

      // Fetch products and validate
      // ✅ FIX: Use Set to deduplicate productIds (same product can be added multiple times)
      // Custom-amount lines need a label and a non-negative price.
      for (const item of items) {
        if (!item.productId && (!item.customName?.trim() || item.customUnitPriceCents == null || item.customUnitPriceCents < 0)) {
          throw new BadRequestError('Custom line requires customName and customUnitPriceCents >= 0')
        }
      }
      const products = await tx.product.findMany({
        where: {
          id: { in: uniqueProductIds },
          venueId,
        },
        include: {
          category: {
            select: { name: true, printStationId: true },
          },
        },
      })

      if (products.length !== uniqueProductIds.length) {
        const foundIds = products.map(p => p.id)
        const missingIds = uniqueProductIds.filter(id => !foundIds.includes(id))
        logger.warn('🛒 [ORDER SERVICE] Piden productos que ya no están en el menú', { venueId, missingIds })
        throw new BadRequestError(PRODUCTO_FUERA_DEL_MENU)
      }

      // Un producto en 0 NO se rechaza (hz:bddf63f4:D2): vender sin existencia se puede, la caja avisa y queda en negativo, como
      // Square (founder, 12-ago).
      // Réplica de la MISMA ronda (la cola la reenvía tras perder la respuesta): sus renglones con llave ya están guardados y
      // se devuelven tal cual (abajo). Lo que depende del catálogo de HOY (venta por peso) sólo se valida en
      // renglones NUEVOS: una ronda ya guardada no se rechaza porque el producto cambió después.
      const llavesDeRonda = asNewRound
        ? normalizedItems.map(item => normalizeExternalId(item.externalId)).filter((llave): llave is string => !!llave)
        : []
      const llavesGuardadas = new Set(
        llavesDeRonda.length > 0
          ? (
              await tx.orderItem.findMany({
                where: { orderId: order.id, externalId: { in: llavesDeRonda } },
                select: { externalId: true },
                take: llavesDeRonda.length,
              })
            ).map(renglon => renglon.externalId)
          : [],
      )
      // D29: un renglón de la ronda que otra caja SEPARÓ (o juntó) a otra cuenta del negocio ya está guardado ahí, con su llave: no
      // se vuelve a crear en ésta. Misma regla que `rondaYaEnAlgunaCuenta` para la ronda tardía. Sólo en rondas y con llaves de ronda.
      // Se lee ANTES que las lápidas: si la otra caja lo anula en este instante, una de las dos lecturas lo ve (borra y deja la lápida
      // en la misma transacción).
      const llavesEnOtraCuenta = asNewRound
        ? await llavesEnOtraCuentaDelNegocio(
            tx,
            venueId,
            order.id,
            llavesDeRonda.filter(llave => !llavesGuardadas.has(llave)),
          )
        : new Set<string>()
      // «Anular producto» (Codex r1 #1): la llave de un renglón ANULADO no vuelve a crearse. El reenvío de una ronda (respuesta
      // perdida, cola sin red) o el carrito de la TPV deduplican por llave, y la fila anulada ya no existe: sin esto el producto
      // volvía a la cuenta y se cobraba. Se trata como réplica: ni se valida contra el catálogo de hoy ni se escribe.
      // Sólo las llaves de ronda (`sync:<ronda>:<n>`): la lápida no trabaja con etiquetas de Mostrador ni de otros caminos (decisión 1).
      // D29: la lápida se busca en todo el negocio (otra caja pudo separar el renglón a otra cuenta y anularlo ahí).
      const llavesPedidas = normalizedItems.map(item => normalizeExternalId(item.externalId)).filter(esLlaveDeRonda)
      const llavesAnuladas = llavesPedidas.length > 0 ? await llavesAnuladasEnElNegocio(tx, venueId, llavesPedidas) : new Set<string>()
      /** No se escribe aquí: se anuló (en cualquier cuenta) o vive en otra cuenta del negocio. */
      const noSeEscribeAqui = (item: NormalizedAddOrderItemInput) => {
        const llave = normalizeExternalId(item.externalId)
        return !!llave && (llavesAnuladas.has(llave) || llavesEnOtraCuenta.has(llave))
      }
      const esReplica = (item: NormalizedAddOrderItemInput) =>
        llavesGuardadas.has(normalizeExternalId(item.externalId)) || noSeEscribeAqui(item)

      // D3 (Codex r13, hz:bfdfe409:D3): el reenvío de una ronda que no trae NADA nuevo (cada renglón ya está en esta cuenta, vive
      // en otra o se anuló, y ningún combo nuevo) no recalcula la cuenta. Se decide aquí, con la cuenta bloqueada: recalcular podía
      // re-derivar un descuento que cambió después y rechazar o hacer esperar una ronda que ya entró.
      // La ronda con red del POS (r8 #2) revisa el cargo automático por comensales dentro de la ronda; la puerta compara UNA vez el
      // total final contra el de antes. La que no trae nada nuevo NO lo revisa, igual que la cola (dirección A de r10; Codex r17: con la
      // terminal cobrando chocaba, y podía borrar un descuento guardado sólo en el resumen). El cargo viejo que deja la ruta de
      // comensales de la TPV es deuda conocida.
      const sincronizarCargosConLaPuerta = async (siNoCambia: Prisma.Decimal | number) => {
        if (!opciones?.sincronizarCargosAutomaticos) return
        const { syncAutomaticServiceChargesInTransaction } = await import('../mobile/service-charge.mobile.service')
        const sincronizado = await syncAutomaticServiceChargesInTransaction(tx, venueId, orderId, undefined, false)
        await alBajarElTotalEnTx(tx, {
          venueId,
          orderId,
          cabecera: order,
          antesSinPropina: totalSinPropinaDeLaCabecera(order),
          nuevoSinPropina: sincronizado?.total ?? siNoCambia,
        })
      }
      if (asNewRound && createdPromotionIds.length === 0 && normalizedItems.every(esReplica)) {
        logger.info(`⏭️ [ADD ITEMS] Ronda sin nada nuevo en ${orderId}: se confirma sin recalcular la cuenta`)
        // Una cuenta CERRADA sin cobrar se reabre y deja rastro como con una ronda nueva, pero sin recalcular: con un abono, el
        // recálculo podía quedar debajo de lo cobrado y la puerta la dejaba fuera del plano (Codex r15 #1, r16 #3).
        if (reabrePorRonda) {
          const reabierta = await tx.order.updateMany({
            where: { id: orderId, version: order.version },
            data: { status: OrderStatus.PENDING, completedAt: null, version: { increment: 1 } },
          })
          if (reabierta.count === 0) throw conflictoDeVersion()
          await tx.activityLog.create({
            data: {
              action: 'ORDER_REOPENED_BY_LATE_ROUND',
              entity: 'Order',
              entityId: orderId,
              venueId,
              data: { estadoAnterior: order.status, estadoNuevo: OrderStatus.PENDING, totalNuevo: Number(order.total) },
            },
          })
        }
        await dentroDeLaTx?.(tx, { orderId })
        // Como en develop, la marca de cocina se vuelve a poner (sin tocar la versión): si el armado de abajo falla, el barrido la
        // recoge aunque antes hubiera agotado sus intentos con la marca vieja (Codex r15 #2).
        if (marcarCocina) await tx.order.update({ where: { id: orderId }, data: { kitchenPendingAt: new Date() } })
        const updatedOrder = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: CUENTA_DE_LA_RONDA })
        // Como en develop, el reenvío vuelve a intentar armar la comanda tras el commit (Codex r14 #3): si el servidor se reinició
        // entre guardar la ronda y armarla, la cocina no espera al barrido. Armar es idempotente y nunca tumba la ronda.
        return { updatedOrder, newOrderItems: [], marcarCocina, llavesEnOtraCuenta }
      }

      // Fetch all modifiers if any items have modifiers
      const allModifierIds = normalizedItems.flatMap(item => item.modifierIds || [])
      logger.info(`🔍 [ADD ITEMS] Modifier IDs requested: ${JSON.stringify(allModifierIds)}`)

      // ✅ P1 FIX: Add venueId filter through group relation to prevent cross-tenant access (security)
      // Modifier doesn't have direct venueId; it's accessed via ModifierGroup
      const modifiers =
        allModifierIds.length > 0
          ? await tx.modifier.findMany({
              where: {
                id: { in: allModifierIds },
                group: {
                  venueId, // Security: Only fetch modifiers that belong to this venue's groups
                },
              },
            })
          : []

      logger.info(`✅ [ADD ITEMS] Modifiers fetched from DB: ${modifiers.length} modifiers`)
      modifiers.forEach(m => logger.info(`  - ${m.name} (${m.id}): $${m.price}`))

      // ─── Venta por peso (soldByWeight) — spec 2026-07-18-venta-por-peso ────
      // Weighted lines carry weightQuantity (kg) and quantity=1; the SERVER
      // computes base = round(price/kg × weightKg, 2). Weight on a non-weighted
      // product, or a weighted product without weight, is an explicit 400 — validado ANTES de escribir un solo renglón.
      for (const item of normalizedItems) {
        const product = item.productId ? products.find(p => p.id === item.productId) : undefined
        if (!product || esReplica(item)) continue
        const rawWeightKg = item.weightQuantity != null ? Number(item.weightQuantity) : null
        if (seVendioPorPeso(product.soldByWeight, item.weightQuantity, precioMostrado?.llegada !== undefined)) {
          if (rawWeightKg == null || !Number.isFinite(rawWeightKg) || rawWeightKg <= 0) {
            throw new BadRequestError(`El producto "${product.name}" se vende por peso: captura los kilos.`)
          }
          if (rawWeightKg < 0.001 || rawWeightKg > 99.999) {
            throw new BadRequestError(`El peso para "${product.name}" está fuera de rango (0.001–99.999 kg).`)
          }
          if (item.quantity !== 1) {
            throw new BadRequestError(`Las líneas por peso llevan cantidad 1 — cada pesada es una línea (producto "${product.name}").`)
          }
        } else if (rawWeightKg != null) {
          throw new BadRequestError(`El producto "${product.name}" no se vende por peso: agrégalo por pieza.`)
        }
      }

      // «Se cobra el precio que vio el cliente»: se decide aquí, con la cuenta bloqueada, y sólo lo NUEVO de catálogo; un renglón que ya
      // está guardado (el reenvío de la ronda) conserva el suyo. En la terminal, sólo el renglón con llave que todavía no está aquí: el que
      // ya está, o el que se junta con uno igual por no traerla, se actualiza abajo como siempre.
      const yaEstan = asNewRound ? null : new Set<string | null>(order.items.flatMap(renglon => [renglon.externalId, renglon.id]))
      const esNuevo = (item: NormalizedAddOrderItemInput) => {
        const llave = normalizeExternalId(item.externalId)
        return !yaEstan || (!!llave && !yaEstan.has(llave))
      }
      const nuevosDeCatalogo = precioMostrado
        ? normalizedItems.filter(
            (item): item is NormalizedAddOrderItemInput & { productId: string } => !!item.productId && !esReplica(item) && esNuevo(item),
          )
        : []
      const decididas = precioMostrado
        ? (await decidirPrecios(venueId, nuevosDeCatalogo, { products, modifiers }, precioMostrado, tx)).decididas
        : []
      const decididoDe = new Map(nuevosDeCatalogo.map((item, k): [NormalizedAddOrderItemInput, PrecioDecidido] => [item, decididas[k]]))

      // 🔴 DINERO (hz:3d4be3d8:D3): el descuento que la caja puso sola, sólo en un producto NUEVO de la ronda y sin otra rebaja. El que la
      // terminal vuelve a mandar (ya está en la cuenta) conserva la suya.
      // Con un abono también entra (founder, 28-dic): docs/decisiones-de-producto/precedentes.md
      const enLaCola = precioMostrado?.llegada !== undefined
      const conAutomatico = normalizedItems.flatMap((item, k) => {
        const { autoDiscount } = item
        const producto = autoDiscount != null && item.isCortesia !== true ? products.find(p => p.id === item.productId) : undefined
        return autoDiscount != null && producto && !esReplica(item) && esNuevo(item)
          ? [{ llave: String(k), item, autoDiscount, producto }]
          : []
      })
      const automaticoDe = new Map<NormalizedAddOrderItemInput, DecisionAutomatica>()
      if (conAutomatico.length > 0) {
        const llegada = precioMostrado?.llegada ?? new Date()
        const horaDeLaRonda = precioMostrado?.horaDeLaVenta ?? llegada
        const decisiones = await decidirAutomaticos(
          tx,
          venueId,
          await zonaDelNegocio(venueId, tx),
          conAutomatico.map(r => ({ ...r, autoDiscount: conHoraDeLaVenta(r.autoDiscount, horaDeLaRonda) })),
          llegada,
          await grupoDelCliente(tx, venueId, order.customerId),
        )
        // De la cola la ronda ya se sirvió: entra a precio lleno y con rastro. En línea todavía se puede corregir.
        if (!enLaCola && [...decisiones.values()].some(d => !d.entra)) {
          throw new BadRequestError('Un descuento de esta ronda no se pudo comprobar. Quítalo y vuelve a enviarla.', AUTO_DISCOUNT_INVALIDO)
        }
        const decididos = conAutomatico.map(({ llave, item }) => ({ item, decision: decisiones.get(llave)! }))
        // Order → Discount, por id y antes de escribir cualquier renglón de producto: sólo frena que los borren, no a otra mesa con el mismo
        // descuento (el candado del contador va al final, al sumar). El que el dueño ya borró no regresa: el renglón entra igual, sin liga.
        for (const { item, decision } of await desligarBorradosEnTx(tx, venueId, decididos)) automaticoDe.set(item, decision)
      }
      const automaticos: AutomaticoDelRenglon[] = []
      /** Lo que la caja rebajó sola en este renglón, sobre su importe completo (extras, cantidad o peso). Menos de un centavo no deja nada. */
      const rebajaAutomatica = async (item: NormalizedAddOrderItemInput, importe: Prisma.Decimal) => {
        const decision = automaticoDe.get(item)
        if (!decision?.entra) return decision ? { decision, pesos: 0, discountId: null } : null
        const { discountId, rebaja } = decision
        const gramos = item.weightQuantity != null ? Math.round(Number(item.weightQuantity) * 1000) : null
        const pesos = rebajaDelAutomaticoCents(rebaja, aCentavos(importe), { piezas: item.quantity, gramos }) / 100
        if (pesos <= 0) return null
        // Un descuento viejo que sólo vive en la cabecera gana su fila ANTES de la primera nuestra: con filas, la cuenta se suma desde ellas.
        if (!automaticos.some(a => a.pesos > 0)) await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
        return { decision, pesos, discountId }
      }

      // ⭐ P0 FIX: UPSERT items - update existing items or create new ones
      // This fixes the bug where quantity updates created duplicate items
      // Previously, when TPV synced a quantity change, it called addItemsToOrder
      // which always created NEW items. Now we check for existing items first.
      // Escribe UN renglón de la ronda con el cliente de ESTA transacción (nunca con `prisma`: fuera de ella, un
      // renglón escrito sobrevive al rechazo de la ronda).
      // Renglones CREADOS por esta misma ronda: una línea sin llave nunca se fusiona con ellos (en serie, la búsqueda de
      // abajo ya los ve; sin esta exclusión reemplazaría la cantidad de otra línea recién creada en el mismo envío).
      const creadosEnEstaRonda: string[] = []
      const escribirRenglon = async (item: NormalizedAddOrderItemInput) => {
        // Custom-amount line: create directly (no catalog product, no modifiers).
        if (!item.productId) {
          // Replay de la MISMA ronda: el importe libre ya se registró con esta llave — no se cobra dos veces.
          const customExternalId = normalizeExternalId(item.externalId)
          if (customExternalId) {
            const yaRegistrado = await tx.orderItem.findFirst({
              where: { orderId: order.id, externalId: customExternalId },
              include: { product: { select: { id: true, name: true } }, modifiers: { include: { modifier: true } } },
            })
            if (yaRegistrado) return yaRegistrado
          }
          const unitPrice = new Prisma.Decimal((item.customUnitPriceCents ?? 0) / 100)
          const customTotal = unitPrice.mul(item.quantity)
          const customComped = item.isCortesia === true
          const customItem = await conLlaveDeRonda(() =>
            tx.orderItem.create({
              data: {
                orderId: order.id,
                productId: null,
                productName: item.customName!.trim(),
                quantity: item.quantity,
                unitPrice,
                discountAmount: customComped ? customTotal : 0,
                taxAmount: 0,
                total: customComped ? 0 : customTotal,
                isCortesia: customComped,
                cortesiaReason: customComped ? item.cortesiaReason?.trim() || null : null,
                notes: normalizeNotes(item.notes),
                course: item.course ?? null,
                ...(item.serviceCourse ? { serviceCourse: item.serviceCourse as Prisma.InputJsonValue } : {}),
                seat: item.seat ?? null,
                externalId: customExternalId,
                sentToKitchenAt: roundSentAt,
                sentAt,
                ...item.recuerda,
              },
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            }),
          )
          creadosEnEstaRonda.push(customItem.id)
          logger.info(`✅ [ADD ITEMS] CREATED custom line: ${customItem.productName} | $${customTotal}`)
          return customItem
        }

        const product = products.find(p => p.id === item.productId)!
        const normalizedNotes = normalizeNotes(item.notes)

        // Calculate modifier total
        const itemModifiers = item.modifierIds || []
        const notasDelRenglon = notasDeLasPartes(item.modifierNotes, itemModifiers)
        // El precio de este renglón y de cada extra suyo: el que vio el cliente, si se respetó; si no, el de hoy.
        const decidido = decididoDe.get(item)
        const precio = decidido?.producto ?? product.price
        const precioDelExtra = (modifier: (typeof modifiers)[number]) => decidido?.extras.get(modifier.id) ?? modifier.price
        const modifierTotal = itemModifiers.reduce((sum, modifierId) => {
          const modifier = modifiers.find(m => m.id === modifierId)
          return sum + (modifier ? Number(precioDelExtra(modifier)) : 0)
        }, 0)

        logger.info(
          `💰 [ADD ITEMS] Product: ${product.name} | Base: $${precio} | Modifiers: $${modifierTotal} | Total per unit: $${Number(precio) + modifierTotal}`,
        )

        // Venta por peso: las reglas del peso ya se validaron antes de la transacción (arriba).
        const rawWeightKg = item.weightQuantity != null ? Number(item.weightQuantity) : null
        // Quantize to the PERSISTED precision (OrderItem.weightQuantity is Decimal(12,3))
        // BEFORE any money math, so Order.total is always derivable from the stored
        // weightQuantity — a reprint or a >3-decimal scale reading can't diverge by a
        // cent (review 2026-07-19, fix #3). All downstream (total, persist, deduction)
        // uses this quantized value.
        const weightKg = rawWeightKg != null ? Math.round(rawWeightKg * 1000) / 1000 : null
        // Parte 2 (1-nov): las rondas de las tablets (en línea y su cola ADD_ITEMS) con la cuenta de las apps; la TPV y iOS < 1.15.2,
        // la vieja (`importePorPesoDeLaPeticionCents` lo decide por la petición).
        const weightedBase = weightKg != null ? importePorPesoDeLaPeticionCents(Number(precio), weightKg) / 100 : null
        /** Line total for qty units — weight-aware (weighted lines: qty is 1). */
        const lineTotalFor = (qty: number) =>
          new Prisma.Decimal(weightedBase != null ? weightedBase + modifierTotal * qty : (Number(precio) + modifierTotal) * qty)
        // D3 (Codex r2 #1, r3 #3): con un abono, lo que ya estaba en el renglón conserva su importe y sólo lo que se agrega va al precio
        // de hoy; recotizar todo con un precio que bajó dejaría la cuenta debajo de lo cobrado o rechazaría un alta válida. Lo que baja
        // la cantidad o el peso lo rechaza la guarda de abajo. Sin abono, como siempre (el cliente paga el precio de hoy).
        const totalDelRenglon = (
          existente: { quantity: number; total: Prisma.Decimal; weightQuantity: Prisma.Decimal | null },
          qty: number,
        ) => {
          const pesoAntes = new Prisma.Decimal(existente.weightQuantity ?? 0)
          const peso = new Prisma.Decimal(weightKg ?? 0)
          if (!conAbono || qty < existente.quantity || peso.lessThan(pesoAntes)) return lineTotalFor(qty)
          if (qty === existente.quantity && peso.equals(pesoAntes)) return existente.total
          if (weightedBase == null) return existente.total.plus(lineTotalFor(qty - existente.quantity))
          // D3 «A» (founder, 8-dic): con abono, una pesada ya guardada no sube de peso: los gramos de más van como otro producto.
          throw new BadRequestError(PESADA_CON_ABONO_TEXTO, PESADA_CON_ABONO)
        }

        // ⭐ Idempotency: prefer externalId when provided
        const normalizedExternalId = normalizeExternalId(item.externalId)

        if (normalizedExternalId) {
          const existingByExternal = await tx.orderItem.findFirst({
            where: {
              orderId: order.id,
              externalId: normalizedExternalId,
            },
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                },
              },
              modifiers: {
                include: {
                  modifier: true,
                },
              },
            },
          })

          // Replay de la MISMA ronda (la cola la reenvía tras perder la respuesta): ya está registrado tal cual. Recalcularlo
          // pisaba el total de una cortesía ($0 → precio de lista). Sólo el carrito completo (asNewRound=false) actualiza.
          if (existingByExternal && asNewRound) return existingByExternal

          if (existingByExternal) {
            const updatedQuantity = item.quantity
            const updatedTotal = totalDelRenglon(existingByExternal, updatedQuantity)

            logger.info(
              `🔄 [ADD ITEMS] UPDATING by externalId: ${product.name} | old qty=${existingByExternal.quantity} → new qty=${updatedQuantity} | externalId=${normalizedExternalId}`,
            )

            const updatedItem = await tx.orderItem.update({
              where: { id: existingByExternal.id },
              data: {
                quantity: updatedQuantity,
                total: updatedTotal,
                // Persist the re-weighed value: total is weight-aware (lineTotalFor),
                // so weightQuantity/weightUnit must move with it or the receipt +
                // inventory deduction go stale (review 2026-07-19, fix #1).
                weightQuantity: weightKg != null ? new Prisma.Decimal(weightKg) : null,
                weightUnit: weightKg != null ? ('KILOGRAM' as const) : null,
                notes: normalizedNotes ?? existingByExternal.notes,
                externalId: existingByExternal.externalId ?? normalizedExternalId,
              },
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            })

            logger.info(`✅ [ADD ITEMS] UPDATED OrderItem by externalId: ${product.name} | qty=${updatedItem.quantity}`)
            return updatedItem
          }

          const existingById = await tx.orderItem.findFirst({
            where: {
              id: normalizedExternalId,
              orderId: order.id,
            },
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                },
              },
              modifiers: {
                include: {
                  modifier: true,
                },
              },
            },
          })

          if (existingById) {
            const updatedQuantity = item.quantity
            const updatedTotal = totalDelRenglon(existingById, updatedQuantity)

            logger.info(
              `🔄 [ADD ITEMS] UPDATING by id fallback: ${product.name} | old qty=${existingById.quantity} → new qty=${updatedQuantity} | externalId=${normalizedExternalId}`,
            )

            const updatedItem = await tx.orderItem.update({
              where: { id: existingById.id },
              data: {
                quantity: updatedQuantity,
                total: updatedTotal,
                weightQuantity: weightKg != null ? new Prisma.Decimal(weightKg) : null,
                weightUnit: weightKg != null ? ('KILOGRAM' as const) : null,
                notes: normalizedNotes ?? existingById.notes,
                externalId: existingById.externalId ?? normalizedExternalId,
              },
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            })

            logger.info(`✅ [ADD ITEMS] UPDATED OrderItem by id fallback: ${product.name} | qty=${updatedItem.quantity}`)
            return updatedItem
          }

          // If externalId provided and no match, create new line (no merge)
          const itemTotal = lineTotalFor(item.quantity)
          const lineComped = item.isCortesia === true
          const automatico = await rebajaAutomatica(item, itemTotal)
          const createdItem = await conLlaveDeRonda(() =>
            tx.orderItem.create({
              data: {
                orderId: order.id,
                productId: item.productId,
                productName: product.name,
                productSku: product.sku,
                categoryName: product.category?.name || null,
                quantity: item.quantity,
                unitPrice: precio,
                weightQuantity: weightKg != null ? new Prisma.Decimal(weightKg) : null,
                weightUnit: weightKg != null ? ('KILOGRAM' as const) : null,
                discountAmount: lineComped ? itemTotal : (automatico?.pesos ?? 0),
                ...(automatico?.discountId ? { appliedDiscountId: automatico.discountId } : {}),
                taxAmount: 0,
                total: lineComped ? 0 : itemTotal,
                isCortesia: lineComped,
                cortesiaReason: lineComped ? item.cortesiaReason?.trim() || null : null,
                notes: normalizedNotes,
                course: item.course ?? null,
                ...(item.serviceCourse ? { serviceCourse: item.serviceCourse as Prisma.InputJsonValue } : {}),
                seat: item.seat ?? null,
                externalId: normalizedExternalId,
                // Sin esto las rondas offline (ADD_ITEMS inyecta llaves) nunca quedaban «enviadas a cocina».
                sentToKitchenAt: esperaAlCobro?.(product) ? null : roundSentAt,
                sentAt: esperaAlCobro?.(product) ? null : sentAt,
                ...item.recuerda,
                modifiers: {
                  create: itemModifiers.map(modifierId => {
                    const modifier = modifiers.find(m => m.id === modifierId)!
                    logger.info(`  📎 [ADD ITEMS] Creating OrderItemModifier: ${modifier.name} ($${precioDelExtra(modifier)})`)
                    return {
                      modifierId,
                      name: modifier.name,
                      quantity: 1,
                      price: precioDelExtra(modifier),
                      // D40: la nota de esta parte; sin nota la fila queda como siempre.
                      ...(notasDelRenglon.has(modifierId) ? { notes: notasDelRenglon.get(modifierId) } : {}),
                    }
                  }),
                },
              },
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            }),
          )

          creadosEnEstaRonda.push(createdItem.id)
          if (automatico)
            automaticos.push({ itemId: createdItem.id, producto: product.name, decision: automatico.decision, pesos: automatico.pesos })
          logger.info(`✅ [ADD ITEMS] CREATED OrderItem by externalId: ${product.name} | qty=${createdItem.quantity}`)
          return createdItem
        }

        // Sort modifier IDs for consistent comparison. D40: cada parte con su nota — iguales salvo por la nota NO se juntan.
        const parteConNota = (modifierId: string | null, nota: string | null | undefined) => `${modifierId ?? ''}\u0000${nota ?? ''}`
        const sortedNewModifiers = itemModifiers.map(id => parteConNota(id, notasDelRenglon.get(id))).sort()

        // More precise check: query existing items with their modifiers and match by notes + modifiers
        const existingItemsWithModifiers = await tx.orderItem.findMany({
          where: {
            orderId: order.id,
            productId: item.productId,
            ...(creadosEnEstaRonda.length > 0 ? { id: { notIn: creadosEnEstaRonda } } : {}),
          },
          include: {
            modifiers: true,
          },
        })

        // D9 (venta por peso): weighted lines NEVER merge into an existing line —
        // every weighing is its own line, so the lookup is skipped entirely.
        // Cortesía: comped lines never merge either (in EITHER direction) — a
        // merge would silently swallow the $0 line into a paid one (money bug).
        const existingItemWithModifiers =
          asNewRound || weightKg != null || item.isCortesia === true
            ? undefined
            : existingItemsWithModifiers.find(existing => {
                if (existing.isCortesia) return false
                const existingModifierIds = existing.modifiers.map(m => parteConNota(m.modifierId, m.notes)).sort()
                const notesMatch = normalizeNotes(existing.notes) === normalizedNotes
                // TABLE_SERVICE: lines in different courses never merge.
                const courseMatch = (existing.course ?? null) === (item.course ?? null)
                // TABLE_SERVICE: lines for different seats never merge either.
                const seatMatch = (existing.seat ?? null) === (item.seat ?? null)
                return notesMatch && courseMatch && seatMatch && JSON.stringify(existingModifierIds) === JSON.stringify(sortedNewModifiers)
              })

        if (existingItemWithModifiers) {
          // ⭐ UPDATE existing item instead of creating new one. El carrito completo es estado ABSOLUTO: varias entradas iguales
          // sin externalId ya vienen sumadas por `normalizeAddItems`, y esa suma REEMPLAZA (hz:dcc49fe5:D1 · Codex r4 B8: sumarla a la
          // fila convertía un reenvío de café×1 + café×1 sobre café×2 en 4, cobraba de más y mandaba 2 cafés a cocina). Agregar
          // más es una ronda nueva (`asNewRound`) o una línea con su propio externalId; la TPV real (≥ 1.4) siempre lo manda.
          const updatedQuantity = item.quantity
          const updatedTotal = totalDelRenglon(existingItemWithModifiers, updatedQuantity)

          logger.info(
            `🔄 [ADD ITEMS] UPDATING existing item: ${product.name} | old qty=${existingItemWithModifiers.quantity} → new qty=${updatedQuantity} | merged=${item._count > 1}`,
          )

          const updatedItem = await tx.orderItem.update({
            where: { id: existingItemWithModifiers.id },
            data: {
              quantity: updatedQuantity,
              total: updatedTotal,
              // Clears a stale weight if a now-normal product merges into a line that
              // was weighed before soldByWeight was toggled off (review 2026-07-19).
              weightQuantity: weightKg != null ? new Prisma.Decimal(weightKg) : null,
              weightUnit: weightKg != null ? ('KILOGRAM' as const) : null,
              notes: normalizedNotes ?? existingItemWithModifiers.notes,
            },
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                },
              },
              modifiers: {
                include: {
                  modifier: true,
                },
              },
            },
          })

          logger.info(`✅ [ADD ITEMS] UPDATED OrderItem: ${product.name} | qty=${updatedItem.quantity}`)
          return updatedItem
        }

        // Create NEW order item with modifiers (original behavior)
        // ✅ Toast/Square pattern: Denormalize product data for order history preservation
        const itemTotal = lineTotalFor(item.quantity)
        const plainComped = item.isCortesia === true
        const automatico = await rebajaAutomatica(item, itemTotal)
        const createdItem = await tx.orderItem.create({
          data: {
            orderId: order.id,
            productId: item.productId,
            // Denormalized fields - preserved even if product is later deleted
            productName: product.name,
            productSku: product.sku,
            categoryName: product.category?.name || null,
            quantity: item.quantity,
            unitPrice: precio,
            weightQuantity: weightKg != null ? new Prisma.Decimal(weightKg) : null,
            weightUnit: weightKg != null ? ('KILOGRAM' as const) : null,
            discountAmount: plainComped ? itemTotal : (automatico?.pesos ?? 0),
            ...(automatico?.discountId ? { appliedDiscountId: automatico.discountId } : {}),
            taxAmount: 0,
            total: plainComped ? 0 : itemTotal,
            isCortesia: plainComped,
            cortesiaReason: plainComped ? item.cortesiaReason?.trim() || null : null,
            notes: normalizedNotes,
            course: item.course ?? null,
            ...(item.serviceCourse ? { serviceCourse: item.serviceCourse as Prisma.InputJsonValue } : {}),
            seat: item.seat ?? null,
            sentToKitchenAt: esperaAlCobro?.(product) ? null : roundSentAt,
            sentAt: esperaAlCobro?.(product) ? null : sentAt,
            ...item.recuerda,
            modifiers: {
              create: itemModifiers.map(modifierId => {
                const modifier = modifiers.find(m => m.id === modifierId)!
                logger.info(`  📎 [ADD ITEMS] Creating OrderItemModifier: ${modifier.name} ($${precioDelExtra(modifier)})`)
                return {
                  modifierId,
                  // Denormalized modifier name - preserved even if modifier is later deleted
                  name: modifier.name,
                  quantity: 1,
                  price: precioDelExtra(modifier),
                  // D40: la nota de esta parte; sin nota la fila queda como siempre.
                  ...(notasDelRenglon.has(modifierId) ? { notes: notasDelRenglon.get(modifierId) } : {}),
                }
              }),
            },
          },
          include: {
            product: {
              select: {
                id: true,
                name: true,
              },
            },
            modifiers: {
              include: {
                modifier: true,
              },
            },
          },
        })

        creadosEnEstaRonda.push(createdItem.id)
        if (automatico)
          automaticos.push({ itemId: createdItem.id, producto: product.name, decision: automatico.decision, pesos: automatico.pesos })
        logger.info(`✅ [ADD ITEMS] Created NEW OrderItem: ${product.name} with ${createdItem.modifiers.length} modifiers`)
        return createdItem
      }

      // En serie: una transacción es UNA conexión, y en serie el primer error corta la ronda sin dejar consultas en vuelo.
      const newOrderItems: Awaited<ReturnType<typeof escribirRenglon>>[] = []
      for (const item of normalizedItems) {
        if (noSeEscribeAqui(item)) {
          logger.warn(
            `⏭️ [ADD ITEMS] Renglón anulado o en otra cuenta del negocio: su llave no se vuelve a crear (externalId=${normalizeExternalId(item.externalId)})`,
          )
          continue
        }
        newOrderItems.push(await escribirRenglon(item))
      }
      // Cada renglón rebajado, su fila (espejo) y su uso, antes de volver a sumar la cuenta: uno por fila y con su marca, para que anular
      // ese renglón o quitarle el descuento devuelva el suyo y sólo el suyo.
      const suyas: OrderDiscount[] = []
      for (const { itemId, decision, pesos } of automaticos) {
        if (!decision.entra) continue
        const fila = filaDelAutomatico({ orderId, itemId, decision, pesos })
        suyas.push(await tx.orderDiscount.create({ data: { ...fila, usoContado: decision.discountId !== null } }))
      }
      // Si ese mismo descuento ya estaba puesto a mano en la cuenta (el % de una categoría desde la terminal), no cubre estos renglones.
      await noRebajarDosVecesEnTx(tx, orderId, suyas)
      const quien = precioMostrado?.staffId ?? null
      await sumarUsosDeVentaEnTx(tx, { venueId, orderId, discountIds: idsDeAutomaticos(automaticos), enLaCola, quien, unoPorFila: true })
      await anotarAutomaticosSinComprobarEnTx(tx, {
        venueId,
        orderId,
        staffId: quien,
        automaticos,
        data: { orderNumber: order.orderNumber, source: order.source, enLaCola, ...(terminal ? { terminalId: terminal.id } : {}) },
      })
      if (createdPromotionIds.length > 0) {
        // The selected component count is bounded by this request's packages;
        // return every component rather than silently truncating a large combo.
        const totalComponents = promotionItems.reduce((sum, item) => sum + item.promotionRef!.selections.length, 0)
        newOrderItems.push(
          ...(await tx.orderItem.findMany({
            where: { orderId, orderPromotionId: { in: createdPromotionIds } },
            take: totalComponents,
            include: { product: { select: { id: true, name: true } }, modifiers: { include: { modifier: true } } },
          })),
        )
      }

      // ⭐ P0 FIX: Re-fetch all items from DB to avoid double-counting updated items
      // Previously we did [...order.items, ...newOrderItems] but this would duplicate
      // items that were UPDATED (old version + new version)
      // B2: con la categoría de su producto — el ámbito de un % dirigido del motor (P1).
      const allItemsFromDb = await tx.orderItem.findMany({
        where: { orderId: order.id },
        include: { product: { select: { categoryId: true } } },
      })
      // D3 «como Square» (hz:bfdfe409:D3): el carrito completo que baja o quita un renglón que ya estaba, con un abono o con la terminal
      // cobrando, se rechaza y la transacción se deshace; primero se devuelve el pago. Agregar o reenviar lo mismo pasa igual.
      // Sólo el carrito completo de la TPV lo usa; un mapa por id, no una búsqueda por renglón con la cuenta bloqueada (Codex r13 #4).
      const ahoraPorId = asNewRound ? null : new Map(allItemsFromDb.map(item => [item.id, item]))
      const bajaAlgo = order.items.some(antes => {
        if (!ahoraPorId) return false
        const ahora = ahoraPorId.get(antes.id)
        // Por cantidad o peso (un reenvío igual conserva su importe: `totalDelRenglon`) y, de respaldo, por importe.
        return (
          !ahora ||
          ahora.quantity < antes.quantity ||
          new Prisma.Decimal(ahora.weightQuantity ?? 0).lessThan(antes.weightQuantity ?? 0) ||
          new Prisma.Decimal(ahora.total).lessThan(antes.total)
        )
      })
      if (!asNewRound && bajaAlgo) await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId: order.id }, order)
      const newSubtotal = allItemsFromDb.reduce((sum, item) => sum + Number(item.total), 0)

      // 🔄 Recalculate percentage-based discounts when items are added
      // Fetch any applied OrderDiscounts and recalculate PERCENTAGE discounts
      const orderDiscounts = await tx.orderDiscount.findMany({
        where: { orderId },
        include: { discount: true },
      })

      // 🔴 MONEY (auditoría 2026-07-18): misma regla que los demás recalculadores (`importesDeLasFilas`, con P1 acotado):
      // las filas con appliedToItemIds son POR ARTÍCULO y conservan su importe; las líneas de promoción quedan fuera de la
      // base de un % de cuenta; el valor es el DENORMALIZADO de la fila. Repartos sincronizados en esta tx, antes del CAS.
      const { montosRederivados, descuento } = importesDeLasFilas(allItemsFromDb, orderDiscounts)
      let newDiscountAmount = descuento
      // B2b (D16): la sincronización ya escribió en `Order.taxAmount` lo que devolvió al re-repartir las filas marcadas.
      const sincronizado = await sincronizarRepartos(tx, orderId, { renglones: allItemsFromDb, filas: orderDiscounts, montosRederivados })

      // If no OrderDiscounts but order has discountAmount, preserve it (from comp/manual discount)
      if (orderDiscounts.length === 0 && Number(order.discountAmount) > 0) {
        newDiscountAmount = Number(order.discountAmount)
      }

      // Cobros por servicio (auditoría 2026-07-18): agregar una ronda NO debe tirar
      // el cargo del total. Base = subtotal − descuentos; los % se re-calculan.
      // Una sola definición de la regla (`shared/serviceCharges.ts`): antes vivía escrita a mano
      // aquí y en `addItemsToOrder`, con aritmética de `Number` que perdía un centavo.
      const baseForCharges = baseDeCargos(newSubtotal, newDiscountAmount)
      const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseForCharges)

      // P12: el IVA que va aparte entra al total con la regla compartida, con el impuesto que la sincronización acaba de
      // mover en esta transacción (la lectura de arriba es anterior a ella).
      const newTotal = baseForCharges
        .plus(
          impuestoQueSeCobraAparte({
            contratoDePrecio: order.contratoDePrecio,
            taxAmount: new Prisma.Decimal(order.taxAmount ?? 0).plus(sincronizado.impuestoDevuelto),
            status: order.status,
          }),
        )
        .plus(newServiceChargeAmount)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .toNumber()

      // Calculate remaining balance (for partial payment tracking)
      const currentPaidAmount = Number(order.paidAmount || 0)
      const newRemainingBalance = Math.max(0, newTotal - currentPaidAmount)

      logger.info(`  📊 New totals: subtotal=$${newSubtotal}, discount=$${newDiscountAmount}, total=$${newTotal}`)

      // D3 «D»: la puerta de todo lo que baja el total, para el carrito y para las rondas (también las de la cola). Sin propina los
      // dos lados: `order.total` puede traerla y `newTotal` no (Codex r6 #3).
      if (!opciones?.sincronizarCargosAutomaticos) {
        await alBajarElTotalEnTx(tx, {
          venueId,
          orderId,
          cabecera: order,
          antesSinPropina: totalSinPropinaDeLaCabecera(order),
          nuevoSinPropina: newTotal,
        })
      }

      // 🛡️ CAS (compare-and-swap): subimos totales + versión SOLO si la versión
      // sigue siendo la que leímos (order.version). Si una ronda concurrente la
      // movió entre el read y el write, count=0 → lanzamos VERSION_CONFLICT para
      // que el llamador (reducer sync → reject transitorio, u online 409) reintente
      // recomputando sobre el set COMPLETO de items — así el total nunca se
      // sobrescribe con un cálculo que ignoró la otra ronda. Antes era un
      // increment ciego (WHERE id) que permitía doble aplicación de totales.
      const casBump = await tx.order.updateMany({
        where: { id: orderId, version: order.version },
        data: {
          subtotal: newSubtotal,
          discountAmount: newDiscountAmount,
          serviceChargeAmount: newServiceChargeAmount,
          total: newTotal,
          remainingBalance: newRemainingBalance,
          version: { increment: 1 },
          ...(marcarCocina ? { kitchenPendingAt: new Date() } : {}),
          // Cuentas fuera del plano (23-oct; Codex r2 #1): una ronda (también la que llega sin red) sobre una cuenta CERRADA y no
          // pagada la reabre, como un cobro tardío reabre una anulada; si siguiera COMPLETED debiendo, el plano no la vería.
          ...(reabrePorRonda ? { status: OrderStatus.PENDING, completedAt: null } : {}),
        },
      })
      if (casBump.count === 0) throw conflictoDeVersion()
      if (reabrePorRonda)
        await tx.activityLog.create({
          data: {
            action: 'ORDER_REOPENED_BY_LATE_ROUND',
            entity: 'Order',
            entityId: orderId,
            venueId,
            data: { estadoAnterior: order.status, estadoNuevo: OrderStatus.PENDING, totalNuevo: newTotal },
          },
        })
      // 🔴 Como en Cobrar: un precio respetado nunca queda sin rastro. Va en ESTA transacción: si falla, la ronda no se guarda.
      const preciosRespetados = rastroDePreciosRespetados(nuevosDeCatalogo, decididas, { products, modifiers })
      if (precioMostrado && preciosRespetados.length > 0)
        await writeLegacyActivityAuditTx(tx, {
          staffId: precioMostrado.staffId,
          venueId,
          action: 'ORDER_PREVIOUS_PRICE_HONORED',
          entity: 'Order',
          entityId: orderId,
          data: {
            orderNumber: order.orderNumber,
            source: order.source,
            enLaCola,
            horaDeLaVenta: precioMostrado.horaDeLaVenta.toISOString(),
            lineas: preciosRespetados,
          },
        })
      await dentroDeLaTx?.(tx, { orderId })
      await sincronizarCargosConLaPuerta(newTotal)
      const updatedOrder = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: CUENTA_DE_LA_RONDA })

      logger.info(
        `✅ [ORDER SERVICE] Added ${newOrderItems.length} items to order ${order.orderNumber}. New total: $${newTotal} (version: ${order.version} → ${updatedOrder.version})`,
      )

      // Log modifier counts in final response
      updatedOrder.items.forEach(item => {
        const modifierCount = item.modifiers?.length || 0
        if (modifierCount > 0) {
          logger.info(`  📦 [RESPONSE] OrderItem ${item.productName || item.product?.name} has ${modifierCount} modifiers in response`)
          item.modifiers?.forEach(om => {
            logger.info(`     - ${om.modifier?.name || om.name}: $${om.price}`)
          })
        }
      })

      return { updatedOrder, newOrderItems, marcarCocina, llavesEnOtraCuenta }
    },
    { etiqueta: 'addItemsToOrder', timeout: 15_000, maxWait: 5_000 },
  )

  // Emit Socket.IO event for real-time order updates
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      newItems: newOrderItems.map(item => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName || item.product?.name || '',
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
      })),
      subtotal: Number(updatedOrder.subtotal),
      total: Number(updatedOrder.total),
      version: updatedOrder.version,
    })
  }

  // 🍳 Etapa 3 del KDS: la ronda de mesa arma su comanda de pantalla (después de guardar; nunca tumba la ronda).
  if (marcarCocina) {
    await armarComandasTrasCommit(venueId, orderId, 'ROUND')
  }

  // Construct table name for display in Android app
  const tableName = etiquetaDeCuenta(updatedOrder)
  // Lo que se cobró distinto de lo que mostró la tableta, contra lo GUARDADO: así lo dice también el reenvío de una ronda que ya entró
  // (se perdió su respuesta). Lo que otra caja ya pasó a otra cuenta no viene en ésta y se lee aparte. Ausente si nada cambió.
  const vistos = precioMostrado ? normalizedItems.filter(item => item.displayedUnitPrice != null) : []
  const enOtraCuenta =
    vistos.length > 0 && llavesEnOtraCuenta.size > 0
      ? await renglonesPorLlave(venueId, [...llavesEnOtraCuenta]).catch(error => {
          logger.warn(`[ADD ITEMS] La ronda se confirma sin decir el precio de lo que otra caja separó de ${orderId}`, { venueId, error })
          return []
        })
      : []
  const priceChanges = cambiosDeOrdenExistente(vistos, [...updatedOrder.items, ...enOtraCuenta])

  return {
    ...flattenOrderModifiers(updatedOrder),
    tableName,
    ...(priceChanges.length > 0 ? { priceChanges } : {}),
  }
}

interface UpdateGuestInfoInput {
  covers?: number
  customerName?: string | null
  customerPhone?: string | null
  specialRequests?: string | null
  customerId?: string | null
}

/**
 * Update guest information for an order
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param guestInfo Guest information to update
 * @returns Updated order
 */
export async function updateGuestInfo(
  venueId: string,
  orderId: string,
  guestInfo: UpdateGuestInfoInput,
  opciones: OpcionesDeLigaTpv = {},
): Promise<Order & { tableName: string | null }> {
  logger.info(`👥 [ORDER SERVICE] Updating guest info for order ${orderId}`)

  // Validate covers if provided
  if (guestInfo.covers !== undefined && guestInfo.covers < 1) {
    throw new BadRequestError('Covers must be at least 1')
  }

  const { order, updatedOrder } = await prisma.$transaction(
    async tx => {
      // 🔴 R3-4 (ronda 3; «vía vieja» de Codex recheck-7): `Order.customerId` es el respaldo heredado de la lealtad — en una venta
      // pagada con la lealtad pendiente y SIN primario, el reconciliador premia a ese cliente. Por eso, en una venta COBRADA
      // (PAID/REFUNDED), quien no tiene `payments:create` edita los datos del invitado pero NO fija ni cambia `Order.customerId`
      // (decisión «A»); con permiso, como hoy. Decidido bajo el candado de la venta, como las ligas (`bloquearVentaParaLiga`).
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }, 'ATRIBUCION'))) throw new NotFoundError('Order not found')
      const order = await tx.order.findUnique({ where: { id: orderId, venueId } })
      if (!order) {
        throw new NotFoundError('Order not found')
      }
      exigirQueNoSeaDeEncargo(order.workOrderId)
      // «Cobrada»: la regla compartida (R11-2: también con los cobros capturados que ya la cubren), sólo cuando decide algo.
      const fijaCliente = guestInfo.customerId !== undefined
      if (fijaCliente)
        await assertCustomerAttributionUnderLock(tx, {
          venueId,
          orderId,
          customerId: guestInfo.customerId ?? null,
          actor: opciones.customerAttribution,
        })

      // Update order with new guest info
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          ...(guestInfo.covers !== undefined && { covers: guestInfo.covers }),
          ...(guestInfo.customerName !== undefined && { customerName: guestInfo.customerName }),
          ...(guestInfo.customerPhone !== undefined && { customerPhone: guestInfo.customerPhone }),
          ...(guestInfo.specialRequests !== undefined && { specialRequests: guestInfo.specialRequests }),
          ...(fijaCliente && { customerId: guestInfo.customerId }),
        },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                },
              },
              modifiers: {
                include: {
                  modifier: true,
                },
              },
            },
          },
          payments: {
            include: {
              allocations: true,
            },
          },
          table: {
            select: {
              id: true,
              number: true,
              isTabSlot: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
          servedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      })
      // hz:dfe25992:D22: el personal acaba de decir cuántos son
      if (guestInfo.covers !== undefined) await decirCuantosSonEnTx(tx, venueId, orderId, guestInfo.covers)
      return { order, updatedOrder }
    },
    // El presupuesto de toda transacción que toma el candado de la venta (`ORDER_LOCK_WAIT_BUDGET`, T8-R2).
    { timeout: 15_000, maxWait: 5_000 },
  )

  logger.info(
    `✅ [ORDER SERVICE] Updated guest info for order ${order.orderNumber} | covers=${updatedOrder.covers} | customer=${updatedOrder.customerName || 'N/A'}`,
  )

  // Emit Socket.IO event for real-time updates
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      covers: comensalesParaLaApp(updatedOrder.covers),
      customerName: updatedOrder.customerName,
      guestInfoUpdated: true,
    })
  }

  const updatedTableName = etiquetaDeCuenta(updatedOrder)

  return {
    ...flattenOrderModifiers(updatedOrder),
    tableName: updatedTableName,
  }
}

/**
 * Remove an item from an existing order with optimistic concurrency control
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param orderItemId Item ID to remove
 * @param expectedVersion Expected version number for optimistic locking
 * @returns Updated order without the removed item
 */
export async function removeOrderItem(
  venueId: string,
  orderId: string,
  orderItemId: string,
  expectedVersion: number,
  /** Server-owned (hz:87f4b879:D5): el `userId` de la sesión que lo quita. Sin él (llamadas internas), sin autor, como antes. */
  opciones: { actorId?: string } = {},
): Promise<Order & { tableName: string | null }> {
  logger.info(`🗑️ [ORDER SERVICE] Removing item ${orderItemId} from order ${orderId} (expected version: ${expectedVersion})`)
  const autor = opciones.actorId

  const { updatedOrder, itemToRemove, recorte } = await withDeadlockRetry(
    async tx => {
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      // Fetch order with version check
      const order = await tx.order.findUnique({
        where: { id: orderId, venueId },
        include: {
          items: {
            include: {
              product: true,
            },
          },
        },
      })

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
      // el IVA dos veces (P12). Esos cambios se hacen en el POS externo. Antes de R9 (`retirarImpuestoDeRenglones`).
      rechazarSiEsImportada(order)
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'retiros de renglones')

      // Optimistic concurrency check
      // ✅ P1 FIX: Use 409 Conflict instead of 400 Bad Request for version mismatch
      if (order.version !== expectedVersion) {
        logger.warn(
          `⚠️ [ORDER SERVICE] Version mismatch! Expected: ${expectedVersion}, Got: ${order.version}. Order was modified by another request.`,
        )
        // 🔴 Con code: el reducer offline clasifica VERSION_CONFLICT como
        // TRANSITORIO (RETRY). Sin code, este mismatch caía al fallback
        // BUSINESS_RULE y el intent se iba a cuarentena — un conflicto de
        // concurrencia convertido en pérdida permanente.
        throw new ConflictError(
          `Order was modified by another request. Please refresh and try again. (Expected version: ${expectedVersion}, Current: ${order.version})`,
          'VERSION_CONFLICT',
        )
      }

      // Validate order is not paid
      if (order.paymentStatus === 'PAID') {
        throw new BadRequestError(
          'Esta cuenta ya está pagada y ya no se le pueden quitar productos. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
        )
      }
      // D3 «como Square» (hz:bfdfe409:D3): con un abono (o la terminal cobrando) no se quita nada; primero se devuelve el pago.
      await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId }, order)

      // Verify item exists in order
      const itemToRemove = order.items.find(item => item.id === orderItemId)
      if (!itemToRemove) {
        throw new NotFoundError('Order item not found in this order')
      }

      // R9 (Codex r4 R4-1; entra con P12): el renglón que se borra se lleva su IVA de la cabecera ANTES de borrarlo y de
      // re-repartir: con P12 ese IVA se cobraba sin artículo que lo respaldara (café $100 + IVA 16 y pan $50 + IVA 8: quitar el
      // café dejaba $74 por cobrar en vez de $58).
      const impuestoRetirado = await retirarImpuestoDeRenglones(tx, orderId, [itemToRemove])
      // R7-1 (ruling de B2): el resto de cabecera que no está en ninguna fila se congela en la suya ANTES del recorte (después, el
      // importe de un espejo ya retirado reaparecería como «Descuento anterior»); el recálculo de abajo es Σ filas.
      await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
      // P4 (founder, 1-oct): lo dirigido al renglón que se borra —su descuento propio, su parte de un 2×1, un premio— se recorta
      // o se retira con sus beneficios ANTES de borrarlo; si no, su importe se quedaba restando sobre los demás renglones. Va
      // DESPUÉS de R9: la reducción que devuelva una fila retirada ya no encuentra en la cabecera el IVA del renglón que se fue.
      const recorte = await recortarDescuentosDeRenglones(tx, orderId, { renglones: [orderItemId], venueId, staffId: autor })

      // Delete the order item (Prisma will cascade delete modifiers)
      await tx.orderItem.delete({
        where: { id: orderItemId },
      })

      logger.info(`✅ [ORDER SERVICE] Deleted item: ${itemToRemove.productName || itemToRemove.product?.name} (${itemToRemove.id})`)

      // Calculate new totals
      const remainingItems = order.items.filter(item => item.id !== orderItemId)
      const newSubtotal = remainingItems.reduce((sum, item) => sum + Number(item.total), 0)

      // 🔄 Recalculate percentage-based discounts when items are removed
      // Fetch any applied OrderDiscounts and recalculate PERCENTAGE discounts
      const orderDiscounts = await tx.orderDiscount.findMany({
        where: { orderId },
        include: { discount: true },
      })

      // 🔴 MONEY (auditoría 2026-07-18): misma regla que addItemsToOrder (`importesDeLasFilas`, con P1 acotado). Sus
      // renglones ya traen el producto (y su categoría). Repartos sincronizados en esta tx, antes de escribir los totales.
      const { montosRederivados, descuento } = importesDeLasFilas(remainingItems, orderDiscounts)
      let newDiscountAmount = descuento
      // B2b (D16): la sincronización ya escribió en `Order.taxAmount` lo que devolvió al re-repartir las filas marcadas.
      const sincronizado = await sincronizarRepartos(tx, orderId, { renglones: remainingItems, filas: orderDiscounts, montosRederivados })

      // Sin filas, la cabecera de antes menos lo recortado: un espejo retirado no puede volver por la cabecera.
      if (orderDiscounts.length === 0 && Number(order.discountAmount) > 0) {
        newDiscountAmount = Math.max(0, Math.round((Number(order.discountAmount) - recorte.recortadoPesos) * 100) / 100)
      }

      // Cobros por servicio (auditoría 2026-07-18): agregar una ronda NO debe tirar
      // el cargo del total. Base = subtotal − descuentos; los % se re-calculan.
      // Una sola definición de la regla (`shared/serviceCharges.ts`): antes vivía escrita a mano
      // aquí y en `addItemsToOrder`, con aritmética de `Number` que perdía un centavo.
      const baseForCharges = baseDeCargos(newSubtotal, newDiscountAmount)
      const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseForCharges)

      // P12: el IVA que va aparte entra al total con la regla compartida, con el impuesto que R9, el recorte y la sincronización
      // acaban de mover en esta transacción (la lectura de arriba es anterior a los tres).
      const newTotal = baseForCharges
        .plus(
          impuestoQueSeCobraAparte({
            contratoDePrecio: order.contratoDePrecio,
            taxAmount: new Prisma.Decimal(order.taxAmount ?? 0)
              .minus(impuestoRetirado)
              .plus(recorte.impuestoDevuelto)
              .plus(sincronizado.impuestoDevuelto),
            status: order.status,
          }),
        )
        .plus(newServiceChargeAmount)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .toNumber()

      // Calculate remaining balance (for partial payment tracking)
      const currentPaidAmount = Number(order.paidAmount || 0)
      const newRemainingBalance = Math.max(0, newTotal - currentPaidAmount)

      logger.info(`  📊 New totals: subtotal=$${newSubtotal}, discount=$${newDiscountAmount}, total=$${newTotal}`)

      // Update order with new totals and increment version
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal: newSubtotal,
          discountAmount: newDiscountAmount,
          // 🔴 Faltaba. Recalculaba las FILAS y usaba el resultado en `total`, pero dejaba el
          // snapshot viejo — y `computeOrderBalance`, que es lo que de verdad se cobra, lee el
          // snapshot. Quitar un artículo bajaba el total guardado y el cobro seguía usando el
          // cargo anterior, normalmente más alto. Su hermano `addItemsToOrder` sí lo persistía.
          serviceChargeAmount: newServiceChargeAmount,
          total: newTotal,
          remainingBalance: newRemainingBalance,
          version: {
            increment: 1,
          },
        },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                },
              },
              modifiers: {
                include: {
                  modifier: true,
                },
              },
            },
          },
          payments: {
            include: {
              allocations: true,
            },
          },
          table: {
            select: {
              id: true,
              number: true,
              isTabSlot: true,
            },
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
          servedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      })

      logger.info(
        `✅ [ORDER SERVICE] Removed item from order ${order.orderNumber}. New total: $${newTotal} (version: ${order.version} → ${updatedOrder.version})`,
      )
      return { updatedOrder, itemToRemove, recorte }
    },
    { etiqueta: 'removeOrderItem', timeout: 15_000, maxWait: 5_000 },
  )

  void logAction({
    staffId: autor ?? null,
    venueId,
    action: 'ITEM_REMOVED',
    entity: 'Order',
    entityId: orderId,
    data: {
      itemId: orderItemId,
      amount: Number(itemToRemove.total ?? 0),
      ...(recorte.retiradas.length > 0 ? { descuentosRetirados: recorte.retiradas } : {}),
    },
  })

  // Emit Socket.IO event for real-time order updates
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      removedItemId: orderItemId,
      subtotal: Number(updatedOrder.subtotal),
      total: Number(updatedOrder.total),
      version: updatedOrder.version,
    })
  }

  // Construct table name for display in Android app
  const tableName = etiquetaDeCuenta(updatedOrder)

  return {
    ...flattenOrderModifiers(updatedOrder),
    tableName,
  }
}

// ==========================================
// ORDER ACTIONS (Comp, Void, Discount)
// ==========================================

interface CompItemsInput {
  itemIds: string[] // Items to comp (empty array = comp entire order)
  reason: string // Required: "Food quality issue", "Long wait time", etc.
  staffId: string // Vendedor elegido en la terminal (del cuerpo)
  notes?: string
  /** Server-owned (hz:f34960c5:D5): el `userId` de la sesión. Es el autor; sin él, como antes, el `staffId` del cuerpo. */
  performedBy?: string
}

/** D5: la nota de la bitácora cuando el vendedor que eligió la terminal no es quien está en sesión. */
function vendedorSiNoEsLaSesion(input: { staffId?: string; performedBy?: string }) {
  return input.performedBy && input.staffId && input.staffId !== input.performedBy ? { vendedorSegunElAparato: input.staffId } : {}
}

/**
 * Traduce el «no encontré la fila» de un `update` con CAS (`where: { id, version }`) al MISMO
 * 409 que las apps ya manejan. Cualquier otro error se propaga tal cual: disfrazar un P2002 o
 * un fallo de conexión de «conflicto de versión» mandaría a la app a reintentar lo que no es
 * reintentable.
 */
function conflictoSiLaMovieron(err: unknown): never {
  if ((err as { code?: string } | null)?.code === 'P2025') {
    throw new ConflictError('Order was modified by another request. Please refresh and try again.')
  }
  throw err
}

/**
 * 🔴 Decisión G2 (diseño §C.6/§G, 11-sep — revertible por el founder): con un cobro de terminal VIVO sobre la orden se
 * bloquea TODA anulación, no sólo la que la cancela. Anular una parte baja el total por debajo de lo que la terminal
 * está cobrando y, cuando ese cobro aterriza, deja un SOBREPAGO. Si el founder decide relajarla a «sólo al anular
 * todo», el cambio es esta función y nada más: devolver `isVoidingAllItems`.
 */
export function anulacionExigeOrdenSinCobroVivo(_input: { isVoidingAllItems: boolean }): boolean {
  return true
}

/**
 * Comp (complimentary) items or entire order
 * Removes cost from delivered items (for service recovery)
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param input Comp details
 * @returns Updated order with comped items
 */
export async function compItems(venueId: string, orderId: string, input: CompItemsInput): Promise<Order & { tableName: string | null }> {
  const membresiaDeLaSesion = await membresiaDeQuienRegala(venueId, input)

  const hecha = await withDeadlockRetry(tx => compItemsInTx(tx, venueId, orderId, input, membresiaDeLaSesion), {
    etiqueta: 'compItems',
    timeout: 15_000,
    maxWait: 5_000,
  })
  anunciarCortesia(venueId, orderId, input, hecha)

  return {
    ...flattenOrderModifiers(hecha.updatedOrder),
    tableName: etiquetaDeCuenta(hecha.updatedOrder),
  }
}

/** D5: la membresía de la sesión, resuelta antes del candado; `undefined` sin sesión (como antes, la del `staffId` del cuerpo). */
const membresiaDeQuienRegala = async (venueId: string, { performedBy }: CompItemsInput): Promise<string | null | undefined> =>
  performedBy ? ((await membresiaDeQuienLlama(venueId, performedBy)) ?? null) : undefined

/**
 * 🔴 hz:552def0b:D1 · una cortesía por toque, como el descuento (`aplicarPredefinidoConRecibo`, hz:nube0000:na12cf2a). La TPV manda en
 * `operation.id` el id con que ese toque iría a la cola: si el POST entró y se perdió la respuesta, la cola recibe este recibo y no vuelve a
 * dar lo que un GERENTE quitó. Sólo la de toda la cuenta; las reglas son las de `compItems`.
 */
export async function cortesiaDeCuentaConRecibo(
  venueId: string,
  orderId: string,
  input: CompItemsInput & { performedBy: string },
  operation: HttpOperation,
): Promise<OperationReply> {
  const reason = input.reason.trim()
  const deCuenta = { ...input, itemIds: [], reason }
  const membresiaDeLaSesion = await membresiaDeQuienRegala(venueId, input)
  const manifest = { action: 'compWholeOrder' as const, refs: { orderId }, payload: { reason } }
  const reply = await executeHttpOperation({ venueId, actorId: input.performedBy, operation, manifest }, async tx => {
    const hecha = await compItemsInTx(tx, venueId, orderId, deCuenta, membresiaDeLaSesion, true)
    const { updatedOrder: cuenta, compAmount, regalados, recorte } = hecha
    const benefits = recorte.benefits ?? []
    return {
      audit: hecha,
      response: {
        status: 200 as const,
        body: {
          success: true as const,
          data: {
            itemsComped: regalados.length,
            compedAmount: compAmount,
            reason,
            subtotal: Number(cuenta.subtotal),
            discountAmount: Number(cuenta.discountAmount),
            serviceChargeAmount: Number(cuenta.serviceChargeAmount),
            total: Number(cuenta.total),
            version: cuenta.version,
          },
        },
      },
      effects: { discountBenefits: benefits },
      affectedRefs: [
        { kind: 'Order' as const, id: orderId },
        ...regalados.map(id => ({ kind: 'OrderItem' as const, id })),
        ...referenciasDeLoRetirado(recorte.retiradas, benefits),
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow)
    anunciarCortesia(venueId, orderId, deCuenta, reply.audit as CortesiaHecha)
  return reply
}

type CortesiaHecha = Awaited<ReturnType<typeof compItemsInTx>>

/** La bitácora y el aviso a las demás cajas: SÓLO después del commit. */
function anunciarCortesia(venueId: string, orderId: string, input: CompItemsInput, hecha: CortesiaHecha): void {
  const { updatedOrder, compAmount, regalados, newTotal, recorte } = hecha
  void logAction({
    staffId: input.performedBy ?? input.staffId ?? null,
    venueId,
    action: 'ITEM_COMPED',
    entity: 'Order',
    entityId: orderId,
    data: {
      itemIds: input.itemIds,
      amount: Number(compAmount),
      reason: input.reason ?? undefined,
      ...(recorte.retiradas.length > 0 ? { descuentosRetirados: recorte.retiradas } : {}),
      ...vendedorSiNoEsLaSesion(input),
    },
  })

  logger.info(`✅ [ORDER SERVICE] Comped ${regalados.length} items | discount: $${compAmount} | new total: $${newTotal}`)

  // Emit Socket.IO event
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      actionType: 'COMP',
      compAmount,
      total: Number(updatedOrder.total),
      version: updatedOrder.version,
    })
  }
}

/** Lo que hace `compItems`, dentro de la transacción de quien llama, que lo anuncia (`anunciarCortesia`) después de su commit. */
async function compItemsInTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  input: CompItemsInput,
  membresiaDeLaSesion: string | null | undefined,
  captureBenefits = false,
) {
  logger.info(`🚫 [ORDER SERVICE] Comping items for order ${orderId} | reason: ${input.reason}`)
  const autor = input.performedBy ?? input.staffId
  // hz:e313e873:D1: esta operación compara la versión y la sube ella misma; el disparador de la cuenta no la toca aquí.
  await declararVersionPropia(tx, orderId)
  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
    throw new NotFoundError('Order not found')
  }
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  // Fetch order
  const order = await tx.order.findUnique({
    where: { id: orderId, venueId },
    include: {
      items: true,
    },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cortesías')

  // Validate order is not already paid
  if (order.paymentStatus === 'PAID') {
    throw new BadRequestError(
      'Esta cuenta ya está pagada y ya no admite cortesías. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
    )
  }
  // D3 «como Square» (hz:bfdfe409:D3): con un abono (o la terminal cobrando) no se regala nada; primero se devuelve el pago.
  await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId }, order)

  // Validate staff exists
  const staff = await tx.staff.findUnique({
    where: { id: input.staffId },
  })

  if (!staff) {
    throw new NotFoundError('Staff member not found')
  }

  // Determine which items to comp. T-15 (B2c): lo que ya es cortesía no se vuelve a regalar — una del móvil guarda total 0, y
  // regalarla otra vez le escribía discountAmount 0 y un espejo de $0 (como `compWholeOrder` del móvil, que ya la salta).
  // hz:433063d4:D18: el paquete se cobra a su precio. La cortesía de toda la cuenta salta su renglón; pedirlo por id se rechaza.
  if (input.itemIds.length > 0 && order.items.some(item => esRenglonDePaquete(item) && input.itemIds.includes(item.id))) {
    throw errorDePaquete('PACK_LINE_LOCKED')
  }
  const itemsToComp = (
    input.itemIds.length === 0
      ? order.items.filter(item => !esRenglonDePaquete(item)) // Comp entire order
      : order.items.filter(item => input.itemIds.includes(item.id))
  ).filter(item => !item.isCortesia)

  if (itemsToComp.length === 0) {
    // hz:552def0b:D1: de toda la cuenta, el mismo «no» que el POS, con el código que le dice a la cola que ya estaba dada.
    if (input.itemIds.length === 0) throw await errorSinProductosPorRegalar(tx, { venueId, orderId, reason: input.reason })
    throw new BadRequestError('No items found to comp')
  }

  // R7-1 (ruling de B2): el resto de cabecera sin fila se congela en la suya ANTES del recorte; si no, el siguiente recálculo
  // (Σ filas, ahora que la cortesía tiene fila) lo perdía.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  // P5 (founder, 1-oct): lo DIRIGIDO a los renglones que se regalan —su descuento propio, un 2×1, un premio— se recorta o
  // retira con sus beneficios ANTES de marcarlos: la cortesía ya regala el renglón entero y no se le encima otro descuento.
  // hz:87f4b879:D1: los puntos que devuelve el recorte van a nombre de la sesión, como el resto de la cortesía (D5).
  // hz:2eb4740a:D16: los descuentos de la cuenta sin ninguna cortesía. Si ya tenía otra, la cuenta vuelve a lo que ésa deja.
  const deLaMesa = await tomarLaMesaEnTx(tx, venueId, orderId, true)
  const { mesa } = await reponerLoTapadoEnTx(tx, { venueId, orderId, ...deLaMesa, quien: autor })
  const recorte = await recortarDescuentosDeRenglones(tx, orderId, {
    renglones: itemsToComp.map(item => item.id),
    venueId,
    staffId: autor,
    captureBenefits,
    seQuedanEnLaCuenta: true, // T-S: el renglón regalado sigue en la cuenta
  })

  // Calculate discount amount (total of comped items)
  const compAmount = Math.round(itemsToComp.reduce((sum, item) => sum + Number(item.total), 0) * 100) / 100

  logger.info(`  💰 Comping ${itemsToComp.length} items | total discount: $${compAmount}`)

  const currentPaidAmount = Number(order.paidAmount || 0)
  // El total se calcula DENTRO de la transacción, porque el cargo por servicio porcentual
  // se recalcula sobre la base nueva y sus filas se escriben ahí mismo. Se guarda fuera
  // sólo para la bitácora del final.
  let newTotal = 0

  // Mark each comped OrderItem in the SAME transaction as the order total
  // update. Convention (docs/TPV_COBRAR_STRUCTURED_DISCOUNTS.md): OrderItem.total
  // stays GROSS — never zeroed, that breaks gross sales reporting — the
  // reduction lives in OrderItem.discountAmount (full item.total, since a
  // comp is a 100% item-level discount), with isCortesia=true so receipts,
  // printed tickets, and line-level reports stop showing it as charged.
  for (const item of itemsToComp) {
    await tx.orderItem.update({
      where: { id: item.id },
      data: {
        isCortesia: true,
        cortesiaReason: input.reason,
        discountAmount: item.total,
        appliedDiscountId: null, // su espejo lo acaba de retirar el recorte
      },
    })
  }

  // P5: la cortesía tiene su fila ESPEJO, como en «Cobrar». Sin ella vivía sólo en la cabecera y el siguiente recálculo
  // (Σ filas) la borraba. Una cortesía de $0 no gana espejo: sería una «Cortesía $0» sin renglones que nadie retira.
  // Quitar la cortesía regresa el descuento que el producto tenía, como Square (29-dic-2026, visto): docs/decisiones-de-producto/
  // precedentes.md del workspace (hz:2eb4740a:D16). La cuenta guarda sus descuentos como estarían sin cortesías (`descuentoTapado.ts`).
  if (compAmount > 0) {
    // D5: la membresía de la sesión (resuelta antes del candado); sin sesión, la del `staffId` del cuerpo, como antes.
    const otorgadaPor =
      membresiaDeLaSesion !== undefined
        ? { id: membresiaDeLaSesion }
        : await tx.staffVenue.findFirst({ where: { staffId: input.staffId, venueId }, select: { id: true } })
    await tx.orderDiscount.create({
      data: {
        orderId,
        type: 'COMP',
        name: 'Cortesía',
        value: new Prisma.Decimal(100),
        amount: new Prisma.Decimal(compAmount),
        taxReduction: 0,
        isComp: true,
        isManual: true,
        compReason: input.reason,
        appliedById: otorgadaPor?.id ?? null,
        appliedToItemIds: itemsToComp.map(item => item.id),
        reparto: comoJson(
          nuevoRepartoDirigido(compAmount, Object.fromEntries(itemsToComp.map(item => [item.id, Number(item.total)])), {
            espejo: true,
          }),
        ),
      },
    })
    await guardarLaMesaEnTx(tx, orderId, esconderLoRetirado(mesa, recorte))
  }
  // Ruling de la revisión de T4 (Tarea 4b): la cortesía también RECALCULA — los % (de cuenta y dirigidos con ámbito) se
  // re-derivan sin lo ya regalado (R8), con la regla única de los recalculadores, sobre los renglones ya marcados. Sin esto la
  // misma cortesía cobraba distinto en la terminal ($5) que en el móvil ($35).
  const renglones = await renglonesParaReparto(tx, orderId)
  const filas = await filasDeLaOrden(tx, orderId)
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const sincronizado = await sincronizarRepartos(tx, orderId, { renglones, filas, montosRederivados })

  // 🔴 MONEY: cabecera = Σ filas (con los % re-derivados), SIN tope, como `voidItems`. El total nunca queda negativo: lo topa
  // `computeStoredOrderTotal` (caso de hardware cmsetvfft…: cortesía de toda la cuenta sobre un descuento previo). Topar aquí
  // la cabecera hacía que quitar después una fila (cabecera − su importe) cobrara de más. Sin filas (sólo una cortesía de $0
  // en una cuenta sin filas), la de antes − lo recortado + la cortesía, topada al subtotal.
  const newDiscountAmount =
    filas.length > 0
      ? descuento
      : Math.min(Math.max(0, Number(order.discountAmount) - recorte.recortadoPesos) + compAmount, Number(order.subtotal))

  // 🔴 MONEY: la cortesía baja la base, así que un cargo por servicio PORCENTUAL baja con
  // ella (auditoría 2026-09-03). El snapshot `order.serviceChargeAmount` está congelado:
  // usarlo dejaba el total alto y el cliente pagaba de más.
  const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(order.subtotal, newDiscountAmount))

  // 🔴 MONEY: el total sale de `computeStoredOrderTotal` —la ÚNICA definición de la regla—
  // y no de una resta escrita aquí. Escrita aquí OMITÍA `serviceChargeAmount` y `tipAmount`:
  // una cortesía de cuenta completa dejaba `total = 0`, regalando el cargo por servicio
  // («INGRESO GRAVABLE del negocio: SUMA al total y entra al corte y al CFDI», dice el
  // schema) y la propina del mesero. El clamp de la mercancía que ya había aquí lo hace la
  // función, con el mismo criterio: un descuento excedente se come la mercancía, no los cargos.
  //
  // P12: el IVA aparte entra aquí y en el cobro, con la misma regla — con el impuesto que el recorte y la sincronización
  // devolvieron a `Order.taxAmount` en esta transacción.
  newTotal = computeStoredOrderTotal({
    subtotal: order.subtotal,
    discountAmount: newDiscountAmount,
    contratoDePrecio: order.contratoDePrecio,
    taxAmount: new Prisma.Decimal(order.taxAmount ?? 0).plus(recorte.impuestoDevuelto).plus(sincronizado.impuestoDevuelto),
    status: order.status,
    serviceChargeAmount: newServiceChargeAmount,
    tipAmount: order.tipAmount,
  }).toNumber()
  const newRemainingBalance = Math.max(0, newTotal - currentPaidAmount)

  const updated = await tx.order
    .update({
      // 🔴 CAS: sólo se escribe si NADIE movió la orden desde que esta función la leyó. Sin la
      // versión aquí, dos escrituras concurrentes sobre la misma mesa se pisaban en silencio.
      where: { id: orderId, version: order.version },
      data: {
        discountAmount: newDiscountAmount,
        serviceChargeAmount: newServiceChargeAmount,
        total: newTotal,
        remainingBalance: newRemainingBalance,
        version: {
          increment: 1,
        },
      },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                price: true,
              },
            },
            modifiers: {
              include: {
                modifier: true,
              },
            },
          },
        },
        payments: {
          include: {
            allocations: true,
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            isTabSlot: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        servedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })
    .catch(conflictoSiLaMovieron)

  // Create audit trail (siloed OrderAction; dual-written to ActivityLog below)
  await tx.orderAction.create({
    data: {
      orderId: updated.id,
      actionType: 'COMP',
      performedById: autor,
      reason: input.reason,
      metadata: {
        itemIds: input.itemIds,
        compAmount,
        itemCount: itemsToComp.length,
        notes: input.notes,
      },
    },
  })

  return { updatedOrder: updated, compAmount, regalados: itemsToComp.map(item => item.id), newTotal, recorte }
}

interface VoidItemsInput {
  itemIds: string[] // Items to void
  reason: string // Required: "Wrong item entered", "Customer changed mind", etc.
  staffId: string // Vendedor elegido en la terminal (del cuerpo)
  expectedVersion: number // Optimistic locking
  /**
   * Quien está autenticado (`authContext.userId`). Es el AUTOR de la anulación (hz:87f4b879:D1, como D5): OrderAction, bitácoras,
   * vales soltados (D2) y los canjes que se devuelven. Sin él, como antes: el `staffId` del cuerpo (los vales soltados, sin autor).
   */
  actorId?: string
  /**
   * «Anular producto» desde la mesa del POS (Flautas, 20-nov): como la cortesía, nada con abonos (PARTIAL). La TPV no la pone y
   * sigue anulando parcial sobre PARTIAL (con el tope de lo cobrado de abajo).
   */
  soloSinCobros?: boolean
  /**
   * «Anular producto» desde la mesa del POS: el último renglón no se anula. Anularlo cancela la cuenta, y este camino no suelta la
   * mesa (sí `cancelOrder`): la mesa quedaría ocupada sin cuenta. Para eso está «Anular cuenta».
   */
  sinCancelarLaCuenta?: boolean
  /**
   * hz:97e5caff:D4: quitar lo AGREGADO a la cuenta de una cita. El anticipo pagado en línea no lo frena (pagó la cita, y la caja no lo
   * devuelve); un abono de la caja sí, y la cuenta nunca queda en lo ya cobrado o por debajo.
   */
  deLaCita?: boolean
}

export const VOID_ITEM_HAS_PAYMENTS = 'ORDER_ITEM_VOID_HAS_PAYMENTS'
export const LA_CUENTA_CAMBIO = 'La cuenta cambió mientras elegías el motivo. Revísala y vuelve a intentarlo.'
export const VOID_ITEM_LAST_ITEM = 'ORDER_ITEM_VOID_LAST_ITEM'
const MENSAJE_ANULAR_CON_PAGOS =
  'Esta cuenta ya tiene pagos registrados y ya no se pueden cancelar sus productos. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.'

/** Lo que impide anular esos renglones por cómo está la cuenta. También la corre la vista previa del asistente (hz:3d4be3d8:D1). */
export function exigirRenglonesAnulables(
  order: { paymentStatus: string; items: { id: string }[] },
  input: Pick<VoidItemsInput, 'itemIds' | 'soloSinCobros' | 'sinCancelarLaCuenta'>,
): void {
  if (order.paymentStatus === 'PAID') {
    throw new BadRequestError(
      'Esta cuenta ya está pagada y ya no se pueden cancelar productos. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
    )
  }
  if (input.soloSinCobros && order.paymentStatus === 'PARTIAL') {
    throw new BadRequestError(MENSAJE_ANULAR_CON_PAGOS, VOID_ITEM_HAS_PAYMENTS)
  }
  // Antes de devolver canjes (abajo, al anular TODO): aquí no se cancela nada.
  if (input.sinCancelarLaCuenta && order.items.every(item => input.itemIds.includes(item.id))) {
    throw new BadRequestError(
      'Es el único producto de la cuenta. Para quitarlo usa «Cancelar cuenta», o manda primero lo que lo reemplaza y luego cancélalo.',
      VOID_ITEM_LAST_ITEM,
    )
  }
}

/**
 * Void (cancel) items from an order
 * Completely removes items that were entered by mistake (before kitchen preparation)
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param input Void details
 * @returns Updated order without voided items
 */
export async function voidItems(venueId: string, orderId: string, input: VoidItemsInput): Promise<Order & { tableName: string | null }> {
  logger.info(`❌ [ORDER SERVICE] Voiding ${input.itemIds.length} items from order ${orderId} | reason: ${input.reason}`)
  // hz:87f4b879:D1: el autor es la sesión; `staffId` del cuerpo sigue siendo el vendedor (se valida abajo y va como nota).
  const autor = input.actorId ?? input.staffId

  // R65 b: `valesSoltados` nace DENTRO de cada intento y sale en el retorno.
  const { updatedOrder, isVoidingAllItems, voidAmount, itemsToVoid, newTotal, valesSoltados } = await withDeadlockRetry(
    async tx => {
      // hz:e313e873:D1: esta operación compara la versión y la sube ella misma; el disparador de la cuenta no la toca aquí.
      await declararVersionPropia(tx, orderId)
      let valesSoltados: ValesSoltados | null = null
      // El candado de comandas va PRIMERO (mismo orden que el armado: comandas → orden). Si esta anulación deja la cuenta
      // sin renglones, abajo retira sus comandas de la pantalla de cocina sin cruzarse con un armado en curso. D3 (hz:381780f0): con
      // los de sus cuentas ligadas, en orden, que el retiro pedía a media transacción (ciclo con unir esa cuenta a la vez).
      // D15 (Codex r2 #1): también los de las cuentas dueñas de CUALQUIER comanda de los renglones que se anulan (aunque esté
      // terminada: «Reabrir» la puede revivir), de entrada y en orden: la marca de cocina las toca bajo su candado.
      const cuentas = new Set([
        ...(await cuentasDeSusComandas(tx, venueId, orderId)),
        ...(await cuentasDeComandasDeRenglones(tx, venueId, input.itemIds)),
      ])
      for (const id of [...cuentas].sort()) await tomarCandadoDeComandas(tx, id)
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      // Fetch order with version check
      const leerOrden = () =>
        tx.order.findUnique({
          where: { id: orderId, venueId },
          include: {
            items: {
              include: {
                product: true,
              },
            },
          },
        })
      let order = await leerOrden()

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // Rappi 2b: anular TODO un pedido de Rappi es cancelarlo; su mensaje dice qué hacer («cancélalo en la app de Rappi») y va antes
      // del candado general de plataforma (T10), que frena cualquier otra anulación.
      if (order.items.every(item => input.itemIds.includes(item.id))) rechazarCancelacionLocalDeRappi(order)
      // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
      // el IVA dos veces (P12). Esos cambios se hacen en el POS externo. Antes de R9 y de las guardas de cobro.
      rechazarSiEsImportada(order)
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'anulaciones de renglones')

      // Optimistic concurrency check
      // ✅ P1 FIX: Use 409 Conflict instead of 400 Bad Request for version mismatch
      if (order.version !== input.expectedVersion) {
        logger.warn(`⚠️ [ORDER SERVICE] Version mismatch! Expected: ${input.expectedVersion}, Got: ${order.version}`)
        if (input.deLaCita) throw new ConflictError(LA_CUENTA_CAMBIO, 'VERSION_CONFLICT')
        throw new ConflictError(
          `Order was modified by another request. Please refresh and try again. (Expected version: ${input.expectedVersion}, Current: ${order.version})`,
        )
      }

      exigirRenglonesAnulables(order, input)

      // Validate staff exists
      const staff = await tx.staff.findUnique({
        where: { id: input.staffId },
      })

      if (!staff) {
        throw new NotFoundError('Staff member not found')
      }

      // 🔴 LEALTAD (hz:a8104ac8:D1): anular TODOS los renglones es anular la venta. Su premio de sellos y sus puntos canjeados
      // vuelven al cliente ANTES de los cálculos de abajo (como al quitar el descuento: la fila del canje se borra y la orden se
      // recalcula), y la orden se relee: esos cálculos y el CAS de versión van con la orden SIN las filas del canje.
      if (order.items.every(item => input.itemIds.includes(item.id))) {
        // S9 (P2-5): en un folio, anular todo dejaría la cuenta en $0 DESPUÉS de convertir sus beneficios (recorta los descuentos y
        // borra los renglones), y el dinero tardío llegaría a una cuenta vacía. Se cancela como pedido, que sí conserva su precio.
        // 400 y no 409, como el de Rappi de arriba (Codex S16): toda TPV lee un 409 de voidItems como «la modificó otra terminal»;
        // con 400 la 2.18+ muestra este texto (la 2.10–2.17, su texto fijo de 400).
        if (await esCuentaDeFolioEnTx(tx, { venueId, orderId })) {
          throw new BadRequestError(MENSAJE_FOLIO_SE_CANCELA_COMO_PEDIDO, FOLIO_SE_CANCELA_COMO_PEDIDO)
        }
        await devolverCanjesDeVentaAnuladaEnTx(tx, { venueId, orderId, staffId: autor, camino: 'voidItems' })
        order = await leerOrden()
        if (!order) throw new NotFoundError('Order not found')
      }

      // Find items to void
      const itemsToVoid = order.items.filter(item => input.itemIds.includes(item.id))

      if (itemsToVoid.length === 0) {
        throw new BadRequestError('No items found to void')
      }

      if (itemsToVoid.length !== input.itemIds.length) {
        throw new BadRequestError('Some item IDs were not found in this order')
      }

      // Check if any items already sent to kitchen (optional warning, but still allow void)
      const sentToKitchen = itemsToVoid.filter(item => item.sentToKitchenAt !== null)
      if (sentToKitchen.length > 0) {
        logger.warn(`⚠️ [ORDER SERVICE] Voiding ${sentToKitchen.length} items already sent to kitchen. Kitchen may need notification.`)
      }

      // Calculate void amount (for audit trail)
      const voidAmount = itemsToVoid.reduce((sum, item) => sum + Number(item.total), 0)

      logger.info(`  💰 Voiding ${itemsToVoid.length} items | total voided: $${voidAmount}`)

      // Calculate new totals
      const remainingItems = order.items.filter(item => !input.itemIds.includes(item.id))
      const newSubtotal = remainingItems.reduce((sum, item) => sum + Number(item.total), 0)

      // ⭐ FIX: Auto-close order if voiding all items (Toast/Square pattern)
      // When 0 items remain, order should be cancelled and removed from active list
      const isVoidingAllItems = remainingItems.length === 0
      if (isVoidingAllItems) rechazarCancelacionLocalDeRappi(order)
      // D3 «como Square» (hz:bfdfe409:D3): la TPV ya no anula una parte con abono, registrado o sólo en la cabecera (Codex r8 #1);
      // antes, hasta lo cobrado (P2-8, que se queda de respaldo). «Anular producto» del POS conserva su código y su texto, y anular
      // TODO con PARTIAL el suyo (D21, abajo): ahí devolver el pago no basta, la cuenta no se cancela con pagos registrados.
      if (!input.soloSinCobros && !(isVoidingAllItems && order.paymentStatus === 'PARTIAL')) {
        await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId, sinElAnticipo: input.deLaCita }, order)
      }
      if (!isVoidingAllItems && itemsToVoid.some(esRenglonDeVale)) {
        throw new ConflictError(
          'Esta cuenta tiene vales: cancela la cuenta completa y vuelve a escanear los vales que sí vas a cobrar.',
          'AREA_TICKET_PARTIAL_VOID_NOT_ALLOWED',
        )
      }
      // Anular TODO cancela la cuenta: la cocina deja de verla (el candado de comandas ya se tomó al inicio). Anular una parte
      // (D15, Flautas): la cocina ve lo anulado marcado «ANULADO · », ya no pendiente, y su comanda se recalcula.
      if (isVoidingAllItems) await retirarComandasDeVentaAnulada(tx, venueId, orderId, { staffId: autor })
      else await marcarRenglonesAnuladosEnComandas(tx, venueId, input.itemIds, { staffId: autor, reason: input.reason })

      // 🔴 MONEY: el subtotal BAJA al anular, pero un descuento fijo NO. La resta escrita
      // a mano (`newSubtotal − discountAmount`, sin clamp) escribía un `Order.total` NEGATIVO que
      // RESTA del corte del día — el mecanismo del caso M13 por una tercera vía— y además tiraba
      // del total el cargo por servicio («INGRESO GRAVABLE del negocio», dice el schema) y la
      // propina del mesero. `computeStoredOrderTotal` clampa sólo la MERCANCÍA y conserva ambos.
      //
      // Anular TODO cancela la orden: ahí el total va a 0 a propósito. Una orden CANCELLED con un
      // total > 0 sería dinero que nadie puede cobrar ensuciando los reportes.
      // Lo cobrado ya NO se toma de esta prelectura: se relee bajo el candado dentro de la transacción (P2-8).

      if (isVoidingAllItems) {
        logger.info(`🚫 [ORDER SERVICE] Voiding ALL items - auto-closing order ${orderId}`)
      }

      let newTotal = 0

      // Anular TODO cancela la orden: con dinero ya cobrado (PARTIAL) se rechaza, igual que `cancelOrder`. Una anulación
      // parcial sobre una PARTIAL sigue permitida (no cancela nada).
      if (isVoidingAllItems && order.paymentStatus === 'PARTIAL') {
        // D21: sin «Reembólsalos antes de…»; un reembolso no baja lo cobrado (`orderBalance.ts`).
        throw new BadRequestError(
          'Esta cuenta ya tiene pagos registrados y ya no se pueden cancelar todos sus productos. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
        )
      }
      if (anulacionExigeOrdenSinCobroVivo({ isVoidingAllItems })) {
        await assertNoLiveTerminalCharge(
          tx,
          { venueId, orderId },
          {
            mensaje:
              'Hay un cobro en curso en la terminal para esta orden. Cancela o espera el resultado del cobro antes de cancelar productos.',
          },
        )
      }
      // 🔴 D2 (Codex r1 #2): anular TODO cancela la venta; si es de vales, sus vales quedan libres como en la ruta de vales (sin esperar
      // por ellos). La bitácora la firma quien está autenticado (`actorId`), no el `staffId` del cuerpo (Codex r2 #2).
      if (isVoidingAllItems) {
        const { soltarValesAlCancelarLaVenta } = await import('../mobile/areaTicketV7.mobile.service')
        valesSoltados = await soltarValesAlCancelarLaVenta(tx, { venueId, orderId })
      }

      // R9 (Codex r4 R4-1): lo anulado se lleva su IVA de la cabecera ANTES de borrar los platos (y, desde B2c, antes del recorte
      // y de la sincronización). Anular TODO ya deja el impuesto en 0 en la escritura con CAS (V5).
      const impuestoRetirado = isVoidingAllItems ? new Prisma.Decimal(0) : await retirarImpuestoDeRenglones(tx, orderId, itemsToVoid)
      // R7-1 (ruling de B2): el resto de cabecera sin fila se congela en la suya ANTES del recorte. Aquí es indispensable: P13
      // pasa el descuento de la cabecera leída a Σ filas, y sin esto un resto sin fila se perdía.
      await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
      // P4 (founder, 1-oct): lo dirigido a lo que se anula se recorta o se retira con sus beneficios ANTES de borrar los platos
      // (y DESPUÉS de R9, como en `removeOrderItem`).
      const recorte = await recortarDescuentosDeRenglones(tx, orderId, { renglones: input.itemIds, venueId, staffId: autor })

      // Los platos se borran DENTRO de la transacción (antes corrían fuera): si el CAS de abajo
      // falla porque alguien movió la orden, los platos se quedan donde estaban. Antes quedaban
      // borrados con los totales viejos — un estado a medias en el dinero.
      await tx.orderItem.deleteMany({
        where: {
          orderId,
          order: { venueId },
          id: {
            in: input.itemIds,
          },
        },
      })

      // P13 (2-oct; Codex r2): anular recalcula igual que borrar — los % (de cuenta y dirigidos con ámbito) se re-derivan sobre
      // lo que queda, con la regla única de los recalculadores; sin filas, la cabecera de antes menos lo recortado (P4).
      const filas = await filasDeLaOrden(tx, orderId)
      const { montosRederivados, descuento } = importesDeLasFilas(remainingItems, filas)
      const sincronizado = await sincronizarRepartos(tx, orderId, { renglones: remainingItems, filas, montosRederivados })
      const nuevoDescuento =
        filas.length > 0
          ? new Prisma.Decimal(descuento)
          : Prisma.Decimal.max(0, new Prisma.Decimal(order.discountAmount).minus(recorte.recortadoPesos))

      // 🔴 MONEY: al anular baja el subtotal, así que un cargo por servicio PORCENTUAL baja con
      // él (auditoría 2026-09-03). El descuento re-derivado (`nuevoDescuento`, P13) entra a la base,
      // igual que en `removeOrderItem`.
      //
      // 🔴 Anular TODO cancela la orden, y ahí no basta con `total = 0` (auditoría de Codex,
      // 2026-09-03): el saldo se reconstruye con `computeOrderBalance`, que suma
      // `Order.serviceChargeAmount`. Desde la Tarea 6a el cobro móvil SÍ lee `status`: rechaza un
      // efectivo en vivo sobre la cancelada, pero el dinero ya capturado (la cola, una tarjeta
      // ajena) la REABRE y cobra lo que la cuenta guarda — un snapshot superviviente de $15
      // volvería a presentar $15 por cobrar.
      //
      // Con la base en 0 los cargos porcentuales se recalculan a 0, y el snapshot se guarda en
      // 0: la orden queda en CERO COBRABLE, no sólo con el total en 0.
      const baseParaCargos = isVoidingAllItems ? new Prisma.Decimal(0) : baseDeCargos(newSubtotal, nuevoDescuento)
      const cargosRecalculados = await recalcularCargosPorServicio(tx, orderId, baseParaCargos)
      const newServiceChargeAmount = isVoidingAllItems ? 0 : cargosRecalculados

      newTotal = isVoidingAllItems
        ? 0
        : computeStoredOrderTotal({
            subtotal: newSubtotal,
            discountAmount: nuevoDescuento,
            // P12: el IVA aparte entra aquí y en el cobro, con la misma regla; menos el que R9 acaba de retirar con lo anulado, más
            // lo que devolvieron el recorte y la sincronización (los tres ya escritos en `Order.taxAmount`).
            contratoDePrecio: order.contratoDePrecio,
            taxAmount: new Prisma.Decimal(order.taxAmount ?? 0)
              .minus(impuestoRetirado)
              .plus(recorte.impuestoDevuelto)
              .plus(sincronizado.impuestoDevuelto),
            status: order.status,
            serviceChargeAmount: newServiceChargeAmount,
            // La propina de la relectura bajo el candado, no la de la prelectura: el registro de un cobro con propina
            // no sube la versión, así que la prelectura puede traer una propina vieja y el total perdería la ya cobrada.
            tipAmount: order.tipAmount,
          }).toNumber()

      // 🔴 DINERO (auditoría Fable 11-sep, P2-8): con dinero YA cobrado, la anulación no puede dejar el total por debajo
      // de lo pagado. Antes quedaba `remainingBalance = max(0, total − pagado)`: el cliente pagó de más y nadie se
      // enteraba — sin reembolso ni alerta. Se RECHAZA (opción conservadora; crear una obligación de reembolso sería
      // otra decisión). Lo cobrado se relee BAJO el candado: el de la orden y el de los `Payment` registrados, el mayor,
      // porque hay órdenes históricas con pagos COMPLETED y `paidAmount` desfasado. Mismo filtro que el registro del
      // dinero: pagos no-reembolso (`type` nulo incluido), importe + propina — igual que `newTotal`, que lleva la propina.
      // D19: menos lo reabierto por un abono devuelto (`cobradoQueCubreEnTx`).
      const pagosRegistrados = await cobradoQueCubreEnTx(tx, { venueId, orderId })
      const pagadoPorPagos = pagosRegistrados.amount.plus(pagosRegistrados.tipAmount)
      const pagado = Prisma.Decimal.max(new Prisma.Decimal(order.paidAmount ?? 0), pagadoPorPagos).toDecimalPlaces(2)
      // «Anular producto» (Codex r1 #6): una cuenta con un cobro registrado tampoco, aunque su cabecera diga PENDING (histórico).
      if (input.soloSinCobros && pagado.greaterThan(0)) {
        throw new BadRequestError(MENSAJE_ANULAR_CON_PAGOS, VOID_ITEM_HAS_PAYMENTS)
      }
      const totalNuevo = new Prisma.Decimal(newTotal).toDecimalPlaces(2)
      if (input.deLaCita) {
        await alBajarElTotalEnTx(tx, {
          venueId,
          orderId,
          cabecera: order,
          antesSinPropina: totalSinPropinaDeLaCabecera(order),
          nuevoSinPropina: totalNuevo.minus(new Prisma.Decimal(order.tipAmount ?? 0)),
        })
      }
      if (totalNuevo.lessThan(pagado)) {
        throw new BadRequestError(
          `Cancelar estos productos dejaría la cuenta en $${totalNuevo.toFixed(2)} y ya se cobraron $${pagado.toFixed(2)}. Cancela menos productos; si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.`,
          'ORDER_VOID_BELOW_PAID',
          { paidAmount: pagado.toFixed(2), newTotal: totalNuevo.toFixed(2) },
        )
      }
      const newRemainingBalance = Math.max(0, newTotal - pagado.toNumber())

      // 🔴 Codex r5: anular TODO cierra también las reducciones de impuesto que le queden (las de cuenta, y las del motor de antes
      // de D16). Si no, quitar después ese descuento devolvía su `taxReduction` a una cuenta CANCELADA en impuesto 0 y P12 lo
      // cobraba ($1.60 sobre una cuenta sin artículos): la cabecera es la base menos lo que restaron sus filas, y aquí las dos
      // son 0.
      if (isVoidingAllItems) await tx.orderDiscount.updateMany({ where: { orderId, taxReduction: { not: 0 } }, data: { taxReduction: 0 } })

      const updatedOrder = await tx.order
        .update({
          // 🔴 CAS: sólo se escribe si NADIE movió la orden desde que esta función la leyó. Sin la
          // versión aquí, dos escrituras concurrentes sobre la misma mesa se pisaban en silencio.
          where: { id: orderId, version: order.version },
          data: {
            subtotal: newSubtotal,
            discountAmount: nuevoDescuento,
            serviceChargeAmount: newServiceChargeAmount,
            total: newTotal,
            remainingBalance: newRemainingBalance,
            // ⭐ If voiding all items, auto-close order (Toast/Square pattern)
            // Sin tocar `paymentStatus`: la relectura bajo el candado ya garantizó que no hay dinero (ni PAID ni PARTIAL).
            // Escribirlo a ciegas pisaba un PAID que había aterrizado sin subir la versión.
            // 🔴 P12 (Codex r3 V5): anular TODO deja la orden en CERO COBRABLE también en el impuesto. Con P12 el saldo suma el
            // IVA que va aparte, y el dinero ya capturado que llegue después REABRE la cancelada (Tarea 6a: el cobro lee
            // `status` para rechazar o reabrir): un `taxAmount` superviviente volvía a presentar $16 por cobrar — el mismo
            // antecedente que el cargo por servicio de arriba.
            ...(isVoidingAllItems && { status: 'CANCELLED', taxAmount: 0 }),
            version: {
              increment: 1,
            },
          },
          include: {
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    price: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            },
            payments: {
              include: {
                allocations: true,
              },
            },
            table: {
              select: {
                id: true,
                number: true,
                isTabSlot: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
            servedBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        })
        .catch(conflictoSiLaMovieron)
      // La bitácora de la anulación y la LÁPIDA de sus llaves caen o persisten JUNTO con ella («Anular producto», Codex r1 #1 y
      // #10). Fuera de la transacción, un fallo dejaba el producto fuera sin rastro; y sin `externalIds`, una ronda reenviada (se
      // perdió su respuesta) lo volvía a crear: `addItemsToOrder` deduplica por la llave del renglón, que ya no existe.
      await tx.orderAction.create({
        data: {
          orderId,
          actionType: 'VOID',
          performedById: autor,
          reason: input.reason,
          metadata: {
            itemIds: input.itemIds,
            externalIds: itemsToVoid.map(item => item.externalId).filter((llave): llave is string => !!llave),
            voidAmount,
            itemCount: itemsToVoid.length,
            itemNames: itemsToVoid.map(item => item.productName || item.product?.name || ''),
            sentToKitchen: itemsToVoid.some(item => item.sentToKitchenAt !== null),
            voidedAllItems: isVoidingAllItems, // ⭐ Track if order was auto-closed
          },
        },
      })
      // Y la bitácora del dueño (lo que lee el DASHBOARD), también adentro (Codex r2 #7): sin anulación sin su `ITEM_VOIDED`.
      await writeLegacyActivityAuditTx(tx, {
        staffId: autor ?? null,
        venueId,
        action: 'ITEM_VOIDED',
        entity: 'Order',
        entityId: orderId,
        data: {
          itemIds: input.itemIds,
          amount: Number(voidAmount),
          reason: input.reason ?? undefined,
          ...(recorte.retiradas.length > 0 ? { descuentosRetirados: recorte.retiradas } : {}),
          ...vendedorSiNoEsLaSesion({ staffId: input.staffId, performedBy: input.actorId }),
        } as Prisma.InputJsonValue,
      })
      return { updatedOrder, isVoidingAllItems, voidAmount, itemsToVoid, newTotal, recorte, valesSoltados }
    },
    { etiqueta: 'voidItems', timeout: 15_000, maxWait: 5_000 },
  )
  // D2: los vales que anular todo dejó libres, firmados por quien está autenticado (después del commit, Codex r3 #1).
  if (valesSoltados) {
    const { auditarValesSoltados } = await import('../mobile/areaTicketV7.mobile.service')
    auditarValesSoltados({ venueId, orderId, staffId: input.actorId ?? null, soltados: valesSoltados })
  }

  // ⭐ If voided all items, remove customer linkages (pay-later orders)
  // No point keeping "cuenta por cobrar" for $0.00 order with 0 items (Toast/Square pattern)
  if (isVoidingAllItems) {
    const deletedCustomers = await prisma.orderCustomer.deleteMany({
      where: { orderId, order: { venueId } },
    })

    if (deletedCustomers.count > 0) {
      logger.info(`  👥 Removed ${deletedCustomers.count} customer linkage(s) from voided order`)
    }
  }

  // La `OrderAction` y el `ITEM_VOIDED` de la bitácora del dueño se escriben DENTRO de la transacción, arriba.

  logger.info(`✅ [ORDER SERVICE] Voided ${itemsToVoid.length} items | voided amount: $${voidAmount} | new total: $${newTotal}`)

  // Emit Socket.IO event
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      actionType: 'VOID',
      voidedItemIds: input.itemIds,
      voidAmount,
      subtotal: Number(updatedOrder.subtotal),
      total: Number(updatedOrder.total),
      version: updatedOrder.version,
      // ⭐ If voided all items, notify clients that order was auto-closed
      ...(isVoidingAllItems && {
        voidedAllItems: true,
        status: updatedOrder.status, // CANCELLED
        paymentStatus: updatedOrder.paymentStatus, // PENDING
      }),
    })
  }

  // Anular TODOS los renglones cierra la orden como CANCELLED: los referidos
  // PENDING atados a ella se anulan y se revierte cualquier premio (defensa en
  // profundidad). Nunca lanza.
  if (isVoidingAllItems) {
    const { onOrderCancelled } = await import('@/services/referrals/referralRefund.service')
    await onOrderCancelled({ orderId, venueId })
  }

  const voidTableName = etiquetaDeCuenta(updatedOrder)

  return {
    ...flattenOrderModifiers(updatedOrder),
    tableName: voidTableName,
  }
}

interface ApplyDiscountInput {
  type: 'PERCENTAGE' | 'FIXED_AMOUNT'
  value: number // Percentage (0-100) or fixed amount
  reason?: string // Optional for promotional discounts
  staffId: string // Vendedor elegido en la terminal (del cuerpo)
  /** Server-owned (hz:f34960c5:D5): el `userId` de la sesión. Es el autor; sin él, como antes, el `staffId` del cuerpo. */
  performedBy?: string
  itemIds?: string[] // Optional: apply to specific items (null = order-level)
  expectedVersion: number // Optimistic locking
  /** Server-owned (hz:e0b12f00:D1): quien llama tiene `orders:comp` (o lo autorizó el PIN de un gerente). */
  puedeRegalar?: boolean
}

/**
 * Apply discount to order or specific items
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param input Discount details
 * @returns Updated order with discount applied
 */
export async function applyDiscount(
  venueId: string,
  orderId: string,
  input: ApplyDiscountInput,
): Promise<Order & { tableName: string | null }> {
  logger.info(`💰 [ORDER SERVICE] Applying ${input.type} discount to order ${orderId} | value: ${input.value}`)
  // D5: la fila lleva la membresía de la sesión (antes no guardaba autor). Sin sesión, como antes: sin autor.
  const membresiaDeLaSesion = input.performedBy ? ((await membresiaDeQuienLlama(venueId, input.performedBy)) ?? null) : undefined

  const { updatedOrder, discountAmount, newTotal } = await prisma.$transaction(
    async tx => {
      // hz:e313e873:D1: esta operación compara la versión y la sube ella misma; el disparador de la cuenta no la toca aquí.
      await declararVersionPropia(tx, orderId)
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      const enLinea = await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
      // Fetch order with version check
      const order = await tx.order.findUnique({
        where: { id: orderId, venueId },
        include: {
          items: true,
        },
      })

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
      // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
      rechazarSiEsImportada(order)
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'descuentos')

      // Optimistic concurrency check
      if (order.version !== input.expectedVersion) {
        logger.warn(`⚠️ [ORDER SERVICE] Version mismatch! Expected: ${input.expectedVersion}, Got: ${order.version}`)
        throw new BadRequestError(
          `Order was modified by another request. Please refresh and try again. (Expected version: ${input.expectedVersion}, Current: ${order.version})`,
        )
      }

      // Validate order is not paid
      if (order.paymentStatus === 'PAID') {
        throw new BadRequestError('Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.')
      }
      await rechazarSiTieneAbonoEnTx(tx, order.venueId, order) // D1
      await rechazarSiHayCobroEnLaTerminal(tx, { venueId, orderId }) // D1 · Codex r3 #3

      // Validate staff exists
      const staff = await tx.staff.findUnique({
        where: { id: input.staffId },
      })

      if (!staff) {
        throw new NotFoundError('Staff member not found')
      }

      // Validate discount value
      if (input.type === 'PERCENTAGE') {
        if (input.value < 0 || input.value > 100) {
          throw new BadRequestError('Percentage discount must be between 0 and 100')
        }
      } else {
        if (input.value < 0) {
          throw new BadRequestError('Fixed discount amount cannot be negative')
        }
      }

      // Calculate discount amount
      let discountAmount: number

      // hz:433063d4:D18: con paquete en la cuenta, la base de un descuento de cuenta es lo que no es paquete (`null` sin paquete).
      const sinPaquete = order.items.some(esRenglonDePaquete) ? await baseSinPaqueteDeLaCuentaEnTx(tx, orderId) : null

      if (input.itemIds && input.itemIds.length > 0) {
        // Item-level discount
        const itemsToDiscount = order.items.filter(item => input.itemIds!.includes(item.id))
        if (itemsToDiscount.length === 0) {
          throw new BadRequestError('No items found to apply discount')
        }
        if (itemsToDiscount.some(esRenglonDePaquete)) throw errorDePaquete('PACK_LINE_LOCKED')

        const itemsSubtotal = itemsToDiscount.reduce((sum, item) => sum + Number(item.total), 0)

        if (input.type === 'PERCENTAGE') {
          // D2 (12-nov): centavos enteros, mitad hacia arriba, como la TPV (en pesos flotantes 10 % de $21.35 daba $2.13).
          discountAmount = porcentajeEnCentavos(aCentavos(itemsSubtotal), input.value) / 100
        } else {
          discountAmount = Math.min(input.value, itemsSubtotal) // Can't discount more than item total
        }
      } else {
        // Order-level discount
        const orderSubtotal = sinPaquete === null ? Number(order.subtotal) : sinPaquete / 100

        if (input.type === 'PERCENTAGE') {
          discountAmount = porcentajeEnCentavos(aCentavos(orderSubtotal), input.value) / 100 // D2: ídem
        } else {
          discountAmount = Math.min(input.value, orderSubtotal) // Can't discount more than order total
        }
      }

      // Round to 2 decimal places
      discountAmount = Math.round(discountAmount * 100) / 100

      // 🔴 MONEY: sólo se puede descontar lo que TODAVÍA no está descontado.
      //
      // Los topes de arriba miran el subtotal COMPLETO, y eso no basta cuando la
      // cuenta YA traía descuento: los mismos pesos se regalan dos veces. Un
      // descuento fijo de $253 sobre una cuenta de $253 que ya tenía 10% ($25.30)
      // dejaba el acumulado en $278.30 —más que la mercancía— y el total en −$25.30.
      // Reproducido en vivo el 2026-08-09: es el mismo mecanismo que rompió la mesa
      // M13, sólo que por la vía del descuento manual en vez de la cortesía.
      //
      // `discount.tpv.service.ts` y `discountEngine.service.ts` ya recortaban contra
      // este "disponible" (su `remainingDiscountable`); este camino era el único que
      // faltaba. El `Math.max` del total es cinturón-y-tirantes: con el recorte ya
      // no puede dar negativo.
      const remainingDiscountable = libreSinPaquete(Math.max(0, Number(order.subtotal) - Number(order.discountAmount)), sinPaquete)
      discountAmount = Math.min(discountAmount, remainingDiscountable)
      // hz:e0b12f00:D1 (founder, 6-nov): dejar en $0 lo que queda de los productos es una cortesía. Con este importe, en centavos;
      // aquí dos de 50 % sí pueden agotar la cuenta (cada % es sobre el subtotal: Codex r1, «bases»).
      const regala = remainingDiscountable > 0 && Math.round(discountAmount * 100) >= Math.round(remainingDiscountable * 100)
      // hz:a5bfc2b4:D1: y una cortesía se frena si el pedido trae algo del paquete.
      if (regala && enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      if (regala && !input.puedeRegalar) throw new RegaloSinPermisoError()

      logger.info(`  💰 Calculated discount: $${discountAmount} (disponible: $${remainingDiscountable})`)

      // P2 (founder, 1-oct): este descuento sólo vivía en la cabecera y el siguiente recálculo con filas lo borraba. Ahora es
      // su fila, con el importe CONGELADO (`appliedToItemIds`), igual que «Cobrar»: hoy no se re-deriva y así sigue.
      // Quién lo aplicó: la sesión (D5), en la fila con su membresía y en `OrderAction`/`ActivityLog` con su Staff.
      // Sólo si descuenta algo Y la cuenta tiene renglones: sin destinos, la fila quedaría como % de cuenta y un recálculo la re-derivaría (ruling R-6;
      // Codex r1: subtotal $100 sin renglones, 10 % = $10, al agregar $50 ⇒ $5). Sin renglones vive sólo en la cabecera, como
      // hoy; si después llega otra fila, `conservarDescuentoHistorico` la congela.
      // B2b (Codex r4 R4-2): lo que la sincronización devuelva a `Order.taxAmount` en ESTA transacción entra al total de abajo.
      let impuestoDevuelto = new Prisma.Decimal(0)
      // Update order: add to existing discount
      let newDiscountAmount = Number(order.discountAmount) + discountAmount
      if (discountAmount > 0 && order.items.length > 0) {
        await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
        const conArticulos = !!input.itemIds && input.itemIds.length > 0
        // hz:433063d4:D18: el de cuenta no apunta al renglón del paquete (el reparto ya no le da lugar).
        const elegidos = conArticulos
          ? order.items.filter(item => input.itemIds!.includes(item.id))
          : order.items.filter(item => !esRenglonDePaquete(item))
        await tx.orderDiscount.create({
          data: {
            orderId,
            type: input.type,
            // hz:a029cb6b:D28: el nombre sale en el ticket del cliente; lo que escribió el personal va en su columna, para el reporte.
            name: 'Descuento',
            reason: input.reason || null,
            value: input.value,
            amount: discountAmount,
            taxReduction: 0,
            isManual: true,
            appliedById: membresiaDeLaSesion,
            appliedToItemIds: elegidos.map(item => item.id),
            reparto: comoJson(
              conArticulos
                ? nuevoRepartoDirigido(discountAmount, Object.fromEntries(elegidos.map(item => [item.id, Number(item.total)])), {
                    espejo: false,
                  })
                : nuevoRepartoDeCuenta({ conPromociones: true, base: elegidos.map(item => item.id) }),
            ),
          },
        })
        const filas = await filasDeLaOrden(tx, orderId)
        const separada =
          filas.some(f => f.aplicacionId) ||
          (await tx.orderServiceCharge.findFirst({ where: { orderId, aplicacionId: { not: null } }, select: { id: true } }))
        // Re-repartir otra fila que participa en D16 mueve el impuesto en esta misma transacción.
        if (separada) {
          // T-S (hz:cf2c4372:D4): en una cuenta separada cada parte vale según lo que hoy le queda a su producto, así que los importes y la
          // cabecera salen de la regla única, como en `compItems` y `voidItems`. Una sin separar sigue como siempre.
          const renglones = await renglonesParaReparto(tx, orderId)
          const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
          impuestoDevuelto = (await sincronizarRepartos(tx, orderId, { renglones, filas, montosRederivados })).impuestoDevuelto
          newDiscountAmount = descuento
        } else {
          impuestoDevuelto = (await sincronizarRepartos(tx, orderId, { filas })).impuestoDevuelto
        }
      }

      const currentPaidAmount = Number(order.paidAmount || 0)
      let newTotal = 0

      // El recálculo del cargo y el `order.update` que lo consume van en la MISMA transacción:
      // fuera de ella, un fallo entre las dos escrituras deja la fila con el importe nuevo y la
      // orden con el total viejo — un estado a medias en el dinero.
      // 🔴 MONEY: el descuento baja la base, así que un cargo por servicio PORCENTUAL baja con
      // ella (auditoría 2026-09-03). El snapshot `order.serviceChargeAmount` está congelado:
      // usarlo dejaba el total alto y el cliente pagaba de más ($95 donde correspondían $92).
      const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(order.subtotal, newDiscountAmount))

      // 🔴 MONEY: misma regla compartida que la cortesía de arriba y que los caminos de descuento
      // del dashboard. La resta escrita a mano se dejaba fuera el cargo por servicio y la propina.
      // P12: el IVA aparte entra aquí y en el cobro, con la misma regla — con el impuesto que la sincronización de arriba
      // movió en esta transacción (Codex r4 R4-2: la v4 guardaba el total con el de antes, $105.20 contra $106 reconstruidos).
      newTotal = computeStoredOrderTotal({
        subtotal: order.subtotal,
        discountAmount: newDiscountAmount,
        contratoDePrecio: order.contratoDePrecio,
        taxAmount: new Prisma.Decimal(order.taxAmount ?? 0).plus(impuestoDevuelto),
        status: order.status,
        serviceChargeAmount: newServiceChargeAmount,
        tipAmount: order.tipAmount,
      }).toNumber()
      const newRemainingBalance = Math.max(0, newTotal - currentPaidAmount)

      const updatedOrder = await tx.order
        .update({
          // 🔴 CAS: sólo se escribe si NADIE movió la orden desde que esta función la leyó. Sin la
          // versión aquí, dos escrituras concurrentes sobre la misma mesa se pisaban en silencio.
          where: { id: orderId, version: order.version },
          data: {
            discountAmount: newDiscountAmount,
            // 🔴 Sin persistir el snapshot el arreglo sería COSMÉTICO: `computeOrderBalance`
            // —lo que de verdad se cobra— lee `Order.serviceChargeAmount`, no las filas.
            serviceChargeAmount: newServiceChargeAmount,
            total: newTotal,
            remainingBalance: newRemainingBalance,
            version: {
              increment: 1,
            },
          },
          include: {
            items: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    price: true,
                  },
                },
                modifiers: {
                  include: {
                    modifier: true,
                  },
                },
              },
            },
            payments: {
              include: {
                allocations: true,
              },
            },
            table: {
              select: {
                id: true,
                number: true,
                isTabSlot: true,
              },
            },
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
            servedBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        })
        .catch(conflictoSiLaMovieron)
      return { updatedOrder, discountAmount, newTotal }
    },
    { timeout: 15_000, maxWait: 5_000 },
  )

  // Create audit trail
  await prisma.orderAction.create({
    data: {
      orderId,
      actionType: 'DISCOUNT',
      performedById: input.performedBy ?? input.staffId,
      reason: input.reason || 'Discount applied',
      metadata: {
        discountType: input.type,
        discountValue: input.value,
        discountAmount,
        itemIds: input.itemIds || [],
        itemLevel: !!input.itemIds,
      },
    },
  })
  void logAction({
    staffId: input.performedBy ?? input.staffId ?? null,
    venueId,
    action: 'DISCOUNT_APPLIED',
    entity: 'Order',
    entityId: orderId,
    data: { amount: Number(discountAmount), reason: input.reason ?? undefined, ...vendedorSiNoEsLaSesion(input) },
  })

  logger.info(`✅ [ORDER SERVICE] Applied discount | amount: $${discountAmount} | new total: $${newTotal}`)

  // Emit Socket.IO event
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      tableId: updatedOrder.tableId,
      actionType: 'DISCOUNT',
      discountAmount,
      total: Number(updatedOrder.total),
      version: updatedOrder.version,
    })
  }

  const discountTableName = etiquetaDeCuenta(updatedOrder)

  return {
    ...flattenOrderModifiers(updatedOrder),
    tableName: discountTableName,
  }
}

// ============================================================================
// Order-Customer Relationship Functions (Multi-Customer Support)
// ============================================================================

/**
 * Get all customers associated with an order
 */
export async function getOrderCustomers(venueId: string, orderId: string) {
  logger.info(`👥 [ORDER SERVICE] Getting customers for order ${orderId}`)

  // Verify order exists and belongs to venue
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: { id: true },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  const orderCustomers = await prisma.orderCustomer.findMany({
    where: { orderId },
    include: {
      customer: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          loyaltyPoints: true,
          totalVisits: true,
          totalSpent: true,
          customerGroupId: true,
          customerGroup: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
          tags: true,
        },
      },
    },
    orderBy: { addedAt: 'asc' },
  })

  logger.info(`✅ [ORDER SERVICE] Found ${orderCustomers.length} customers for order ${orderId}`)

  return orderCustomers
}

/**
 * 🔴 MEDIO-1 (full-testing, 15-oct-2026; decisión «A» del founder): ligar un cliente a una venta YA cobrada le da su sello y sus
 * puntos SÓLO si quien liga tiene `payments:create` en el negocio — el mismo permiso que el «Agregar cliente» del POS
 * (`POST /mobile/venues/:venueId/payments/:paymentId/customer`). Estas rutas de la TPV sólo exigen `orders:update`, que también
 * tiene un KITCHEN. El controller lo resuelve con el resolvedor EFECTIVO (`tienePermisoEnVenue`) y lo pasa aquí.
 * Por defecto `false`: un llamador que no lo dice falla CERRADO.
 *
 * 🔴 F1 (ronda 1 post-QA, P1 de Codex): «ya cobrada» incluye la venta cuya lealtad sigue PENDIENTE (el cobro no la cerró, o
 * falló y el reconciliador la reintenta). Sin el permiso, la liga a una venta cobrada entra como ACOMPAÑANTE (no primaria):
 * la lealtad del cobro en curso y la del reconciliador sólo acreditan al primario, y una venta sin primario cuenta como «sin
 * cliente» (`awardLoyaltyForPaidOrder`), así que el resultado es el de la venta sin esa liga. La decisión se toma con el
 * estado leído bajo el candado de la venta (`bloquearVentaParaLiga`: la fila en `FOR NO KEY UPDATE`, que serializa contra el
 * `FOR UPDATE` del cobro y no bloquea las revisiones de llaves foráneas). La liga sigue visible (`data`). Una re-liga del
 * mismo cliente por alguien CON permiso lo promueve a primario y pasa por el sello tardío.
 */
export interface OpcionesDeLigaTpv {
  otorgarLealtad?: boolean
  customerAttribution?: CustomerAttributionActor
}

/**
 * 🔴 F1 / R3-2: PRIMERA sentencia de la transacción de la liga — el candado de la venta (`bloquearVentaParaLiga`: la fila en
 * `SELECT … FOR NO KEY UPDATE`). Serializa contra el `FOR UPDATE` del cobro (`lockExistingOrderForPayment`) y entre ligas, y no
 * bloquea el `FOR KEY SHARE` de las revisiones de llaves foráneas (las métricas del cobro). Con el aislamiento de siempre (no
 * Serializable, D10), si un cobro u otra liga escribió la venta mientras esperábamos, cada sentencia de después ya lee lo que
 * ellos dejaron. Después, el estado VIGENTE (F1, segunda ola: también en cada reintento).
 */
async function leerVentaBajoCandado(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
): Promise<{ paymentStatus: PaymentStatus | null; cobrada: boolean }> {
  // R3-2: `FOR NO KEY UPDATE` (ver `bloquearVentaParaLiga`): serializa contra el cobro sin interbloquearse con sus métricas.
  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }, 'ATRIBUCION'))) throw new NotFoundError('Order not found')
  // «Ya cobrada» para la decisión A: la regla compartida (pagada —también con su lealtad pendiente— o reembolsada; R11-2: o con
  // cobros capturados que ya la cubren aunque su estado se haya atrasado).
  const vigente = await ventaYaCobradaBajoCandado(tx, { venueId, orderId })
  return { paymentStatus: (vigente?.paymentStatus as PaymentStatus | null | undefined) ?? null, cobrada: vigente?.cobrada ?? false }
}

/**
 * La liga de UN cliente dentro de la transacción de la TPV, con el candado de la venta ya tomado (`leerVentaBajoCandado`).
 * Devuelve si ESTA llamada creó o promovió la liga (`ligaNueva`) y si el cliente quedó primario.
 *   · Cliente sin liga: primario si la venta no tiene primario y (está abierta o quien liga puede otorgar lealtad); si no,
 *     acompañante (F1).
 *   · Cliente YA ligado (F3, ronda 1): éxito idempotente; si la venta no tiene primario y (está abierta o quien liga puede
 *     otorgar), se PROMUEVE — condicional (`isPrimary: false`), así sólo una llamada simultánea cuenta como la que promovió.
 * Si queda primario de una venta PAGADA y quien liga puede otorgar, reabre la lealtad durable como ÚLTIMA escritura (marca).
 */
async function ligarClienteBajoCandado(
  tx: Prisma.TransactionClient,
  venta: { paymentStatus: PaymentStatus | null; cobrada: boolean },
  args: {
    venueId: string
    orderId: string
    customerId: string
    staffId: string | null
    otorgarLealtad: boolean
    customerAttribution?: CustomerAttributionActor
  },
  reabrirLealtad: ReabrirLealtad,
): Promise<{ ligaNueva: boolean; esPrimario: boolean; customerId: string }> {
  const { venueId, orderId, otorgarLealtad } = args
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  // hz:95925cb6:D13 (dirección 1; Codex r5 #2): la ficha que quedó, leída bajo el candado de la venta que tomó quien llama. Si una
  // junta termina mientras tanto, la base guarda la liga en la que quedó y abajo se toma el id que guardó. La liga, la atribución y
  // la lealtad de después deciden con ella.
  const leida = await tx.customer.findFirst({ where: { id: args.customerId, venueId }, select: { juntadaConId: true } })
  let customerId = leida?.juntadaConId ?? args.customerId
  const puedeSerPrimario = !venta.cobrada || otorgarLealtad
  const existente = await tx.orderCustomer.findUnique({ where: { orderId_customerId: { orderId, customerId } } })
  const primario = await tx.orderCustomer.findFirst({ where: { orderId, isPrimary: true }, select: { id: true, customerId: true } })
  // Los acompañantes no cambian la atribución: el candado nuevo protege crear/promover al beneficiario.
  if (venta.cobrada && !primario && puedeSerPrimario) {
    await assertCustomerAttributionUnderLock(tx, { venueId, orderId, customerId, actor: args.customerAttribution })
  }

  let ligaNueva = false
  let esPrimario: boolean
  if (!existente) {
    esPrimario = !primario && puedeSerPrimario
    const creada = await tx.orderCustomer.create({ data: { orderId, customerId, isPrimary: esPrimario } })
    customerId = creada?.customerId ?? customerId
    ligaNueva = true
  } else if (!existente.isPrimary && !primario && puedeSerPrimario) {
    const promovida = await tx.orderCustomer.updateMany({ where: { id: existente.id, isPrimary: false }, data: { isPrimary: true } })
    ligaNueva = promovida.count === 1
    esPrimario = true
  } else {
    esPrimario = existente.isPrimary
  }
  // Cambió de quién es la venta sin escribirla: que un cobro que la esperaba se entere. Ligar otra vez a la misma no la marca.
  if (ligaNueva) await marcarLaCuenta(tx, { venueId, orderId })

  // 🔴 Auditoría A #1: misma transacción que la liga, y ÚLTIMA escritura (deja la MARCA de fila que detiene a un cierre «sin
  // cliente» que espere el candado). Sólo el primario, sólo sobre una venta YA pagada (F1: una cuenta abierta no tiene nada
  // que reabrir) y sólo si quien liga puede otorgar (MEDIO-1: reabierta, el reconciliador le daría el sello de todas formas).
  if (esPrimario && venta.paymentStatus === PaymentStatus.PAID && otorgarLealtad) {
    await reabrirLealtad(tx, { venueId, orderId, customerId, staffId: args.staffId })
  }
  return { ligaNueva, esPrimario, customerId }
}

/** `reabrirLealtadSiAplica`; se importa ANTES de abrir la transacción (para no cargar módulos dentro de ella) y se pasa. */
type ReabrirLealtad = (
  tx: Prisma.TransactionClient,
  a: { venueId: string; orderId: string; customerId: string; staffId: string | null },
) => Promise<boolean>

/**
 * Sello TARDÍO desde la TPV (spec 2026-10-14 §3.1): si la venta ya está pagada, ligar aquí sella igual que en el POS. Sobre una
 * cuenta abierta (lo normal en la TPV) devuelve null y la lealtad corre al cobrar. Nunca rompe la liga: ya quedó.
 * `ligaNueva` = ¿ESTA llamada creó o promovió la liga? Decide la auditoría (ver `awardLoyaltyForLateCustomer`).
 */
async function selloTardioTrasLigar(
  venueId: string,
  orderId: string,
  customerId: string,
  staffId: string | null | undefined,
  liga: { ligaNueva: boolean; cobrada: boolean },
): Promise<SaleStampOutcome | null> {
  try {
    const { awardLoyaltyForLateCustomer } = await import('../shared/loyaltyOnLateCustomer')
    // R3-1: con lo que esta llamada SABE de la venta (leído bajo el candado): si la lectura del helper truena, audita igual.
    return await awardLoyaltyForLateCustomer({
      venueId,
      orderId,
      customerId,
      staffId: staffId ?? null,
      ligaNueva: liga.ligaNueva,
      ventaCobrada: liga.cobrada,
    })
  } catch (error) {
    logger.error('[ORDER SERVICE] Sello tardío falló (la liga ya quedó)', {
      orderId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Después del commit de la liga: con permiso, el sello tardío (nunca lanza; null = no pintar nada). Sin permiso, nada de
 * lealtad — y si ESTA llamada creó la liga a una venta cobrada, su fila de auditoría con `lealtad: 'SIN_PERMISO'` (F2).
 */
async function lealtadTrasLigar(
  args: { venueId: string; orderId: string; orderNumber: string; customerId: string; staffId?: string | null; otorgarLealtad: boolean },
  liga: { ligaNueva: boolean; cobrada: boolean },
): Promise<SaleStampOutcome | null> {
  if (args.otorgarLealtad) return selloTardioTrasLigar(args.venueId, args.orderId, args.customerId, args.staffId, liga)
  if (liga.ligaNueva && liga.cobrada) {
    try {
      const { auditarLigaSinPermisoDeCobro } = await import('../shared/loyaltyOnLateCustomer')
      // R3-1: con el número de la venta que ya se leyó: si la relectura de la auditoría truena, la fila sale igual.
      await auditarLigaSinPermisoDeCobro({
        venueId: args.venueId,
        orderId: args.orderId,
        customerId: args.customerId,
        staffId: args.staffId ?? null,
        orderNumber: args.orderNumber,
      })
    } catch (error) {
      logger.error('[ORDER SERVICE] Auditoría de la liga sin permiso falló (la liga ya quedó)', {
        orderId: args.orderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return null
}

/**
 * Add a customer to an order (multi-customer support)
 * First customer added becomes primary (receives loyalty points)
 *
 * `staffId` = quien LIGA (authContext.userId del controller): actor del sello tardío y de la bitácora. Devuelve la lista de
 * siempre (`orderCustomers`) y `loyalty` (`SaleStampOutcome | null`): el controller lo manda HERMANO de `data`.
 * `opciones.otorgarLealtad`: ver `OpcionesDeLigaTpv` (MEDIO-1 + F1); sin `true`, `loyalty` es null y la venta cobrada no gana
 * beneficiario. El MISMO cliente ya ligado es éxito idempotente (F3, ronda 1; antes: 400 «Customer already added»).
 */
export async function addCustomerToOrder(
  venueId: string,
  orderId: string,
  customerId: string,
  staffId?: string | null,
  opciones: OpcionesDeLigaTpv = {},
): Promise<{ orderCustomers: Awaited<ReturnType<typeof getOrderCustomers>>; loyalty: SaleStampOutcome | null }> {
  logger.info(`👤 [ORDER SERVICE] Adding customer ${customerId} to order ${orderId}`)
  const otorgarLealtad = opciones.otorgarLealtad === true || opciones.customerAttribution?.canAssignHistorical === true

  // Verify order exists and belongs to venue
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: { id: true, orderNumber: true },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  // Verify customer exists and belongs to venue
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, venueId: true, firstName: true, lastName: true },
  })

  if (!customer || customer.venueId !== venueId) {
    throw new NotFoundError('Customer not found')
  }

  // Import dinámico, como en `attachCustomerToOrder` (móvil): ANTES de abrir la transacción, para no cargar módulos dentro de ella.
  const { reabrirLealtadSiAplica } = await import('../shared/loyaltyOnLateCustomer')

  // 🔒 El candado de la venta; el índice parcial del primario es la defensa de fondo. Reintentos con backoff ante lo que
  // clasifica `motivoDeReintentoDeLiga`: serialización (P2034, P2010/40001), interbloqueo (40P01) y P2002 (choque de únicos): el
  // reintento relee todo bajo el candado.
  const MAX_RETRIES = 5
  let liga: { ligaNueva: boolean; esPrimario: boolean; cobrada: boolean; customerId: string } | undefined

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      liga = await prisma.$transaction(
        async tx => {
          const venta = await leerVentaBajoCandado(tx, venueId, orderId)
          const r = await ligarClienteBajoCandado(
            tx,
            venta,
            { venueId, orderId, customerId, staffId: staffId ?? null, otorgarLealtad, customerAttribution: opciones.customerAttribution },
            reabrirLealtadSiAplica,
          )
          return { ...r, cobrada: venta.cobrada }
        },
        // El presupuesto de toda transacción que toma el candado de la venta (`ORDER_LOCK_WAIT_BUDGET`, T8-R2), con el aislamiento
        // de siempre, como la liga del POS: el candado ya pone en fila a las ligas. En Serializable, la que esperaba el candado
        // perdía (40001) cada vez que otra cambiaba la venta, y con 6 ligas a la vez agotaba sus 5 intentos (D10, 27-oct-2026).
        ORDER_LOCK_WAIT_BUDGET,
      )

      logger.info(
        `✅ [ORDER SERVICE] Added customer ${customer.firstName || 'N/A'} ${customer.lastName || ''} to order ${order.orderNumber} | isPrimary=${liga.esPrimario} | nueva=${liga.ligaNueva}`,
      )
      break
    } catch (error: any) {
      // 🔴 BAJO-3 + M1 (ronda 1): CUALQUIER choque de único ⇒ se relee la liga y se reintenta la transacción entera bajo el
      // candado: si otra llamada ya ligó a este cliente, el reintento lo trata como re-liga (éxito, sin duplicar); si fue el
      // primario de OTRO cliente a la vez, el reintento lo liga como acompañante (el rescate de siempre).
      // La serialización llega como P2034 en una consulta de modelo y como P2010/40001 en el `SELECT … FOR NO KEY UPDATE` crudo
      // del candado (Prisma no lo traduce): las dos, y un interbloqueo (40P01), se reintentan igual (`motivoDeReintentoDeLiga`).
      const motivo = motivoDeReintentoDeLiga(error)
      if (!motivo) throw error
      const yaLigado = motivo === 'UNICO' ? await clienteYaLigadoALaVenta(orderId, customerId) : undefined
      logger.warn(
        `⚠️ [ORDER SERVICE] ${etiquetaDeReintento(motivo)} linking customer ${customerId}${motivo === 'UNICO' ? ` | yaLigado=${yaLigado}` : ''} | retrying (attempt ${attempt}/${MAX_RETRIES})`,
      )
      if (attempt < MAX_RETRIES) {
        // Exponential backoff: 50ms, 100ms, 200ms, 400ms, 800ms
        await new Promise(resolve => setTimeout(resolve, 50 * Math.pow(2, attempt - 1)))
        continue
      }
      throw new BadRequestError('Conflicto de concurrencia persistente, por favor intente de nuevo')
    }
  }

  const loyalty = await lealtadTrasLigar(
    { venueId, orderId, orderNumber: order.orderNumber, customerId: liga!.customerId, staffId, otorgarLealtad },
    liga!,
  )
  return { orderCustomers: await getOrderCustomers(venueId, orderId), loyalty }
}

/**
 * Remove a customer from an order
 * If removing primary customer, the next oldest customer becomes primary
 *
 * 🔴 Ronda 2 post-QA de sellos tardíos (decisión «A», cierra el riesgo 1 de la ronda 1): en una venta YA cobrada (pagada o
 * reembolsada; con la lealtad pendiente o ya procesada) la promoción del siguiente SÓLO ocurre si quien quita tiene
 * `payments:create` (`opciones.otorgarLealtad`, resuelto por el controller con el resolvedor efectivo; por defecto `false`:
 * falla cerrado). Sin él no se promueve a nadie: los demás quedan acompañantes y, para la lealtad, la venta queda «sin
 * cliente» (las ligas sin primario no cuentan; ver `awardLoyaltyForPaidOrder`). Si no, COCINA quitaba al primario de una venta
 * pagada con la lealtad pendiente y volvía beneficiario a su acompañante. Una cuenta abierta promueve como siempre. Todo bajo
 * el candado canónico de la venta (el del cobro): un cobro o el reconciliador no se cuelan entre la lectura y la decisión.
 */
export async function removeCustomerFromOrder(venueId: string, orderId: string, customerId: string, opciones: OpcionesDeLigaTpv = {}) {
  logger.info(`🗑️ [ORDER SERVICE] Removing customer ${customerId} from order ${orderId}`)
  const puedePromoverEnVentaCobrada = opciones.otorgarLealtad === true

  // Verify order exists and belongs to venue
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: { id: true, orderNumber: true },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  await prisma.$transaction(
    async tx => {
      // 🔴 PRIMERA sentencia: el candado de la venta, y el estado vigente bajo él (igual que la liga).
      const venta = await leerVentaBajoCandado(tx, venueId, orderId)

      // Find the association to remove
      const association = await tx.orderCustomer.findUnique({
        where: { orderId_customerId: { orderId, customerId } },
      })

      if (!association) {
        throw new NotFoundError('Customer not associated with this order')
      }

      if (venta.cobrada && association.isPrimary) {
        await assertCustomerAttributionUnderLock(tx, { venueId, orderId, customerId: null, actor: opciones.customerAttribution })
      }

      // Remove the association
      await tx.orderCustomer.delete({
        where: { orderId_customerId: { orderId, customerId } },
      })
      await marcarLaCuenta(tx, { venueId, orderId })

      // If removed customer was primary, promote the next oldest customer — en una venta cobrada, sólo con permiso.
      if (association.isPrimary) {
        if (venta.cobrada && !puedePromoverEnVentaCobrada) {
          logger.info(`🔒 [ORDER SERVICE] Paid order ${orderId}: primary removed without payments:create, nobody promoted`)
          return
        }
        const nextCustomer = await tx.orderCustomer.findFirst({
          where: { orderId },
          orderBy: { addedAt: 'asc' },
        })

        if (nextCustomer) {
          await tx.orderCustomer.update({
            where: { id: nextCustomer.id },
            data: { isPrimary: true },
          })
          logger.info(`👑 [ORDER SERVICE] Promoted customer ${nextCustomer.customerId} to primary for order ${orderId}`)
        }
      }
    },
    // El presupuesto de toda transacción que toma el candado de la venta (`ORDER_LOCK_WAIT_BUDGET`, T8-R2).
    { timeout: 15_000, maxWait: 5_000 },
  )

  logger.info(`✅ [ORDER SERVICE] Removed customer from order ${order.orderNumber}`)

  // Return updated list of order customers
  return getOrderCustomers(venueId, orderId)
}

/**
 * Create a new customer and immediately add them to an order
 * Allows creating customer with minimal info (firstName OR phone OR email)
 *
 * `staffId` = quien LIGA (authContext.userId del controller). Devuelve la lista de siempre y `loyalty` del cliente NUEVO.
 * `opciones.otorgarLealtad`: ver `OpcionesDeLigaTpv` (MEDIO-1); sin `true`, `loyalty` es null y la lealtad no se toca.
 */
export async function createAndAddCustomerToOrder(
  venueId: string,
  orderId: string,
  customerData: { firstName?: string; phone?: string; email?: string },
  staffId?: string | null,
  opciones: OpcionesDeLigaTpv = {},
): Promise<{ orderCustomers: Awaited<ReturnType<typeof getOrderCustomers>>; loyalty: SaleStampOutcome | null }> {
  logger.info(`🆕 [ORDER SERVICE] Creating customer and adding to order ${orderId}`)
  const otorgarLealtad = opciones.otorgarLealtad === true || opciones.customerAttribution?.canAssignHistorical === true

  // Normalize email to lowercase for consistent lookups
  const normalizedEmail = customerData.email?.toLowerCase()

  // Verify order exists and belongs to venue
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: { id: true, orderNumber: true },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  // Check for duplicate email/phone in venue (if provided)
  if (normalizedEmail) {
    const existingByEmail = await prisma.customer.findUnique({
      where: { venueId_email: { venueId, email: normalizedEmail } },
    })
    if (existingByEmail) {
      throw new BadRequestError('Ya existe un cliente con ese email en esta sucursal')
    }
  }

  if (customerData.phone) {
    // hz:575c6f3a:D2: también el mismo número escrito de otra forma («+52 55…», con espacios), como el alta del panel.
    const existingByPhone =
      (await prisma.customer.findUnique({
        where: { venueId_phone: { venueId, phone: customerData.phone } },
      })) ?? (await findCustomerIdByPhone(prisma, venueId, customerData.phone))
    if (existingByPhone) {
      throw new BadRequestError('Ya existe un cliente con ese teléfono en esta sucursal')
    }
  }

  // Import dinámico, como en `addCustomerToOrder`: ANTES de abrir la transacción.
  const { reabrirLealtadSiAplica } = await import('../shared/loyaltyOnLateCustomer')

  // 🔒 El candado de la venta (igual que `addCustomerToOrder`); el índice parcial del primario es la defensa de
  // fondo. Reintentos con backoff ante lo que clasifica `motivoDeReintentoDeLiga` (serialización P2034 o P2010/40001,
  // interbloqueo 40P01, choque de únicos que no sea el correo/teléfono duplicado).
  const MAX_RETRIES = 5
  // El id del cliente creado por el intento que hizo commit (un intento que se reintenta revierte el suyo y el siguiente crea
  // otro; sólo el último cuenta).
  let nuevoClienteId: string | undefined
  let cobrada = false

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      // R65 b: el cliente creado y si la venta estaba cobrada salen en el RETORNO del intento que hizo commit.
      const creado = await withDeadlockRetry(
        async tx => {
          // 🔴 F1: el candado de la venta PRIMERO, y el estado vigente bajo él.
          const venta = await leerVentaBajoCandado(tx, venueId, orderId)

          // Create the customer
          const newCustomer = await tx.customer.create({
            data: {
              venueId,
              firstName: customerData.firstName || null,
              phone: customerData.phone || null,
              email: normalizedEmail || null,
              firstVisitAt: new Date(),
            },
          })

          // La liga, con la MISMA regla que `addCustomerToOrder`: primario sólo si no hay primario y (cuenta abierta o con
          // permiso); a una venta cobrada sin permiso, acompañante (F1). Reapertura como ÚLTIMA escritura si aplica.
          const liga = await ligarClienteBajoCandado(
            tx,
            venta,
            {
              venueId,
              orderId,
              customerId: newCustomer.id,
              staffId: staffId ?? null,
              otorgarLealtad,
              customerAttribution: opciones.customerAttribution,
            },
            reabrirLealtadSiAplica,
          )

          logger.info(
            `✅ [ORDER SERVICE] Created customer ${newCustomer.id} and added to order ${order.orderNumber} | isPrimary=${liga.esPrimario}`,
          )
          return { nuevoClienteId: newCustomer.id, cobrada: venta.cobrada }
        },
        // El presupuesto de toda transacción que toma el candado de la venta (`ORDER_LOCK_WAIT_BUDGET`, T8-R2), con el aislamiento
        // de siempre, como la liga del POS: el candado ya pone en fila a las ligas. En Serializable, la que esperaba el candado
        // perdía (40001) cada vez que otra cambiaba la venta, y con 6 ligas a la vez agotaba sus 5 intentos (D10, 27-oct-2026).
        { etiqueta: 'createAndAddCustomerToOrder', ...ORDER_LOCK_WAIT_BUDGET },
      )
      nuevoClienteId = creado.nuevoClienteId
      cobrada = creado.cobrada
      // Success - exit the retry loop
      break
    } catch (error: any) {
      // Correo o teléfono duplicados (otra alta ganó la carrera): su 400 específico, sin reintentar.
      if (esChoqueDeUnico(error)) {
        if (error.meta?.target?.includes('email')) {
          throw new BadRequestError('Ya existe un cliente con ese email en esta sucursal')
        }
        if (error.meta?.target?.includes('phone')) {
          throw new BadRequestError('Ya existe un cliente con ese teléfono en esta sucursal')
        }
      }
      // 🔴 R3-3 (ronda 3; Important N1): el MISMO reintento que `addCustomerToOrder`. El candado crudo deja la serialización como
      // P2010/40001 y el interbloqueo como 40P01 —antes: 500—; y cualquier otro choque de único (el primario de otro a la vez) se
      // reintenta bajo el candado: el reintento lo liga como acompañante. Cada intento crea su cliente en su propia transacción.
      const motivo = motivoDeReintentoDeLiga(error)
      if (!motivo) throw error
      logger.warn(
        `⚠️ [ORDER SERVICE] ${etiquetaDeReintento(motivo)} in createAndAddCustomerToOrder | retrying (attempt ${attempt}/${MAX_RETRIES})`,
      )
      if (attempt < MAX_RETRIES) {
        // Exponential backoff: 50ms, 100ms, 200ms, 400ms, 800ms
        await new Promise(resolve => setTimeout(resolve, 50 * Math.pow(2, attempt - 1)))
        continue // Retry
      }
      throw new BadRequestError('Conflicto de concurrencia persistente, por favor intente de nuevo')
    }
  }

  // 🎁 Después del commit: con permiso, el sello tardío del cliente NUEVO; sin permiso, su auditoría si la venta estaba cobrada.
  // El cliente es nuevo: la liga siempre la creó ESTA llamada.
  const loyalty: SaleStampOutcome | null = nuevoClienteId
    ? await lealtadTrasLigar(
        { venueId, orderId, orderNumber: order.orderNumber, customerId: nuevoClienteId, staffId, otorgarLealtad },
        { ligaNueva: true, cobrada },
      )
    : null
  return { orderCustomers: await getOrderCustomers(venueId, orderId), loyalty }
}

// ==========================================
// SERIALIZED INVENTORY - Mixed Cart Support
// For items with unique barcodes (SIMs, jewelry, electronics)
// ==========================================

interface AddSerializedItemInput {
  serialNumber: string
  categoryId?: string // Required if item not registered
  price: number // Cashier-entered price (SerializedItem has no price field)
  notes?: string | null
}

/**
 * Add a serialized item to an existing order (mixed cart support).
 * Handles both registered and unregistered items.
 *
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param input Serialized item details
 * @param expectedVersion Expected order version for optimistic locking
 * @param staffId Staff ID performing the action
 */
export async function addSerializedItemToOrder(
  venueId: string,
  orderId: string,
  input: AddSerializedItemInput,
  expectedVersion: number,
  staffId: string,
): Promise<Order & { tableName: string | null }> {
  logger.info(`📦 [ORDER SERVICE] Adding serialized item ${input.serialNumber} to order ${orderId}`)

  // Verify module is enabled for this venue
  const isEnabled = await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY)
  if (!isEnabled) {
    throw new BadRequestError('Módulo de inventario serializado no habilitado')
  }

  // Scan to check item status
  const scanResult = await serializedInventoryService.scan(venueId, input.serialNumber)

  if (scanResult.status === 'already_sold') {
    throw new BadRequestError(`Producto ${input.serialNumber} ya fue vendido`)
  }

  if (scanResult.status === 'module_disabled') {
    throw new BadRequestError('Módulo de inventario serializado no habilitado')
  }

  const result = await prisma.$transaction(
    async tx => {
      // Registration (venueId) and org-level SOLD (sellingVenueId) take a Venue FK lock.
      // Take its compatible shared lock first, matching deleteVenue's Venue -> Order order.
      const venues = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Venue" WHERE id = ${venueId} FOR KEY SHARE
      `
      if (!venues.length) throw new NotFoundError('Order not found')
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      // Get the order with optimistic locking check
      const order = await tx.order.findUnique({
        where: { id: orderId, venueId },
        select: {
          id: true,
          orderNumber: true,
          version: true,
          subtotal: true,
          total: true,
          discountAmount: true,
          paymentStatus: true,
          // P12: el IVA que va aparte entra al total con la regla compartida.
          status: true,
          contratoDePrecio: true,
          taxAmount: true,
        },
      })

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // Tarjetas de regalo (R11): una cuenta de tarjetas no admite mercancía, tampoco serializada.
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'productos serializados')

      if (order.version !== expectedVersion) {
        throw new ConflictError('Order was modified by another user. Please refresh and try again.')
      }

      if (order.paymentStatus === 'PAID') {
        throw new BadRequestError('Cannot add items to a paid order')
      }

      let serializedItemWithCategory: Awaited<ReturnType<typeof serializedInventoryService.getItemBySerialNumber>>

      if (scanResult.found && scanResult.item) {
        // The scan is only a preflight: reread membership and status after acquiring Order.
        const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
        serializedItemWithCategory = await tx.serializedItem.findFirst({
          where: {
            id: scanResult.item.id,
            OR: [{ venueId }, ...(venue ? [{ venueId: null, organizationId: venue.organizationId }] : [])],
          },
          include: { category: true },
        })
        if (!serializedItemWithCategory) throw new NotFoundError('Serialized item not found')
        if (serializedItemWithCategory.status === 'SOLD') throw new BadRequestError(`Producto ${input.serialNumber} ya fue vendido`)
        if (serializedItemWithCategory.status === 'DAMAGED') throw articuloDanado(serializedItemWithCategory.serialNumber)
      } else {
        // Item doesn't exist - register it
        if (!input.categoryId) {
          throw new BadRequestError('categoryId is required for unregistered items')
        }

        serializedItemWithCategory = await serializedInventoryService.register(
          {
            venueId,
            categoryId: input.categoryId,
            serialNumber: input.serialNumber,
            createdBy: staffId,
          },
          tx,
        )
      }

      // Build OrderItem data with proper snapshot fields
      const orderItemData = serializedInventoryService.buildOrderItemData(serializedItemWithCategory!, input.price)

      // Create OrderItem
      const orderItem = await tx.orderItem.create({
        data: {
          orderId,
          ...orderItemData, // Includes: productName, productSku, unitPrice, quantity, total, taxAmount, productId
          notes: input.notes,
        },
      })

      // Mark serialized item as sold (must use tx to reference the OrderItem created in this transaction)
      // Plan §1.5 — pass staffId so the custody precheck runs (OFF/WARN/ENFORCE per org).
      await serializedInventoryService.markAsSold(venueId, input.serialNumber, orderItem.id, tx, {
        staffId,
        fichaId: serializedItemWithCategory!.id,
      })

      // Calculate new totals
      const newSubtotal = Number(order.subtotal) + input.price
      // P12: más el IVA que va aparte (su omisión de cargos y propina es de hoy: residual R7).
      const newTotal =
        newSubtotal -
        Number(order.discountAmount) +
        impuestoQueSeCobraAparte({ contratoDePrecio: order.contratoDePrecio, taxAmount: order.taxAmount, status: order.status }).toNumber()

      // Update order totals and increment version
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal: newSubtotal,
          total: newTotal,
          remainingBalance: newTotal,
          version: { increment: 1 },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, name: true, price: true } },
              modifiers: { include: { modifier: true } },
            },
          },
          payments: { include: { allocations: true } },
          table: { select: { id: true, number: true, isTabSlot: true } },
          createdBy: { select: { id: true, firstName: true, lastName: true } },
          servedBy: { select: { id: true, firstName: true, lastName: true } },
        },
      })

      return updatedOrder
    },
    { timeout: 15_000, maxWait: 5_000 },
  )

  logger.info(`✅ [ORDER SERVICE] Added serialized item ${input.serialNumber} to order ${result.orderNumber}. New total: $${result.total}`)

  // Emit Socket.IO event for real-time updates
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId: result.id,
      orderNumber: result.orderNumber,
      tableId: result.tableId,
      subtotal: Number(result.subtotal),
      total: Number(result.total),
      version: result.version,
    })
  }

  const tableName = etiquetaDeCuenta(result)
  return { ...flattenOrderModifiers(result), tableName }
}

interface SellSerializedItemInput {
  serialNumber: string
  categoryId?: string // Required if item not registered
  price: number // Cashier-entered price
  paymentMethodId?: string // Optional: if paying immediately
  notes?: string | null
  terminalId?: string | null // Terminal that created this order (for sales attribution)
  isPortabilidad?: boolean // Portabilidad sale (number porting) — stored as order tag
}

/**
 * Quick sell a single serialized item (creates new order + item in one shot).
 * For fast checkout of serialized items without an existing order.
 *
 * @param venueId Venue ID
 * @param input Serialized item and payment details
 * @param staffId Staff ID performing the sale
 */
export async function sellSerializedItem(
  venueId: string,
  input: SellSerializedItemInput,
  staffId: string,
  // Gancho opcional (venta del celular): corre en la MISMA transacción tras crear la orden; si lanza, todo se revierte.
  opciones?: { enLaTransaccion?: (tx: Prisma.TransactionClient, order: { id: string }) => Promise<void> },
): Promise<Order & { tableName: string | null }> {
  logger.info(`💵 [ORDER SERVICE] Quick sell serialized item ${input.serialNumber}`)
  await assertVenueSalesEnabled(venueId)

  // Verify module is enabled for this venue
  const isEnabled = await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY)
  if (!isEnabled) {
    throw new BadRequestError('Módulo de inventario serializado no habilitado')
  }

  // Scan to check item status
  const scanResult = await serializedInventoryService.scan(venueId, input.serialNumber)

  if (scanResult.status === 'already_sold') {
    throw new BadRequestError(`Producto ${input.serialNumber} ya fue vendido`)
  }

  if (scanResult.status === 'module_disabled') {
    throw new BadRequestError('Módulo de inventario serializado no habilitado')
  }

  // Generate order number
  const orderCount = await prisma.order.count({ where: { venueId } })
  const orderNumber = `SN${String(orderCount + 1).padStart(5, '0')}`

  // Use transaction for atomicity
  const result = await prisma.$transaction(async tx => {
    let serializedItemWithCategory: Awaited<ReturnType<typeof serializedInventoryService.getItemBySerialNumber>>

    if (scanResult.found && scanResult.item) {
      serializedItemWithCategory = scanResult.item
    } else {
      if (!input.categoryId) {
        throw new BadRequestError('categoryId is required for unregistered items')
      }

      // ENFORCE: prohibido vender SIMs no registradas on-the-fly. Deben pasar por
      // alta → aprobación → custodia (spec §3.3). Solo aplica a la rama de venta
      // de items NO registrados; los items ya registrados siguen vendiéndose normal.
      const sellVenue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { organizationId: true },
      })
      if (sellVenue?.organizationId && (await simRegistrationService.isApprovalModeEnabled(sellVenue.organizationId))) {
        throw new ValidationError('Esta SIM no está dada de alta. Debe aprobarse antes de venderse.')
      }

      serializedItemWithCategory = await serializedInventoryService.register(
        {
          venueId,
          categoryId: input.categoryId,
          serialNumber: input.serialNumber,
          createdBy: staffId,
        },
        tx,
      )
    }

    // Build OrderItem data with proper snapshot fields
    const orderItemData = serializedInventoryService.buildOrderItemData(serializedItemWithCategory!, input.price)

    // Build tags from sale context
    const tags: string[] = []
    if (input.isPortabilidad) tags.push('portabilidad')

    // 🔴 Venta de mostrador: la orden nace en el turno de caja abierto AHORA
    // (`../shared/turnoDeCaja.ts`), con el MISMO cliente de la transacción — pasar `prisma`
    // aquí se saldría de ella. Opcional: sin turno abierto la venta ocurre igual.
    const currentShift = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))

    // Create order (PENDING until payment)
    const order = await tx.order.create({
      data: {
        venueId,
        shiftId: currentShift?.id ?? null,
        orderNumber,
        status: 'PENDING', // Will be COMPLETED when payment succeeds
        paymentStatus: 'PENDING',
        subtotal: input.price,
        taxAmount: 0, // No tax by default for serialized items
        contratoDePrecio: 'IVA_INCLUIDO',
        total: input.price,
        remainingBalance: input.price,
        createdById: staffId,
        servedById: staffId,
        type: 'DINE_IN', // Default, could be parameterized
        // ⭐ Terminal that created this order (for sales attribution by device)
        terminalId: input.terminalId || null,
        // Tags for flexible categorization (e.g., portabilidad)
        tags,
        items: {
          create: {
            ...orderItemData, // Includes: productName, productSku, unitPrice, quantity, total, taxAmount, productId
            notes: input.notes,
          },
        },
      },
      include: {
        items: true,
      },
    })

    if (opciones?.enLaTransaccion) await opciones.enLaTransaccion(tx, { id: order.id })

    // ⚠️ DO NOT mark as SOLD here - only mark as SOLD when payment completes
    // Item will be marked as SOLD in processPayment() when payment succeeds
    // This prevents marking items as sold when payment is cancelled/fails

    // Fetch full order with all includes
    const fullOrder = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: {
        items: {
          include: {
            product: { select: { id: true, name: true, price: true } },
            modifiers: { include: { modifier: true } },
          },
        },
        payments: { include: { allocations: true } },
        table: { select: { id: true, number: true, isTabSlot: true } },
        createdBy: { select: { id: true, firstName: true, lastName: true } },
        servedBy: { select: { id: true, firstName: true, lastName: true } },
      },
    })

    return fullOrder
  })

  logger.info(`✅ [ORDER SERVICE] Created order ${orderNumber} for serialized item ${input.serialNumber}. Total: $${input.price}`)

  // Emit Socket.IO event
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: result.id,
      orderNumber: result.orderNumber,
      subtotal: Number(result.subtotal),
      total: Number(result.total),
      version: result.version,
    })
  }

  const tableName = etiquetaDeCuenta(result)
  return { ...flattenOrderModifiers(result), tableName }
}
