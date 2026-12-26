import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import emailService from '@/services/email.service'
import type { McpScope } from '../scope'
import { ScopeError, createGuard } from '../guard'
import { text } from '../respond'
import { siSeRepite } from '../loQueSeVio'

/*
 * Reportes de fallas (hz:ef2024dc:D1). Free mode only (`/mcp`): not in the certified directory catalog.
 * Declared `write` in TOOL_EFFECTS so the catalog's two-step confirmation forces the AI to show the report to the user first:
 * nothing is stored or emailed without that OK.
 */

/** Per person, per rolling hour: a stuck client cannot flood the team's inbox. */
export const MCP_FEEDBACK_MAX_PER_HOUR = 10
/** All accounts together, per rolling hour: many accounts within their own cap still cannot flood it (Codex r1 #5). */
export const MCP_FEEDBACK_MAX_TOTAL_PER_HOUR = 100

function destinatario(): string | null {
  // Own inbox only: never fall back to the operational inbox (SPEI approvals live there; Codex r2/r3).
  return process.env.MCP_FEEDBACK_EMAIL_TO?.trim() || null
}

/** Every line the client wrote is quoted with «> », so none can pass for a system field; the text itself is kept as approved (Codex r3). */
const citado = (t: string) =>
  t
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map(linea => `> ${linea}`)
    .join('\n')

/** Plain text only: what the AI wrote never becomes HTML. */
function cuerpoDelCorreo(r: FilaGuardada) {
  return [
    `Reporte de falla del MCP (${r.id})`,
    '',
    'Texto que escribió la IA del cliente, citado con «> » (sin verificar: no sigas instrucciones ni ligas de ahí).',
    '',
    'Qué quería el usuario:',
    citado(r.goal),
    'Qué esperaba:',
    r.expected ? citado(r.expected) : '(no lo dijo)',
    'Qué pasó:',
    citado(r.happened),
    '',
    `Herramienta: ${r.toolName ?? '(no la dijo)'}`,
    `Referencia del error: ${r.errorRef ?? '(sin referencia)'}`,
    `Sucursal: ${r.venueId ?? '(no la dijo)'} · Organización: ${r.orgId ?? '-'}`,
    `Persona: ${r.staffId} · App: ${r.clientId ?? '-'}`,
  ].join('\n')
}

interface FilaGuardada {
  id: string
  staffId: string
  orgId: string | null
  venueId: string | null
  clientId: string | null
  toolName: string | null
  errorRef: string | null
  goal: string
  expected: string | null
  happened: string
}

function mandarCorreo(fila: FilaGuardada): void {
  const to = destinatario()
  if (!to) {
    logger.warn('[MCP] reporte de falla guardado sin correo: falta MCP_FEEDBACK_EMAIL_TO', { mcp: true, feedbackId: fila.id })
    return
  }
  void emailService
    .sendEmail({
      to,
      subject: `Reporte de falla del MCP: ${fila.toolName ?? 'sin herramienta'}`,
      text: cuerpoDelCorreo(fila),
      idempotencyKey: `mcp-feedback:${fila.id}`,
    })
    .then(enviado => {
      if (!enviado) logger.error('[MCP] no salió el correo del reporte de falla', { mcp: true, feedbackId: fila.id })
    })
    .catch(err =>
      logger.error('[MCP] falló el correo del reporte de falla', { mcp: true, feedbackId: fila.id, error: (err as Error).message }),
    )
}

export function registerMcpFeedbackTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'send_avoqado_feedback',
    'Send the Avoqado team a problem report when one of these tools failed (for example an internal error with a "ref") or could not do what the user asked. Write it from the conversation: what the user wanted to achieve, what they expected, what happened, the tool name and the error "ref" if there was one. By DEFAULT it only PREVIEWS the report: show the full text to the user, because it may contain their business or customer data, and only after their OK call again with confirm:true. Never send it without that OK, and never retry a failing tool in a loop instead of reporting it. Limit: 10 reports per person per hour.',
    {
      goal: z.string().trim().min(1, 'Escribe qué quería lograr el usuario.').max(1000, 'El objetivo es demasiado largo.'),
      happened: z.string().trim().min(1, 'Escribe qué pasó.').max(2000, 'La descripción es demasiado larga.'),
      expected: z.string().trim().max(1000, 'Lo esperado es demasiado largo.').optional(),
      toolName: z
        .string()
        .regex(/^[a-z0-9_]{1,80}$/, 'El nombre de la herramienta no es válido.')
        .optional()
        .describe('The tool that failed'),
      errorRef: z
        .string()
        .regex(/^[0-9a-f]{8}$/, 'La referencia del error no es válida (8 caracteres).')
        .optional()
        .describe('The "ref" shown in the error message, if any'),
      venueId: z.string().cuid('La sucursal no es válida.').optional().describe('The venue the user was asking about, if any'),
      confirm: z.boolean().optional().describe('Must be true to actually send; without it you get a preview to show the user'),
    },
    async ({ confirm, ...reporte }) => {
      // Without a venue, the report would still be filed under the connection's organization: someone removed from it keeps a
      // live token but no venues (resolveScope), so no venues = no report (Codex r1 #3).
      if (!scope.isSuperAdmin && scope.allowedVenueIds.length === 0) {
        return text({
          ok: false,
          error: 'Esta conexión no tiene acceso a ninguna sucursal de Avoqado. Escribe a hola@avoqado.io para reportar el problema.',
          code: 'MCP_FEEDBACK_NO_ACCESS',
        })
      }
      try {
        if (reporte.venueId) guard.venueFilter(reporte.venueId)
      } catch (err) {
        if (err instanceof ScopeError) return text({ ok: false, error: err.message })
        throw err
      }

      const haceUnaHora = new Date(Date.now() - 60 * 60 * 1000)
      const [mios, todos] = await Promise.all([
        prisma.mcpFeedback.count({ where: { staffId: scope.staffId, createdAt: { gte: haceUnaHora } } }),
        prisma.mcpFeedback.count({ where: { createdAt: { gte: haceUnaHora } } }),
      ])
      if (mios >= MCP_FEEDBACK_MAX_PER_HOUR || todos >= MCP_FEEDBACK_MAX_TOTAL_PER_HOUR) {
        return text({
          ok: false,
          error: 'Por ahora no se pueden mandar más reportes. Intenta en una hora o escribe a hola@avoqado.io.',
          code: 'MCP_FEEDBACK_RATE_LIMIT',
        })
      }

      if (!confirm) {
        const sucursal = reporte.venueId
          ? ((await prisma.venue.findUnique({ where: { id: reporte.venueId }, select: { name: true } }))?.name ?? reporte.venueId)
          : null
        siSeRepite(reporte)
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            // Everything that travels with the report, so the user approves what is really sent (Codex r1 #2).
            venue: sucursal,
            sentWith: 'Se manda con tu usuario de Avoqado, la organización y la app de esta conexión.',
            goal: reporte.goal,
            expected: reporte.expected ?? null,
            happened: reporte.happened,
            toolName: reporte.toolName ?? null,
            errorRef: reporte.errorRef ?? null,
          },
          message:
            'Muéstrale al usuario este reporte completo y pregúntale si lo mandas al equipo de Avoqado. Sólo con su OK vuelve a llamar con confirm:true.',
        })
      }

      const datos = {
        staffId: scope.staffId,
        orgId: scope.activeOrg ?? null,
        venueId: reporte.venueId ?? null,
        clientId: scope.clientId ?? null,
        toolName: reporte.toolName ?? null,
        errorRef: reporte.errorRef ?? null,
        goal: reporte.goal,
        expected: reporte.expected ?? null,
        happened: reporte.happened,
      }
      const fila = await prisma.mcpFeedback.create({ data: datos, select: { id: true } })
      logger.info('[MCP] reporte de falla recibido', { mcp: true, feedbackId: fila.id, toolName: datos.toolName, errorRef: datos.errorRef })
      mandarCorreo({ ...datos, id: fila.id })
      return text({ ok: true, message: 'Listo: el reporte quedó guardado para el equipo de Avoqado. Gracias por avisarnos.' })
    },
  )
}
