/**
 * Lo que la app de reparto AGREGA o cambia de cantidad en un pedido que ya está en cocina (hz:0a8a6dbd:D6).
 *
 * La conciliación sólo miraba lo que FALTABA en la foto del proveedor: si el cliente cambiaba el refresco por un agua, la cocina
 * veía «RETIRADO · Refresco» y nadie le decía que ahora iba un agua. Aquí sale una comanda NUEVA con sólo lo que cambió: la ven las
 * pantallas y la impresora como cualquier comanda que llega sola, aunque la primera ya esté impresa o terminada.
 *
 * Se compara contra lo que la cocina YA sabe de cada línea, no contra la venta: por eso releer el mismo aviso no repite nada. Cada
 * comanda dice lo que falta preparar: si de 2 suben a 3 sale «1x AGREGADO · … (ahora son 3)», porque «3x» junto a la comanda de «2x»
 * se lee como 5 (visto en la tablet, 31-dic-2026). Si bajan no hay qué preparar y sale el total: «1x CAMBIÓ · … (eran 2)».
 *
 * ponytail: el renglón agregado NO entra a la venta (`OrderItem`), a Productos ni al inventario. Nadie ha visto un pedido real de Uber
 * con un cambio (0 pedidos el 30-dic-2026) y un renglón nuevo mueve el IVA del cobro original (`mezclaPorTratamiento`). El dinero sigue
 * siendo el que dice el proveedor. Cuando haya uno: crearlo por el mismo camino de la ingesta. Tampoco compara los extras.
 *
 * 🔴 Siempre dentro de `withDeliveryOrderLock(orderId)`, como todo lo que crea o marca comandas de un pedido de reparto.
 */
import { Prisma } from '@prisma/client'

import logger from '@/config/logger'
import { toKdsModifierLabels } from '@/services/kds/kdsModifierLabels'

import { PREFIJO_RETIRADO } from './lineRemoval.service'
import type { NormalizedDeliveryItem } from './types'

export const PREFIJO_AGREGADO = 'AGREGADO · '
export const PREFIJO_CAMBIO = 'CAMBIÓ · '
/** Una por la ingesta y una por cada cambio de verdad; pasar de aquí es un dato roto y no se manda otra. */
const LIMITE_COMANDAS = 50

export async function avisarCambiosALaCocina(
  tx: Prisma.TransactionClient,
  p: { orderId: string; venueId: string; provider: string; items: NormalizedDeliveryItem[]; trigger: string; eventId?: string },
): Promise<void> {
  const comandas = await tx.kdsOrder.findMany({
    where: { orderId: p.orderId, venueId: p.venueId },
    include: { items: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: LIMITE_COMANDAS,
  })
  // Sin comanda (un programado que todavía no va a la cocina) no se adelanta nada: al liberarlo se vuelve a leer al proveedor.
  if (comandas.length === 0 || comandas.length === LIMITE_COMANDAS) return
  const enCocina = comandas.flatMap(c => c.items)
  // Una comanda sin ids de línea no se puede comparar: mejor callar que mandar a preparar otra vez todo el pedido.
  if (enCocina.some(i => !i.externalLineId)) return

  // Lo que se agregó por aquí y ya no viene: no tiene renglón de venta, así que `marcarRetirosEnComandas` no lo ve.
  const presentes = new Set(p.items.map(i => i.lineId))
  const yaNoVan = enCocina.filter(i => !i.orderItemId && !i.removedAt && !presentes.has(i.externalLineId!)).map(i => i.id)
  if (yaNoVan.length > 0) {
    await tx.$executeRaw`
      UPDATE "KdsOrderItem" SET "removedAt" = timezone('UTC', now()), "productName" = ${PREFIJO_RETIRADO} || "productName"
      WHERE id = ANY(${yaNoVan}::text[]) AND "removedAt" IS NULL`
  }

  // Cuántos sabe la cocina que van de cada línea: una comanda suma, salvo «CAMBIÓ», que dice el total.
  const sabe = new Map<string, { cuantos: number; renglon: (typeof enCocina)[number] }>()
  for (const i of enCocina.filter(x => !x.removedAt)) {
    const antes = i.productName.startsWith(PREFIJO_CAMBIO) ? 0 : (sabe.get(i.externalLineId!)?.cuantos ?? 0)
    // El renglón es el PRIMERO que hubo: el que está ligado a la venta (los de sólo la diferencia no lo están).
    sabe.set(i.externalLineId!, { cuantos: antes + i.quantity, renglon: sabe.get(i.externalLineId!)?.renglon ?? i })
  }
  // Un renglón de la venta ya retirado puede seguir un rato en la foto (la cocina lo pidió y el proveedor aún no lo refleja).
  const retiradas = new Set(enCocina.filter(i => i.removedAt && i.orderItemId).map(i => i.externalLineId!))
  const cambios = p.items.flatMap(item => {
    const previa = sabe.get(item.lineId!)
    if (previa ? previa.cuantos === item.quantity : retiradas.has(item.lineId!)) return []
    return [{ item, antes: previa?.cuantos ?? null, previa: previa?.renglon }]
  })
  if (cambios.length === 0) return

  const productos = await productosDelCatalogo(
    tx,
    p,
    cambios.filter(c => !c.previa).map(c => c.item),
  )
  const primera = comandas[0]
  const nueva = await tx.kdsOrder.create({
    data: {
      venueId: p.venueId,
      orderId: p.orderId,
      orderNumber: primera.orderNumber,
      orderType: primera.orderType,
      printStationId: primera.printStationId,
      hadDisplay: primera.hadDisplay,
      customerName: primera.customerName,
      customerContact: primera.customerContact,
      items: {
        create: cambios.map(({ item, previa, antes }) => ({
          ...(antes === null
            ? { productName: `${PREFIJO_AGREGADO}${item.name}`, quantity: item.quantity }
            : item.quantity > antes
              ? { productName: `${PREFIJO_AGREGADO}${item.name} (ahora son ${item.quantity})`, quantity: item.quantity - antes }
              : { productName: `${PREFIJO_CAMBIO}${item.name} (eran ${antes})`, quantity: item.quantity }),
          modifiers: item.modifiers?.length ? JSON.stringify(toKdsModifierLabels(item.modifiers)) : null,
          notes: item.notes ?? null,
          externalLineId: item.lineId,
          // Sin liga cuando sólo trae la diferencia: con ella ofrecería «No tengo este producto», que en la app quita la línea ENTERA
          // (las 3, no la que falta). Un retiro la tacha igual, por `externalLineId`.
          orderItemId: antes !== null && item.quantity < antes ? (previa?.orderItemId ?? null) : null,
          // Los ids que la mandan a SU estación. `null` = no está en el catálogo: sale en «Sin estación», nunca se calla.
          productId: previa ? previa.productId : (productos(item)?.id ?? null),
          categoryId: previa ? previa.categoryId : (productos(item)?.categoryId ?? null),
        })),
      },
    },
    select: { id: true },
  })
  const items = cambios.map(({ item, antes }) => ({
    lineId: item.lineId!,
    productName: item.name,
    quantity: item.quantity,
    antes,
  }))
  await tx.activityLog.create({
    data: {
      venueId: p.venueId,
      staffId: null,
      action: 'DELIVERY_ORDER_ITEMS_CHANGED',
      entity: 'Order',
      entityId: p.orderId,
      data: { trigger: p.trigger, eventId: p.eventId ?? null, kdsOrderId: nueva.id, items },
    },
  })
  logger.warn('[Delivery] la app agregó o cambió productos: van a la cocina en otra comanda; la venta y el inventario no los traen', {
    orderId: p.orderId,
    venueId: p.venueId,
    items,
  })
}

/** El producto de cada artículo, como lo busca la ingesta (id del proveedor y luego SKU), pero sin crear nada. */
async function productosDelCatalogo(
  tx: Prisma.TransactionClient,
  p: { venueId: string; provider: string },
  items: NormalizedDeliveryItem[],
) {
  const externo = (i: NormalizedDeliveryItem) => `${p.provider}:${i.externalId}`
  const sku = (i: NormalizedDeliveryItem) => i.externalData || i.externalId
  const filas = items.length
    ? await tx.product.findMany({
        where: { venueId: p.venueId, OR: [{ externalId: { in: items.map(externo) } }, { sku: { in: items.map(sku) } }] },
        select: { id: true, categoryId: true, externalId: true, sku: true },
        take: items.length * 2,
      })
    : []
  return (i: NormalizedDeliveryItem) => filas.find(f => f.externalId === externo(i)) ?? filas.find(f => f.sku === sku(i))
}
