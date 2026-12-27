import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from '../scope'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { createGuard } from '../guard'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { cayoEnOtro } from '../loQueSeVio'
import prisma from '@/utils/prismaClient'
import { obtenerAutomatizacion, cambiarEstadoAutomatizacion } from '@/services/marketing/birthdayAutomation.service'
import { cumpleanosAFelicitar, fechasPendientes } from '@/services/marketing/birthdaySchedule'
import { hoyEnElVenue } from '@/services/marketing/birthdaySweep.service'
import { renderizarBloques } from '@/services/marketing/campaignRenderer'
import type { BloqueCampana } from '@/services/marketing/campaignBlocks'
import { conAvanceReal } from '@/services/marketing/campaignProgress.service'

/**
 * Campañas de correo de un negocio a SUS clientes (promociones y felicitación de
 * cumpleaños). NO confundir con el Marketing de superadmin, que es Avoqado → los venues.
 *
 * 🔴 Permiso `marketing:manage` para leer, NO `marketing:read`: ése lo tienen roles de PISO
 * (cajero, mesero) para ver el aviso de privacidad, y con él verían todos los borradores y
 * el conteo de audiencia de cada campaña. Es el mismo gate que las rutas del dashboard.
 *
 * 🔴 Lo que este archivo NO expone, a propósito: **mandar una campaña**. Es irreversible y
 * le llega a miles de clientes; un LLM interpretando una petición vaga no debe poder
 * dispararlo ni con confirmación. Se manda desde el dashboard, donde el humano ve el número
 * de destinatarios antes de apretar. Sí se expone encender/pausar la felicitación, que es
 * reversible y es justo lo que alguien quiere hacer con prisa cuando algo sale mal.
 */
/** Las que quedaron sin salir mientras estuvo apagada: el barrido las manda juntas al encenderla (`fechasPendientes`). */
async function pendientesAlEncender(
  venueId: string,
  { lastEvaluatedLocalDate: desde, daysBefore }: { lastEvaluatedLocalDate: string | null; daysBefore: number },
) {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const hoy = hoyEnElVenue(venue?.timezone, new Date())
  const fechas = hoy ? fechasPendientes({ desde, hoy, daysBefore }) : []
  if (fechas.length < 2) return '' // sólo la de hoy, como cualquier día
  const [primera, ultima] = [fechas[0], fechas[fechas.length - 1]].map(f => cumpleanosAFelicitar(f, daysBefore))
  return ` Al encenderla salen de una vez las de quienes cumplen del ${primera} al ${ultima}, si no se les mandó.`
}

export function registerCampaignTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_customer_campaigns',
    'Email CAMPAIGNS a venue sent (or is preparing) to ITS OWN customers — promotions, news, announcements: each with its name, subject, status (DRAFT/SENT/…), who it went to, and how many went out (accepted by the email provider and not bounced — not a confirmed inbox delivery), failed (bounced, spam or out of retries) or were skipped. Answers "¿qué campañas de correo he mandado? ¿cuántos correos salieron? ¿tengo borradores sin mandar?". This is the venue→its customers lane, NOT Avoqado→venues. Pass venueId. Requires marketing:manage.',
    {
      venueId: z.string().describe('Venue whose campaigns to list (must be in your scope)'),
      limit: z.number().int().positive().max(50).optional().describe('Max campaigns (default 20, newest first)'),
    },
    async ({ venueId, limit }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('marketing:manage', venueId, 'read')

      const take = limit ?? 20
      const [filas, total] = await Promise.all([
        prisma.customerCampaign.findMany({
          where: { venueId },
          // 🔴 `select` acotado: sin él viajarían `htmlBody`/`textBody` — el correo entero de
          // cada campaña — por una lista que sólo necesita nombres y contadores.
          select: {
            id: true,
            name: true,
            subject: true,
            status: true,
            audience: true,
            totalRecipients: true,
            // Los contadores de la fila nacen en 0 y nadie los sube: salen de los envíos (D37).
            createdAt: true,
          },
          // Desempate único: con `skip`/`take` sobre `createdAt` solo, dos campañas creadas
          // en el mismo instante pueden salir dos veces o desaparecer.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        }),
        prisma.customerCampaign.count({ where: { venueId } }),
      ])
      const items = await conAvanceReal(venueId, filas)

      return text({
        venueId,
        count: items.length,
        total,
        campaigns: items.map(c => ({
          id: c.id,
          nombre: c.name,
          asunto: c.subject,
          estado: c.status,
          audiencia: c.audience,
          destinatarios: c.totalRecipients,
          // Nombre de siempre (lo leen clientes viejos): cuenta los que SALIERON y no rebotaron.
          entregados: c.sentCount,
          fallidos: c.failedCount,
          omitidos: c.skippedCount,
          creada: c.createdAt,
        })),
      })
    },
  )

  server.tool(
    'birthday_automation_status',
    'The venue\'s automatic BIRTHDAY greeting: whether it is on or paused (or never set up at all — three different things), how many days ahead it goes out, its subject, and the last civil date the sweep evaluated. Answers "¿tengo prendida la felicitación de cumpleaños? ¿con cuántos días de anticipación sale? ¿está corriendo?". Pass venueId. Requires marketing:manage.',
    { venueId: z.string().describe('Venue to check (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('marketing:manage', venueId, 'read')

      const a = await obtenerAutomatizacion(venueId)
      if (!a) {
        // 🔴 «Nunca configurada» NO es lo mismo que «pausada», y decirlo importa: la
        // respuesta guía acciones distintas.
        return text({
          venueId,
          configurada: false,
          estado: 'SIN_CONFIGURAR',
          mensaje: 'Este negocio nunca ha configurado la felicitación de cumpleaños. Se configura en Clientes → Campañas.',
        })
      }

      return text({
        venueId,
        configurada: true,
        estado: a.status, // ACTIVE | PAUSED
        encendida: a.status === 'ACTIVE',
        asunto: a.subject,
        diasDeAntelacion: a.daysBefore,
        // Fecha CIVIL del venue, no un instante: un cumpleaños ocurre un día.
        ultimaFechaEvaluada: a.lastEvaluatedLocalDate,
      })
    },
  )

  server.tool(
    'set_birthday_automation',
    'Turn the venue\'s automatic BIRTHDAY greeting ON or OFF. Does NOT touch its content — only whether it runs. Turning it ON requires marketing:send (it authorizes recurring emails to the venue\'s customers); pausing only needs marketing:manage, because stopping something must never be harder than starting it. Two-step: call without confirm to see what would change, then confirm:true. Answers "prende/pausa la felicitación de cumpleaños".',
    {
      venueId: z.string().describe('Venue to change (must be in your scope)'),
      activa: z.boolean().describe('true = turn it on, false = pause it'),
      confirm: z.boolean().optional().describe('Set to true to actually apply the change'),
    },
    async ({ venueId, activa, confirm }) => {
      guard.venueFilter(venueId)
      // 🔴 El permiso depende de la dirección del cambio, igual que en la ruta HTTP:
      // encender autoriza envíos recurrentes; pausar es parar, y parar nunca puede ser más
      // difícil que arrancar.
      guard.requirePermission(activa ? 'marketing:send' : 'marketing:manage', venueId)
      // 🔴 Y el scope OAuth de ESCRITURA, sin depender del interruptor de despliegue. El guard
      // general (`enforceWriteScope`) es observar-y-permitir a propósito, así que sin esta línea
      // un token de SÓLO LECTURA podía encender la felicitación —o apagarla en silencio—: medido
      // en el /full-testing del 2026-09-07. Encenderla autoriza correos recurrentes que paga
      // Avoqado y que gastan la reputación del subdominio de marketing, COMPARTIDO entre todos
      // los negocios; eso no es un riesgo de despliegue, es un agujero. Mismo criterio que la
      // nómina en `staff.ts` y las sesiones de terminal en `terminals.ts`.
      requireWriteScopeAlways(
        scope,
        activa ? 'marketing:send' : 'marketing:manage',
        activa ? 'enciende correos recurrentes a los clientes del negocio' : 'apaga los correos automáticos del negocio',
      )

      const actual = await obtenerAutomatizacion(venueId)
      if (!actual) {
        return text({
          ok: false,
          error: 'Este negocio nunca ha configurado la felicitación de cumpleaños; primero hay que escribirla en Clientes → Campañas.',
        })
      }

      const estabaEncendida = actual.status === 'ACTIVE'
      if (estabaEncendida === activa) {
        return text({ ok: true, sinCambios: true, estado: actual.status, mensaje: 'Ya estaba así; no se cambió nada.' })
      }

      // Lo que saldrá es lo guardado: si alguien lo cambió mientras se leía, es otro correo. Al apagar no se enseña, y nada debe frenarlo.
      const otro = activa && cayoEnOtro([actual.subject, actual.contentBlocks, actual.daysBefore])
      if (otro) return otro
      if (!confirm) {
        const pendientes = activa ? await pendientesAlEncender(venueId, actual) : ''
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            negocio: venueId,
            ...(activa && { asunto: actual.subject, texto: renderizarBloques(actual.contentBlocks as unknown as BloqueCampana[]).text }),
            de: actual.status,
            a: activa ? 'ACTIVE' : 'PAUSED',
            efecto: activa
              ? `Se empezará a mandar la felicitación sola, ${actual.daysBefore} días antes del cumpleaños de cada cliente que dio su permiso.${pendientes}`
              : 'Dejará de mandarse la felicitación. Lo ya encolado que aún no ha salido se omite.',
          },
          mensaje: activa
            ? 'Enséñale al operador el asunto y el texto que se mandarán; si está de acuerdo, vuelve a llamar con confirm:true.'
            : 'Vuelve a llamar con confirm:true para aplicarlo.',
        })
      }

      const resultado = await cambiarEstadoAutomatizacion(venueId, activa, scope.staffId)
      if (!resultado) return text({ ok: false, error: 'No se encontró la felicitación de ese negocio.' })

      await auditMcpWrite(scope, {
        action: activa ? 'BIRTHDAY_AUTOMATION_ENABLED' : 'BIRTHDAY_AUTOMATION_DISABLED',
        entity: 'BirthdayAutomation',
        entityId: resultado.id,
        venueId,
        data: { de: actual.status, a: resultado.status },
      })

      return text({ ok: true, estado: resultado.status, encendida: resultado.status === 'ACTIVE' })
    },
  )
}
