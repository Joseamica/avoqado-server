import prisma from '../../../utils/prismaClient'
import { withDeadlockRetry } from '../../../utils/serializableRetry'
import logger from '../../../config/logger'
import {
  DeliveryChannelLink,
  DeliveryProvider,
  Order,
  OrderAcceptanceMode,
  OrderStatus,
  OrderType,
  OriginSystem,
  PaymentFundsFlow,
  PaymentMethod,
  PaymentSource,
  PaymentStatus,
  Prisma,
  SplitType,
  TransactionStatus,
} from '@prisma/client'
import { socketManager } from '../../../communication/sockets/managers/socketManager'
import { SocketEventType } from '../../../communication/sockets/types'
import { dispatchOrderStatus } from './statusDispatcher.service'
import { applySalePosting, createSalePostingInTx } from '../../inventory/inventoryPosting.service'
import { alQuedarPagadaEnTx } from '../../creditPacks/entregaDelFolio'
import { NormalizedDeliveryOrder } from './types'
import { assertDeliveryMoneyInvariants } from './money'
import { computeTenderCommission } from '../../dashboard/tenderType.dashboard.service'
import { ensureDeliveryTenderType } from './deliveryTenderProvisioning.service'
import { toKdsModifierLabels } from '../../mobile/kds.mobile.service'
import { cocinaEnPantalla, estacionDePantallaParaReparto } from '../../kds/kitchenDisplayStations'
import { withDeliveryOrderLock } from './deliveryOrderLock'
import { lockExistingOrderForPayment } from '../../shared/paymentShiftClaim'
import { marcarRetirosEnComandas } from './lineRemoval.service'
import {
  assertLegacyCatalogGovernanceForVenue,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../../master-catalog/catalogGovernance.service'

const PLACEHOLDER_CATEGORY_SLUG = 'delivery-desconocido'

const D = (v: string) => new Prisma.Decimal(v)

/**
 * Texto de contacto listo para el KDS: cocina no abre el detalle de la orden, así que
 * necesita ver a quién es el pedido de un vistazo. Sin PIN (Rappi/DiDi, o Uber si algún
 * día deja de mandarlo) es sólo el número — nunca se inventa un PIN vacío.
 */
export function contactoParaComanda(phone?: string | null, pin?: string | null): string | null {
  if (!phone) return null
  return pin ? `${phone} · PIN ${pin}` : phone
}

/**
 * Slug determinístico para el sku placeholder de un item sin externalId: lowercase,
 * no-alfanumérico → '-', recortado a 40 chars. Determinístico (nunca `Date.now()`) para que
 * el MISMO item sin externalId en pedidos distintos reutilice el mismo producto placeholder
 * (`findUnique` por venueId_sku lo encuentra) en vez de crear uno nuevo cada vez.
 */
function toPlaceholderSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (cleaned || 'item').slice(0, 40)
}

/**
 * Resuelve el Product.id de Avoqado para un item de delivery por su sku (= Product.sku,
 * externalId del canal o el fallback determinístico si el canal no mandó externalId — ver
 * toPlaceholderSlug). Si el sku no existe en el catálogo (menú desincronizado con el canal),
 * crea un producto placeholder inactivo bajo la categoría `delivery-desconocido`
 * (find-or-create) para no bloquear la ingesta — el staff lo re-mapea después desde el
 * dashboard.
 */
async function resolveProductId(
  tx: Prisma.TransactionClient,
  venueId: string,
  sku: string,
  name: string,
  unitPrice: string,
  /** `{PROVIDER}:{id del item en el catálogo del proveedor}` — la vía preferente. */
  externalIdProveedor?: string | null,
): Promise<string> {
  // 🔴 PRIMERO por el id del proveedor. Es lo que Avoqado escribió al publicar el menú, así
  // que identifica el producto aunque el comercio le cambie el SKU o el nombre después.
  // Buscar sólo por SKU (como hacía antes) creaba un producto placeholder NUEVO en cada
  // pedido de un producto que sí existía en el catálogo.
  if (externalIdProveedor) {
    const porExternalId = await tx.product.findFirst({ where: { venueId, externalId: externalIdProveedor } })
    if (porExternalId) return porExternalId.id
  }

  const existing = await tx.product.findUnique({ where: { venueId_sku: { venueId, sku } } })
  if (existing) return existing.id

  logger.warn(`[🛵 DeliveryIngest] PLU/sku desconocido '${sku}' en venue ${venueId} — creando placeholder`)
  await assertLegacyCatalogGovernanceForVenue(tx, {
    venueId,
    operation: 'CREATE',
    willBeVendable: false,
    actor: { type: 'SERVICE', servicePrincipalId: 'DELIVERY_INGESTION' },
  })
  // WHY: A concurrent ingestion may have created the same deterministic SKU
  // while this transaction waited for the Venue fence; reuse it without a
  // duplicate CREATE audit or a P2002 that would roll back the Order.
  const createdWhileWaiting = await tx.product.findUnique({ where: { venueId_sku: { venueId, sku } } })
  if (createdWhileWaiting) return createdWhileWaiting.id

  let category = await tx.menuCategory.findUnique({ where: { venueId_slug: { venueId, slug: PLACEHOLDER_CATEGORY_SLUG } } })
  if (!category) {
    category = await tx.menuCategory.create({
      data: { venueId, name: 'Delivery (sin mapear)', slug: PLACEHOLDER_CATEGORY_SLUG, active: false },
    })
  }

  const created = await tx.product.create({
    data: {
      venueId,
      createdById: null,
      sku,
      name,
      price: D(unitPrice),
      categoryId: category.id,
      active: false,
    },
  })
  await writeLegacyServiceProductCreationAuditForVenue(tx, {
    venueId,
    productId: created.id,
    actor: { type: 'SERVICE', servicePrincipalId: 'DELIVERY_INGESTION' },
  })
  return created.id
}

/** Rappi 2b: el renglón del envío del negocio. Un solo producto «Envío» por venue, reutilizado. */
const NOMBRE_RENGLON_ENVIO = 'Envío'
const SKU_RENGLON_ENVIO = 'delivery-envio'
/**
 * La identidad del producto «Envío» es ESTA marca, nunca el SKU (Codex código r1 #7): un producto del negocio que ya se llame
 * `delivery-envio` (y lleve existencias) no se toma ni se toca.
 */
const ID_PROPIO_ENVIO = 'AVOQADO:ENVIO_DE_REPARTO'
/**
 * Clave SAT 90101800 «Servicios de comida para llevar y a domicilio» y unidad E48 «Unidad de servicio», la misma que el concepto
 * «Cargos del pedido a domicilio» de Uber (cfdi.service). Antes era 78102203, que en el catálogo del SAT es envío de correo
 * (hz:a0119304:D1); la migración 20261217180000 corrige los productos «Envío» ya creados.
 */
const SAT_ENVIO = { satProductKey: '90101800', satUnitKey: 'E48' }
/** La de antes: 78102203 «Servicios de envío, recogida o entrega de correo». */
const SAT_ENVIO_VIEJA = '78102203'

/**
 * hz:9509ef76:D1 (Codex r1 #1): los canales cuyos cargos del comercio (bolsa, envío propio, pedido pequeño) están documentados como
 * ingreso del negocio. Sólo ellos llenan `deliveryFeeAmount`, que la factura timbra como «Cargos del pedido a domicilio». Deliverect
 * suma `serviceCharge + deliveryCost` sin confirmar que se los liquide al comercio (su traductor dice «REVALIDAR EN STAGING»): con 0
 * su factura sigue detenida por no cuadrar, como antes, en vez de facturar un envío que pudo quedarse la plataforma. Rappi manda 0.
 */
const CARGOS_QUE_FACTURA_EL_NEGOCIO: ReadonlySet<DeliveryProvider> = new Set<DeliveryProvider>([DeliveryProvider.UBER_EATS])

/**
 * El producto «Envío» del venue: se busca por su marca propia; si no existe se crea inactivo, SIN inventario y con la clave SAT de
 * servicio de envío, con el mismo gobierno de catálogo que un placeholder. Su SKU es `delivery-envio` o, si ése ya es de otro
 * producto, uno libre derivado.
 */
async function resolverProductoDeEnvio(tx: Prisma.TransactionClient, venueId: string, precio: string): Promise<string> {
  const buscar = () =>
    tx.product.findFirst({
      where: { venueId, externalId: ID_PROPIO_ENVIO },
      select: { id: true, satProductKey: true, productGroupId: true },
    })
  // Nace sin inventario (`trackInventory: false`); si el dueño lo activa a mano después, es decisión suya.
  const existente = await buscar()
  if (existente) {
    await corregirClaveDeCorreo(tx, venueId, existente)
    return existente.id
  }
  await assertLegacyCatalogGovernanceForVenue(tx, {
    venueId,
    operation: 'CREATE',
    willBeVendable: false,
    actor: { type: 'SERVICE', servicePrincipalId: 'DELIVERY_INGESTION' },
  })
  const creadoMientras = await buscar() // otra ingesta lo creó mientras se esperaba la cerca del venue
  if (creadoMientras) return creadoMientras.id

  let category = await tx.menuCategory.findUnique({ where: { venueId_slug: { venueId, slug: PLACEHOLDER_CATEGORY_SLUG } } })
  if (!category) {
    category = await tx.menuCategory.create({
      data: { venueId, name: 'Delivery (sin mapear)', slug: PLACEHOLDER_CATEGORY_SLUG, active: false },
    })
  }
  const skuOcupado = async (sku: string) => (await tx.product.count({ where: { venueId, sku } })) > 0
  let sku = SKU_RENGLON_ENVIO
  for (let n = 2; await skuOcupado(sku); n++) sku = `${SKU_RENGLON_ENVIO}-${n}`

  const created = await tx.product.create({
    data: {
      venueId,
      createdById: null,
      sku,
      externalId: ID_PROPIO_ENVIO,
      name: NOMBRE_RENGLON_ENVIO,
      price: D(precio),
      categoryId: category.id,
      active: false,
      trackInventory: false,
      ...SAT_ENVIO,
    },
  })
  await writeLegacyServiceProductCreationAuditForVenue(tx, {
    venueId,
    productId: created.id,
    actor: { type: 'SERVICE', servicePrincipalId: 'DELIVERY_INGESTION' },
  })
  return created.id
}

/**
 * hz:a0119304:D1 (Codex r1 #2): un «Envío» con la clave de correo de antes pasa a la buena al volver a usarse. Cubre el que el
 * SERVIDOR anterior creó mientras se publicaba éste (después de la migración 20261217180000). Si el dueño lo metió en una familia, la
 * clave es de la familia (el disparador de variantes no deja cambiarla aquí) y se respeta; si lo ligó al catálogo maestro, la clave la
 * publica el catálogo y tampoco se toca. Igual que en la migración.
 */
async function corregirClaveDeCorreo(
  tx: Prisma.TransactionClient,
  venueId: string,
  envio: { id: string; satProductKey: string | null; productGroupId: string | null },
): Promise<void> {
  if (envio.satProductKey !== SAT_ENVIO_VIEJA || envio.productGroupId) return
  // Condicionada a lo que se leyó (Codex r2): si otra ingesta ya lo corrigió o el dueño lo agrupó en medio, no escribe ni registra.
  const { count } = await tx.product.updateMany({
    where: { id: envio.id, satProductKey: SAT_ENVIO_VIEJA, productGroupId: null, catalogVenueBindings: { none: {} } },
    data: { satProductKey: SAT_ENVIO.satProductKey },
  })
  if (count !== 1) return
  await tx.activityLog.create({
    data: {
      venueId,
      staffId: null,
      action: 'DELIVERY_SHIPPING_PRODUCT_SAT_KEY_FIXED',
      entity: 'Product',
      entityId: envio.id,
      data: { from: SAT_ENVIO_VIEJA, to: SAT_ENVIO.satProductKey },
    },
  })
}

/**
 * Convierte una NormalizedDeliveryOrder (contrato unificado, Tarea 2) en una Order real de
 * Avoqado con su Payment externo ya liquidado (Avoqado no procesó el dinero — fee 0
 * explícito) y emite el socket de tiempo real. Patrón calcado de processPosOrderEvent
 * (src/services/pos-sync/posSyncOrder.service.ts): upsert por venueId_externalId para
 * idempotencia, payments guardados detrás de un count===0, y el socket se emite DESPUÉS de
 * que la transacción confirma (su fallo nunca tumba la ingesta).
 */
export async function ingestDeliveryOrder(
  normalized: NormalizedDeliveryOrder,
  link: DeliveryChannelLink,
): Promise<{
  order: Order
  /** La orden NO existía antes de esta pasada. */
  created: boolean
  /** La comanda se creó EN ESTA pasada. */
  kitchenTicketCreated: boolean
  /** HAY comanda, la haya creado esta pasada o una anterior. Es lo que decide si un pedido
   *  con instrucciones especiales debe cancelarse: `created` respondía otra pregunta. */
  hayComanda: boolean
  /** La orden está CANCELLED: la trajo así el upsert, o la relectura bajo el candado de la orden la vio cancelada antes de
   *  crear la comanda. Una cancelada no lleva comanda; sin comanda y sin `cancelada`, la comanda se perdió. */
  cancelada: boolean
}> {
  // 🔴 Dinero primero: un pedido cuyo reparto no cuadra NUNCA debe tocar la base — se
  // verifica ANTES de resolver el venue o abrir la transacción. Compara también contra los
  // renglones (Hallazgo 2, auditoría externa 2026-08-20): saleAmount debe cuadrar con la suma
  // de los items, no sólo el split consigo mismo.
  assertDeliveryMoneyInvariants(normalized.payment, normalized.items)

  const venue = await prisma.venue.findUnique({ where: { id: link.venueId } })
  if (!venue) throw new Error(`Venue ${link.venueId} del channel link no existe`)

  const p = normalized.payment
  // Rappi 2b (F5): el envío del negocio es un RENGLÓN «Envío», no un cargo; la venta lo incluye.
  const envioComoRenglon = D(p.shippingAsLine ?? '0.00')
  const subtotal = D(p.saleAmount).plus(envioComoRenglon)
  const merchantFees = D(p.merchantFees)
  const tip = D(p.tipAmount)
  // Semántica canónica de la plataforma (decisión founder 2026-08-18, spec §6 "propina
  // dentro/fuera del total"): Order.total NUNCA incluye propina — Payment.tipAmount es la
  // verdad. Antes el total incluía la propina Y `Payment.tipAmount` la repetía: se contaba
  // dos veces. Ese defecto es la razón por la que Uber llegó a tener su propia ingesta.
  // El descuento (promociones del canal) se guarda APARTE y RESTA del total, como en
  // cualquier POS: `subtotal` es el bruto y `Order.discountAmount` deja ver cuánto costó la
  // promoción. Antes se ignoraba y la venta quedaba registrada al precio de lista, por
  // encima de lo que la plataforma iba a depositar.
  const descuento = D(p.discountAmount ?? '0.00')
  const total = subtotal.plus(merchantFees).minus(descuento)
  const pagadoExterno = D(p.externallyPaidSale).plus(D(p.externallyPaidTip))
  // F7: lo que el negocio cobra por cuenta de la plataforma también está «por cobrar» (sin eso la orden nacería PAID), pero no es
  // venta ni propina: vive en `thirdPartyCashDue` y entra al cajón como PAY_IN al cobrarlo.
  const tercerosPorCobrar = D(p.thirdPartyCashDue ?? '0.00')
  const porCobrar = D(p.cashDueSale).plus(D(p.cashDueTip)).plus(tercerosPorCobrar)
  const paymentStatus = porCobrar.isZero() ? PaymentStatus.PAID : pagadoExterno.isZero() ? PaymentStatus.PENDING : PaymentStatus.PARTIAL

  // 🔴 El folio del pedido se namespacea por proveedor. `Order.externalId` es único por
  // venue, y dos marketplaces pueden repetir número de pedido: sin el prefijo, el pedido
  // #1234 de Rappi pisaría al #1234 de Uber en el mismo negocio.
  const externalIdNamespaceado = `${link.provider}:${normalized.externalId}`

  // Fuera de la transacción a propósito: crea sus propias filas y es idempotente, así que
  // reintentarlo es inofensivo y no alarga el lock de la orden.
  const tender = await ensureDeliveryTenderType(venue.id, link.provider)

  // 🔴 Sin comisión configurada, los reportes de este negocio SOBREESTIMAN su ingreso: la
  // venta entra completa y lo que el marketplace se queda no aparece en ningún lado. No se
  // inventa un porcentaje —cada comercio negocia el suyo— pero tampoco se calla.
  if (tender.commissionPercent == null) {
    logger.warn('⚠️ [DeliveryIngest] el tipo de pago del canal NO tiene comisión configurada — los reportes sobreestiman el ingreso', {
      venueId: venue.id,
      provider: link.provider,
      tenderTypeId: tender.id,
      accion: 'configúrala en Ajustes → Formas de pago (el comercio negocia su % con el proveedor)',
    })
  }

  // 🔴 "¿Es nueva?" se resuelve DENTRO de la transacción, junto al upsert que la crea
  // (hallazgo de Codex). Preguntándolo antes, dos procesadores del mismo pedido leían los dos
  // "no existe", los dos creían haberla creado, y el perdedor chocaba contra los renglones
  // únicos — con el pedido ya aceptado en Uber. Dentro de la transacción la lectura y la
  // escritura son el mismo instante lógico.
  // (La concurrencia realista ya está acotada por dos lados: el ingreso del webhook descarta
  //  el duplicado con su índice único, y el job de reconciliación ya no se encima consigo
  //  mismo. Esto cierra el resto.)
  // Holder para que TS no estreche la asignación dentro del callback async.
  // Fuera de la transacción a propósito: la comanda se arma DESPUÉS y necesita los productos
  // que se resolvieron adentro, para poder rutear cada renglón a su estación.

  // R65 b: lo que el cuerpo deja para después del commit nace DENTRO de cada intento y sale en el retorno.
  const { order, nuevaState, postingState, renglonesCreados } = await withDeadlockRetry(
    async tx => {
      const nuevaState: { valor: boolean } = { valor: false }
      const postingState: { id: string | null } = { id: null }
      const renglonesCreados: Array<{ id: string | null; productId: string | null }> = []
      const order = await (async () => {
        const yaExistia = await tx.order.findUnique({
          where: { venueId_externalId: { venueId: venue.id, externalId: externalIdNamespaceado } },
          select: { id: true },
        })
        nuevaState.valor = !yaExistia
        // Nombre local para el resto de la transacción. El de afuera se declara al cerrarla.
        const esNueva = nuevaState.valor

        // 🔴 NO se estampa `shiftId`, y es DELIBERADO — no lo "arregles" copiando lo que hacen el
        // mostrador o la venta rápida. El pedido lo levanta el CLIENTE en la app del marketplace
        // (Uber/Rappi/DiDi) y esto corre en su webhook, sin cajero ni cajón de por medio; encima
        // `scheduledFor` permite pedidos programados para otro día. Meterlo en el turno abierto de
        // ese instante le cargaría a un cajero una venta que nunca tocó.
        const order = await tx.order.upsert({
          where: { venueId_externalId: { venueId: venue.id, externalId: externalIdNamespaceado } },
          update: {
            posRawData: normalized.raw as Prisma.InputJsonValue,
            syncedAt: new Date(),
            // Un reintento/actualización del mismo pedido puede traer contacto nuevo (Uber
            // reenvía el evento tras enmascarar el teléfono) — se refresca igual que el crudo.
            customerName: normalized.customer?.name ?? undefined,
            customerPhone: normalized.customer?.phone ?? undefined,
            customerPhonePin: normalized.customer?.phonePin ?? undefined,
            deliveryChannelLinkId: link.id,
          },
          create: {
            externalId: externalIdNamespaceado,
            customerName: normalized.customer?.name ?? undefined,
            customerPhone: normalized.customer?.phone ?? undefined,
            customerPhonePin: normalized.customer?.phonePin ?? undefined,
            deliveryChannelLinkId: link.id,
            orderNumber: normalized.displayId,
            source: normalized.source,
            originSystem: OriginSystem.DELIVERY_PLATFORM,
            type: OrderType.DELIVERY,
            scheduledFor: normalized.scheduledFor ?? null,
            // 🔴 CONFIRMED significa "ya le dijimos que sí al proveedor". En modo MANUAL NO se lo
            // dijimos —nadie lo ha aceptado todavía— y marcarlo confirmado era una mentira con
            // tres consecuencias: el POS no podía saber cuáles falta aceptar, el tablero decía
            // que todo iba bien mientras el reloj de 11.5 min corría, y `denyDeliveryOrder`
            // elegía CANCELAR en vez de RECHAZAR (protocolo equivocado y peor para el cliente,
            // que ya creía tener su pedido confirmado).
            status: link.orderAcceptanceMode === OrderAcceptanceMode.MANUAL ? OrderStatus.PENDING : OrderStatus.CONFIRMED,
            kitchenStatus: 'PENDING',
            paymentStatus,
            subtotal,
            // México: el IVA ya va incluido en el precio — el impuesto que reporta el
            // proveedor no es fuente fiscal (spec §5 de Uber, aplicado igual aquí).
            taxAmount: new Prisma.Decimal(0),
            contratoDePrecio: 'IVA_INCLUIDO',
            discountAmount: descuento,
            tipAmount: tip,
            // hz:9509ef76:D1: los cargos del comercio (bolsa, envío propio) del COBRO viven en su columna; la factura los lee de
            // aquí. Sólo de los canales donde son del negocio; la reingesta y el reprecio no la mueven.
            deliveryFeeAmount: CARGOS_QUE_FACTURA_EL_NEGOCIO.has(link.provider) ? merchantFees : new Prisma.Decimal(0),
            total,
            // Partial payment tracking: cuánto liquidó la plataforma vs. cuánto queda por
            // cobrar en persona (efectivo contra entrega).
            paidAmount: pagadoExterno,
            remainingBalance: porCobrar,
            // Rappi 2b: lo escribe SÓLO la ingesta (el upsert de una reingesta no lo toca). `cashTipDue` existe sólo en ese carril:
            // cada cobro reescribe `tipAmount` con lo cobrado y la propina por cobrar se perdería tras un abono chico.
            // Con tarifa de Rappi en $0 el carril sigue (Codex código r1 #2): la marca es que el normalizado TRAE el campo, no su importe.
            ...(p.thirdPartyCashDue != null ? { thirdPartyCashDue: tercerosPorCobrar, cashTipDue: D(p.cashDueTip) } : {}),
            posRawData: normalized.raw as Prisma.InputJsonValue,
            createdAt: normalized.placedAt,
            syncedAt: new Date(),
            venue: { connect: { id: venue.id } },
          },
        })

        // La lectura del proveedor dice "ya aceptado": es la evidencia que recupera un 2xx
        // perdido (AUTO que se cayó entre aceptar e ingerir). Nunca pisa una marca previa.
        if (normalized.providerAccepted && !order.providerAcceptedAt) {
          await tx.order.updateMany({
            where: { id: order.id, providerAcceptedAt: null },
            data: { providerAcceptedAt: normalized.providerAcceptedAt ?? new Date(), providerAcceptedEvidence: 'PROVIDER_STATE' },
          })
        }

        if (esNueva) {
          // Renglones recién creados: el vale de inventario se arma con ELLOS (ids
          // reales), no con los items normalizados del canal.
          const createdItems: unknown[] = []
          // Índice explícito (no forEach con await): distintos pedidos con payloads idénticos
          // reintentados producen el MISMO índice por línea → externalId sigue siendo idempotente.
          // Necesario porque un pedido puede repetir el mismo externalId en 2 líneas (p.ej.
          // "Taco" solo + "Taco" con extra queso) — usar solo `${externalId}-${item.externalId}`
          // chocaría con @@unique([orderId, externalId]) de OrderItem (P2002) y tumbaría la tx
          // completa, perdiendo el pedido pagado permanentemente (ver C1 en el review original).
          for (let idx = 0; idx < normalized.items.length; idx++) {
            const item = normalized.items[idx]
            // `externalData` es el SKU que Avoqado escribió al publicar el menú; el
            // `externalId` pertenece al catálogo del proveedor. Resolverlos al revés crea
            // placeholders para productos que sí existen (Rappi devuelve ambos campos).
            // Si el proveedor no devuelve nuestro SKU, el id externo sigue siendo el fallback
            // determinístico — nunca `Date.now()`, que generaría un producto por ocurrencia.
            const sku = item.externalData || item.externalId || `delivery-unknown-${toPlaceholderSlug(item.name)}`
            const productId = await resolveProductId(
              tx,
              venue.id,
              sku,
              item.name,
              item.unitPrice,
              item.externalId ? `${link.provider}:${item.externalId}` : null,
            )
            const createdItem = await tx.orderItem.create({
              data: {
                orderId: order.id,
                productId,
                productName: item.name,
                productSku: sku,
                quantity: item.quantity,
                unitPrice: D(item.unitPrice),
                // El mapper del proveedor ya entrega el total de línea (unitPrice×quantity +
                // modificadores) como string decimal — se usa TAL CUAL, sin recomputar aquí.
                total: D(item.total),
                taxAmount: new Prisma.Decimal(0),
                // 🔴 La instrucción del cliente ("Sin cebolla, por favor") — el mapper la extrae y
                // ANTES se perdía aquí: la comanda salía sin ella y la cocina preparaba el platillo
                // equivocado. Encontrado con un pedido REAL del sandbox (D8180, 27-ago); ningún
                // test lo vio porque todos verifican al mapper, y el mapper estaba bien.
                notes: item.notes ?? null,
                // Nace del canal de delivery, no del POS: los reportes por origen lo separan.
                originSystem: OriginSystem.DELIVERY_PLATFORM,
                externalId: `${externalIdNamespaceado}-${item.externalId || 'noplu'}-${idx}`,
                // KDS de Uber: id de LÍNEA del proveedor (cart_item_id) — distinto del
                // externalId de arriba, que es del sync del POS.
                externalLineId: item.lineId ?? null,
              },
            })
            createdItems.push(createdItem)
            renglonesCreados.push({ id: createdItem.id, productId: createdItem.productId })

            // Modifiers: filas OrderItemModifier reales (contrato unificado, igual que
            // — ya NO texto concatenado en notes (v1 legacy).
            // `modifier.price` ya viene multiplicado por la cantidad del padre (Tarea 2); sólo
            // falta la cantidad PROPIA del modifier para el monto total de esa línea.
            for (const m of item.modifiers ?? []) {
              await tx.orderItemModifier.create({
                data: { orderItemId: createdItem.id, modifierId: null, name: m.name, quantity: m.quantity, price: D(m.price) },
              })
            }
          }

          // Rappi 2b: el envío del negocio como renglón propio. Va DESPUÉS de los platillos y fuera de `createdItems`/
          // `renglonesCreados`: no descuenta inventario ni sale en la comanda, y su `externalId` (`…-envio`) no lo aparea por índice.
          if (envioComoRenglon.greaterThan(0)) {
            const envioProductId = await resolverProductoDeEnvio(tx, venue.id, envioComoRenglon.toFixed(2))
            await tx.orderItem.create({
              data: {
                orderId: order.id,
                productId: envioProductId,
                productName: NOMBRE_RENGLON_ENVIO,
                productSku: SKU_RENGLON_ENVIO,
                quantity: 1,
                unitPrice: envioComoRenglon,
                total: envioComoRenglon,
                taxAmount: new Prisma.Decimal(0),
                originSystem: OriginSystem.DELIVERY_PLATFORM,
                externalId: `${externalIdNamespaceado}-envio`,
              },
            })
          }

          // 🔴 El bug que este cambio mata: antes `Payment.amount` era `normalized.total`
          // (que YA incluía la propina) y `Payment.tipAmount` la volvía a sumar aparte. Ahora
          // el reparto es explícito: `amount` = la venta liquidada por la plataforma, SIN
          // propina; `tipAmount` = la propina liquidada, aparte. `netAmount` = las dos: Avoqado no
          // cobra fee sobre este dinero, y toda devolución resta venta + propina (hz:42319dbd:D1).
          if (pagadoExterno.greaterThan(0)) {
            const existingPayments = await tx.payment.count({ where: { orderId: order.id } })
            if (existingPayments === 0) {
              const payment = await tx.payment.create({
                data: {
                  amount: D(p.externallyPaidSale),
                  tipAmount: D(p.externallyPaidTip),
                  method: PaymentMethod.OTHER,
                  source: PaymentSource.DELIVERY_PLATFORM,
                  // 🔴 La plataforma liquida este dinero, NO Avoqado. `fundsFlow` es la ÚNICA
                  // autoridad de esa pregunta (`shared/tenderSemantics.ts`): sin él, este cobro
                  // se contaría como efectivo esperado en el cajón y el arqueo no cuadraría.
                  fundsFlow: PaymentFundsFlow.EXTERNAL_RECORDED,
                  // Tipo de pago del canal (auto-provisionado, idempotente): es el snapshot que
                  // `shared/tenderSemantics.ts` lee para responder "¿está en el cajón?" y
                  // "¿lo deposita Avoqado?". Sin él, el pago cae al fallback legacy.
                  tenderType: { connect: { id: tender.id } },
                  // 🔴 LA COMISIÓN DEL MARKETPLACE, congelada en el cobro igual que hace el TPV.
                  //
                  // Sin esto, los cortes, reportes y contabilidad del negocio mostraban la venta
                  // COMPLETA como ingreso: $100 de Uber se veían como $100 cuando Uber deposita
                  // ~$70. El dueño creía ganar 30% más de lo que gana, en cada pedido, para
                  // siempre — y lo descubría cuando el depósito no cuadraba con sus números.
                  //
                  // El porcentaje sale del tipo de pago del canal, que el dueño edita en la
                  // pantalla de tipos de pago (`VenueTenderType.commissionPercent`, cuyo propio
                  // comentario en el schema dice literalmente "e.g. Uber ~30%"). Se congela aquí
                  // y no se lee después: si mañana renegocia su comisión, los pedidos viejos
                  // deben seguir contando lo que de verdad les costó.
                  tenderCommissionPercent: tender.commissionPercent,
                  tenderCommissionAmount: computeTenderCommission(tender.commissionPercent, D(p.externallyPaidSale)),
                  tenderRevision: tender.revision,
                  externalSource: normalized.source, // 'UBER_EATS' | 'RAPPI' | ...
                  status: TransactionStatus.COMPLETED,
                  splitType: SplitType.FULLPAYMENT,
                  processor: link.provider.toLowerCase(),
                  // Avoqado NO procesó este dinero: fee 0, neto = venta + propina. La comisión de la
                  // plataforma es entre restaurante y plataforma (fuera de Avoqado).
                  feePercentage: new Prisma.Decimal(0),
                  feeAmount: new Prisma.Decimal(0),
                  netAmount: pagadoExterno,
                  originSystem: OriginSystem.DELIVERY_PLATFORM,
                  externalId: `${externalIdNamespaceado}-platform`,
                  posRawData: normalized.raw as Prisma.InputJsonValue,
                  venue: { connect: { id: venue.id } },
                  order: { connect: { id: order.id } },
                },
              })
              await tx.paymentAllocation.create({
                data: { amount: payment.amount, payment: { connect: { id: payment.id } }, order: { connect: { id: order.id } } },
              })
            }
          }

          // Inventario: el pedido entra PAGADO EN SU TOTALIDAD (nada por cobrar en persona)
          // con renglones resueltos a productos REALES del catálogo, así que descuenta como
          // cualquier otra venta — decisión del founder (2026-08-16) con paridad Toast/Square,
          // donde un pedido de tercero es una orden más y deplete el stock igual. Regla de la
          // plataforma: "stock deduction ONLY when fully paid" — por eso se gatea en
          // porCobrar.isZero(), no en "hubo algún pago externo" (eso permitiría descontar un
          // pedido parcialmente pagado).
          //
          // El vale nace en ESTA transacción (si la ingesta se cae, no queda un descuento
          // huérfano) y se aplica tras el commit.
          if (porCobrar.isZero()) {
            const posting = await createSalePostingInTx(tx, {
              venueId: venue.id,
              orderId: order.id,
              items: createdItems as any,
            })
            postingState.id = posting?.id ?? null
            // R8: un pedido de reparto pagado activa los sobres que tuviera (hoy ninguno: sus renglones vienen del catálogo).
            await alQuedarPagadaEnTx(tx, {
              venueId: venue.id,
              orderId: order.id,
              staffId: null,
              items: createdItems as Array<{ giftCardId?: string | null }>,
            })
          }
        }
        return order
        // El default de Prisma (5 s) NO alcanza con la máquina cargada: un pedido REAL de Uber
        // murió a los 5,056 ms a media transacción y el canal nunca lo aceptó. Ingerir un pedido
        // que el canal YA cobró no puede perderse por lentitud del host.
      })()
      return { order, nuevaState, postingState, renglonesCreados }
    },
    { etiqueta: 'ingestDeliveryOrder', timeout: 20_000, maxWait: 10_000 },
  )

  // Lo decidió la transacción (ver `nuevaState` arriba). Va AQUÍ, pegado a su cierre, y no
  // más abajo: declararlo después de su primer uso compila igual y revienta en runtime con
  // "Cannot access 'isNew' before initialization" — lo cazaron los tests, no el typecheck.
  const isNew = nuevaState.valor

  // Aplicar el descuento YA COMMITEADA la ingesta. Nunca puede tumbar un pedido
  // que el canal ya cobró: si truena, el vale queda pendiente y el sweeper lo
  // retoma. El pedido es un hecho; la deducción es reintentable.
  if (postingState.id) {
    try {
      await applySalePosting(postingState.id, null)
    } catch (error) {
      logger.error('⚠️ No se pudo aplicar el descuento de inventario del pedido de delivery (el pedido sigue en pie)', {
        orderId: order.id,
        postingId: postingState.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // 🔴 QUE LLEGUE A LA COCINA. El KDS lee de su PROPIA tabla (`KdsOrder`), no de `Order`, y
  // hasta hoy sólo se llenaba cuando un cliente llamaba el endpoint a mano — cosa que un
  // pedido de marketplace no tiene quién haga. Resultado medido el 2026-08-20: el pedido
  // real de Uber (#77645) quedó CONFIRMED con CERO filas de KDS. O sea: lo aceptamos en
  // Uber, el cliente esperando su comida, y la cocina sin enterarse.
  //
  // Sólo en la PRIMERA ingesta: una actualización de un pedido ya en marcha no puede
  // reimprimir la comanda ni duplicarla en la pantalla.
  //
  // NO FATAL y fuera de la transacción, igual que el socket: si el KDS falla, la venta ya
  // está guardada y el pedido sigue apareciendo en la lista de órdenes. Perder la venta por
  // no poder pintar un ticket sería peor que el problema que resuelve. Pero el log es
  // `error` y no `warn` a propósito: que no llegue a la cocina es grave, no cosmético.
  // 🔴 Un pedido PROGRAMADO no va a la cocina todavía. El cliente lo pidió a las 3pm para
  // las 8pm: cocinarlo al recibirlo tira la comida y ocupa la pantalla toda la tarde con algo
  // que no toca. La comanda se crea cuando el proveedor avisa que ya es hora
  // (`releaseScheduledOrder`, disparado por `orders.release`).
  if (isNew && normalized.scheduledFor) {
    logger.info('🕗 [DeliveryIngest] pedido PROGRAMADO — no va a cocina hasta su hora', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      para: normalized.scheduledFor.toISOString(),
    })
  }

  // Una sola consulta para las categorías de todos los renglones: el ruteo las necesita y
  // pedirlas una por una multiplicaría los viajes a la base en el camino de un pedido.
  //
  // 🔴 Y va envuelta: esta búsqueda sólo sirve para que la comanda salga en la impresora
  // correcta. Si falla, lo que se pierde es el ruteo —el renglón cae al ticket "SIN
  // ESTACIÓN", que igual se imprime—. Dejarla propagar tumbaría la INGESTA COMPLETA del
  // pedido: el cliente ya pagó en Uber y su venta no existiría en el sistema, por no haber
  // podido averiguar a qué categoría pertenece un taco.
  // Las categorías de todos los renglones en UNA consulta: el ruteo de impresión las
  // necesita, y pedirlas una por una multiplicaría los viajes a la base en el camino de un
  // pedido que ya está pagado.
  //
  // 🔴 Y va envuelta en try/catch a propósito. Esta búsqueda sólo sirve para que la comanda
  // salga en la impresora correcta; si falla, lo que se pierde es el ruteo —el renglón cae
  // al ticket "SIN ESTACIÓN", que igual se imprime—. Dejarla propagar tumbaría la INGESTA
  // COMPLETA: el cliente ya pagó en Uber y su venta no existiría en el sistema, por no haber
  // podido averiguar a qué categoría pertenece un taco.

  // 🔴 En un REINTENTO (la venta ya existía) `renglonesCreados` viene VACÍO: se llena sólo
  // dentro de la transacción que crea los renglones. Sin esto, la comanda repuesta más abajo
  // volvía sin `productId` ni `categoryId` — o sea sin ruteo: todo al ticket "SIN ESTACIÓN"
  // en vez de a la cocina y la barra que corresponden (hallazgo de Codex, 2ª pasada). Se
  // releen los renglones que YA existen, en el mismo orden en que se crearon.
  if (renglonesCreados.length === 0) {
    try {
      // 🔴 NO por `createdAt`: los renglones se crean dentro de UNA transacción y pueden
      // compartir marca de tiempo, así que ese orden no es estable — y si se desordena, la
      // comanda rutea el renglón equivocado a la estación equivocada. Se aparea por el id de
      // LÍNEA del proveedor; el ÍNDICE del `externalId` (`…-<idx>`) sólo si nadie trae id.
      const yaExistentes = await prisma.orderItem.findMany({
        where: { orderId: order.id },
        select: { id: true, productId: true, externalId: true, externalLineId: true },
      })
      const porIndice = new Map<number, { id: string; productId: string | null }>()
      const porLinea = new Map<string, { id: string; productId: string | null }>()
      for (const r of yaExistentes) {
        const m = /-(\d+)$/.exec(r.externalId ?? '')
        if (m) porIndice.set(Number(m[1]), { id: r.id, productId: r.productId })
        if (r.externalLineId) porLinea.set(r.externalLineId, { id: r.id, productId: r.productId })
      }
      // 🔴 Por el id de LÍNEA del proveedor, nunca por índice contra una foto fresca: si el
      // proveedor retiró el renglón 0, el que era 1 queda en 0 y heredaría el `orderItemId` del
      // retirado — «RETIRADO · Horchata», un platillo pagado que la cocina no prepararía. El
      // índice sólo aplica si ningún lado trae id de línea (proveedores sin retiro por renglón,
      // o ventas previas a la columna, que por eso nunca pudieron retirarse).
      normalized.items.forEach((it, idx) => {
        // Si ALGÚN renglón guardado trae id de línea, un renglón de la foto sin id no se aparea
        // por índice: una foto más corta lo correría de lugar (sin id ⇒ sin ruteo, nunca mal ruteado).
        const r = porLinea.size ? (it.lineId ? porLinea.get(it.lineId) : undefined) : porIndice.get(idx)
        renglonesCreados.push({ id: r?.id ?? null, productId: r?.productId ?? null })
      })
    } catch {
      // Mismo criterio que abajo: sin ruteo se imprime igual; sin comanda, no.
    }
  }

  const idsProducto = renglonesCreados.map(i => i.productId).filter((v): v is string => Boolean(v))
  const categoriaPorProducto = new Map<string, string | null>()
  if (idsProducto.length) {
    try {
      const filas = await prisma.product.findMany({ where: { id: { in: idsProducto } }, select: { id: true, categoryId: true } })
      for (const p of filas ?? []) categoriaPorProducto.set(p.id, p.categoryId)
    } catch (error) {
      logger.warn('[DeliveryIngest] no se pudieron leer las categorías para rutear la comanda (se imprime sin estación)', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let kitchenTicketCreated = false
  // 🔴 NO basta con `isNew` (hallazgo de Codex, 27-ago). Los webhooks son at-least-once y la
  // comanda se crea FUERA de la transacción que guardó la venta: si el proceso muere entre
  // las dos, el reintento ve la orden ya existente (`isNew=false`), se salta la comanda y
  // marca el evento como procesado. Resultado: un pedido cobrado que la cocina nunca ve, sin
  // un solo error en el log. Se repone comprobando si la comanda existe de verdad.
  // (`KdsOrder.orderId` no es único: la relectura DENTRO del candado, más abajo, es la que
  //  impide que dos procesadores simultáneos creen dos.)
  let comandaYaExiste = isNew ? false : (await prisma.kdsOrder.count({ where: { orderId: order.id } })) > 0

  // 🔴 Y la tercera pregunta, que faltaba: ¿el pedido sigue VIVO? Cancelar BORRA las filas de
  // KDS (`cancelDeliveryOrder`), así que al reprocesar un evento de un pedido ya cancelado
  // `comandaYaExiste` vuelve a ser false y se imprimía una comanda NUEVA. La orden sigue
  // CANCELLED —el upsert sólo toca `posRawData` y `syncedAt`—, o sea que la cocina prepara
  // comida que nadie va a recoger y ese ticket ya no sale del tablero por ninguna vía de
  // cancelación. Los eventos se reprocesan solos: el job de reconciliación reintenta los
  // FAILED y los RECEIVED que quedaron a medias.
  const pedidoCancelado = order.status === OrderStatus.CANCELLED
  if (pedidoCancelado) {
    logger.warn('[DeliveryIngest] reingesta de un pedido CANCELADO: no se imprime comanda', {
      orderId: order.id,
      orderNumber: order.orderNumber,
    })
  }

  // Lo que la relectura bajo el candado de la orden vio (abajo): `cancelada` y la orden que se devuelve dicen la verdad.
  let canceladaBajoCandado = false

  if (!comandaYaExiste && !pedidoCancelado && !normalized.scheduledFor) {
    try {
      // Etapa 3 del KDS: la estación se elige ANTES de tomar el candado (una consulta menos con el pedido bloqueado).
      // Nunca lanza: sin estación con pantalla, la comanda sale «Sin estación».
      const estacionReparto = await estacionDePantallaParaReparto(venue.id)
      const hadDisplay = await cocinaEnPantalla(venue.id) // Para el historial de cocina; tampoco lanza.
      // 🔴 Bajo el candado del pedido [N-21]: si el proveedor retiró un renglón entre la venta
      // y esta comanda, `marcarRetirosEnComandas` la hace nacer con el renglón RETIRADO.
      // `true` sólo si la comanda nació en ESTA pasada (con la transacción del candado ya confirmada).
      kitchenTicketCreated = await withDeliveryOrderLock(order.id, async tx => {
        // 🔴 La comanda nunca nace de un pedido cancelado. La venta se guardó en OTRA transacción (arriba), así que entre
        // las dos otro proceso pudo cancelarla: `cancelDeliveryOrder` la marca CANCELLED y borra sus comandas, y si la
        // comanda se creaba después nacía VIVA sobre una orden cancelada, sin nadie que la quite (la cocina prepara comida
        // que nadie recoge). Se toma el candado de FILA de la orden —el MISMO de `cancelDeliveryOrder` y del cobro— y se
        // relee su estado: la cancelación o ya terminó (se ve aquí y no se crea) o espera a que esta comanda exista (y la
        // borra). Orden de candados: el advisory del pedido (lo toma `withDeliveryOrderLock`) y luego la fila, como el
        // resto del módulo.
        if (!(await lockExistingOrderForPayment(tx, { venueId: venue.id, orderId: order.id }))) {
          logger.error('[❌ DeliveryIngest] la orden ya no está en este negocio al crear la comanda: no llegó a la cocina', {
            orderId: order.id,
            orderNumber: order.orderNumber,
            venueId: venue.id,
          })
          return false
        }
        const actual = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } })
        if (actual?.status === OrderStatus.CANCELLED) {
          canceladaBajoCandado = true
          logger.warn('[DeliveryIngest] el pedido se canceló mientras se registraba: no se imprime comanda', {
            orderId: order.id,
            orderNumber: order.orderNumber,
          })
          return false
        }
        // Relectura dentro del candado: dos reprocesos simultáneos ya no imprimen dos comandas.
        if ((await tx.kdsOrder.count({ where: { orderId: order.id } })) > 0) {
          comandaYaExiste = true
          return false
        }
        await tx.kdsOrder.create({
          data: {
            venueId: venue.id,
            orderNumber: order.orderNumber,
            orderType: 'DELIVERY',
            orderId: order.id,
            printStationId: estacionReparto,
            hadDisplay,
            // KDS de Uber: la cocina lee esta pantalla, no el detalle de la orden — sin
            // nombre/contacto aquí no tiene forma de identificar el pedido de un vistazo.
            customerName: normalized.customer?.name ?? null,
            customerContact: contactoParaComanda(normalized.customer?.phone, normalized.customer?.phonePin),
            items: {
              create: normalized.items.map((it, idx) => ({
                productName: it.name,
                quantity: it.quantity,
                // Los ids que hacen RUTEABLE la comanda: sin ellos, los tacos y la cerveza
                // salen en el mismo papel. `renglonesCreados` ya trae el producto que resolvió la
                // transacción de arriba — no se vuelve a buscar. Se aparean por índice porque
                // se crearon recorriendo `normalized.items` en este mismo orden.
                productId: renglonesCreados[idx]?.productId ?? null,
                categoryId: categoriaPorProducto.get(renglonesCreados[idx]?.productId ?? '') ?? null,
                // Liga floja al OrderItem real (misma razón que productId/categoryId arriba: la
                // comanda es una foto del momento, no una relación) + el id de línea del
                // proveedor, para retiro/edición por renglón (KDS de Uber).
                orderItemId: renglonesCreados[idx]?.id ?? null,
                externalLineId: it.lineId ?? null,
                // 🔴 Por el normalizador COMPARTIDO, nunca serializando la forma del proveedor.
                // Guardar aquí `[{name, quantity}]` mientras el POS guardaba `["texto"]` en la
                // MISMA columna llegó hasta la cocina: Android pintó el JSON crudo y iOS perdió
                // el modificador en silencio (visto en una Sunmi D3 con un pedido real de Uber).
                modifiers: it.modifiers?.length ? JSON.stringify(toKdsModifierLabels(it.modifiers)) : null,
                // Lo que el cliente escribió para este renglón. Es lo que separa servir bien
                // de servir mal, y el único lugar del sistema donde hoy sobrevive.
                notes: it.notes ?? null,
              })),
            },
          },
        })
        await marcarRetirosEnComandas(tx, order.id, venue.id)
        return true
      })
    } catch (error) {
      logger.error('[❌ DeliveryIngest] el pedido NO llegó a la cocina (venta guardada, comanda no)', {
        orderId: order.id,
        orderNumber: order.orderNumber,
        venueId: venue.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // La orden que se devuelve (y que anuncia el socket) lleva el estado releído bajo el candado: el upsert la devolvió viva
  // y otro proceso la canceló antes de la comanda. El procesador del canal decide con `order.status` si cancelar un pedido
  // cuyas instrucciones no llegaron a la cocina, y sobre uno ya cancelado no hay nada que rescatar.
  const orden: Order = canceladaBajoCandado ? { ...order, status: OrderStatus.CANCELLED } : order

  try {
    socketManager.broadcastToVenue(venue.id, isNew ? SocketEventType.ORDER_CREATED : SocketEventType.ORDER_UPDATED, {
      orderId: order.id,
      orderNumber: order.orderNumber,
      venueId: venue.id,
      status: orden.status,
      paymentStatus: order.paymentStatus,
      source: order.source,
      externalId: order.externalId,
      eventType: isNew ? 'created' : 'updated',
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    logger.error('[❌ DeliveryIngest] Socket emit falló (no fatal)', { orderId: order.id, error })
  }

  // Modo AUTO: el pedido ya entró CONFIRMED (arriba, status del create) — le avisamos al
  // canal que lo aceptamos. Solo en la primera ingesta (isNew): una actualización de un
  // pedido ya aceptado jamás debe re-disparar el accept. Doble defensa: dispatchOrderStatus
  // YA traga sus propios errores (statusDispatcher.service.ts), pero este try/catch +
  // .catch() asegura que NADA de esta llamada (ni siquiera un throw síncrono al invocarla)
  // tumbe la ingesta — el pedido ya está persistido, eso jamás se revierte por un fallo aquí.
  if (isNew && link.orderAcceptanceMode === OrderAcceptanceMode.AUTO) {
    try {
      void dispatchOrderStatus(order, 'ACCEPTED', link).catch(error => {
        logger.error('[❌ DeliveryIngest] AUTO-accept dispatch falló (async, no fatal)', {
          orderId: order.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        })
      })
    } catch (error) {
      logger.error('[❌ DeliveryIngest] AUTO-accept dispatch falló al invocar (sync, no fatal)', {
        orderId: order.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  // `hayComanda` es lo que el processor de Uber necesita para decidir si CANCELAR un pedido
  // cuyas instrucciones no llegaron a la cocina: la haya creado esta pasada o una anterior.
  // `created` (la orden no existía) respondía otra pregunta y desarmaba esa red de seguridad
  // en cualquier reproceso. Se conserva `kitchenTicketCreated` porque es otra cosa: si la
  // comanda se creó AHORA. `cancelada` (Tarea 11): sin comanda y sin cancelar, la comanda se PERDIÓ y el procesador del
  // canal tiene que decidir qué hacer (reintentar, o cancelar si traía instrucciones), nunca cerrar como si nada.
  return {
    order: orden,
    created: isNew,
    kitchenTicketCreated,
    hayComanda: comandaYaExiste || kitchenTicketCreated,
    cancelada: pedidoCancelado || canceladaBajoCandado,
  }
}
