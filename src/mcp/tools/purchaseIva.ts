import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { esIvaCompra, type IvaCompra } from '@/services/shared/purchaseOrderAmounts'
import { auditMcpWrite } from '../audit'

// Los textos que ve el operador (los mismos del panel).
const TEXTO: Record<IvaCompra, string> = { IVA_16: '16 %', IVA_0: 'Tasa 0 %', EXENTO: 'Exento' }
const textoDe = (v: string) => (esIvaCompra(v) ? TEXTO[v] : v)
const VALORES_VALIDOS = 'IVA_16 (16 %), IVA_0 (Tasa 0 %) o EXENTO (Exento)'
// Lo que pasa con las órdenes al cambiar el IVA (S4): lo guardado se conserva; un borrador o rechazada por renglón que se
// reabre con «Editar» toma el nuevo, y el panel lo enseña antes de guardar.
const QUE_PASA_CON_LAS_ORDENES =
  'Las órdenes ya guardadas conservan su IVA y sus importes. Un borrador o una orden rechazada con IVA por renglón que se vuelva a abrir con «Editar» toma el IVA nuevo, y el panel lo enseña antes de guardar.'

const insumoActivo = (venueId: string, rawMaterialId: string) =>
  prisma.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId, active: true, deletedAt: null },
    select: { id: true, name: true, unit: true, ivaCompra: true, updatedAt: true },
  })

type Insumo = NonNullable<Awaited<ReturnType<typeof insumoActivo>>>

const INSUMO_NO_ENCONTRADO = { ok: false, needsInput: true, error: 'No encontré ese insumo en esta sucursal. Usa list_raw_materials.' }

const lectura = (venueId: string, rawMaterialId: string, insumo: Insumo) => ({
  ok: true,
  venueId,
  rawMaterialId,
  ingredient: insumo.name,
  ivaCompra: insumo.ivaCompra,
  ivaCompraTexto: textoDe(insumo.ivaCompra),
  message: `"${insumo.name}" se compra con IVA ${textoDe(insumo.ivaCompra)}.`,
})

/**
 * `raw_material_purchase_iva` (lectura) y `set_raw_material_purchase_iva` (cambio) (hz:b269897f:D8): el IVA con que se COMPRA un
 * insumo. Sólo en el MCP libre; `update_raw_material` y `list_raw_materials` (que están en el certificado) no cambian. El cambio copia
 * su patrón: vista previa → confirmar con `expectedUpdatedAt`, y escribe por el mismo `updateRawMaterial` que el panel.
 */
export function registerPurchaseIvaTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'raw_material_purchase_iva',
    'Read-only: the IVA with which ONE ingredient is PURCHASED (its purchase-order lines default to it): IVA_16 (16 %), IVA_0 (Tasa 0 %) or EXENTO (Exento). Not the sales IVA of a product. Obtain the exact id with list_raw_materials. Requires inventory:read and PREMIUM (INVENTORY_TRACKING). To change it use set_raw_material_purchase_iva.',
    {
      venueId: z.string().min(1),
      rawMaterialId: z.string().min(1),
    },
    async ({ venueId, rawMaterialId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const existing = await insumoActivo(venueId, rawMaterialId)
      if (!existing) return text(INSUMO_NO_ENCONTRADO)
      return text(lectura(venueId, rawMaterialId, existing))
    },
  )

  server.tool(
    'set_raw_material_purchase_iva',
    'Change the IVA with which ONE ingredient is PURCHASED (its purchase-order lines default to it): IVA_16 (16 %), IVA_0 (Tasa 0 %) or EXENTO (Exento). Not the sales IVA of a product. To only read it use raw_material_purchase_iva. Obtain the exact id with list_raw_materials. With ivaCompra it shows «actual → nuevo»; then confirm with the returned arguments and token. Purchase orders already saved keep their IVA and amounts; a draft or rejected order with per-line IVA that is reopened with «Editar» takes the new IVA, and the dashboard shows it before saving. Changing requires inventory:update, mcp:write and PREMIUM (INVENTORY_TRACKING).',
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

      const existing = await insumoActivo(venueId, rawMaterialId)
      if (!existing) return text(INSUMO_NO_ENCONTRADO)

      const actual = { ivaCompra: existing.ivaCompra, texto: textoDe(existing.ivaCompra) }
      // Sin ivaCompra sigue leyendo, como antes (clientes que ya lo usan así).
      if (ivaCompra === undefined) return text(lectura(venueId, rawMaterialId, existing))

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
          message: `"${existing.name}": IVA de compra ${actual.texto} → ${nuevo.texto}. ${QUE_PASA_CON_LAS_ORDENES} Confirma el cambio.`,
        })

      if (!expectedUpdatedAt) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      const updated = await updateRawMaterial(venueId, rawMaterialId, { ivaCompra }, scope.staffId, expectedUpdatedAt)
      // El rastro del MCP (qué app lo hizo), aparte del RAW_MATERIAL_UPDATED que el servicio ya deja (S2, Codex C3).
      await auditMcpWrite(scope, {
        action: 'RAW_MATERIAL_UPDATED',
        entity: 'RawMaterial',
        entityId: updated.id,
        venueId,
        data: { name: updated.name, ivaCompraChanged: true, oldIvaCompra: actual.ivaCompra, newIvaCompra: updated.ivaCompra },
      })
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
