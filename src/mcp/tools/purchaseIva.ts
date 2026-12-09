import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { esIvaCompra, type IvaCompra } from '@/services/shared/purchaseOrderAmounts'

// Los textos que ve el operador (los mismos del panel).
const TEXTO: Record<IvaCompra, string> = { IVA_16: '16 %', IVA_0: 'Tasa 0 %', EXENTO: 'Exento' }
const textoDe = (v: string) => (esIvaCompra(v) ? TEXTO[v] : v)
const VALORES_VALIDOS = 'IVA_16 (16 %), IVA_0 (Tasa 0 %) o EXENTO (Exento)'

/**
 * `set_raw_material_purchase_iva` (hz:b269897f:D8): el IVA con que se COMPRA un insumo. Sólo en el MCP libre; `update_raw_material`
 * (que está en el certificado) no cambia. Copia su patrón: vista previa → confirmar con `expectedUpdatedAt`, y escribe por el mismo
 * `updateRawMaterial` que el panel (misma bitácora).
 */
export function registerPurchaseIvaTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'set_raw_material_purchase_iva',
    'Read or change the IVA with which ONE ingredient is PURCHASED (its purchase-order lines default to it): IVA_16 (16 %), IVA_0 (Tasa 0 %) or EXENTO (Exento). Not the sales IVA of a product. Obtain the exact id with list_raw_materials. Without ivaCompra it only reads the current value. With ivaCompra it shows «actual → nuevo»; then confirm with the returned arguments and token. Changing it never touches purchase orders already saved (each line keeps its own IVA and amounts). Reading requires inventory:read; changing requires inventory:update, mcp:write and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1),
      rawMaterialId: z.string().min(1),
      // Se valida a mano para dar un error claro en español en vez del de zod.
      ivaCompra: z.string().optional().describe('IVA_16 (16 %), IVA_0 (Tasa 0 %) o EXENTO (Exento). Omítelo para sólo consultar.'),
      expectedUpdatedAt: z.string().datetime().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, rawMaterialId, ivaCompra, expectedUpdatedAt, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission(ivaCompra === undefined ? 'inventory:read' : 'inventory:update', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      if (ivaCompra !== undefined && !esIvaCompra(ivaCompra))
        return text({ ok: false, needsInput: true, error: `IVA de compra «${ivaCompra}» no válido. Usa ${VALORES_VALIDOS}.` })

      const existing = await prisma.rawMaterial.findFirst({
        where: { id: rawMaterialId, venueId, active: true, deletedAt: null },
        select: { id: true, name: true, unit: true, ivaCompra: true, updatedAt: true },
      })
      if (!existing) return text({ ok: false, needsInput: true, error: 'No encontré ese insumo en esta sucursal. Usa list_raw_materials.' })

      const actual = { ivaCompra: existing.ivaCompra, texto: textoDe(existing.ivaCompra) }
      if (ivaCompra === undefined)
        return text({
          ok: true,
          venueId,
          rawMaterialId,
          ingredient: existing.name,
          ivaCompra: actual.ivaCompra,
          ivaCompraTexto: actual.texto,
          message: `"${existing.name}" se compra con IVA ${actual.texto}.`,
        })

      const nuevo = { ivaCompra, texto: textoDe(ivaCompra) }
      if (ivaCompra === existing.ivaCompra)
        return text({
          ok: true,
          sinCambio: true,
          venueId,
          rawMaterialId,
          message: `"${existing.name}" ya se compra con IVA ${actual.texto}; no cambié nada.`,
        })

      if (!confirm)
        return text({
          ok: true,
          requiresConfirmation: true,
          expectedUpdatedAt: existing.updatedAt.toISOString(),
          venueId,
          rawMaterialId,
          change: { from: actual, to: nuevo },
          message: `"${existing.name}": IVA de compra ${actual.texto} → ${nuevo.texto}. Sólo afecta las órdenes de compra nuevas; las órdenes ya guardadas conservan su IVA y sus importes. Confirma el cambio.`,
        })

      if (!expectedUpdatedAt) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      const updated = await updateRawMaterial(venueId, rawMaterialId, { ivaCompra }, scope.staffId, expectedUpdatedAt)
      return text({
        ok: true,
        venueId,
        rawMaterialId: updated.id,
        ingredient: updated.name,
        anterior: actual,
        nuevo: { ivaCompra: updated.ivaCompra, texto: textoDe(updated.ivaCompra) },
        message: `"${updated.name}" ahora se compra con IVA ${textoDe(updated.ivaCompra)} (antes ${actual.texto}).`,
      })
    },
  )
}
