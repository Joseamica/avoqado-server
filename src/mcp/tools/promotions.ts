import { dondeHoraRealEntre } from '@/services/shared/horaRealDelAparato'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { sinRuido } from '../decimales'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { auditMcpWrite } from '../audit'
import { isWholeCents } from '@/services/product-variants/variantNaming'
import { listPromotionsForPos } from '@/services/promotions/promotionCatalog.service'
import { validatePromotionForPublish } from '@/services/promotions/validatePromotion'
import { getPromotionSales, type PromotionReportType } from '@/services/dashboard/promotion-sales.dashboard.service'
import { DIA_DE_NEGOCIO_EN_LA_SALIDA, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'
import { siSeRepite } from '../loQueSeVio'

/**
 * Promociones del POS (combos, bundles, 2x1) — tier PRO, código PROMOTIONS.
 *
 * `create_promotion` crea SIEMPRE en DRAFT y detrás de confirmación: una promo
 * mal armada cobra de menos en cada venta, así que publicarla es un paso
 * deliberado del dashboard, nunca de un asistente interpretando una frase.
 *
 * 🔴 El ciclo de vida (publicar/archivar/desarchivar) y la EDICIÓN de
 * promociones son actos deliberados del dashboard, NO del MCP — cambiar o
 * apagar una promoción altera lo que ven los CLIENTES del negocio, exactamente
 * la clase de escritura que la regla del MCP manda mantener detrás de una
 * decisión humana en pantalla (mismo criterio que `upsell.ts`). El MCP LEE
 * (list/status) y CREA EN DRAFT; todo lo demás vive en el dashboard. Si algún
 * día se pide operar el ciclo de vida por MCP, va confirm-gated con preview
 * current→new.
 */
export function registerPromotionTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_promotions',
    'Lista las promociones de un venue (combos, bundles y 2x1) con su estado: DRAFT, PUBLISHED o ARCHIVED. Úsala para ver qué tiene armado el local y qué le falta publicar. Los precios vienen en pesos. Requiere la función PROMOTIONS (el plan que la trae sale de la oferta vigente).',
    {
      venueId: z.string().describe('Venue (debe estar en tu alcance)'),
      status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional().describe('Filtrar por estado; omite para todas'),
    },
    async ({ venueId, status }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('discounts:read', venueId) // mismo permiso que leer descuentos
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones') // tier PRO
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const rows = await prisma.promotion.findMany({
        where: { ...where, ...(status ? { status } : {}) },
        include: { groups: { include: { options: true } } },
        orderBy: [{ status: 'asc' }, { displayOrder: 'asc' }],
        take: 100,
      })
      return text({
        count: rows.length,
        promotions: rows.map(p => ({
          id: p.id,
          name: p.name,
          type: p.type,
          pricingMode: p.pricingMode,
          price: p.priceCents / 100,
          status: p.status,
          schedule: { daysOfWeek: p.daysOfWeek, from: p.timeFrom, until: p.timeUntil },
          groups: p.groups.map(g => ({ name: g.name, options: g.options.length })),
        })),
      })
    },
  )

  server.tool(
    'promotion_status',
    'Dice qué promociones están VIGENTES ahora mismo en un venue y cuáles abren en las próximas 4 horas, evaluado en la hora del negocio (no la del servidor). Úsala para contestar "¿qué promo tengo corriendo?" sin adivinar con el reloj. Requiere la función PROMOTIONS (el plan que la trae sale de la oferta vigente).',
    { venueId: z.string().describe('Venue (debe estar en tu alcance)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('discounts:read', venueId)
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      const { active, upcoming } = await listPromotionsForPos(venueId)

      // Cuántas veces se ha vendido HOY cada promoción vigente — la pregunta que
      // sigue SIEMPRE a "¿qué promo tengo corriendo?" es "¿y está jalando?".
      // El día es el día de NEGOCIO (hz:117e7d39:D6), de las 4:00 a. m. a 3:59:59.999 a. m., en la zona del negocio: a la 1:30 a. m.
      // todavía es ayer, como en el reporte de Promociones.
      const soldTodayByPromotion = new Map<string, number>()
      if (active.length > 0) {
        const hoy = hoyDeNegocio(tz)
        const grouped = await prisma.orderPromotion.groupBy({
          by: ['promotionId'],
          where: {
            promotionId: { in: active.map(p => p.id) },
            // D4: el día de la CUENTA (su hora real), como el reporte de Promociones, PMIX y Ventas por artículo. Antes contaba la hora
            // de su renglón, que nace con la llegada: lo vendido sin internet caía en el día en que se subió.
            order: dondeHoraRealEntre(
              { venueId, status: { not: 'CANCELLED' as const } },
              inicioDelDiaDeNegocio(hoy, tz),
              finDelDiaDeNegocio(hoy, tz),
            ),
          },
          _count: { _all: true },
        })
        for (const g of grouped) soldTodayByPromotion.set(g.promotionId, g._count._all)
      }

      return text({
        timezone: tz,
        // `soldToday` cuenta el día de negocio; la descripción certificada no cambia, la salida lo dice (hz:117e7d39:D6).
        diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
        activeNow: active.map(p => ({
          id: p.id,
          name: p.name,
          price: p.priceCents / 100,
          soldToday: soldTodayByPromotion.get(p.id) ?? 0,
        })),
        startingSoon: upcoming.map(p => ({ id: p.id, name: p.name, startsAt: p.startsAt })),
      })
    },
  )

  server.tool(
    'promotion_sales',
    'Cómo le fue a cada PROMOCIÓN (combo, bundle, 2x1) en un período: cuántas veces se vendió, cuánto valía a precio de lista (bruto), cuánto se regaló (descuento) y cuánto entró (neto), por NOMBRE de la promoción tal como se cobró. Contesta "¿me sirve el combo? ¿cuánto estoy regalando en promociones?". Complemento de product_sales / top_products, que cuentan los COMPONENTES sueltos: aquí el combo es el renglón. Montos en pesos, fechas en la hora del negocio. Requiere la función PROMOTIONS (el plan que la trae sale de la oferta vigente).',
    {
      venueId: z.string().describe('Venue (debe estar en tu alcance)'),
      fromDate: z.string().optional().describe('Fecha inicial YYYY-MM-DD (default: hace 30 días)'),
      toDate: z.string().optional().describe('Fecha final YYYY-MM-DD (default: hoy)'),
      groupBy: z
        .enum(['summary', 'days', 'weeks', 'months'])
        .optional()
        .describe('summary = sólo el total por promoción; days/weeks/months añade la serie por período'),
    },
    async ({ venueId, fromDate, toDate, groupBy }) => {
      guard.venueFilter(venueId) // lanza ScopeError si el venue no es tuyo
      guard.requirePermission('reports:read', venueId) // mismo permiso que los demás reportes
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones') // tier PRO
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'

      // 🔴 Fechas VENUE-LOCAL y de NEGOCIO (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6). El servicio recibe días sueltos y los resuelve
      // con parseDbDateRange (independiente del reloj del host); sin fechas, «hoy» es el día de negocio (a la 1:30 a. m. todavía es
      // ayer) y el default de 30 días cuenta días de negocio. Nunca un instante de medianoche: el servicio lo llevaría al día anterior.
      const hoy = hoyDeNegocio(tz)
      const start = fromDate ?? addCivilDays(hoy, -30)
      const end = toDate ?? hoy

      const report = await getPromotionSales(venueId, {
        startDate: start,
        endDate: end,
        reportType: (groupBy ?? 'summary') as PromotionReportType,
        timezone: tz,
        diaDeNegocio: true,
      })

      return text({
        venueId,
        timezone: report.timezone,
        window: { start: report.dateRange.startDate.toISOString(), end: report.dateRange.endDate.toISOString() },
        // Montos en PESOS (el servicio ya los entrega así).
        totals: report.totals,
        promotions: report.promotions,
        byPeriod: report.byPeriod,
        note:
          report.totals.needsReview > 0
            ? `${report.totals.needsReview} venta(s) de promoción quedaron marcadas para revisión (la promo ya no estaba vigente, estaba archivada o había cambiado cuando se vendió; lo vendido sin internet conserva el precio que tenía en la caja).`
            : undefined,
      })
    },
  )

  server.tool(
    'create_promotion',
    'Crea una promoción en DRAFT (combo, bundle o 2x1). Se crea SIEMPRE apagada: publicarla es un paso aparte y deliberado, porque una promo mal armada cobra de menos en cada venta. Por DEFAULT sólo valida y muestra qué quedaría; llama otra vez con confirm:true para crearla. Requiere discounts:create y plan PRO.',
    {
      venueId: z.string().describe('Venue dueño de la promoción (debe estar en tu alcance)'),
      name: z.string().min(1).describe('Nombre visible, ej. "Combo del día"'),
      type: z.enum(['BUNDLE', 'COMBO']).describe('BUNDLE = grupo fijo; COMBO = el cliente elige'),
      pricingMode: z.enum(['FIXED_TOTAL', 'PER_UNIT']).describe('FIXED_TOTAL = cuesta un precio fijo; PER_UNIT = 2x1'),
      price: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(isWholeCents, 'Hasta 2 decimales')
        .describe('Precio de la promoción en PESOS. 0 en PER_UNIT.'),
      groups: z
        .array(
          z.object({
            name: z.string().min(1),
            options: z.array(
              z.object({
                productId: z.string(),
                quantity: z.number().int().min(1).describe('Unidades que ENTRAN al carrito. 2 en un 2x1.'),
                chargedQuantity: z.number().int().min(0).describe('Unidades que se COBRAN. 1 en un 2x1.'),
                priceDelta: z
                  .number()
                  .min(0)
                  .transform(sinRuido(2))
                  .refine(isWholeCents, 'Hasta 2 decimales')
                  .default(0)
                  .describe('Sobreprecio en pesos (sólo FIXED_TOTAL)'),
              }),
            ),
          }),
        )
        .min(1, 'La promoción necesita al menos un grupo de productos.')
        .describe('Grupos de elección. Un bundle lleva un grupo por componente, cada uno con UNA opción.'),
      confirm: z.boolean().optional().describe('Debe ser true para crearla; sin esto sólo obtienes la validación'),
    },
    async ({ venueId, name, type, pricingMode, price, groups, confirm }) => {
      const base = guard.venueFilter(venueId)
      guard.requirePermission('discounts:create', venueId)
      const gate = await planGateMessage(venueId, 'PROMOTIONS', 'Las promociones')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const productIds = groups.flatMap(g => g.options.map(o => o.productId))
      const products = await prisma.product.findMany({
        where: { id: { in: productIds }, ...base },
        select: { id: true, venueId: true, active: true, name: true },
      })

      const draft = {
        venueId,
        type,
        pricingMode,
        priceCents: Math.round(price * 100),
        groups: groups.map(g => ({
          name: g.name,
          minSelect: 1,
          maxSelect: 1,
          options: g.options.map(o => {
            const product = products.find(p => p.id === o.productId)
            return {
              productId: o.productId,
              productVenueId: product?.venueId ?? 'desconocido',
              productActive: product?.active ?? false,
              quantity: o.quantity,
              chargedQuantity: o.chargedQuantity,
              priceDeltaCents: Math.round(o.priceDelta * 100),
            }
          }),
        })),
      }

      const validation = validatePromotionForPublish(draft)
      if (!validation.ok) {
        return text({ ok: false, errors: validation.errors, message: 'Así no se puede publicar. Corrige y vuelve a intentar.' })
      }

      if (!confirm) {
        siSeRepite()
        const lleva = groups.map(g => ({
          grupo: g.name,
          opciones: g.options.map(o => {
            const cobra = o.chargedQuantity !== o.quantity ? `, se cobran ${o.chargedQuantity}` : ''
            return `${o.quantity} × ${products.find(p => p.id === o.productId)?.name}${cobra}${o.priceDelta ? ` (+$${o.priceDelta.toFixed(2)})` : ''}`
          }),
        }))
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { name, type, pricingMode, price, groups: groups.length, lleva },
          message: `Esto creará la promoción "${name}" en DRAFT (apagada): ${lleva.map(g => `${g.grupo}: ${g.opciones.join(' o ')}`).join('; ')}. Vuelve a llamar con confirm:true para crearla.`,
        })
      }

      const created = await prisma.promotion.create({
        data: {
          venueId,
          name,
          type,
          pricingMode,
          priceCents: draft.priceCents,
          status: 'DRAFT',
          groups: {
            create: groups.map((g, gi) => ({
              name: g.name,
              displayOrder: gi,
              options: {
                create: g.options.map((o, oi) => ({
                  productId: o.productId,
                  quantity: o.quantity,
                  chargedQuantity: o.chargedQuantity,
                  priceDeltaCents: Math.round(o.priceDelta * 100),
                  displayOrder: oi,
                })),
              },
            })),
          },
        },
      })

      await auditMcpWrite(scope, {
        action: 'PROMOTION_CREATED',
        entity: 'Promotion',
        entityId: created.id,
        venueId,
        data: { name, type, pricingMode, price },
      })

      return text({
        ok: true,
        promotionId: created.id,
        message: `Creada "${name}" en DRAFT. Todavía NO la ve nadie en el POS: hay que publicarla desde el dashboard.`,
      })
    },
  )
}
