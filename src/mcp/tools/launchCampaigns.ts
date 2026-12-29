import { registerHybridCampaignTools } from './hybridBilling'
import { registerHybridPricingTools } from './hybridPricing'
import { registerPlanOfferTools } from './planOffer'
/**
 * S11 — las campañas ligeras de lanzamiento, desde el MCP (spec 2026-09-17 § 3.9).
 *
 * 🔴 SOLO SUPERADMIN, con defensa doble: `registerAllTools` ni siquiera las registra para un
 * cliente, y cada handler vuelve a comprobarlo. Son fichas de PLATAFORMA (deciden cuánto se le
 * cobra a un negocio), no datos de un local.
 *
 * 🔴 Las escrituras van por `requireWriteScopeAlways`: un token de sólo lectura que puede
 * cambiar una oferta que se cobra con tarjeta es un agujero, no un riesgo de despliegue.
 *
 * Bitácora: estas tools de campañas de lanzamiento usan `logAction`; las de precios (`hybridPricing.ts`) usan `auditMcpWrite` con `venueId: null`.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { LaunchCampaignVertical } from '@prisma/client'
import type { McpScope } from '../scope'
import { cayoEnOtro, porQueNo } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import {
  createLaunchCampaign,
  endLaunchCampaign,
  exigirEstado,
  getLaunchCampaignDetail,
  listLaunchCampaigns,
  listRedemptions,
  pauseLaunchCampaign,
  toOfferRow,
  updateLaunchCampaign,
} from '@/services/launchCampaigns/launchCampaign.service'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { LAUNCH_CAMPAIGN_SELECT } from '@/services/launchCampaigns/launchCampaign.service'
import { activateLaunchCampaign, previewLaunchOffer } from '@/services/launchCampaigns/launchCampaignStripe.service'
import { launchOfferAvailability, type LaunchOfferUnavailableReason } from '@/services/launchCampaigns/launchOfferMath'
import { CAMPAIGN_CHANNEL_VALUES, CAMPAIGN_STATUS_VALUES, CAMPAIGN_VERTICAL_VALUES } from '@/services/launchCampaigns/launchCampaignEnums'
import { VIGENCIA_AL_REVES } from '@/services/launchCampaigns/launchCampaign.schema'
import { hybridOfferPreviewBody } from '@/services/launchCampaigns/hybridOffer.schema'
import { reviewHybridCampaignOffer } from '@/services/launchCampaigns/hybridCampaign.service'

const SOLO_AVOQADO = 'Solo Avoqado puede ver o cambiar las ofertas de lanzamiento.'

/** Las negativas de activar una oferta que la herramienta explica con su código (planes editables B1). */
const NEGATIVAS_DE_ACTIVAR = new Set(['LAUNCH_CAMPAIGN_PREVIEW_STALE', 'PLAN_OFFER_PENDING', 'PLAN_OFFER_STALE', 'PLAN_NOT_ON_SALE'])

/** Pesos con dos decimales, para que el texto que lee una persona no hable en centavos. */
const pesos = (cents: number) => `$${(cents / 100).toFixed(2)}`

/** Los nombres que ya usa el SUPERADMIN. */
const GIRO: Record<LaunchCampaignVertical, string> = {
  ALL: 'todos los giros',
  FOOD_SERVICE: 'Restaurantes',
  RETAIL: 'Tiendas',
  SERVICES: 'Servicios',
  HOSPITALITY: 'Hospedaje',
  ENTERTAINMENT: 'Entretenimiento',
}

const MOTIVO: Record<LaunchOfferUnavailableReason, string> = {
  NOT_STARTED: 'todavía no empieza',
  EXPIRED: 'ya venció',
  PAUSED: 'está en pausa',
  ENDED: 'ya terminó',
  SOLD_OUT: 'ya no le quedan lugares',
  NOT_PUBLISHED: 'no se ha publicado',
}

export function registerLaunchCampaignTools(server: McpServer, scope: McpScope): void {
  registerHybridCampaignTools(server, scope)
  registerHybridPricingTools(server, scope)
  registerPlanOfferTools(server, scope)
  server.tool(
    'preview_hybrid_offer',
    'Simula una oferta de plan, funciones específicas o paquete a elección. Valida cantidad, funciones ya incluidas, dependencias, precio total en pesos MXN y renovación. Con la vigencia (startsAt y endsAt) de una oferta de un solo producto, «overlaps» lista las promociones activas de ese producto cuya vigencia se traslapa, sin la campaña campaignId (es un aviso: no bloquea). El escenario es hipotético. No publica, reserva, cobra ni activa funciones. Sólo para Avoqado.',
    {
      ...hybridOfferPreviewBody.shape,
      campaignId: z.string().optional().describe('La campaña que se revisa: no se cuenta como traslape de sí misma'),
      startsAt: z.string().optional().describe('Inicio de la vigencia (ISO con zona) para buscar traslapes'),
      endsAt: z.string().optional().describe('Fin de la vigencia (ISO con zona) para buscar traslapes'),
    },
    async ({ campaignId, startsAt, endsAt, ...input }) => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      return text(await reviewHybridCampaignOffer(input, { campaignId, startsAt, endsAt }))
    },
  )

  server.tool(
    'list_launch_campaigns',
    'Ofertas de lanzamiento de Avoqado (la ficha que un anuncio promete: precio por mes, cuántos meses y cuántos lugares). ' +
      'Dice cuáles se pueden vender ahora y cuántos lugares se han tomado. Solo para Avoqado.',
    {
      status: z.enum(CAMPAIGN_STATUS_VALUES).optional().describe('Filtra por estado: borrador, activa, pausada o terminada'),
      limit: z.number().int().min(1).max(50).default(25).describe('Cuántas ofertas listar'),
    },
    async ({ status, limit }) => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      const { data, meta } = await listLaunchCampaigns({ status, page: 1, pageSize: limit } as never)
      return text({
        ok: true,
        total: meta.total,
        campanas: data.map(c => ({
          codigo: c.code,
          nombre: c.name,
          direccion: `/oferta/${c.landingSlug}`,
          plan: c.planTier,
          precioMensual: pesos(c.advertisedPriceCents),
          meses: c.discountMonths,
          renovacion: c.listPriceCentsSnapshot ? pesos(c.listPriceCentsSnapshot) : null,
          cupo: `${c.redemptionCount} / ${c.redemptionCap}`,
          estado: c.status,
          giro: c.vertical,
          // La que enseña la página del giro sin slug en la URL (hoy /restaurants ⇒ FOOD_SERVICE).
          vitrina: c.featuredForVertical,
          sePuedeVender: c.availability.available,
          motivoSiNo: c.availability.available ? null : c.availability.reason,
          vigencia: { desde: c.validFrom.toISOString(), hasta: c.validUntil.toISOString() },
        })),
      })
    },
  )

  server.tool(
    'get_launch_campaign',
    'Una oferta de lanzamiento con sus números: cuántas cuentas la reclamaron, cuántos lugares están apartados, ' +
      'cuántos ya se cobraron y cuántos se liberaron. Incluye las últimas redenciones con el nombre del negocio ' +
      '(sin correos). Solo para Avoqado.',
    { code: z.string().describe('El código de la oferta, p. ej. POS22') },
    async ({ code }) => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      const ficha = await prisma.launchCampaign.findUnique({ where: { code: code.trim().toUpperCase() }, select: { id: true } })
      if (!ficha) return text({ ok: false, error: `No existe una oferta con el código ${code}.` })

      const detalle = await getLaunchCampaignDetail(ficha.id)
      const { data: redenciones } = await listRedemptions(ficha.id, { page: 1, pageSize: 20 } as never)
      return text({
        ok: true,
        codigo: detalle.code,
        nombre: detalle.name,
        estado: detalle.status,
        giro: detalle.vertical,
        vitrina: detalle.featuredForVertical,
        sePuedeVender: detalle.availability.available,
        precioMensual: pesos(detalle.advertisedPriceCents),
        meses: detalle.discountMonths,
        metricas: {
          reclamaron: detalle.metrics.claimed,
          apartados: detalle.metrics.reserved,
          cobrados: detalle.metrics.applied,
          liberados: detalle.metrics.released,
          cupo: `${detalle.metrics.count} / ${detalle.metrics.cap}`,
          // Lo único que hace visible que un lugar apartado se quede consumiendo cupo.
          apartadosHaceMasDe30Min: detalle.metrics.staleReserved,
        },
        ultimasRedenciones: redenciones.map(r => ({
          negocio: r.organization.name,
          local: r.venue?.name ?? null,
          estado: r.status,
          precio: pesos(r.advertisedPriceCents),
          origen: r.acquisitionSource,
          campana: r.utmCampaign,
          apartado: r.reservedAt.toISOString(),
          cobrado: r.appliedAt?.toISOString() ?? null,
        })),
      })
    },
  )

  server.tool(
    'create_launch_campaign',
    'Crea una oferta de lanzamiento. Nace SIEMPRE como borrador: crear no la publica ni cobra nada — para eso ' +
      'está set_launch_campaign_status. Sin confirm devuelve una vista previa con los montos exactos. Solo para Avoqado.',
    {
      code: z.string().describe('Código que viaja en los formularios y los anuncios, p. ej. POS22'),
      name: z.string().describe('Nombre para el equipo, p. ej. "POS $22 septiembre"'),
      landingSlug: z.string().describe('Dirección de la página: /oferta/<esto>'),
      planTier: z.enum(['PRO', 'PREMIUM']).describe('Qué plan se ofrece'),
      advertisedPriceCents: z.number().int().describe('Precio mensual ANUNCIADO con IVA, en centavos (2200 = $22.00)'),
      discountMonths: z.number().int().min(1).max(24).describe('Cuántos meses dura el precio promocional'),
      redemptionCap: z.number().int().min(1).describe('Cuántos negocios pueden tomarla'),
      validFrom: z.string().describe('Desde cuándo (ISO)'),
      validUntil: z.string().describe('Hasta cuándo (ISO)'),
      vertical: z
        .enum(CAMPAIGN_VERTICAL_VALUES)
        .optional()
        .describe('Giro al que apunta el anuncio. Decide de qué página de giro puede ser vitrina (FOOD_SERVICE = /restaurants)'),
      channel: z.enum(CAMPAIGN_CHANNEL_VALUES).optional().describe('Dónde se anuncia'),
      headline: z.string().optional(),
      subheadline: z.string().optional(),
      confirm: z.boolean().optional().describe('true para crearla de verdad'),
    },
    async args => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      requireWriteScopeAlways(scope, 'launch-campaigns:write', 'crea una oferta que se cobra con tarjeta')

      const preview = await previewLaunchOffer({
        planTier: args.planTier,
        advertisedPriceCents: args.advertisedPriceCents,
        discountMonths: args.discountMonths,
        code: args.code.trim().toUpperCase(),
      })

      if (!args.confirm) {
        if (!(new Date(args.validFrom) < new Date(args.validUntil))) return text({ ok: false, error: VIGENCIA_AL_REVES })
        return text({
          ok: true,
          requiresConfirmation: true,
          preview: {
            hoyPaga: pesos(preview.firstChargeCents),
            durante: `${args.discountMonths} meses`,
            totalDeLaPromocion: pesos(preview.promoTotalCents),
            despues: `${pesos(preview.renewalMonthlyCents)} al mes`,
            descuento: pesos(preview.discountAmountCents),
            cupon: preview.couponId,
            avisos: preview.problems,
          },
          mensaje: 'Vuelve a llamar con confirm: true para crear la oferta. Nacerá como BORRADOR, sin publicarse.',
        })
      }

      const creada = await createLaunchCampaign(
        {
          code: args.code.trim().toUpperCase(),
          name: args.name,
          landingSlug: args.landingSlug.trim().toLowerCase(),
          planTier: args.planTier,
          billingInterval: 'MONTHLY',
          advertisedPriceCents: args.advertisedPriceCents,
          discountMonths: args.discountMonths,
          redemptionCap: args.redemptionCap,
          validFrom: new Date(args.validFrom),
          validUntil: new Date(args.validUntil),
          vertical: args.vertical ?? 'ALL',
          channel: args.channel ?? null,
          headline: args.headline ?? null,
          subheadline: args.subheadline ?? null,
          bullets: [],
        } as never,
        scope.staffId,
      )
      return text({
        ok: true,
        codigo: creada.code,
        estado: creada.status,
        mensaje: 'Oferta creada como BORRADOR. Actívala cuando esté lista.',
      })
    },
  )

  server.tool(
    'set_launch_campaign_status',
    'Publica, pausa o termina una oferta de lanzamiento. Publicar es lo que crea el descuento y lo que hace que ' +
      'la página del anuncio muestre el precio; pausar lo apaga; terminar es definitivo. Sin confirm devuelve ' +
      'una vista previa de lo que va a pasar. Solo para Avoqado.',
    {
      code: z.string().describe('El código de la oferta'),
      action: z.enum(['activate', 'pause', 'end']).describe('Qué hacer con ella'),
      reason: z.string().optional().describe('Por qué (obligatorio al pausar y al terminar)'),
      expectedListPrice: z
        .number()
        .positive()
        .optional()
        .describe(
          'Al publicar: el precio mensual de renovación (con IVA, en pesos) que dio la vista previa. Lo pone la vista previa; no lo cambies.',
        ),
      confirm: z.boolean().optional().describe('true para aplicarlo de verdad'),
    },
    async ({ code, action, reason, expectedListPrice, confirm }) => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      requireWriteScopeAlways(scope, 'launch-campaigns:write', 'cambia una oferta que se cobra con tarjeta')

      const ficha = await prisma.launchCampaign.findUnique({ where: { code: code.trim().toUpperCase() }, select: LAUNCH_CAMPAIGN_SELECT })
      if (!ficha) return text({ ok: false, error: `No existe una oferta con el código ${code}.` })
      if (action !== 'activate' && !reason) {
        return text({ ok: false, error: 'Hace falta el motivo para pausar o terminar una oferta.' })
      }
      const otro = cayoEnOtro([ficha.id, ficha.advertisedPriceCents, ficha.discountMonths, ficha.offerVersion])
      if (otro) return otro

      if (!confirm) {
        const no =
          action === 'activate' ? null : await noSePuede(() => exigirEstado(ficha.status, action === 'pause' ? 'pausar' : 'terminar'))
        if (no) return no
        const siguiente = action === 'activate' ? 'ACTIVE' : action === 'pause' ? 'PAUSED' : 'ENDED'
        let preview: Record<string, unknown> = {}
        if (action === 'activate') {
          const p = await previewLaunchOffer({
            planTier: ficha.planTier as 'PRO' | 'PREMIUM',
            advertisedPriceCents: ficha.advertisedPriceCents,
            discountMonths: ficha.discountMonths,
            code: ficha.code,
            offerVersion: ficha.offerVersion,
          })
          preview = {
            // Al reactivar se conserva el cupón que la oferta ya tiene; la primera vez, el que se crearía.
            cupon: ficha.stripeCouponId ?? p.couponId,
            hoyPaga: pesos(p.firstChargeCents),
            despues: `${pesos(p.renewalMonthlyCents)} al mes`,
            avisos: p.problems,
            // 🔴 El precio de lista que se VIO, en pesos: el token de confirmación lo ata y la activación lo exige igual
            // (si al confirmar ya es otro, 409 sin tocar el descuento).
            expectedListPrice: p.listPriceCents / 100,
          }
        }
        return text({
          ok: true,
          requiresConfirmation: true,
          actual: ficha.status,
          siguiente,
          cupoTomado: `${ficha.redemptionCount} / ${ficha.redemptionCap}`,
          ...preview,
          mensaje:
            action === 'end'
              ? 'Terminar es DEFINITIVO: para cambiar el precio se crea otra oferta. Vuelve a llamar con confirm: true.'
              : 'Vuelve a llamar con confirm: true para aplicarlo.',
        })
      }

      // Con `confirm` se llama al MISMO servicio que usa el superadmin: un segundo camino que
      // creara cupones sería un segundo sitio donde equivocarse con el dinero.
      let resultado: Awaited<ReturnType<typeof activateLaunchCampaign>>
      try {
        resultado =
          action === 'activate'
            ? await activateLaunchCampaign(
                ficha.id,
                scope.staffId,
                reason,
                // El servicio guarda centavos (excepción de las campañas); la herramienta habla en pesos y convierte aquí.
                expectedListPrice !== undefined ? { expectedListPriceCents: Math.round(expectedListPrice * 100) } : {},
              )
            : action === 'pause'
              ? await pauseLaunchCampaign(ficha.id, reason as string, scope.staffId)
              : await endLaunchCampaign(ficha.id, reason as string, scope.staffId)
      } catch (error) {
        // Las negativas que la persona resuelve volviendo a revisar (o esperando a que termine una publicación de los planes):
        // un código estable y el mensaje, en vez de un error genérico.
        if (error instanceof AppError && error.code && NEGATIVAS_DE_ACTIVAR.has(error.code)) {
          return text({ ok: false, codigo: error.code, error: error.message })
        }
        throw error
      }

      const disponible = launchOfferAvailability(toOfferRow(resultado), new Date())
      return text({
        ok: true,
        codigo: resultado.code,
        estado: resultado.status,
        sePuedeVender: disponible.available,
        cupon: resultado.stripeCouponId,
      })
    },
  )

  server.tool(
    'set_launch_campaign_featured',
    'Pone o quita una oferta en la VITRINA de su giro: la oferta que enseña la página de ese giro que no lleva ' +
      'la dirección de la oferta en su URL (FOOD_SERVICE = avoqado.io/restaurants). Solo una por giro: ponerla ' +
      'quita a la que estaba. Cambia lo que ve el público sin desplegar nada. Sin confirm devuelve qué oferta ' +
      'ocupa hoy la vitrina y cuál la ocupará. Solo para Avoqado.',
    {
      code: z.string().describe('El código de la oferta'),
      featured: z.boolean().describe('true para ponerla en la vitrina de su giro, false para quitarla'),
      confirm: z.boolean().optional().describe('true para aplicarlo de verdad'),
    },
    async ({ code, featured, confirm }) => {
      if (!scope.isSuperAdmin) return text({ ok: false, error: SOLO_AVOQADO })
      requireWriteScopeAlways(scope, 'launch-campaigns:write', 'cambia la oferta que ve el público en la página de un giro')

      const ficha = await prisma.launchCampaign.findUnique({ where: { code: code.trim().toUpperCase() }, select: LAUNCH_CAMPAIGN_SELECT })
      if (!ficha) return text({ ok: false, error: `No existe una oferta con el código ${code}.` })
      if (ficha.status === 'ENDED') return text({ ok: false, error: 'Una oferta terminada no puede ocupar la vitrina.' })

      const ocupante = await prisma.launchCampaign.findFirst({
        where: { vertical: ficha.vertical, featuredForVertical: true },
        select: LAUNCH_CAMPAIGN_SELECT,
      })
      const otro = cayoEnOtro([ficha.id, ficha.vertical, ocupante?.code ?? null])
      if (otro) return otro
      if (!confirm) {
        const disponible = launchOfferAvailability(toOfferRow(ficha), new Date())
        const eraElla = ocupante?.code === ficha.code
        const queda = featured ? ficha : eraElla ? null : ocupante
        const ventaDeLaQueQueda = queda && launchOfferAvailability(toOfferRow(queda), new Date())
        const nombre = (o: { name: string; code: string }) => `«${o.name}» (${o.code})`
        const destacada = `la oferta destacada de ${GIRO[ficha.vertical]}`
        const cambio =
          featured === eraElla
            ? `${nombre(ficha)} ${featured ? 'ya' : 'no'} era ${destacada}: no cambia nada` +
              (featured ? '.' : ocupante ? ` y sigue ${nombre(ocupante)}.` : ' y sigue sin ninguna.')
            : featured
              ? `${nombre(ficha)} queda como ${destacada}` +
                (ocupante ? ` y ${nombre(ocupante)} deja de serlo.` : ', que hoy no tiene ninguna.')
              : `${nombre(ficha)} deja de ser ${destacada}, que se queda sin ninguna hasta que pongas otra.`
        return text({
          ok: true,
          requiresConfirmation: true,
          giro: ficha.vertical,
          ocupaHoy: ocupante?.code ?? null,
          ocupara: queda?.code ?? null,
          // De la oferta que se pidió. Marcarla no la publica: si no se puede vender, la página del giro calla el precio.
          seVendeHoy: disponible.available,
          motivoSiNo: disponible.available ? null : disponible.reason,
          mensaje:
            queda && ventaDeLaQueQueda && !ventaDeLaQueQueda.available
              ? `${cambio} Hoy nadie puede contratar ${nombre(queda)}: ${MOTIVO[ventaDeLaQueQueda.reason]}.`
              : cambio,
        })
      }

      // Con `confirm` se llama al MISMO servicio que usa el superadmin: la exclusividad por giro
      // (candado + índice único) y la revisión optimista viven ahí, no se duplican aquí.
      try {
        const resultado = await updateLaunchCampaign(
          ficha.id,
          { featuredForVertical: featured, expectedUpdatedAt: ficha.updatedAt } as never,
          scope.staffId,
          // Sólo se quita la que se anunció: si otra tomó la vitrina entretanto, no se cambia nada.
          featured ? { desplazaA: ocupante && ocupante.id !== ficha.id ? ocupante.id : null } : {},
        )
        return text({ ok: true, codigo: resultado.code, giro: resultado.vertical, vitrina: resultado.featuredForVertical })
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )
}
