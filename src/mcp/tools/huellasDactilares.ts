import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateTime } from 'luxon'
import { z } from 'zod'
import { StaffRole } from '@prisma/client'
import { exigirRangoSobreMiembro } from '@/services/access/rangoEnLaSucursal'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { existingId } from '@/schemas/common/existingId.schema'
import { operationHash } from '@/utils/operationHash'
import { quienAutoriza, quitarPlantillaDactilar, TOPE_POR_SUCURSAL } from '@/services/mobile/dactilar/plantillaDactilar.service'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'

/**
 * Huella en lugar del PIN (hz:45c542ef:D1): ver y quitar las huellas del POS. Sólo modo libre (`/mcp`): no está en
 * `src/mcp/directory/catalog.ts`. Registrar una huella NO va por aquí (necesita el dedo y el PIN de la persona en la caja).
 * 🔴 La plantilla nunca sale por el MCP: ninguna consulta la selecciona.
 */

const MENSAJES_NO_QUITO = {
  'ya-no-estaba': 'Esa persona ya no tiene una huella registrada en este local. No quité nada.',
  cambio: 'La huella cambió desde que la viste (se registró otra). No quité nada; vuelve a consultar con list_fingerprints.',
} as const

const cuando = (d: Date | null, tz: string) =>
  d ? DateTime.fromJSDate(d).setZone(tz).setLocale('es-MX').toFormat("d 'de' LLLL 'de' yyyy, HH:mm") : 'fecha desconocida'

/** Un rechazo escrito para el operador sale como ok:false; todo lo demás se relanza y `instrument.ts` lo tapa. */
function operatorError(err: unknown) {
  if (!(err instanceof AppError) || !err.isOperational) throw err
  return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
}

export function registerFingerprintTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_fingerprints',
    'List who has a fingerprint registered in ONE venue you can access, to enter the point-of-sale with it instead of the PIN: person, role, when it was registered (venue time), who registered it, and its revision (remove_fingerprint needs it). Only current fingerprints; the fingerprint data itself is never returned. Read-only — requires teams:read.',
    {
      venueId: existingId().describe('Venue (must be in your scope)'),
    },
    async ({ venueId }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:read', venueId)

      const where = { ...base, quitadaAt: null }
      const [filas, total, venue] = await Promise.all([
        prisma.plantillaDactilar.findMany({
          where,
          orderBy: [{ registradaAt: 'desc' }, { id: 'desc' }],
          take: TOPE_POR_SUCURSAL,
          select: {
            staffVenueId: true,
            revision: true,
            registradaAt: true,
            registradaPorNombre: true,
            staffVenue: { select: { role: true, staff: { select: { firstName: true, lastName: true } } } },
          },
        }),
        prisma.plantillaDactilar.count({ where }),
        prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }),
      ])
      const tz = venue?.timezone ?? 'America/Mexico_City'
      return text({
        total,
        shown: filas.length,
        // El alta ya topa las vigentes por sucursal; si algún día hay más, se dice en vez de cortar en silencio.
        ...(total > filas.length ? { truncated: true } : {}),
        huellas: filas.map(f => ({
          staffVenueId: f.staffVenueId,
          name: `${f.staffVenue.staff.firstName} ${f.staffVenue.staff.lastName}`.trim(),
          role: f.staffVenue.role,
          revision: f.revision,
          registeredAt: f.registradaAt,
          registeredAtLocal: cuando(f.registradaAt, tz),
          registeredBy: f.registradaPorNombre,
        })),
      })
    },
  )

  server.tool(
    'remove_fingerprint',
    "Remove the registered fingerprint of ONE team member in a venue you can access, so they go back to entering the point-of-sale with their PIN (it can be registered again later at a register). It needs the person's staffVenueId and the revision returned by list_fingerprints: if the fingerprint changed since, nothing is removed. By DEFAULT this only PREVIEWS (person, when and by whom it was registered): show it to the user and, after their OK, call again with confirm:true. This WRITES — requires teams:update.",
    {
      venueId: existingId().describe('Venue (must be in your scope)'),
      staffVenueId: existingId().describe('The team member, as returned by list_fingerprints (staffVenueId)'),
      revision: z
        .string({ required_error: 'Falta la revisión de la huella que viste.' })
        .cuid({ message: 'La revisión no es válida: usa la que devuelve list_fingerprints.' })
        .describe('Revision of the fingerprint you saw in list_fingerprints; only that exact one is removed'),
      expectedSourceFingerprint: z.string().optional().describe('Huella exacta devuelta por la vista previa'),
      confirm: z.boolean().optional().describe('Must be true to actually remove; without it you get a preview'),
    },
    async ({ venueId, staffVenueId, revision, confirm }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:update', venueId) // write gate (per-venue role + mcp:write)

      try {
        const fila = await prisma.plantillaDactilar.findFirst({
          where: { ...base, staffVenueId },
          select: {
            id: true,
            revision: true,
            cambio: true,
            quitadaAt: true,
            registradaAt: true,
            registradaPorNombre: true,
            venue: { select: { timezone: true } },
            staffVenue: { select: { role: true, staff: { select: { firstName: true, lastName: true } } } },
          },
        })
        const nombre = fila ? `${fila.staffVenue.staff.firstName} ${fila.staffVenue.staff.lastName}`.trim() : null

        // A alguien de rango mayor no se le pide confirmar algo que el servicio va a rechazar (hz:4f44541a:D3).
        await exigirRangoSobreMiembro(
          venueId,
          staffVenueId,
          scope.perVenueAccess.get(venueId)?.role as StaffRole | undefined,
          scope.staffId,
        )

        if (!confirm) {
          // La misma respuesta que daría el servicio, sin pedir confirmar algo que ya no es lo que se vio.
          const motivo = !fila || fila.quitadaAt ? 'ya-no-estaba' : fila.revision !== revision ? 'cambio' : null
          if (motivo) return text({ ok: false, quitada: false, motivo, message: MENSAJES_NO_QUITO[motivo] })
          const vigente = fila!
          const registradaEl = cuando(vigente.registradaAt, vigente.venue.timezone)
          return text({
            ok: false,
            requiresConfirmation: true,
            // La revisión ya ata lo que se confirma; esta huella además lo liga al estado exacto que se vio.
            expectedSourceFingerprint: operationHash({ id: vigente.id, staffVenueId, revision: vigente.revision, cambio: vigente.cambio }),
            preview: {
              member: nombre,
              role: vigente.staffVenue.role,
              revision: vigente.revision,
              registeredAt: vigente.registradaAt,
              registeredAtLocal: registradaEl,
              registeredBy: vigente.registradaPorNombre,
            },
            message: `Esto QUITARÁ la huella de ${nombre}, registrada el ${registradaEl} por ${vigente.registradaPorNombre ?? 'alguien del equipo'}. Desde ahora entrará con su PIN en todas las cajas de este local; para usar huella otra vez habrá que registrarla de nuevo. Confirma con el operador y vuelve a llamar con confirm:true.`,
          })
        }

        // El servicio es la autoridad: con su candado compara la revisión y contesta `cambio` o `ya-no-estaba` sin escribir.
        const r = await quitarPlantillaDactilar({
          venueId,
          staffVenueId,
          revision,
          // Quien tiene la conexión, en ESTA sucursal (null si sólo es dueña por la organización y no tiene ficha aquí).
          quitadaPorStaffVenueId: await quienAutoriza({ venueId, staffId: scope.staffId }),
          // …y la bitácora la nombra igual aunque no tenga ficha aquí (nunca `staffId: null` con el actor conocido).
          actorStaffId: scope.staffId,
          // A alguien de rango mayor no (hz:4f44541a:D3): el rol de la conexión en esta sucursal.
          rolDeQuienQuita: scope.perVenueAccess.get(venueId)?.role as StaffRole | undefined,
          por: 'mcp',
        })
        if (!r.quitada) return text({ ok: false, ...r, message: MENSAJES_NO_QUITO[r.motivo] })

        await auditMcpWrite(scope, {
          action: 'DACTILAR_QUITADA_MCP',
          entity: 'PlantillaDactilar',
          entityId: fila?.id ?? staffVenueId,
          venueId,
          data: { staffVenueId, revision, member: nombre },
        })
        return text({
          ok: true,
          ...r,
          message: `Listo: quité la huella de ${nombre ?? 'esa persona'}. Desde ahora entra con su PIN; para usar huella otra vez hay que registrarla de nuevo en una caja con el lector activado.`,
        })
      } catch (err) {
        return operatorError(err)
      }
    },
  )
}
