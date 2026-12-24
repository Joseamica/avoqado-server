/**
 * Modifier Inventory Analytics Service
 *
 * Provides analytics for modifier inventory usage, cost tracking, and low stock alerts.
 * Implements Toast/Square pattern for comprehensive modifier inventory management.
 */

import { dondeHoraRealEntre } from '@/services/shared/horaRealDelAparato'
import { Prisma, ModifierInventoryMode, Unit } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { quantityInUnit } from '../../utils/unitConversion'

/**
 * Página del recorrido de usos de modificadores (query-guard 2026-09-10).
 *
 * `getModifierUsageStats` cargaba de un jalón TODOS los `OrderItemModifier` del rango, cada
 * uno con su modificador, su grupo, su materia prima y la cantidad del platillo, para
 * quedarse al final con los `limit` más usados. Medido en producción: 2,568 filas en una
 * llamada de 30 días — y el rango es OPCIONAL, así que sin fechas carga el histórico
 * completo del negocio. El server corre en UNA instancia con UNA vCPU
 * (`.claude/rules/una-sola-instancia.md`), así que se recorre por páginas.
 *
 * ⚠️ Por qué páginas y NO una agregación en SQL: el impacto en costo se calcula fila por
 * fila (cantidad del platillo × cantidad del modificador × receta × costo por unidad) y el
 * `timesUsed` cuenta filas, no unidades. Agregar cambiaría números; paginar no cambia
 * ninguno.
 */
const MODIFIER_USAGE_PAGE_SIZE = 500

function cederElEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export interface ModifierUsageStats {
  modifierId: string
  modifierName: string
  groupId: string
  groupName: string
  timesUsed: number
  totalQuantityUsed: number
  totalCostImpact: number
  rawMaterial?: {
    id: string
    name: string
    unit: string
    currentStock: number
    costPerUnit: number
  }
  inventoryMode: ModifierInventoryMode | null
  quantityPerUnit: number | null
  /**
   * Extra ligado a un platillo del menú (encargo 27771e): qué platillo descuenta y cuánto cuesta una porción HOY (su receta, o el
   * costo del producto si es por piezas). El extra no cuenta como venta de ese platillo: aquí sólo se ve su uso y su costo.
   */
  linkedProduct?: {
    id: string
    name: string
    costPerPortion: number | null
  }
}

/**
 * Costo de UNA porción del platillo ligado: el de su receta si es por receta; si no, el costo del producto. Sin inventario no hay
 * costo: esa liga sólo cuenta en «Dentro de paquete» (founder «B», 20-nov) y no mueve este reporte (Codex r1 #7).
 */
function linkedProductCostPerPortion(product: {
  trackInventory: boolean
  inventoryMethod: string | null
  cost: Prisma.Decimal | null
  recipe: { totalCost: Prisma.Decimal } | null
}): number | null {
  if (!product.trackInventory || (!product.inventoryMethod && !product.recipe)) return null
  const cost =
    product.inventoryMethod === 'RECIPE' || (!product.inventoryMethod && product.recipe) ? product.recipe?.totalCost : product.cost
  return cost != null ? parseFloat(cost.toString()) : null
}

/** Un platillo ligado que SÍ se descuenta (lleva inventario por piezas o por receta), en el `where` de Prisma. */
const LIGADO_CON_INVENTARIO: Prisma.ProductWhereInput = {
  trackInventory: true,
  OR: [{ inventoryMethod: { not: null } }, { recipe: { isNot: null } }],
}

export interface ModifierLowStockItem {
  modifierId: string
  modifierName: string
  groupId: string
  groupName: string
  rawMaterialId: string
  rawMaterialName: string
  unit: string
  currentStock: number
  reorderPoint: number
  quantityPerUnit: number
  estimatedUsesRemaining: number
  inventoryMode: ModifierInventoryMode
}

export interface ModifierInventorySummary {
  totalModifiersWithInventory: number
  totalModifiersLowStock: number
  totalCostImpactPeriod: number
  topCostModifiers: ModifierUsageStats[]
  lowStockModifiers: ModifierLowStockItem[]
}

/**
 * Get modifier usage statistics for a venue within a date range
 */
export async function getModifierUsageStats(
  venueId: string,
  options?: {
    startDate?: Date
    endDate?: Date
    modifierGroupId?: string
    limit?: number
  },
): Promise<ModifierUsageStats[]> {
  const { startDate, endDate, modifierGroupId, limit = 50 } = options || {}

  // D4: por la hora real de la venta. Con un solo extremo, el otro queda abierto, como antes.
  const orderDateFilter: Prisma.OrderWhereInput =
    startDate || endDate
      ? dondeHoraRealEntre({ venueId, status: 'COMPLETED' as const }, startDate ?? null, endDate ?? null)
      : { venueId, status: 'COMPLETED' }

  const usageWhere = {
    orderItem: {
      order: orderDateFilter,
    },
    ...(modifierGroupId && {
      modifier: {
        groupId: modifierGroupId,
      },
    }),
  }

  const usageInclude = {
    modifier: {
      include: {
        group: {
          select: { id: true, name: true },
        },
        rawMaterial: {
          select: {
            id: true,
            name: true,
            unit: true,
            currentStock: true,
            costPerUnit: true,
          },
        },
        linkedProduct: {
          select: {
            id: true,
            name: true,
            trackInventory: true,
            inventoryMethod: true,
            cost: true,
            recipe: { select: { totalCost: true } },
          },
        },
      },
    },
    orderItem: {
      select: { quantity: true },
    },
  }

  // Aggregate usage by modifier
  const usageMap = new Map<string, ModifierUsageStats>()

  // Se recorren TODAS las filas del rango por páginas; el `limit` se aplica al final, sobre
  // el agregado completo, igual que antes. Leer sólo las primeras N filas daría otro número.
  let cursorId: string | undefined
  while (true) {
    const pagina = await prisma.orderItemModifier.findMany({
      where: usageWhere,
      include: usageInclude,
      orderBy: [{ id: 'asc' }], // clave única: sin ella una página puede repetir u omitir filas
      take: MODIFIER_USAGE_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    })
    if (pagina.length === 0) break

    for (const usage of pagina) {
      // Skip if modifier was deleted (Toast/Square pattern - denormalized data preserves history)
      if (!usage.modifier) continue

      const mod = usage.modifier
      const existing = usageMap.get(mod.id)

      const orderItemQty = usage.orderItem.quantity
      const modifierQty = usage.quantity
      const totalQtyUsed = orderItemQty * modifierQty

      // Calculate cost impact if raw material is linked
      let costImpact = 0
      if (mod.rawMaterial && mod.quantityPerUnit) {
        // En la unidad del insumo, como la descuenta la venta (hz:00e03653:D10). Si no se puede convertir, no hay costo que sumar.
        const qtyPerUnit = quantityInUnit(mod.quantityPerUnit, mod.unit, mod.rawMaterial.unit)?.toNumber() ?? 0
        const costPerUnit = parseFloat(mod.rawMaterial.costPerUnit.toString())
        costImpact = totalQtyUsed * qtyPerUnit * costPerUnit
      }
      // Extra ligado a un platillo: 1 porción por selección, al costo de hoy de una porción.
      const linkedCost = mod.linkedProduct ? linkedProductCostPerPortion(mod.linkedProduct) : null
      if (linkedCost != null) costImpact = totalQtyUsed * linkedCost

      if (existing) {
        existing.timesUsed += 1
        existing.totalQuantityUsed += totalQtyUsed
        existing.totalCostImpact += costImpact
      } else {
        usageMap.set(mod.id, {
          modifierId: mod.id,
          modifierName: mod.name,
          groupId: mod.group.id,
          groupName: mod.group.name,
          timesUsed: 1,
          totalQuantityUsed: totalQtyUsed,
          totalCostImpact: costImpact,
          rawMaterial: mod.rawMaterial
            ? {
                id: mod.rawMaterial.id,
                name: mod.rawMaterial.name,
                unit: mod.rawMaterial.unit,
                currentStock: parseFloat(mod.rawMaterial.currentStock.toString()),
                costPerUnit: parseFloat(mod.rawMaterial.costPerUnit.toString()),
              }
            : undefined,
          inventoryMode: mod.inventoryMode,
          quantityPerUnit: mod.quantityPerUnit ? parseFloat(mod.quantityPerUnit.toString()) : null,
          ...(mod.linkedProduct
            ? { linkedProduct: { id: mod.linkedProduct.id, name: mod.linkedProduct.name, costPerPortion: linkedCost } }
            : {}),
        })
      }
    }

    // Una página corta es la última: no se pide una consulta de más.
    if (pagina.length < MODIFIER_USAGE_PAGE_SIZE) break
    cursorId = pagina[pagina.length - 1].id
    await cederElEventLoop()
  }

  // Orden por uso, con desempate por id: antes los empates quedaban en el orden en que la
  // base devolvía las filas, que sin `ORDER BY` puede cambiar entre dos peticiones idénticas.
  const stats = Array.from(usageMap.values())
    .sort((a, b) => b.timesUsed - a.timesUsed || a.modifierId.localeCompare(b.modifierId))
    .slice(0, limit)

  return stats
}

/**
 * Get modifiers with low stock based on their linked raw materials
 */
export async function getModifiersLowStock(venueId: string): Promise<ModifierLowStockItem[]> {
  // Get all modifiers with inventory tracking that have low stock raw materials
  const _modifiers = await prisma.modifier.findMany({
    where: {
      group: { venueId },
      rawMaterialId: { not: null },
      rawMaterial: {
        // Raw material stock is at or below reorder point
        currentStock: {
          lte: prisma.rawMaterial.fields.reorderPoint,
        },
      },
    },
    include: {
      group: {
        select: { id: true, name: true },
      },
      rawMaterial: {
        select: {
          id: true,
          name: true,
          unit: true,
          currentStock: true,
          reorderPoint: true,
        },
      },
    },
  })

  // Alternative: Use raw SQL for the comparison
  const lowStockModifiers = await prisma.$queryRaw<
    Array<{
      modifierId: string
      modifierName: string
      groupId: string
      groupName: string
      rawMaterialId: string
      rawMaterialName: string
      unit: Unit
      modifierUnit: Unit | null
      currentStock: number
      reorderPoint: number
      quantityPerUnit: number
      inventoryMode: ModifierInventoryMode
    }>
  >`
    SELECT
      m.id as "modifierId",
      m.name as "modifierName",
      mg.id as "groupId",
      mg.name as "groupName",
      rm.id as "rawMaterialId",
      rm.name as "rawMaterialName",
      rm.unit,
      m.unit as "modifierUnit",
      rm."currentStock"::float as "currentStock",
      rm."reorderPoint"::float as "reorderPoint",
      COALESCE(m."quantityPerUnit"::float, 0) as "quantityPerUnit",
      m."inventoryMode"
    FROM "Modifier" m
    JOIN "ModifierGroup" mg ON m."groupId" = mg.id
    JOIN "RawMaterial" rm ON m."rawMaterialId" = rm.id
    WHERE mg."venueId" = ${venueId}
      AND m."active" = true -- D16: un extra archivado ya no se vende: su insumo no debe alertar
      AND rm."currentStock" <= rm."reorderPoint"
    ORDER BY (rm."currentStock" / NULLIF(rm."reorderPoint", 0)) ASC
  `

  return lowStockModifiers.map(({ modifierUnit, ...mod }) => {
    // La existencia va en la unidad del insumo y la cantidad del extra en la suya (hz:00e03653:D10).
    const porPorcion = quantityInUnit(mod.quantityPerUnit, modifierUnit, mod.unit)
    return {
      ...mod,
      // Con la existencia en negativo no quedan «-67 usos»: quedan 0.
      estimatedUsesRemaining: porPorcion?.gt(0) ? Math.max(0, new Prisma.Decimal(mod.currentStock).div(porPorcion).floor().toNumber()) : 0,
    }
  })
}

/**
 * Get comprehensive modifier inventory summary
 */
export async function getModifierInventorySummary(
  venueId: string,
  options?: {
    startDate?: Date
    endDate?: Date
  },
): Promise<ModifierInventorySummary> {
  const { startDate, endDate } = options || {}

  // Count modifiers with inventory tracking
  const totalModifiersWithInventory = await prisma.modifier.count({
    where: {
      group: { venueId },
      // Con insumo o ligado a un platillo del menú que lleva inventario (encargo 27771e): los dos mueven inventario. Una liga a un
      // platillo sin inventario sólo cuenta en «Dentro de paquete» y no es un extra con inventario (Codex r1 #7).
      OR: [{ rawMaterialId: { not: null } }, { linkedProduct: { is: LIGADO_CON_INVENTARIO } }],
    },
  })

  // Get low stock modifiers
  const lowStockModifiers = await getModifiersLowStock(venueId)

  // Get usage stats for cost calculation
  const usageStats = await getModifierUsageStats(venueId, {
    startDate,
    endDate,
    limit: 100,
  })

  // Calculate total cost impact
  const totalCostImpactPeriod = usageStats.reduce((sum, stat) => sum + stat.totalCostImpact, 0)

  // Get top cost modifiers (sorted by cost impact)
  const topCostModifiers = [...usageStats]
    .sort((a, b) => b.totalCostImpact - a.totalCostImpact || a.modifierId.localeCompare(b.modifierId))
    .slice(0, 10)

  return {
    totalModifiersWithInventory,
    totalModifiersLowStock: lowStockModifiers.length,
    totalCostImpactPeriod,
    topCostModifiers,
    lowStockModifiers,
  }
}

/**
 * Get all modifiers with their inventory configuration for a venue
 */
export async function getModifiersWithInventory(
  venueId: string,
  options?: {
    includeInactive?: boolean
    groupId?: string
  },
): Promise<
  Array<{
    id: string
    name: string
    groupId: string
    groupName: string
    rawMaterialId: string | null
    rawMaterialName: string | null
    /** Extra ligado a un platillo del menú (encargo 27771e). */
    linkedProductId: string | null
    linkedProductName: string | null
    quantityPerUnit: number | null
    unit: string | null
    inventoryMode: ModifierInventoryMode
    cost: number | null
    currentStock: number | null
    active: boolean
  }>
> {
  const { includeInactive = false, groupId } = options || {}

  const modifiers = await prisma.modifier.findMany({
    where: {
      group: {
        venueId,
        ...(groupId && { id: groupId }),
      },
      ...(includeInactive ? {} : { active: true }),
    },
    include: {
      group: {
        select: { id: true, name: true },
      },
      rawMaterial: {
        select: {
          id: true,
          name: true,
          unit: true,
          currentStock: true,
        },
      },
      linkedProduct: { select: { id: true, name: true } },
    },
    orderBy: [{ group: { displayOrder: 'asc' } }, { name: 'asc' }],
  })

  return modifiers.map(mod => ({
    id: mod.id,
    name: mod.name,
    groupId: mod.group.id,
    groupName: mod.group.name,
    rawMaterialId: mod.rawMaterialId,
    rawMaterialName: mod.rawMaterial?.name || null,
    linkedProductId: mod.linkedProductId ?? null,
    linkedProductName: mod.linkedProduct?.name ?? null,
    quantityPerUnit: mod.quantityPerUnit ? parseFloat(mod.quantityPerUnit.toString()) : null,
    unit: mod.unit,
    inventoryMode: mod.inventoryMode,
    cost: mod.cost ? parseFloat(mod.cost.toString()) : null,
    currentStock: mod.rawMaterial ? parseFloat(mod.rawMaterial.currentStock.toString()) : null,
    active: mod.active,
  }))
}
