import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'
import prisma from '@/utils/prismaClient'
import { mcpProvenance } from '../audit'
import { createGuard } from '../guard'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { text } from '../respond'
import type { McpScope } from '../scope'

const venueInput = z
  .string({ required_error: 'Indica la sucursal', invalid_type_error: 'La sucursal debe ser texto' })
  .min(1, 'Indica la sucursal')
  .describe('Identificador de una sucursal a la que tienes acceso')

/** hz:80ad6cb1:D1 «Corte que cuadra con el banco»: el mismo interruptor de Ajustes de la sucursal del panel. Sólo modo libre. */
export function registerCorteQueCuadraTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)
  const actual = async (venueId: string) =>
    (await prisma.venueSettings.findUnique({ where: { venueId }, select: { corteQueCuadraEnabled: true } }))?.corteQueCuadraEnabled ?? false

  server.tool(
    'set_corte_que_cuadra',
    'Prende o apaga «Corte que cuadra con el banco» en una sucursal. Prendido, el corte de caja de las cajas de Android y Windows actualizadas sale en tres partes: Efectivo, Lo deposita Avoqado (lo cobrado por las terminales y en línea de Avoqado, antes de comisiones) y Otras formas de pago, cada una con su nombre (la tarjeta registrada a mano, Uber Eats…), así una tarjeta registrada a mano ya no se suma a la de la terminal. Apagado (el valor de fábrica), el corte sale como siempre. No mueve dinero ni cambia cortes ya firmados: un corte firmado sale siempre como se firmó. Requiere permiso para editar la sucursal y conexión con escritura. Primero muestra actual → nuevo; sólo tras confirmación expresa del operador repite confirmationArguments con confirm:true y el confirmationToken firmado. Guarda la elección y su bitácora.',
    {
      venueId: venueInput,
      enabled: z.boolean({ required_error: 'Indica si lo quieres prendido', invalid_type_error: 'Indica true o false' }),
      confirm: z.boolean({ invalid_type_error: 'La confirmación debe ser true o false' }).optional(),
    },
    async ({ venueId, enabled, confirm }) => {
      guard.venueFilter(venueId)
      requireWriteScopeAlways(scope, 'venues:update', 'cambia el ajuste «Corte que cuadra con el banco»')
      guard.requirePermission('venues:update', venueId)
      if (!confirm) {
        const antes = await actual(venueId)
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { actual: antes, nuevo: enabled },
          message: `«Corte que cuadra con el banco»: ${antes ? 'Prendido' : 'Apagado'} → ${enabled ? 'Prendido' : 'Apagado'}. Confirma con el operador antes de guardar.`,
        })
      }
      // El servicio compartido del panel registra al actor, los valores de antes y después y que vino del MCP (Codex r6 #6), en UNA entrada.
      await updateVenueSettings(venueId, { corteQueCuadraEnabled: enabled }, scope.staffId, await mcpProvenance(scope))
      return text({ ok: true, venueId, corteQueCuadraEnabled: await actual(venueId) })
    },
  )
}
