import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { existingId } from '@/schemas/common/existingId.schema'
import { cajaDeLaFicha, NOMBRE_DE_LA_PRINCIPAL, NOMBRE_DE_NINGUNA } from '@/services/shared/cajaDelAparato'
import { PERMISO_ADMINISTRAR_CAJAS, resolverDestinoDeCaja, setCajaDelAparato } from '@/services/shared/setCajaDelAparato'
import type { McpScope } from '../scope'
import { ScopeError, createGuard } from '../guard'
import { text } from '../respond'
import { mcpProvenance } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'

/* Free mode only (`/mcp`): not in the certified directory catalog. Varias cajas (hz:de3ca3e4:D1, Task 11). */

/** Rejections written for the operator go back as ok:false; anything else is rethrown so instrument.ts redacts it. */
function operatorError(err: unknown) {
  if (err instanceof ScopeError) return text({ ok: false, error: err.message })
  if (!(err instanceof AppError) || !err.isOperational) throw err
  return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
}

const pesos = (cents: number) => `$${(cents / 100).toFixed(2)}`

export function registerSetDeviceCashRegisterTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'set_device_cash_register',
    'Choose the cash register (cash drawer) where ONE device of a venue collects cash: the main register ("Caja principal", cashRegisterId null), another register of the same venue (by its id), or "none" (the device does not handle cash; never for a card terminal). It applies from the NEXT sale: what was already collected stays in its register. A device running an old app version cannot move to another register (the user must update the app first); it can be set to "none", which applies once it updates. If the device already collected cash today in the register it leaves, the result says how much (pesos) so the user knows that money stays in that register\'s cash-out. By DEFAULT it only PREVIEWS the change (current → new): show it to the user and, after their OK, call again with confirm:true. This WRITES — requires cash-registers:manage and a connection with write permission.',
    {
      venueId: existingId().describe('Venue (must be in your scope)'),
      terminalId: existingId().describe('The device of that venue (see list_devices)'),
      cashRegisterId: existingId()
        .nullable()
        .optional()
        .describe('Id of another register of the same venue; null or omitted = the main register'),
      none: z.boolean().optional().describe('true = the device handles no cash ("Ninguna"); never for a card terminal'),
      confirm: z.boolean().optional().describe('Must be true to actually save; without it you get a preview'),
    },
    async ({ venueId, terminalId, cashRegisterId, none, confirm }) => {
      try {
        guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
        guard.requirePermission(PERMISO_ADMINISTRAR_CAJAS, venueId)
        requireWriteScopeAlways(scope, PERMISO_ADMINISTRAR_CAJAS, 'cambia la caja de un aparato')
        if (none && cashRegisterId) {
          return text({ ok: false, needsInput: true, question: '¿«Ninguna» (sin efectivo) o la caja indicada? No pueden ser las dos.' })
        }

        const aparato = await prisma.terminal.findFirst({
          where: { id: terminalId, venueId },
          select: {
            id: true,
            name: true,
            type: true,
            systemInfo: true,
            cashRegisterId: true,
            sinCaja: true,
            cashRegister: { select: { name: true } },
          },
        })
        if (!aparato) return text({ ok: false, error: 'Ese aparato no existe en este local.', code: 'TERMINAL_NOT_FOUND' })

        const destino = none ? ('NINGUNA' as const) : cashRegisterId ? { id: cashRegisterId } : ('PRINCIPAL' as const)
        if (!confirm) {
          const actual = cajaDeLaFicha(aparato)
          const nombreActual =
            actual.tipo === 'NINGUNA'
              ? NOMBRE_DE_NINGUNA
              : actual.tipo === 'EXTRA'
                ? (aparato.cashRegister?.name ?? '?')
                : NOMBRE_DE_LA_PRINCIPAL
          // Las mismas validaciones que el escritor: lo que se rechazaría al confirmar se rechaza ya aquí, con el mismo error.
          const nuevo = await resolverDestinoDeCaja(prisma, venueId, aparato, destino)
          const pendiente = nuevo.efectiva ? '' : ' Se aplica cuando actualice la app; mientras, sigue en «Caja principal».'
          return text({
            ok: false,
            requiresConfirmation: true,
            preview: { device: aparato.name, current: nombreActual, new: nuevo.cajaNombre, appliesNow: nuevo.efectiva },
            message: `«${aparato.name}» pasará de cobrar en «${nombreActual}» a «${nuevo.cajaNombre}», desde el siguiente cobro.${pendiente} Confirma con el operador; luego vuelve a llamar con confirm:true.`,
          })
        }

        const r = await setCajaDelAparato({
          venueId,
          terminalId: aparato.id,
          destino,
          actor: { staffId: scope.staffId, source: 'MCP', extra: await mcpProvenance(scope) },
        })
        const anterior = r.efectivoHoyEnLaAnterior
        let message =
          r.caja.tipo === 'NINGUNA'
            ? `«${aparato.name}» ya estaba en «Ninguna». Quedó como tu elección: abrir la caja no lo cambiará.`
            : `«${aparato.name}» ya cobraba en «${r.cajaNombre}». No cambié nada.`
        if (r.cambio) {
          message = `Listo: «${aparato.name}» cobra en «${r.cajaNombre}» desde el siguiente cobro.`
          if (!r.efectiva) message += ' Se aplica cuando actualice la app; mientras, sigue en «Caja principal».'
          if (anterior) {
            message += ` Hoy ya cobró ${pesos(anterior.cents)} en efectivo en «${anterior.cajaNombre}»: ese dinero se queda en el corte de «${anterior.cajaNombre}».`
          }
        }
        return text({
          ok: true,
          changed: r.cambio,
          cashRegisterId: r.caja.tipo === 'EXTRA' ? r.caja.id : null,
          cashRegisterName: r.cajaNombre,
          none: r.caja.tipo === 'NINGUNA',
          appliesNow: r.efectiva,
          ...(anterior ? { cashCollectedTodayInPrevious: { amount: anterior.cents / 100, register: anterior.cajaNombre } } : {}),
          message,
        })
      } catch (err) {
        return operatorError(err)
      }
    },
  )
}
