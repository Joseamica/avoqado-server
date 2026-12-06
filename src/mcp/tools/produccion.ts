/**
 * MCP de clientes — «Registrar producción» (hz:ddfcd1d0:D4, dirección B): entrada de los insumos «Lo hacemos aquí» (la pieza
 * horneada que va dentro de la receta del producto que se vende). Mismo servicio que el panel (`registrarProduccion`).
 *
 * - Dos pasos sobre IDS (de `list_raw_materials`): la confirmación ejecuta exactamente los ids y cantidades que se vieron, nunca
 *   un nombre re-resuelto (Codex r4 #5).
 * - La vista previa entrega una clave (`idempotencyKey`) que queda firmada en la confirmación. Repetir la confirmación devuelve lo
 *   guardado; y si el permiso de confirmar ya venció, volver a pedir la vista previa CON ESA CLAVE dice si ya se registró, sin
 *   sumar otra vez (Codex r4 #6).
 * - Auditoría: el servicio escribe `INVENTORY_PRODUCTION_REGISTERED` con origen MCP; aquí no se duplica.
 */
import { randomUUID } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Decimal } from '@prisma/client/runtime/library'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { huellaDeProduccion, registrarProduccion } from '@/services/inventory/produccion.service'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { mcpProvenance } from '../audit'

const CLAVE = /^[A-Za-z0-9_-]{8,100}$/

export function registerProductionTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'register_production',
    'Register what the venue PRODUCED in house (e.g. 40 baked conchas): adds stock to ingredients marked «Lo hacemos aquí» (made here), such as the baked piece used inside the recipe of the product that is sold. It is NOT for purchases (receive the purchase order) nor for counts. Get each exact id and unit from list_raw_materials (producedInHouse: true). quantity is what was produced, in the ingredient unit. Preview by default: show the ingredients and «antes → después» to the operator, then confirm with the returned arguments and token. If the confirmation timed out or its answer was lost, NEVER start a new preview without the key: call again with the same idempotencyKey and it tells you whether it was already registered. Requires inventory:adjust and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1, 'La sucursal es requerida').describe('Exact venue chosen by the operator'),
      items: z
        .array(
          z.object({
            rawMaterialId: z.string().min(1, 'El insumo es requerido').describe('Exact ingredient id from list_raw_materials'),
            quantity: z
              .number()
              .finite('La cantidad debe ser finita')
              .positive('La cantidad debe ser mayor a cero')
              .max(999_999, 'La cantidad es demasiado grande')
              .refine(v => new Decimal(v).decimalPlaces() <= 3, 'La cantidad admite hasta 3 decimales')
              .describe('How much was produced, in the ingredient unit'),
          }),
        )
        .min(1, 'Agrega al menos un insumo')
        .max(100, 'Registra a lo más 100 insumos a la vez')
        .refine(items => new Set(items.map(i => i.rawMaterialId)).size === items.length, 'Cada insumo va una sola vez'),
      idempotencyKey: z
        .string()
        .regex(CLAVE, 'La clave del registro no es válida')
        .optional()
        .describe('Leave empty on a new registration. Pass the key of a previous preview to check or finish THAT registration.'),
      confirm: z.boolean().optional().describe('True only after the operator authorizes the preview'),
    },
    async ({ venueId, items, idempotencyKey, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Con la clave de una corrida ya guardada, la vista previa Y la confirmación repetida devuelven su comprobante, aunque el
      // insumo haya cambiado después (Codex código r1 #5: desmarcado entre la confirmación perdida y la repetida).
      if (idempotencyKey) {
        const guardada = await prisma.inventoryProductionRun.findUnique({
          where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
          select: { requestHash: true, result: true },
        })
        if (guardada) {
          if (guardada.requestHash !== huellaDeProduccion(items))
            return text({ ok: false, error: 'Esa clave ya registró otra producción. Para un registro nuevo, llama sin idempotencyKey.' })
          return text({
            ok: true,
            alreadyRegistered: true,
            ...(guardada.result as Record<string, unknown>),
            message: 'Esta producción ya estaba registrada; no se sumó otra vez.',
          })
        }
      }

      const ids = items.map(i => i.rawMaterialId)
      const insumos = await prisma.rawMaterial.findMany({
        where: { venueId, id: { in: ids }, deletedAt: null },
        select: { id: true, name: true, sku: true, unit: true, currentStock: true, active: true, producedInHouse: true },
        take: ids.length,
      })
      const porId = new Map(insumos.map(i => [i.id, i]))
      const faltan = ids.filter(id => !porId.has(id))
      if (faltan.length)
        return text({
          ok: false,
          needsInput: true,
          question: `No encontré ${faltan.length === 1 ? 'ese insumo' : 'esos insumos'} en esta sucursal (${faltan.join(', ')}). Revisa los ids con list_raw_materials; no uses otro como sustituto.`,
        })
      for (const i of insumos) {
        if (!i.active) return text({ ok: false, error: `«${i.name}» está inactivo.` })
        if (!i.producedInHouse) return text({ ok: false, error: `Marca «Lo hacemos aquí» en «${i.name}» para registrar su producción.` })
      }

      if (confirm !== true) {
        const vista = items.map(r => {
          const i = porId.get(r.rawMaterialId)!
          const antes = new Decimal(i.currentStock)
          return {
            rawMaterialId: i.id,
            name: i.name,
            sku: i.sku,
            unit: i.unit,
            from: antes.toNumber(),
            quantity: r.quantity,
            to: antes.add(r.quantity).toNumber(),
          }
        })
        return text({
          ok: false,
          requiresConfirmation: true,
          venueId,
          idempotencyKey: idempotencyKey ?? `prod-${randomUUID()}`,
          items: vista,
          message: `Registrar producción en esta sucursal: ${vista.map(v => `«${v.name}» (SKU ${v.sku}) ${v.from} → ${v.to} ${v.unit}`).join('; ')}. Confirma con el operador.`,
        })
      }

      if (!idempotencyKey) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      try {
        // Sin `auditMcpWrite`: el servicio deja UNA entrada en la bitácora, con la procedencia del MCP.
        const r = await registrarProduccion(venueId, scope.staffId, { idempotencyKey, items }, 'MCP', await mcpProvenance(scope))
        return text({ ok: true, venueId, idempotencyKey, ...r })
      } catch (err) {
        if (err instanceof AppError) return text({ ok: false, error: err.message, code: err.code })
        throw err
      }
    },
  )
}
