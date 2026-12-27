import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { existingId } from '@/schemas/common/existingId.schema'
import { SCREEN_LOCK_ADMIN_ONLY_MESSAGE, canChangeScreenLock, setScreenLock } from '@/services/devices/screenLock.service'
import { SCREEN_LOCK_TERMINAL_TYPES } from '@/services/device-capabilities.service'
import type { McpScope } from '../scope'
import { ScopeError, createGuard } from '../guard'
import { text } from '../respond'
import { cayoEnOtro } from '../loQueSeVio'
import { mcpProvenance } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'

/* Free mode only (`/mcp`): not in the certified directory catalog. */

/** Rejections written for the operator go back as ok:false; anything else is rethrown so instrument.ts redacts it. */
function operatorError(err: unknown) {
  if (err instanceof ScopeError) return text({ ok: false, error: err.message })
  if (!(err instanceof AppError) || !err.isOperational) throw err
  return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
}

export function registerScreenLockTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'set_device_screen_lock',
    'Turn the PIN screen lock of ONE point-of-sale device (Android tablet or Windows PC) on or off, or change after how many idle minutes it locks (1, 2, 5 or 10). When on, the staff screen of that device covers itself with a PIN pad after those minutes without being touched while idle; whoever holds the session unlocks with their own PIN, and another person can enter with their PIN as with "Change user". The customer screen and the kiosk are never covered. Only an owner or an administrator of the venue can change it. By DEFAULT it only PREVIEWS the change (current → new): show it to the user and, after their OK, call again with confirm:true. This WRITES — requires tpv-settings:update and a connection with write permission.',
    {
      venueId: existingId().describe('Venue (must be in your scope)'),
      terminalId: existingId().describe('The device (a point-of-sale of that venue; see list_devices)'),
      enabled: z.boolean().optional().describe('true = turn the lock on; false = turn it off'),
      minutes: z
        .union([z.literal(1), z.literal(2), z.literal(5), z.literal(10)])
        .optional()
        .describe('Idle minutes before it locks: 1, 2, 5 or 10'),
      confirm: z.boolean().optional().describe('Must be true to actually save; without it you get a preview'),
    },
    async ({ venueId, terminalId, enabled, minutes, confirm }) => {
      try {
        guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
        guard.requirePermission('tpv-settings:update', venueId)
        requireWriteScopeAlways(scope, 'tpv-settings:update', 'cambia el bloqueo de pantalla de un aparato')
        if (enabled === undefined && minutes === undefined) {
          return text({
            ok: false,
            needsInput: true,
            question: '¿Prender o apagar el bloqueo (enabled), o cambiar los minutos (1, 2, 5 o 10)?',
          })
        }
        // El aviso temprano con el rol de la conexión; `setScreenLock` lo vuelve a revisar al guardar, dentro de su transacción.
        if (!scope.isSuperAdmin && !canChangeScreenLock(scope.perVenueAccess.get(venueId)?.role)) {
          return text({ ok: false, error: SCREEN_LOCK_ADMIN_ONLY_MESSAGE, code: 'SCREEN_LOCK_ADMIN_ONLY' })
        }

        const aparato = await prisma.terminal.findFirst({
          where: { id: terminalId, venueId, type: { in: SCREEN_LOCK_TERMINAL_TYPES } },
          select: { id: true, name: true, type: true, screenLockEnabled: true, screenLockMinutes: true },
        })
        if (!aparato)
          return text({
            ok: false,
            error: 'Ese aparato no existe en este local o no es un punto de venta de Android o de Windows.',
            code: 'TERMINAL_NOT_FOUND',
          })

        const actual = { enabled: aparato.screenLockEnabled, minutes: aparato.screenLockMinutes }
        const nuevo = { enabled: enabled ?? actual.enabled, minutes: minutes ?? actual.minutes }
        // Se enseña y se confirma cómo QUEDA: lo que no se pidió cambiar sale de hoy (hz:39ee10e9:D4, Codex r11 #2).
        const otro = cayoEnOtro([aparato.name, nuevo])
        if (otro) return otro
        if (!confirm) {
          const decir = (e: { enabled: boolean; minutes: number }) => (e.enabled ? `prendido, ${e.minutes} min` : 'apagado')
          return text({
            ok: false,
            requiresConfirmation: true,
            preview: { device: aparato.name, current: actual, new: nuevo },
            message: `El bloqueo de pantalla de «${aparato.name}» pasará de ${decir(actual)} a ${decir(nuevo)}. Confirma con el operador; luego vuelve a llamar con confirm:true.`,
          })
        }

        const r = await setScreenLock(
          aparato.id,
          { enabled, minutes },
          { staffId: scope.staffId, venueId, extra: await mcpProvenance(scope) },
          'MCP',
        )
        return text({
          ok: true,
          changed: r.changed,
          screenLockEnabled: r.screenLockEnabled,
          screenLockMinutes: r.screenLockMinutes,
          message: r.changed
            ? `Listo: el bloqueo de pantalla de «${aparato.name}» quedó ${r.screenLockEnabled ? `prendido (${r.screenLockMinutes} min)` : 'apagado'}. Se activa en el aparato cuando quien lo usa escribe su PIN una vez.`
            : `«${aparato.name}» ya estaba así. No cambié nada.`,
        })
      } catch (err) {
        return operatorError(err)
      }
    },
  )
}
