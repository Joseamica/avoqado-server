import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { moduleService, MODULE_CODES } from '@/services/modules/module.service'
import { hasPermission } from '@/services/access/access.service'
import { esSupervisorOMasDeLaOrganizacion } from '@/services/access/supervisorDeLaOrganizacion'
import { listarCelularesDeCampo } from '@/services/tpv/campo/celular/celularesDeLaOrganizacion.service'
import { generarCodigos } from '@/services/tpv/campo/celular/codigoDeCelular.service'
import { celularADesvincular, desvincularCelular } from '@/services/tpv/campo/celular/desvincularCelular.service'
import { listarRetenidos, resolverRetenido, revisarRetenido } from '@/services/tpv/campo/celular/graciaDelCelular.service'
import { esPromotorDeCampo, sucursalesConCampo } from '@/services/tpv/campo/celular/personasDeCampo'
import { aLas, loQuePaso, loQueSeAutoriza } from '../envioRetenido'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

const SERIALIZED_OFF_MSG = 'El inventario serializado no está activo en este local (módulo SERIALIZED_INVENTORY apagado).'
const NO_SUPERVISOR_MSG = 'Se requiere rol de supervisor o superior en la organización.'
const SIN_INVENTARIO_MSG = 'Esta organización no tiene inventario serializado'
const PAGE_SIZE = 25
/** Va aparte del mensaje, que es para la persona. */
const PIDE_EL_SI = 'Muéstrale el mensaje a la persona y, si dice que sí, vuelve a llamar con confirm:true.'
const cualCelular = (c: { marca: string | null; modelo: string | null }) => {
  const aparato = [c.marca, c.modelo].filter(Boolean).join(' ')
  return aparato ? ` (${aparato})` : ''
}

const ACCIONES = ['GENERAR_CODIGO', 'DESVINCULAR', 'APLICAR_RETENIDO', 'DESCARTAR_RETENIDO'] as const

export function registerCelularesDeCampoTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  /**
   * Alcance, módulo, permiso y supervisor; devuelve la organización y las sucursales del alcance (S3): las de la conexión,
   * de esta organización, donde tiene el permiso de equipo. Nada de fuera de ellas se lee ni se toca.
   */
  async function entrar(venueId: string, permiso: 'teams:read' | 'teams:update') {
    guard.venueFilter(venueId) // ScopeError si el venue no es del alcance
    if (!(await moduleService.isModuleEnabled(venueId, MODULE_CODES.SERIALIZED_INVENTORY))) {
      return { rechazo: text({ ok: false, moduleRequired: true, error: SERIALIZED_OFF_MSG }) }
    }
    guard.requirePermission(permiso, venueId) // en escritura también exige mcp:write
    const organizationId = scope.perVenueAccess.get(venueId)?.organizationId
    if (!organizationId) return { rechazo: text({ ok: false, error: 'No pude resolver la organización de este venue.' }) }
    if (!(await esSupervisorOMasDeLaOrganizacion({ userId: scope.staffId }, organizationId))) {
      return { rechazo: text({ ok: false, error: NO_SUPERVISOR_MSG }) }
    }
    const venueIds = scope.allowedVenueIds.filter(v => {
      const acceso = scope.perVenueAccess.get(v)
      return !!acceso && acceso.organizationId === organizationId && hasPermission(acceso, permiso)
    })
    return { organizationId, venueIds }
  }

  server.tool(
    'promoter_phones',
    'Field-app phones of the org promoters (PlayTelecom "App de campo"): per promoter, whether they have no phone, an unused activation code, or an active linked phone (brand/model/app version, last seen, uploads pending), plus counts per state. Filter by name (q) or estado SIN_CELULAR | CODIGO_SIN_USAR | ACTIVO. Paginated (25 per page). Only for venues with the SERIALIZED_INVENTORY module; supervisor or above. Answers "¿quién ya activó su celular?".',
    {
      venueId: z.string().describe('A venue of the org (must be in your scope) — used for the module gate and to resolve the org'),
      q: z.string().optional().describe('Promoter name or phone to search'),
      estado: z.enum(['SIN_CELULAR', 'CODIGO_SIN_USAR', 'ACTIVO']).optional().describe('Only promoters in this state'),
      page: z.number().int().min(1).optional().describe('Page, starting at 1'),
    },
    async ({ venueId, q, estado, page }) => {
      const e = await entrar(venueId, 'teams:read')
      if (e.rechazo) return e.rechazo
      const r = await listarCelularesDeCampo(e.organizationId!, { q, estado, page: page ?? 1, pageSize: PAGE_SIZE }, e.venueIds)
      return text({ ok: true, page: page ?? 1, pageSize: PAGE_SIZE, ...r, ...(!r.disponible && { message: SIN_INVENTARIO_MSG }) })
    },
  )

  server.tool(
    'promoter_phone_held_uploads',
    'Uploads (sales, check-ins, custody, evidence) that a promoter phone sent after being unlinked and that are HELD for review (PENDIENTE / APLICANDO). Optionally for one promoter (staffId). Paginated (25 per page). Use manage_promoter_phone APLICAR_RETENIDO / DESCARTAR_RETENIDO to resolve one. Only for venues with the SERIALIZED_INVENTORY module; supervisor or above.',
    {
      venueId: z.string().describe('A venue of the org (must be in your scope)'),
      staffId: z.string().optional().describe('Only the held uploads of this promoter'),
      page: z.number().int().min(1).optional().describe('Page, starting at 1'),
    },
    async ({ venueId, staffId, page }) => {
      const e = await entrar(venueId, 'teams:read')
      if (e.rechazo) return e.rechazo
      const r = await listarRetenidos(
        e.organizationId!,
        { staffId, estado: ['PENDIENTE', 'APLICANDO'], page: page ?? 1, pageSize: PAGE_SIZE },
        e.venueIds,
      )
      return text({ ok: true, page: page ?? 1, pageSize: PAGE_SIZE, ...r })
    },
  )

  server.tool(
    'manage_promoter_phone',
    "Manage a promoter's field-app phone: GENERAR_CODIGO (new activation code for the promoter — returned to you, 7-day validity), DESVINCULAR (unlink the phone: it keeps a 24 h grace to upload what it had pending; with perdidoORobado:true — lost or stolen — nothing is applied on its own and everything it sends waits in held uploads; the PAX terminal of the same person is untouched), APLICAR_RETENIDO / DESCARTAR_RETENIDO (apply or discard one held upload, by retenidoId). Identify the promoter by staffId or by promoterName — an ambiguous name returns the candidates instead of guessing; DESVINCULAR also accepts celularId. Only for venues with the SERIALIZED_INVENTORY module; supervisor or above. By DEFAULT it only PREVIEWS; call again with confirm:true to apply. This WRITES — requires teams:update.",
    {
      venueId: z.string().describe('A venue of the org (must be in your scope)'),
      accion: z.enum(ACCIONES),
      staffId: z.string().optional().describe('Promoter staff id (GENERAR_CODIGO / DESVINCULAR)'),
      promoterName: z.string().optional().describe('Promoter name when the id is unknown'),
      celularId: z.string().optional().describe('Phone id (DESVINCULAR)'),
      perdidoORobado: z.boolean().optional().describe('DESVINCULAR: the phone was lost or stolen — the grace applies nothing on its own'),
      retenidoId: z.string().optional().describe('Held upload id (APLICAR_RETENIDO / DESCARTAR_RETENIDO)'),
      nota: z.string().max(500).optional().describe('Optional note for the audit trail (held uploads)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, accion, staffId, promoterName, celularId, perdidoORobado, retenidoId, nota, confirm }) => {
      const e = await entrar(venueId, 'teams:update')
      if (e.rechazo) return e.rechazo
      const organizationId = e.organizationId!
      const venueIds = e.venueIds!

      try {
        // --- retenidos: se identifican por su id ---
        if (accion === 'APLICAR_RETENIDO' || accion === 'DESCARTAR_RETENIDO') {
          if (!retenidoId) return text({ ok: false, error: 'Indica retenidoId.' })
          const aplicar = accion === 'APLICAR_RETENIDO'
          const que = aplicar ? 'APLICAR' : 'DESCARTAR'
          const visto = await revisarRetenido({ retenidoId, organizationId, accion: que, venueIds })
          const message = loQueSeAutoriza(visto, que, nota)
          const otro = cayoEnOtro([visto.estado, message, visto.venta?.revision?.updatedAt ?? null])
          if (otro) return otro
          if (!confirm) {
            if (visto.estado === (aplicar ? 'APLICADO' : 'DESCARTADO') && !(visto.yaHecho && !aplicar))
              return text({
                ok: true,
                repetida: true,
                estado: visto.estado,
                message: `Ese envío de ${visto.persona} ya estaba ${aplicar ? 'aplicado' : 'descartado'}: no hay nada que cambiar.`,
              })
            return text({
              ok: false,
              requiresConfirmation: true,
              change: {
                accion,
                retenidoId,
                tipo: visto.tipo,
                promoter: visto.persona,
                sucursal: visto.sucursal.name,
                ...(visto.mando?.photoUrls && { fotos: visto.mando.photoUrls }),
                ...(visto.mando?.latitude != null && { ubicacion: { latitude: visto.mando.latitude, longitude: visto.mando.longitude } }),
              },
              message,
              instruction: PIDE_EL_SI,
            })
          }
          const r = await resolverRetenido({
            retenidoId,
            organizationId,
            accion: que,
            nota,
            porStaffId: scope.staffId,
            venueIds,
          })
          await auditMcpWrite(scope, {
            action: aplicar ? 'CAMPO_RETENIDO_APLICADO_MCP' : 'CAMPO_RETENIDO_DESCARTADO_MCP',
            entity: 'EnvioRetenidoDeCampo',
            entityId: retenidoId,
            venueId,
            organizationId,
            data: { estado: r.estado, repetida: r.repetida },
          })
          const paso = loQuePaso(visto, r)
          // El registro de la foto contesta siempre «se subió bien», también cuando la venta ya estaba aprobada y no se le agregó nada.
          const resultado = r.resultado as { message?: string } | undefined
          return text({ ok: true, ...r, ...(resultado?.message && { resultado: { ...resultado, message: paso } }), message: paso })
        }

        // --- celular: se identifica la persona (id o nombre) ---
        let personaId = staffId ?? null
        let personaNombre: string | null = null
        if (personaId) {
          // El nombre para la vista previa, y sólo de alguien con una sucursal dentro del alcance (S3, S12).
          const p = await prisma.staff.findFirst({
            where: { id: personaId, venues: { some: { venueId: { in: venueIds } } } },
            select: { firstName: true, lastName: true },
          })
          if (!p) return text({ ok: false, error: 'No encontré a ese promotor en las sucursales de tu alcance.' })
          personaNombre = `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim()
        } else if (!(accion === 'DESVINCULAR' && celularId)) {
          if (!promoterName)
            return text({ ok: false, error: 'Indica staffId, promoterName' + (accion === 'DESVINCULAR' ? ' o celularId.' : '.') })
          const { items } = await listarCelularesDeCampo(organizationId, { q: promoterName, page: 1, pageSize: 10 }, venueIds)
          if (items.length === 0) return text({ ok: false, error: `No encontré un promotor "${promoterName}" en esta organización.` })
          if (items.length > 1) {
            // resolve-don't-guess: se devuelven los candidatos y se frena
            return text({
              ok: false,
              ambiguous: true,
              candidates: items.map(i => ({ staffId: i.staffId, name: i.nombre })),
              error: `"${promoterName}" coincide con más de un promotor: indica staffId.`,
            })
          }
          personaId = items[0].staffId
          personaNombre = items[0].nombre
        }

        const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
        if (accion === 'GENERAR_CODIGO') {
          const [esPromotor, codigo, vinculado] = await Promise.all([
            sucursalesConCampo(organizationId).then(ids =>
              esPromotorDeCampo(personaId!, organizationId, new Set(ids.filter(id => venueIds.includes(id)))),
            ),
            prisma.codigoDeCelular.findFirst({
              where: { organizationId, staffId: personaId!, usadoAt: null, anuladoAt: null, expiraAt: { gt: new Date() } },
              select: { updatedAt: true },
            }),
            prisma.celularDeCampo.findFirst({
              where: { organizationId, staffIdVinculado: personaId! },
              select: { id: true, marca: true, modelo: true },
            }),
          ])
          const otro = cayoEnOtro([personaId, codigo?.updatedAt ?? null, vinculado?.id ?? null])
          if (otro) return otro
          const noEsPromotor = {
            ok: false,
            error: `${personaNombre} no vende en una tienda con inventario serializado: no se le genera código.`,
          }
          if (!confirm) {
            if (!esPromotor) return text(noEsPromotor)
            siSeRepite({ sin: ['staffId', 'promoterName'] })
            return text({
              ok: false,
              requiresConfirmation: true,
              change: { accion, staffId: personaId, promoter: personaNombre },
              message: [
                `Se genera un código para que ${personaNombre} active su celular. Vale 7 días y sirve una sola vez.`,
                ...(codigo ? ['El código que tenía sin usar deja de servir.'] : []),
                ...(vinculado
                  ? [
                      `Su celular de ahora${cualCelular(vinculado)} sigue entrando hasta que active otro con este código; entonces deja de entrar.`,
                    ]
                  : []),
              ].join(' '),
              instruction: PIDE_EL_SI,
            })
          }
          const r = await generarCodigos({ organizationId, generadoPor: scope.staffId, staffIds: [personaId!], venueIds })
          await auditMcpWrite(scope, {
            action: 'CAMPO_CODIGO_GENERADO_MCP',
            entity: 'CodigoDeCelular',
            entityId: personaId!,
            venueId,
            organizationId,
            data: { omitidos: r.omitidos?.length ?? 0 }, // nunca el código
          })
          if (!r.generados.length) return text({ ...r, ...noEsPromotor })
          const [{ codigo: nuevo, expiraAt }] = r.generados
          return text({ ok: true, ...r, message: `El código de ${personaNombre} es ${nuevo}: vale hasta ${aLas(expiraAt, timezone)}.` })
        }

        // DESVINCULAR
        const suyo = celularId
          ? null
          : await prisma.celularDeCampo.findFirst({ where: { organizationId, staffIdVinculado: personaId }, select: { id: true } })
        const celular = celularId ?? suyo?.id
        const fila = celular ? await celularADesvincular({ celularId: celular, organizationId, venueIds }) : null
        // El aparato que se VIO y cómo estaba: entre medias pudo vincular otro, o ése ya se pudo desvincular o reportar perdido.
        const otro = cayoEnOtro([personaId, celular, fila?.staffIdVinculado ?? null, fila?.sinGracia])
        if (otro) return otro
        if (!fila || !celular) return text({ ok: false, error: 'Esa persona no tiene un celular vinculado.' })
        const cual = `el celular de ${fila.persona}${cualCelular(fila)}`
        if (!confirm) {
          if (personaId && fila.staffIdVinculado !== personaId)
            return text({ ok: false, error: `Ese celular no es de ${personaNombre}. Indica sólo la persona o sólo el celular.` })
          const yaEstaba = fila.staffIdVinculado === null
          if (yaEstaba && !(perdidoORobado && !fila.sinGracia))
            return text({
              ok: false,
              error: `${cual[0].toUpperCase()}${cual.slice(1)} ya estaba desvinculado desde ${aLas(fila.desvinculadoAt ?? new Date(), timezone)}: no hay nada que cambiar.`,
            })
          return text({
            ok: false,
            requiresConfirmation: true,
            change: { accion, celularId: celular, promoter: fila.persona, perdidoORobado: !!perdidoORobado },
            message: [
              yaEstaba
                ? `${cual[0].toUpperCase()}${cual.slice(1)} ya estaba desvinculado; se marca como perdido o robado.`
                : `Se desvincula ${cual}: ya no puede entrar con él.`,
              ...(fila.vistoAt
                ? [
                    `La última vez que se conectó, a ${aLas(fila.vistoAt, timezone)}, ${
                      fila.porSubir
                        ? `le faltaba subir ${fila.porSubir} ${fila.porSubir === 1 ? 'registro' : 'registros'}`
                        : 'no le faltaba subir nada'
                    }.`,
                  ]
                : []),
              perdidoORobado
                ? 'Lo que mande desde ahora no se registra solo: espera en Por revisar.'
                : 'Tiene 24 horas para subir lo que traiga pendiente.',
              ...(yaEstaba ? [] : ['Su terminal de cobro sigue igual.']),
            ].join(' '),
            instruction: PIDE_EL_SI,
          })
        }
        const r = await desvincularCelular({
          celularId: celular,
          organizationId,
          motivo: 'MCP',
          porStaffId: scope.staffId,
          perdidoORobado: perdidoORobado === true,
          venueIds,
        })
        await auditMcpWrite(scope, {
          action: 'CAMPO_CELULAR_DESVINCULADO_MCP',
          entity: 'CelularDeCampo',
          entityId: celular,
          venueId,
          organizationId,
          data: { yaEstaba: r.yaEstaba, perdidoORobado: r.perdidoORobado },
        })
        return text({
          ok: true,
          ...r,
          message: `${!r.yaEstaba ? 'Quedó desvinculado' : perdidoORobado ? 'Quedó marcado como perdido o robado' : 'Ya estaba desvinculado'} ${cual}. ${
            r.sinGracia
              ? 'Lo que mande desde ahora espera en Por revisar.'
              : `Puede subir lo que traía pendiente hasta ${aLas(r.graciaHasta, timezone)}.`
          }`,
        })
      } catch (err) {
        // Errores de negocio de los servicios (AppError con code): se devuelven como respuesta, no como caída, con sus datos
        // (NO_SE_PUDO_APLICAR trae `motivo` y `rechazo`, S12).
        const a = err as { message?: string; code?: string; statusCode?: number; details?: unknown }
        const datos = a.details && typeof a.details === 'object' && !Array.isArray(a.details) ? a.details : {}
        if (a.statusCode && a.statusCode < 500) return text({ ...datos, ok: false, error: a.message, code: a.code })
        throw err
      }
    },
  )
}
