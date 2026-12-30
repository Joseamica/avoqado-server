import { randomUUID } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { hastaDecimales, sinRuido } from '../decimales'
import { createGuard } from '../guard'
import { clientesQueCoinciden } from '../contactoOculto'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import { BadRequestError } from '@/errors/AppError'
import {
  adjustPoints,
  exigirNumerosDelPrograma,
  getLoyaltyTransactions,
  nombresDelPrograma,
  updateLoyaltyConfig,
  validarProgramaDeSellos,
  type ConfigDeSellosActual,
  type NombreDelPrograma,
} from '@/services/dashboard/loyalty.dashboard.service'
import { assertValidDesign, getCardDesign, saveCardDesign } from '@/services/wallet/cardDesign.service'
import { adjustStamps, contarVersionDeCartilla, exigirTotalPosible, getStampCardStatus } from '@/services/wallet/stampLedger.service'
import { leerPartesDeConfig, type ParteDeConfig } from '@/services/wallet/partesDelPremio'
import { redeemStampReward, vistaPreviaDelCanje } from '@/services/wallet/redeemStampReward.service'
import { canjearPuntosConLlave } from '@/services/mobile/canjeDePuntosConLlave'
import { previaDelCanjeEnCuenta } from '@/services/mobile/loyalty.mobile.service'
import { cambiarLoGanado, loGanadoPorCambiar, premiosApagadosSinPlan, tieneLealtadGanada } from '@/services/loyalty/loGanado.service'
import { planGateMessage } from '../planGate'
import { runWithoutCancellation } from '@/utils/requestCancellation'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'

/** El recibo del canje guarda de qué aparato salió la llave; las del asistente no salen de ninguno: éste, siempre el mismo. */
const APARATO_DEL_ASISTENTE = 'a51573e7-0000-4000-8000-000000000001'
const PLAN_SIN_LEALTAD = 'LOYALTY_PLAN_REQUIRED'

/** hz:39ee10e9:D2 (founder, 25-dic): usar lo ya ganado no pide el plan, igual que en la caja; quien nunca ganó recibe el aviso de siempre. */
async function candadoParaUsarLoGanado(venueId: string, customerId: string | undefined): Promise<string | null> {
  const gate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad')
  if (!gate) return null
  return customerId && (await tieneLealtadGanada(venueId, customerId)) ? null : gate
}

/** El negocio sin programa de lealtad todavía: sellos apagados y premio «producto gratis» sin elegir (lo que crearía el primer guardado). */
const SELLOS_DE_FABRICA: ConfigDeSellosActual = {
  stampsEnabled: false,
  stampRewardType: 'FREE_PRODUCT',
  stampRewardValue: null,
  stampRewardProductId: null,
  stampRewardCategoryId: null,
}

const NO_EXISTE = '(ya no existe)'

/**
 * Los nombres de unos productos y categorías DE ESTE NEGOCIO (un id de otro no se resuelve): lo que el dueño lee en vez de ids sueltos.
 * La lectura es la del GET de la configuración (`nombresDelPrograma`, H11): dos lecturas por lote, con tope. Codex código r1 · menor: lo
 * archivado sale con su nombre de siempre y lo dice; así el dueño no lo lee como un premio válido.
 */
async function nombresDe(venueId: string, productIds: string[], categoryIds: string[]) {
  const { productos, categorias } = await nombresDelPrograma(venueId, productIds, categoryIds)
  const texto = (n: NombreDelPrograma | undefined, archivado: string) => (!n ? NO_EXISTE : n.archived ? `${n.name} (${archivado})` : n.name)
  return {
    producto: (id: string) => texto(productos.get(id), 'archivado'),
    categoria: (id: string) => texto(categorias.get(id), 'archivada'),
  }
}

/**
 * Ronda 3 · R10 (dictamen): con «Un producto gratis» encendido, limpiar la pieza se sigue rechazando («Elige qué se regala»); al MCP se le
 * dice CÓMO elegirla, porque la conexión certificada no tiene el campo de la categoría. Los demás rechazos llegan con su texto.
 */
const ELIGE_QUE_SE_REGALA_EN_EL_MCP =
  'Elige qué se regala: pasa un producto en stampRewardProductId, o elige una categoría desde el panel (Clientes › Tarjeta digital).'
const rechazoParaElMcp = (err: unknown) =>
  (err as { code?: unknown })?.code === 'STAMP_REWARD_CHOICE_REQUIRED' ? ELIGE_QUE_SE_REGALA_EN_EL_MCP : (err as Error).message

export function registerLoyaltyTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'customer_loyalty_history',
    'Point movements of ONE customer of a venue you can access: what they earned, redeemed, lost or had adjusted, newest first, each with its reason and sale. Answers "¿por qué bajaron los puntos de Juan?". A refund shows as ADJUST with negative points, a reason that names the sale, and refundPaymentId; points 0 means nothing could be taken (the customer had already used them). Pass venueId + a search term (name, email or phone).',
    {
      venueId: z.string().describe('Venue whose customer to look up (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      limit: z.number().int().positive().max(50).optional().describe('Movements per page (default 20, newest first)'),
      page: z.number().int().positive().optional().describe('Page to read (default 1); hasMore says if there is a next one'),
    },
    async ({ venueId, search, limit, page }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:read', venueId) // read gate: the same one as the dashboard's history
      const gate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const matches = await prisma.customer.findMany({
        where: { ...base, active: true, ...(await clientesQueCoinciden(guard, venueId, search)) },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ found: false, message: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      }
      const nombre = (m: { firstName: string | null; lastName: string | null }) => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || null
      const c = matches[0]
      const historia = await getLoyaltyTransactions(venueId, c.id, { page: page ?? 1, pageSize: limit ?? 20 })
      return text({
        found: true,
        venueId,
        customer: nombre(c),
        // If the search was ambiguous, surface the runners-up so the model can disambiguate.
        ...(matches.length > 1 ? { otherMatches: matches.slice(1).map(nombre) } : {}),
        currentBalance: historia.currentBalance,
        totalMovements: historia.meta.totalCount,
        page: historia.meta.currentPage,
        hasMore: historia.meta.hasNextPage,
        movements: historia.data.map(t => ({
          type: t.type, // EARN | REDEEM | EXPIRE | ADJUST
          points: t.points,
          reason: t.reason,
          orderNumber: t.order?.orderNumber ?? null,
          refundPaymentId: t.refundPaymentId,
          date: t.createdAt.toISOString(),
        })),
      })
    },
  )

  server.tool(
    'loyalty_status',
    'The loyalty / rewards program settings for a venue you can access: whether it is active, points earned per dollar spent and per visit, the redemption rate (money value of one point), the minimum points needed to redeem, and after how many days points expire. Also the stamp card: whether it is on, stamps to fill a card, stamps per day (0 = no limit), the reward (type, label and the product or category it gives away) and which products or categories earn a stamp, by name (both lists empty = every sale with a customer earns one). An arrival (check-in) to a class or appointment whose place was paid with one of the venue\'s packages also earns one stamp when that class or service is on these lists, within the same daily stamp limit. Answers "¿cómo funciona mi programa de recompensas? ¿cuántos puntos doy por compra? ¿qué da sello?". Pass venueId. (A specific customer\'s point balance is in find_customer.)',
    {
      venueId: z.string().describe('Venue whose loyalty program to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:read', venueId) // WHY: mirror the dashboard's loyalty:read gate — loyalty economics (points rate, redemption) aren't free-for-all
      const gate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      // Read the config directly (NOT the get-or-create service) so this read never writes a default row.
      const cfg = await prisma.loyaltyConfig.findFirst({
        where,
        select: {
          active: true,
          pointsPerDollar: true,
          pointsPerVisit: true,
          redemptionRate: true,
          minPointsRedeem: true,
          pointsExpireDays: true,
          stampsEnabled: true,
          stampsRequired: true,
          maxStampsPerDay: true,
          stampRewardType: true,
          stampRewardValue: true,
          stampRewardProductId: true,
          stampRewardCategoryId: true,
          stampRewardLabel: true,
          stampEarnProductIds: true,
          stampEarnCategoryIds: true,
        },
      })
      // Tarjeta de sellos fase 1: la tarjeta completa, con NOMBRES (el dueño no lee ids). Sin programa, sin tarjeta.
      const nombres = cfg
        ? await nombresDe(
            venueId,
            [...(cfg.stampEarnProductIds ?? []), ...(cfg.stampRewardProductId ? [cfg.stampRewardProductId] : [])],
            [...(cfg.stampEarnCategoryIds ?? []), ...(cfg.stampRewardCategoryId ? [cfg.stampRewardCategoryId] : [])],
          )
        : null
      return text({
        venueId,
        configured: !!cfg,
        stamps:
          cfg && nombres
            ? {
                enabled: Boolean(cfg.stampsEnabled),
                required: cfg.stampsRequired,
                maxPerDay: cfg.maxStampsPerDay, // 0 = sin límite
                rewardType: cfg.stampRewardType,
                rewardLabel: cfg.stampRewardLabel,
                ...(cfg.stampRewardValue != null ? { rewardValue: Number(cfg.stampRewardValue) } : {}), // pesos o %, según el tipo
                ...(cfg.stampRewardProductId ? { rewardProduct: nombres.producto(cfg.stampRewardProductId) } : {}),
                ...(cfg.stampRewardCategoryId ? { rewardCategory: nombres.categoria(cfg.stampRewardCategoryId) } : {}),
                // Las dos listas vacías = toda venta con cliente da sello.
                earnProducts: (cfg.stampEarnProductIds ?? []).map(nombres.producto),
                earnCategories: (cfg.stampEarnCategoryIds ?? []).map(nombres.categoria),
              }
            : null,
        program: cfg
          ? {
              active: cfg.active,
              pointsPerDollar: Number(cfg.pointsPerDollar),
              pointsPerVisit: cfg.pointsPerVisit,
              redemptionRate: Number(cfg.redemptionRate), // money value of 1 point
              minPointsToRedeem: cfg.minPointsRedeem,
              pointsExpireDays: cfg.pointsExpireDays, // null = never expire
              // D27: vencen por INACTIVIDAD (todo el saldo), no a los N días de cada compra. Dicho en palabras para quien lo explica.
              // Sólo con el programa activo: apagado, no vence nada aunque haya días guardados.
              ...(cfg.active && cfg.pointsExpireDays && cfg.pointsExpireDays > 0
                ? {
                    pointsExpireRule: `Si un cliente pasa ${cfg.pointsExpireDays} días sin movimientos en sus puntos (ganar, canjear o un ajuste), vencen todos sus puntos.`,
                  }
                : {}),
            }
          : null,
      })
    },
  )

  server.tool(
    'adjust_loyalty_points',
    '🔴 CRITICAL (moves customer value). Manually add or remove loyalty points on a customer of a venue you can access — e.g. a goodwill bonus or correcting an error. Find the customer by name/email/phone; points is the CHANGE (positive adds, negative removes; balance can never go below 0); a reason is required. By DEFAULT this only PREVIEWS (current balance → new balance); to actually apply it call again with confirm:true. This WRITES — requires loyalty:adjust.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      points: z.number().int().describe('Point CHANGE: positive adds (e.g. 100), negative removes (e.g. -50). NOT the new total.'),
      reason: z.string().min(1).describe('Why — required for the audit trail (e.g. "compensación por demora")'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, search, points, reason, confirm }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:adjust', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      if (points === 0) return text({ ok: false, error: 'points no puede ser 0.' })

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: { id: true, firstName: true, lastName: true, loyaltyPoints: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }

      const c = matches[0]
      const name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'
      const otro = cayoEnOtro(c.id)
      if (otro) return otro
      const newBalance = c.loyaltyPoints + points
      if (newBalance < 0) {
        return text({ ok: false, error: `No se puede: dejaría el balance en ${newBalance} (tiene ${c.loyaltyPoints} puntos).` })
      }

      if (!confirm) {
        siSeRepite({ sin: ['search'] })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { customer: name, currentPoints: c.loyaltyPoints, change: points, newBalance, reason },
          message: `Esto ${points > 0 ? 'AGREGARÁ' : 'QUITARÁ'} ${Math.abs(points)} puntos a ${name} (${c.loyaltyPoints} → ${newBalance}). Vuelve a llamar con confirm:true para aplicar.`,
        })
      }

      // WHY: LoyaltyTransaction.createdById FKs to StaffVenue.id (NOT Staff.id). Passing
      // scope.staffId (a Staff.id) violates the FK → P2003 → the whole $transaction rolls
      // back, so the confirmed adjustment SILENTLY never persisted. Resolve the caller's
      // staff-venue row first, exactly like redeem_credit / the dashboard controller.
      // hz:0817eb11:D1: un dueño de la organización puede no tener ficha en esta sucursal; el ajuste va igual, sin ficha de
      // autor, y la bitácora se firma con su persona (como el panel y `create_discount`).
      const sv = await prisma.staffVenue.findFirst({ where: { staffId: scope.staffId, venueId }, select: { id: true } })

      try {
        const result = await adjustPoints(venueId, c.id, points, reason, sv?.id, scope.staffId) // service re-validates + self-audits
        await auditMcpWrite(scope, {
          action: 'LOYALTY_POINTS_ADJUSTED',
          entity: 'Customer',
          entityId: c.id,
          venueId,
          data: { points, reason, newBalance: result.newBalance },
        })
        return text({ ok: true, customer: name, change: points, newBalance: result.newBalance })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'adjust_stamps',
    "🔴 CRITICAL (moves customer value: a stamp too many is a free product). Manually set the stamps on a customer's OPEN stamp card of a venue you can access — e.g. migrating a paper card or correcting an error. Find the customer by name/email/phone; stampsEarned is the NEW TOTAL (0-100), not a change; reaching the card goal completes it like a normal stamp; a reason (5-500 chars) is required. By DEFAULT this only PREVIEWS and returns expectedCustomerId/expectedStampCardId/expectedStampsEarned/expectedVersion/expectedStampsRequired; to apply it call again with confirm:true and those five expected* values exactly as returned. This WRITES — requires loyalty:adjust.",
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      stampsEarned: z.number().int().min(0).max(100).describe('The NEW TOTAL of stamps the open card should have (not a change)'),
      reason: z.string().trim().min(5).max(500).describe('Why — required for the audit trail (e.g. "migración del cartón de papel")'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
      expectedCustomerId: z.string().optional().describe('With confirm: the customerId returned by the preview'),
      expectedStampCardId: z
        .string()
        .nullable()
        .optional()
        .describe('With confirm: expectedStampCardId from the preview (null if no card yet)'),
      expectedStampsEarned: z.number().int().optional().describe('With confirm: expectedStampsEarned from the preview'),
      expectedVersion: z.number().int().optional().describe('With confirm: expectedVersion from the preview'),
      expectedStampsRequired: z.number().int().optional().describe('With confirm: expectedStampsRequired (the card goal) from the preview'),
    },
    async ({
      venueId,
      search,
      stampsEarned,
      reason,
      confirm,
      expectedCustomerId,
      expectedStampCardId,
      expectedStampsEarned,
      expectedVersion,
      expectedStampsRequired,
    }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:adjust', venueId)
      const gate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const motivo = reason.trim()
      if (motivo.length < 5 || motivo.length > 500) return text({ ok: false, error: 'El motivo debe tener de 5 a 500 caracteres.' })

      const matches = await prisma.customer.findMany({
        where: { ...base, active: true, ...(await clientesQueCoinciden(guard, venueId, search)) },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }

      const c = matches[0]
      const name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'

      // El premio que se enseñó: el dueño puede cambiarlo sin mover la meta, y completar la cartilla lo congela.
      const premio = await prisma.loyaltyConfig.findUnique({
        where: { venueId },
        select: {
          stampRewardType: true,
          stampRewardValue: true,
          stampRewardProductId: true,
          stampRewardCategoryId: true,
          stampRewardParts: true,
          stampRewardLabel: true,
        },
      })
      const otro = cayoEnOtro([c.id, premio && { ...premio, stampRewardValue: String(premio.stampRewardValue) }])
      if (otro) return otro

      if (!confirm) {
        const estado = await getStampCardStatus(venueId, c.id)
        const no = await noSePuede(() => exigirTotalPosible(estado.stampsEarned, stampsEarned, estado.stampsRequired))
        if (no) return no
        const version = await contarVersionDeCartilla(estado.stampCardId)
        // Completarla da un premio y abre otra: pedirlo otra vez da otro premio. Lo demás sólo deja el mismo número.
        if (stampsEarned >= estado.stampsRequired) siSeRepite({ sin: ['search'] })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            customer: name,
            customerId: c.id,
            currentStamps: estado.stampsEarned,
            newStamps: stampsEarned,
            stampsRequired: estado.stampsRequired,
            completes: stampsEarned >= estado.stampsRequired,
            rewardLabel: estado.rewardLabel,
            expectedStampCardId: estado.stampCardId,
            expectedStampsEarned: estado.stampsEarned,
            expectedVersion: version,
          },
          // F8: ARRIBA, donde el catálogo los firma con el total y los copia a `confirmationArguments`. Dentro de `preview` no
          // los veía, y confirmar con ellos rompía la firma.
          expectedCustomerId: c.id,
          expectedStampCardId: estado.stampCardId,
          expectedStampsEarned: estado.stampsEarned,
          expectedVersion: version,
          expectedStampsRequired: estado.stampsRequired,
          message: `Esto dejará a ${name} con ${stampsEarned} de ${estado.stampsRequired} sellos (hoy tiene ${estado.stampsEarned}). Vuelve a llamar con confirm:true y los expected* de esta vista previa.`,
        })
      }

      // 🔴 Dos clientes sin tarjeta se ven idénticos (null/0/0): el id del cliente del preview es lo único que ata el confirm a SU cliente.
      if (expectedCustomerId !== c.id) {
        return text({ ok: false, error: 'El cliente de la búsqueda no es el del preview (expectedCustomerId). Vuelve a pedir el preview.' })
      }
      if (
        expectedStampCardId === undefined ||
        expectedStampsEarned === undefined ||
        expectedVersion === undefined ||
        expectedStampsRequired === undefined
      ) {
        return text({
          ok: false,
          error: 'Faltan expectedStampCardId, expectedStampsEarned, expectedVersion y expectedStampsRequired del preview.',
        })
      }

      // El dueño de la organización puede no tener fila en StaffVenue: no se rechaza, el autor queda en la bitácora por Staff.id.
      const sv = await prisma.staffVenue.findFirst({ where: { staffId: scope.staffId, venueId }, select: { id: true } })

      try {
        const result = await adjustStamps(venueId, c.id, {
          stampsEarned,
          expectedStampCardId,
          expectedStampsEarned,
          expectedVersion,
          expectedStampsRequired,
          reason: motivo,
          staffVenueId: sv?.id,
          actorStaffId: scope.staffId,
        })
        await auditMcpWrite(scope, {
          action: 'STAMPS_ADJUSTED',
          entity: 'Customer',
          entityId: c.id,
          venueId,
          data: { from: result.from, to: result.to, reason: motivo, completed: result.completed },
        })
        return text({
          ok: true,
          customer: name,
          from: result.from,
          to: result.to,
          delta: result.delta,
          completed: result.completed,
          stampsRequired: result.stampsRequired,
        })
      } catch (err) {
        const e = err as Error & { code?: string; details?: { stampsEarned?: number; stampsRequired?: number; rewardLabel?: string } }
        if (e.code === 'STAMPS_CHANGED') {
          return text({
            ok: false,
            code: e.code,
            error: e.message,
            currentStamps: e.details?.stampsEarned,
            stampsRequired: e.details?.stampsRequired,
            rewardLabel: e.details?.rewardLabel,
          })
        }
        return text({ ok: false, code: e.code, error: e.message })
      }
    },
  )

  server.tool(
    'redeem_loyalty_on_check',
    '🔴 CRITICAL (moves customer value AND money on an open check). Redeem a customer\'s loyalty points as a discount on an OPEN check of a venue you can access — the POS "Recompensas" action. Find the customer by name/email/phone and pass the orderId of the open check; the customer must already be on that check (attach them first), otherwise it is rejected. Points are burned and the matching discount is applied to the check in ONE transaction; if the points are worth more than the check, only the points actually needed are burned and the rest stay in the balance. Removing that discount later refunds the points automatically. By DEFAULT this only PREVIEWS (points → discount → new balance); call again with the preview\'s confirmationArguments and confirm:true to apply. Repeating the SAME confirmation (e.g. after a timeout) is safe: it returns the redemption already made. If the check already has a redemption the preview says so: ask the operator whether this is ANOTHER one. This WRITES — requires orders:update.',
    {
      venueId: z.string().describe('Venue that owns the check and the customer (must be in your scope)'),
      orderId: z.string().describe('The OPEN order/check to discount'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      points: z.number().int().positive().describe('Points to redeem (positive integer)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
      expectedDiscount: z
        .number()
        .finite()
        .nonnegative()
        .optional()
        .describe(
          "With confirm:true, the preview's `expectedDiscount`: the check is redeemed only if it still gives exactly that (if it changed, nothing is redeemed and you get the new offer)",
        ),
      expectedPoints: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("With confirm:true, the preview's `expectedPoints` (the points that will actually be burned)"),
      expectedCustomerId: z
        .string()
        .optional()
        .describe("With confirm:true, the preview's `expectedCustomerId`: the customer that was shown"),
      idempotencyKey: z
        .string()
        .uuid()
        .optional()
        .describe(
          "With confirm:true, the preview's `idempotencyKey`: repeating the SAME confirmation returns the redemption already made instead of burning points again. Do not make one up",
        ),
    },
    async ({
      venueId,
      orderId,
      search,
      points,
      confirm,
      expectedDiscount,
      expectedPoints,
      expectedCustomerId,
      idempotencyKey,
      ...delCatalogo
    }) => {
      const base = guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)

      if (confirm) {
        // hz:39ee10e9:D3: la llave nació en la vista previa y va firmada en la confirmación. Con ella, el recibo de lo ya hecho contesta
        // ANTES que nada (el plan, la búsqueda, el saldo): repetir tras perder la respuesta nunca descuenta otra vez.
        if (!idempotencyKey || !expectedCustomerId || expectedDiscount === undefined || expectedPoints === undefined) {
          return text({
            ok: false,
            needsInput: true,
            error: 'Esta confirmación no trae los datos de la vista previa: pídela otra vez y confirma con sus confirmationArguments.',
          })
        }
        const gate = await candadoParaUsarLoGanado(venueId, expectedCustomerId)
        const vencida =
          'confirmacionVencida' in delCatalogo
            ? {
                status: 409,
                code: 'CONFIRMATION_EXPIRED',
                message: 'Esta confirmación ya venció y no se canjeó nada: pide la vista previa otra vez.',
              }
            : undefined
        try {
          const reply = await canjearPuntosConLlave({
            venueId,
            actorId: scope.staffId,
            operation: { version: 1, id: idempotencyKey, deviceId: APARATO_DEL_ASISTENTE },
            manifest: {
              action: 'redeemLoyaltyPoints',
              refs: { orderId, customerId: expectedCustomerId },
              payload: { points, expectedDiscountAmount: expectedDiscount },
            },
            // D18: lo que se vio, el mismo candado que la tablet (si la cuenta cambió, no se canjea).
            esperado: { monto: expectedDiscount, puntos: expectedPoints },
            impedimento: vencida ?? (gate ? { status: 403, code: PLAN_SIN_LEALTAD, message: gate } : undefined),
          })
          if (reply.kind === 'RETRY') {
            return text({
              ok: false,
              retry: true,
              error: 'No se pudo comprobar si el canje quedó. Repite esta misma confirmación: si ya se hizo, no se descuenta otra vez.',
            })
          }
          const recibo = reply.envelope
          if (recibo.outcome === 'REJECTED') {
            // Vencida, el rechazo guardado ya no dice cómo está la cuenta hoy: no se canjeó nada y se pide otra vista previa.
            if (vencida) return text({ ok: false, needsInput: true, code: vencida.code, error: vencida.message })
            const { code, message } = recibo.rejection
            return text({
              ok: false,
              code,
              ...(code === PLAN_SIN_LEALTAD ? { planRequired: true } : {}),
              // Al repetir, el recibo contesta el rechazo de aquel intento: se cuenta así, no como si siguiera igual.
              error: `No se canjeó nada. El motivo en ese intento fue: «${message}» Si ya cambió, pide otra vista previa.`,
            })
          }
          if (recibo.action !== 'redeemLoyaltyPoints') return text({ ok: false, error: 'Esa confirmación es de otra operación.' })
          const { pointsRedeemed, discountAmount, newBalance, order } = recibo.originalResponse.body.data
          if (reply.appliedNow) {
            await auditMcpWrite(scope, {
              action: 'LOYALTY_POINTS_REDEEMED',
              entity: 'Order',
              entityId: orderId,
              venueId,
              data: { customerId: expectedCustomerId, points: pointsRedeemed, discountAmount },
            })
          }
          // El canje ya quedó: si no se puede leer su nombre, se contesta sin él, nunca con un error.
          const ella = await runWithoutCancellation(() =>
            prisma.customer.findFirst({ where: { id: expectedCustomerId, venueId }, select: { firstName: true, lastName: true } }),
          ).catch(() => null)
          return text({
            ok: true,
            ...(reply.appliedNow ? {} : { alreadyRedeemed: true, message: 'Este canje ya estaba hecho: no se descontó otra vez.' }),
            customer: `${ella?.firstName ?? ''} ${ella?.lastName ?? ''}`.trim() || '(sin nombre)',
            pointsRedeemed,
            discountAmount,
            newBalance,
            orderTotal: order.total,
          })
        } catch (err) {
          return text({ ok: false, error: (err as Error).message })
        }
      }

      // Perdió la respuesta y, en vez de repetir, pide otra vista previa: que la persona sepa que la cuenta ya trae un canje, también si ya no
      // se puede otro (sin puntos, en $0, pagada, sin plan) o si la búsqueda ya no da con la misma clienta. No dice de quién es.
      // Se lee al contestar, DESPUÉS de lo que acompaña: leído antes, callaba el canje que otra persona hizo mientras se armaba.
      const yaTrae = async () => {
        const anterior = await prisma.orderDiscount.findFirst({
          where: { orderId, order: { venueId }, loyaltyTransactionId: { not: null } },
          orderBy: { createdAt: 'desc' },
          select: { amount: true, loyaltyTransaction: { select: { points: true } } },
        })
        return anterior
          ? `Esta cuenta ya trae un canje de ${Math.abs(anterior.loyaltyTransaction?.points ?? 0)} puntos ($${Number(anterior.amount).toFixed(2)}). `
          : ''
      }

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: { id: true, firstName: true, lastName: true, loyaltyPoints: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `${await yaTrae()}No encontré ningún cliente que coincida con "${search}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `${await yaTrae()}"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
        })
      }

      const c = matches[0]
      const name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || '(sin nombre)'
      const gate = await candadoParaUsarLoGanado(venueId, c.id)
      if (gate) return text({ ok: false, planRequired: true, error: (await yaTrae()) + gate })

      try {
        // D18: la previa es lo que el canje hará con ESTOS `points` (los que se mandan al confirmar): su misma regla, su base y
        // sus negativas.
        const previa = await previaDelCanjeEnCuenta(venueId, c.id, orderId, points)
        if (!previa.ok) return text({ ok: false, error: (await yaTrae()) + previa.error })
        const { balance, minPointsRedeem } = previa.vista
        const canjeAnterior = await yaTrae()
        const aviso = canjeAnterior && `${canjeAnterior}¿Es otro? Pregúntaselo a la persona antes de confirmar. `
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedCustomerId: c.id,
          expectedDiscount: previa.monto,
          expectedPoints: previa.puntos,
          idempotencyKey: randomUUID(),
          preview: {
            customer: name,
            currentPoints: balance,
            pointsToRedeem: previa.puntos,
            discount: previa.monto,
            newBalance: balance - previa.puntos,
            minPointsRedeem,
          },
          message: `${aviso}Esto canjeará ${previa.puntos} puntos de ${name} por $${previa.monto.toFixed(2)} de descuento en la cuenta (quedaría con ${balance - previa.puntos}). Vuelve a llamar con los confirmationArguments y confirm:true para aplicar exactamente esto (si ese descuento ya no es el mismo, no se canjea y te dice la oferta nueva).`,
        })
      } catch (err) {
        return text({ ok: false, error: (await yaTrae().catch(() => '')) + (err as Error).message })
      }
    },
  )

  server.tool(
    'configure_loyalty',
    "Configure (or activate/deactivate) the loyalty / rewards PROGRAM of a venue you can access: points earned per dollar spent, points per visit, the redemption rate (money value of one point, e.g. 0.05 = 5 centavos per point), the minimum points to redeem, and after how many days WITHOUT points activity all of a customer's points expire (null = never; omitted = unchanged). It also sets the STAMP card: on/off, stamps per card, stamps per day (0 = no limit), the reward (a product or ONE category to give away, never both) and which products or categories earn a stamp (a sale earns one when it has at least one of them; both lists empty = every sale with a customer; each list is sent whole and replaces the previous one, up to 200). Only the fields you pass are changed. Because this changes the program's MONEY economics (earning + redemption value), by DEFAULT it only PREVIEWS (current → new per field); call again with confirm:true to apply. This WRITES program settings (does NOT touch any customer's points — use adjust_loyalty_points for that); requires loyalty:update.",
    {
      venueId: z.string().describe('Venue whose program to configure (must be in your scope)'),
      active: z.boolean().optional().describe('Turn the program on/off'),
      pointsPerDollar: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(...hastaDecimales(2))
        .optional()
        .describe('Points earned per $1 spent'),
      pointsPerVisit: z.number().int().min(0).optional().describe('Points earned per visit'),
      redemptionRate: z
        .number()
        .min(0)
        .transform(sinRuido(4))
        .refine(...hastaDecimales(4))
        .optional()
        .describe('Money value of 1 point (e.g. 0.05)'),
      minPointsToRedeem: z.number().int().min(0).optional().describe('Minimum points required to redeem'),
      pointsExpireDays: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('Days a customer can go without any points activity before ALL of their points expire; null = never'),
      stampsEnabled: z.boolean().optional().describe('Turn the STAMP card on/off (buy N, get a reward)'),
      stampsRequired: z.number().int().min(2).max(50).optional().describe('Stamps needed to fill one card'),
      maxStampsPerDay: z.number().int().min(0).optional().describe('Max stamps one customer earns per day (0 = no limit)'),
      stampRewardType: z
        .enum(['FREE_PRODUCT', 'FIXED_AMOUNT', 'PERCENTAGE'])
        .optional()
        .describe('What a full card wins: FREE_PRODUCT (priciest item on the check), FIXED_AMOUNT or PERCENTAGE'),
      stampRewardValue: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(...hastaDecimales(2))
        .nullable()
        .optional()
        .describe('Amount ($) or percentage (0-100) of the reward'),
      // Codex código r1 · H9: el esquema y la descripción de develop, tal cual (la tool está en el catálogo certificado). '' lo
      // convierte en null el servicio; «nunca junto con la categoría» lo dice la descripción de `stampRewardCategoryId` (sólo libre).
      stampRewardProductId: z.string().nullable().optional().describe('Product the reward refers to; must belong to the venue'),
      stampRewardCategoryId: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe(
          'Category whose items the reward gives away: with FREE_PRODUCT, one item of it (the priciest one on the check). Must belong to the venue. null = none. Never together with a product',
        ),
      stampRewardLabel: z.string().min(1).max(60).optional().describe('How the reward reads on the wallet card'),
      stampEarnProductIds: z
        .array(z.string().min(1))
        .max(200)
        .optional()
        .describe(
          "Products that earn a stamp (a sale needs at least one). Replaces the whole list; [] clears it. Must belong to the venue. An arrival (check-in) to a class or appointment whose place was paid with one of the venue's packages also earns one stamp when that class or service is on these lists, within the same daily stamp limit.",
        ),
      stampEarnCategoryIds: z
        .array(z.string().min(1))
        .max(200)
        .optional()
        .describe(
          "Categories whose products earn a stamp. Replaces the whole list; [] clears it. Must belong to the venue. An arrival (check-in) to a class or appointment whose place was paid with one of the venue's packages also earns one stamp when that class or service is on these lists, within the same daily stamp limit.",
        ),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview (current → new)'),
    },
    async ({
      venueId,
      active,
      pointsPerDollar,
      pointsPerVisit,
      redemptionRate,
      minPointsToRedeem,
      pointsExpireDays,
      stampsEnabled,
      stampsRequired,
      maxStampsPerDay,
      stampRewardType,
      stampRewardValue,
      stampRewardProductId,
      stampRewardCategoryId,
      stampRewardLabel,
      stampEarnProductIds,
      stampEarnCategoryIds,
      confirm,
    }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:update', venueId) // write gate (per-venue role)
      const planGate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad') // PRO tier
      if (planGate) return text({ ok: false, planRequired: true, error: planGate })
      const data = {
        ...(active !== undefined ? { active } : {}),
        ...(pointsPerDollar !== undefined ? { pointsPerDollar } : {}),
        ...(pointsPerVisit !== undefined ? { pointsPerVisit } : {}),
        ...(redemptionRate !== undefined ? { redemptionRate } : {}),
        ...(minPointsToRedeem !== undefined ? { minPointsRedeem: minPointsToRedeem } : {}),
        ...(pointsExpireDays !== undefined ? { pointsExpireDays } : {}),
        ...(stampsEnabled !== undefined ? { stampsEnabled } : {}),
        ...(stampsRequired !== undefined ? { stampsRequired } : {}),
        ...(maxStampsPerDay !== undefined ? { maxStampsPerDay } : {}),
        ...(stampRewardType !== undefined ? { stampRewardType } : {}),
        ...(stampRewardValue !== undefined ? { stampRewardValue } : {}),
        ...(stampRewardProductId !== undefined ? { stampRewardProductId } : {}),
        ...(stampRewardCategoryId !== undefined ? { stampRewardCategoryId } : {}),
        ...(stampRewardLabel !== undefined ? { stampRewardLabel } : {}),
        ...(stampEarnProductIds !== undefined ? { stampEarnProductIds } : {}),
        ...(stampEarnCategoryIds !== undefined ? { stampEarnCategoryIds } : {}),
      }
      if (Object.keys(data).length === 0) return text({ ok: false, error: 'No pasaste ningún campo para configurar.' })

      // Money economics change → preview current → new so a typo (e.g. redemptionRate 0.05 → 100) is caught.
      // Read DIRECTLY (not getLoyaltyConfig, which get-or-CREATEs an active program) so a PREVIEW
      // never writes/activates a live loyalty program on a venue that has none. Mirrors loyalty_status.
      const cur = (await prisma.loyaltyConfig.findFirst({
        where,
        select: {
          active: true,
          pointsPerDollar: true,
          pointsPerVisit: true,
          redemptionRate: true,
          minPointsRedeem: true,
          pointsExpireDays: true,
          stampsEnabled: true,
          stampsRequired: true,
          maxStampsPerDay: true,
          stampRewardType: true,
          stampRewardValue: true,
          stampRewardProductId: true,
          stampRewardCategoryId: true,
          stampRewardParts: true,
          stampRewardLabel: true,
          stampEarnProductIds: true,
          stampEarnCategoryIds: true,
        },
      })) as Record<string, unknown> | null
      // Lo que no se pidió cambiar también decide qué queda (los días de vencimiento, qué da sello, si el premio es $ o %): si alguien movió la
      // configuración desde la vista previa, se vuelve a enseñar (hz:39ee10e9:D4, Codex r11 #2).
      const otro = cayoEnOtro(cur)
      if (otro) return otro
      if (!confirm) {
        // Las MISMAS reglas que al guardar (producto o categoría, no los dos; «Elige qué se regala»; ids de este negocio; tope de 200):
        // así la vista previa no ofrece confirmar algo que el guardado va a rechazar. Lee la configuración de arriba, nunca la crea.
        let comboDespues: ParteDeConfig[] | null | undefined
        try {
          exigirNumerosDelPrograma(data)
          const revisado = await validarProgramaDeSellos(
            venueId,
            data,
            async () => (cur as unknown as ConfigDeSellosActual | null) ?? SELLOS_DE_FABRICA,
          )
          comboDespues = revisado?.stampRewardParts
        } catch (err) {
          if (err instanceof BadRequestError) return text({ ok: false, error: rechazoParaElMcp(err) })
          throw err
        }

        const LBL: Record<string, string> = {
          active: 'Programa activo',
          pointsPerDollar: 'Puntos por $1',
          pointsPerVisit: 'Puntos por visita',
          redemptionRate: 'Valor de 1 punto ($)',
          minPointsRedeem: 'Mínimo para canjear',
          pointsExpireDays: 'Días para expirar',
          stampsEnabled: 'Tarjeta de sellos activa',
          stampsRequired: 'Sellos para llenar la cartilla',
          maxStampsPerDay: 'Tope de sellos por día (0 = sin límite)',
          stampRewardType: 'Tipo de premio',
          stampRewardValue: 'Valor del premio',
          stampRewardProductId: 'Producto del premio',
          stampRewardCategoryId: 'Categoría del premio',
          stampRewardLabel: 'Como se lee el premio',
          stampEarnProductIds: 'Productos que dan sello',
          stampEarnCategoryIds: 'Categorías que dan sello',
        }
        // Lo que el dueño lee de un producto o una categoría es su NOMBRE, el de hoy y el nuevo (nunca el id suelto).
        const idsAntes = (k: string) =>
          Array.isArray(cur?.[k]) ? (cur![k] as string[]) : typeof cur?.[k] === 'string' ? [cur![k] as string] : []
        // Fase 2: el combo guardado (si lo hay) y su suerte tras esta edición, que el MCP certificado no conoce: cambiar el premio a un
        // producto o una categoría lo quita, y la vista previa lo dice.
        const comboAntes = leerPartesDeConfig(cur?.stampRewardParts)
        const idsDelCombo = (tipo: ParteDeConfig['tipo']) =>
          (comboAntes ?? []).flatMap(p =>
            p.tipo === 'PRODUCTO' && tipo === 'PRODUCTO'
              ? [p.productId]
              : p.tipo === 'CATEGORIA' && tipo === 'CATEGORIA'
                ? [p.categoryId]
                : [],
          )
        const nombres = await nombresDe(
          venueId,
          [
            ...idsDelCombo('PRODUCTO'),
            ...idsAntes('stampRewardProductId'),
            ...idsAntes('stampEarnProductIds'),
            ...(stampRewardProductId ? [stampRewardProductId] : []),
            ...(stampEarnProductIds ?? []),
          ],
          [
            ...idsDelCombo('CATEGORIA'),
            ...idsAntes('stampRewardCategoryId'),
            ...idsAntes('stampEarnCategoryIds'),
            ...(stampRewardCategoryId ? [stampRewardCategoryId] : []),
            ...(stampEarnCategoryIds ?? []),
          ],
        )
        const num = (v: unknown) => (v != null && typeof v === 'object' && 'toString' in v ? Number(v) : v)
        const comoSeLee = (k: string, v: unknown): unknown => {
          if (k === 'stampRewardProductId') return typeof v === 'string' ? nombres.producto(v) : null
          if (k === 'stampRewardCategoryId') return typeof v === 'string' ? nombres.categoria(v) : null
          if (k === 'stampEarnProductIds') return Array.isArray(v) ? (v as string[]).map(nombres.producto) : []
          if (k === 'stampEarnCategoryIds') return Array.isArray(v) ? (v as string[]).map(nombres.categoria) : []
          return num(v) ?? null
        }
        const changes = Object.entries(data).map(([k, to]) => ({
          label: LBL[k] ?? k,
          from: cur ? comoSeLee(k, cur[k]) : null,
          to: comoSeLee(k, to),
        }))
        if (comboDespues !== undefined && comboAntes) {
          changes.push({
            label: 'Combo del premio',
            from: comboAntes
              .map(p => (p.tipo === 'PRODUCTO' ? nombres.producto(p.productId) : nombres.categoria(p.categoryId)))
              .join(' + '),
            to: comboDespues ? 'combo nuevo' : 'ninguno',
          })
        }
        // D27 (Codex r7 #2): si al aplicar queda el programa activo con días de expiración, se dice en la vista previa aunque los días no
        // cambien: prender el programa también prende que los puntos venzan.
        const activoAlFinal = active ?? (cur?.active as boolean | undefined) ?? false
        const diasAlFinal =
          pointsExpireDays !== undefined ? pointsExpireDays : ((cur?.pointsExpireDays as number | null | undefined) ?? null)
        const vencimiento =
          activoAlFinal && diasAlFinal && diasAlFinal > 0
            ? `\n\nOjo: con esto, si un cliente pasa ${diasAlFinal} días sin movimientos en sus puntos (ganar, canjear o un ajuste), vencen todos sus puntos (los días empiezan a contar desde hoy si la expiración apenas se prende).`
            : ''
        // Qué da sello, dicho en palabras cuando se toca: con las dos listas vacías suma toda venta con cliente; con alguna, sólo las que la traigan.
        const tocaQueDaSello = stampEarnProductIds !== undefined || stampEarnCategoryIds !== undefined
        const quedanProductos = stampEarnProductIds ?? (cur?.stampEarnProductIds as string[] | undefined) ?? []
        const quedanCategorias = stampEarnCategoryIds ?? (cur?.stampEarnCategoryIds as string[] | undefined) ?? []
        const queDaSello = !tocaQueDaSello
          ? ''
          : quedanProductos.length === 0 && quedanCategorias.length === 0
            ? '\n\nCon las dos listas vacías, toda venta con cliente da sello.'
            : '\n\nSólo las ventas que traigan al menos uno de esos productos o categorías darán sello.'
        return text({
          ok: false,
          requiresConfirmation: true,
          changes,
          message: `Esto cambiará la economía del programa de lealtad:\n${changes.map(c => `• ${c.label}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`).join('\n')}${vencimiento}${queDaSello}\n\nConfirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }

      try {
        const cfg = await updateLoyaltyConfig(venueId, data, scope.staffId) // service validates; quién lo cambió queda en la bitácora
        await auditMcpWrite(scope, {
          action: 'LOYALTY_CONFIG_UPDATED',
          entity: 'LoyaltyConfig',
          entityId: (cfg as { id?: string })?.id ?? venueId,
          venueId,
          data,
        })
        return text({
          ok: true,
          program: {
            active: (cfg as { active: boolean }).active,
            pointsPerDollar: Number((cfg as { pointsPerDollar: unknown }).pointsPerDollar),
            pointsPerVisit: (cfg as { pointsPerVisit: number }).pointsPerVisit,
            redemptionRate: Number((cfg as { redemptionRate: unknown }).redemptionRate),
            minPointsToRedeem: (cfg as { minPointsRedeem: number }).minPointsRedeem,
            pointsExpireDays: (cfg as { pointsExpireDays: number | null }).pointsExpireDays,
          },
        })
      } catch (err) {
        return text({ ok: false, error: rechazoParaElMcp(err) })
      }
    },
  )

  // ==========================================
  // CREDENCIAL DEL CLIENTE — como se VE la tarjeta
  // ==========================================

  server.tool(
    'wallet_card_design',
    "Read how a venue's customer wallet card LOOKS: its colours (card background, text, labels, the stamp band, and the stamps themselves), the shape of the stamps, and whether the venue uploaded its own logo and icon. This is the card customers keep in Apple Wallet, so it carries the VENUE's branding, not Avoqado's. A venue that never configured it returns the default theme colours rather than an error. Read-only; requires loyalty:read.",
    {
      venueId: z.string().describe('Venue whose card design to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:read', venueId)
      const planGate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'La credencial del cliente')
      if (planGate) return text({ ok: false, planRequired: true, error: planGate })

      const design = await getCardDesign(venueId)
      return text({
        ok: true,
        design,
        // Se dice explicitamente: un operador que pregunta por su tarjeta quiere
        // saber si esta saliendo con la marca de Avoqado o con la suya.
        usandoLogoPropio: Boolean(design.logoUrl),
        usandoIconoPropio: Boolean(design.iconUrl),
      })
    },
  )

  server.tool(
    'configure_wallet_card',
    "Change how a venue's customer wallet card LOOKS: its colours (given as #RRGGBB), the shape of the stamps (CIRCLE, STAR, HEART or SQUARE), and the URLs of its own logo and icon images. Only the fields you pass change; anything you omit keeps its current value. Because EVERY customer of that venue sees this card on their phone, by DEFAULT it only PREVIEWS (current → new per field); call again with confirm:true to apply. Requires loyalty:update.",
    {
      venueId: z.string().describe('Venue whose card to restyle (must be in your scope)'),
      backgroundColor: z.string().optional().describe('Card background, #RRGGBB'),
      textColor: z.string().optional().describe('Colour of the values, #RRGGBB'),
      labelColor: z.string().optional().describe('Colour of the small labels, #RRGGBB'),
      stripColor: z.string().optional().describe('Background of the stamp band, #RRGGBB'),
      stampFilledColor: z.string().optional().describe('Colour of an earned stamp, #RRGGBB'),
      stampEmptyColor: z.string().nullable().optional().describe('Outline of a missing stamp; null = derive it from the earned colour'),
      stampShape: z.enum(['CIRCLE', 'STAR', 'HEART', 'SQUARE']).optional().describe('Shape of each stamp'),
      logoUrl: z.string().nullable().optional().describe("https URL of the venue's own logo image; null removes it"),
      iconUrl: z.string().nullable().optional().describe("https URL of the venue's own icon image; null removes it"),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview (current → new)'),
    },
    async ({ venueId, confirm, ...campos }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:update', venueId)
      const planGate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'La credencial del cliente')
      if (planGate) return text({ ok: false, planRequired: true, error: planGate })

      const patch = Object.fromEntries(Object.entries(campos).filter(([, v]) => v !== undefined))
      if (Object.keys(patch).length === 0) return text({ ok: false, error: 'No pasaste ningún campo para cambiar.' })

      const actual = await getCardDesign(venueId)

      const LBL: Record<string, string> = {
        backgroundColor: 'Fondo de la tarjeta',
        textColor: 'Color del texto',
        labelColor: 'Color de las etiquetas',
        stripColor: 'Fondo de la banda de sellos',
        stampFilledColor: 'Sello ganado',
        stampEmptyColor: 'Sello que falta',
        stampShape: 'Forma del sello',
        logoUrl: 'Logo del negocio',
        iconUrl: 'Icono del negocio',
      }

      if (!confirm) {
        const no = await noSePuede(() => assertValidDesign(patch as Parameters<typeof saveCardDesign>[1]))
        if (no) return no
        // 🔴 Vista previa obligatoria: esto lo ve TODO cliente del negocio en su
        // telefono, y un color equivocado no da ningun error — Apple lo ignora y
        // pinta la tarjeta gris. Que un humano lea el cambio antes es la unica
        // barrera contra una peticion vaga malinterpretada.
        const changes = Object.entries(patch).map(([k, to]) => ({
          label: LBL[k] ?? k,
          from: (actual as unknown as Record<string, unknown>)[k] ?? null,
          to,
        }))
        return text({
          ok: false,
          requiresConfirmation: true,
          changes,
          message: `Esto cambiará cómo ven su tarjeta TODOS los clientes de este negocio:\n${changes
            .map(c => `• ${c.label}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`)
            .join('\n')}\n\nConfirma con el operador; luego vuelve a llamar con confirm:true.`,
        })
      }

      try {
        // El servicio valida el formato de cada color: un valor invalido se rechaza
        // aqui y nunca llega a la tarjeta de nadie.
        const design = await saveCardDesign(venueId, patch as Parameters<typeof saveCardDesign>[1])
        await auditMcpWrite(scope, {
          action: 'WALLET_CARD_DESIGN_UPDATED',
          entity: 'WalletCardDesign',
          entityId: venueId,
          venueId,
          data: patch,
        })
        return text({ ok: true, design })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // hz:39ee10e9:D2 (founder, 25-dic): herramienta propia y no los interruptores de `configure_loyalty`: así lo que el dueño confirma quiere decir
  // lo mismo aunque el plan cambie entre la vista previa y la confirmación (auditoría r3 #1). Con el plan se rechaza: ahí manda el programa.
  server.tool(
    'set_earned_loyalty_use',
    'Only for a venue whose plan does NOT include the loyalty program: choose whether customers may still use what they ALREADY earned (points, and stamp-card rewards) at the register and in the online store. Nobody earns anything new either way, and nothing is deleted: turning it back on makes it usable again. With the loyalty program in the plan it is rejected (use configure_loyalty). By DEFAULT it only PREVIEWS what is still unused; confirm with the operator and call again with confirm:true. Requires loyalty:update.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      acceptPoints: z.boolean().optional().describe('true = customers can use the points they already earned; false = no longer accepted'),
      acceptStampRewards: z
        .boolean()
        .optional()
        .describe('true = customers can use the stamp-card rewards they already earned; false = no longer accepted'),
      confirm: z.boolean().optional().describe('Must be true to actually change it; without it you get a preview'),
    },
    async ({ venueId, acceptPoints, acceptStampRewards, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:update', venueId)
      const cambios = [
        ...(acceptPoints !== undefined ? [`los puntos ya ganados ${acceptPoints ? 'se aceptan' : 'ya no se aceptan'}`] : []),
        ...(acceptStampRewards !== undefined
          ? [`los premios de sellos ya ganados ${acceptStampRewards ? 'se aceptan' : 'ya no se aceptan'}`]
          : []),
      ]
      if (cambios.length === 0) return text({ ok: false, error: 'Di si se aceptan los puntos, los premios de sellos o los dos.' })
      const pedido = { pointsActive: acceptPoints, stampsActive: acceptStampRewards }
      try {
        if (!confirm) {
          const earned = await loGanadoPorCambiar(venueId, pedido) // las mismas negativas que al guardar
          return text({
            ok: false,
            requiresConfirmation: true,
            earned,
            message: `Quedará así: ${cambios.join('; ')}. No se borra nada y nadie gana puntos ni sellos nuevos.${acceptPoints ? ' Si el negocio vuelve a contratar la lealtad, el programa de puntos queda prendido.' : ''} Confirma con el operador; luego vuelve a llamar con confirm:true.`,
          })
        }
        const earned = await cambiarLoGanado(venueId, pedido, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'LOYALTY_CONFIG_UPDATED',
          entity: 'LoyaltyConfig',
          entityId: venueId,
          venueId,
          data: { acceptPoints, acceptStampRewards },
        })
        return text({ ok: true, earned })
      } catch (err) {
        return text({ ok: false, error: rechazoParaElMcp(err) })
      }
    },
  )

  // ==========================================
  // CARTILLA DE SELLOS — avance y canje del premio
  // ==========================================

  server.tool(
    'stamp_card_status',
    "Read a customer's stamp card at a venue: how many stamps they have on the card in progress, how many that card needs, what the reward is, and how many rewards they already earned but have not claimed yet. Note the required count comes from the CARD, not from the current settings — a card keeps the rule it was opened with, so a customer half-way through is not affected when the venue changes the target. Read-only; requires loyalty:read.",
    {
      venueId: z.string().describe('Venue whose card to read (must be in your scope)'),
      customerId: z.string().describe('Customer whose card to read'),
    },
    async ({ venueId, customerId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:read', venueId)
      const planGate = await candadoParaUsarLoGanado(venueId, customerId)
      if (planGate) return text({ ok: false, planRequired: true, error: planGate })

      // stampCardId es interno del ajuste a mano: la salida de esta tool certificada se queda exactamente como estaba.
      const { stampCardId: _stampCardId, ...estado } = await getStampCardStatus(venueId, customerId)
      // hz:39ee10e9:D2: sin plan y con los premios apagados por el dueño, lo mismo que dice la caja: ninguno.
      const apagados = await premiosApagadosSinPlan(venueId)
      const pendientes = apagados
        ? []
        : await prisma.stampReward.findMany({
            where: { venueId, customerId, status: 'PENDING' },
            select: { id: true, rewardLabel: true, rewardType: true, expiresAt: true },
            orderBy: { createdAt: 'asc' },
          })

      // S6 (hz:ca384958:D3): tool certificada, su salida no cambia; las partes de un combo se ven en la vista previa de redeem_stamp_reward.
      return text({ ok: true, ...estado, ...(apagados ? { pendingRewards: 0 } : {}), rewardsToClaim: pendientes })
    },
  )

  server.tool(
    'redeem_stamp_reward',
    "Apply a customer's earned stamp-card reward to an OPEN bill, as a discount. This LOWERS what the customer pays, so by DEFAULT it only PREVIEWS what would happen: for a free-product reward it says WHICH item of the bill receives it and how much it takes off; call again with confirm:true to actually apply it. It refuses on a bill that is already paid or partly paid, on a reward that was already claimed or has expired, and on a bill with nothing left to discount. A percentage or fixed-amount reward applies to the whole bill. A free-product reward goes to the product (or the item of the category) the venue chose for it; if the bill does not have that item nothing is applied and it says what to add. Older rewards with no chosen item go to the item that gives the customer the most. A combo reward (several items given together) is only redeemed at the register when the sale is charged: its preview lists the parts and offers nothing to confirm. Requires loyalty:redeem.",
    {
      venueId: z.string().describe('Venue where the bill is open (must be in your scope)'),
      orderId: z.string().describe('The open bill to apply the reward to'),
      rewardId: z.string().describe('The earned reward to claim (see stamp_card_status)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply it; without it you get a preview'),
      expectedDiscount: z
        .number()
        .finite()
        .nonnegative()
        .optional()
        .describe(
          "With confirm:true, the preview's expectedDiscount (pesos, how much the bill goes down): the reward is applied only if the bill still goes down exactly that; if the bill changed, nothing is applied and it says the new amount",
        ),
      resolvedOrderItemId: z
        .string()
        .optional()
        .describe(
          'The bill item the preview showed the reward landing on; the confirmation fills it, never invent it. If the reward would now land on another item, nothing is applied',
        ),
      expectedUpdatedAt: z
        .string()
        .datetime()
        .optional()
        .describe(
          'The reward version the preview showed; the confirmation fills it, never invent it. Required with confirm:true; if the reward changed since the preview, nothing is applied and you must preview again',
        ),
    },
    async ({ venueId, orderId, rewardId, confirm, expectedDiscount, resolvedOrderItemId, expectedUpdatedAt }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('loyalty:redeem', venueId) // 🔴 dinero: permiso propio, no `loyalty:update`
      const planGate = await planGateMessage(venueId, 'LOYALTY_PROGRAM', 'El programa de lealtad')
      if (planGate) {
        // hz:39ee10e9:D2 (founder, 25-dic): sin plan, un premio YA ganado se canjea igual que en la caja, salvo que el dueño los apagara.
        const ganado = await prisma.stampReward.findFirst({ where: { id: rewardId, venueId }, select: { id: true } })
        if (!ganado) return text({ ok: false, planRequired: true, error: planGate })
        if (await premiosApagadosSinPlan(venueId))
          return text({ ok: false, error: 'El negocio apagó los premios de la tarjeta de sellos.' })
      }

      if (!confirm) {
        // 🔴 Vista previa obligatoria: esto REGALA producto. Un id equivocado
        // interpretado de una petición vaga sale del inventario de alguien.
        // Codex código r1 · H6: lo que hará el canje, con su MISMO cálculo, tope y guardas (sólo leyendo). Si el canje lo rechazaría,
        // `ok:false` con su texto: nunca se ofrece confirmar. Sólo el descuento: «la cuenta pasaría a $Y» mentía con cargos en %.
        // D1 (dirección A, Codex r2 #8): el canje mismo, deshecho al final: la baja es la del recálculo real (con un % de cuenta, el
        // premio de $70 baja la cuenta $63 porque el % se recalcula sin la pieza regalada). Eso es lo que se enseña y se ata.
        const vista = await vistaPreviaDelCanje(venueId, orderId, rewardId)
        // S6: un combo no se ofrece; se enseñan sus partes (sin nada que confirmar).
        if (!vista.ok) return text({ ok: false, error: vista.error, ...(vista.partes ? { parts: vista.partes } : {}) })
        const { reward: premio, baja: discountAmount } = vista
        const pesos = (n: number) => `$${n.toFixed(2)}`
        let lands: { item: string; discount: number } | { wholeBill: true; type: string; value: number | null; discount: number }
        let queHara: string
        if (vista.renglonPremiadoId) {
          const renglon = await prisma.orderItem.findFirst({
            where: { id: vista.renglonPremiadoId, orderId },
            select: { productName: true },
          })
          const item = renglon?.productName ?? '(artículo de la cuenta)'
          lands = { item, discount: discountAmount }
          queHara = `regalará "${item}": descontará ${pesos(discountAmount)}`
          if (Math.abs(vista.discountAmount - discountAmount) > 0.005) {
            queHara += ` (la pieza vale ${pesos(vista.discountAmount)}; el % de la cuenta se recalcula sin ella)`
          }
        } else {
          const valor = premio.rewardValue == null ? null : Number(premio.rewardValue)
          lands = { wholeBill: true, type: premio.rewardType, value: valor, discount: discountAmount }
          queHara = `descontará ${pesos(discountAmount)} de la cuenta`
        }

        return text({
          ok: false,
          requiresConfirmation: true,
          reward: premio.rewardLabel,
          rewardStatus: premio.status,
          order: { number: vista.order.orderNumber, total: Number(vista.order.total), paymentStatus: vista.order.paymentStatus },
          lands,
          // Se ata a la confirmación (`catalog.ts`): el canje exige esta BAJA; si la cuenta cambió entre los dos pasos, no se aplica.
          expectedDiscount: discountAmount,
          // Codex código r2 · R6: y la pieza que se enseñó (el mismo campo atado de «Anular producto»); otra pieza del mismo precio, no.
          ...(vista.renglonPremiadoId ? { resolvedOrderItemId: vista.renglonPremiadoId } : {}),
          // Codex código r3 · R6b: y la versión del premio que se enseñó (un premio reactivado conserva su id).
          expectedUpdatedAt: premio.updatedAt.toISOString(),
          message:
            `Vas a aplicar "${premio.rewardLabel}" a la cuenta ${vista.order.orderNumber}: ${queHara}.\n` +
            'El premio se quema y no se puede volver a usar. Confirma con el operador; luego vuelve a llamar con confirm:true.',
        })
      }

      // R6b: sin la versión, la confirmación viene de una vista previa anterior a esta regla: no se canjea a ciegas.
      if (!expectedUpdatedAt) {
        return text({
          ok: false,
          needsInput: true,
          error: 'Esta confirmación es de una vista previa anterior: pide la vista previa otra vez.',
        })
      }
      try {
        const r = await redeemStampReward(venueId, orderId, rewardId, {
          staffId: scope.staffId,
          origen: { tipo: 'MCP' },
          ...(expectedDiscount !== undefined ? { bajaEsperada: expectedDiscount } : {}),
          ...(resolvedOrderItemId !== undefined ? { renglonEsperado: resolvedOrderItemId } : {}),
          versionEsperada: new Date(expectedUpdatedAt),
        })
        // El servicio ya escribe su propio ActivityLog; esto deja además el rastro
        // de que la acción vino del MCP y no del mostrador.
        await auditMcpWrite(scope, {
          action: 'STAMP_REWARD_REDEEMED',
          entity: 'StampReward',
          entityId: rewardId,
          venueId,
          data: { orderId, discountAmount: r.discountAmount },
        })
        return text({ ok: true, applied: r.rewardLabel, discountAmount: r.discountAmount })
      } catch (err) {
        // H6: la cuenta cambió entre la vista previa y la confirmación: no se aplicó; el texto ya dice el monto nuevo.
        const code = (err as { code?: string }).code
        return text({ ok: false, ...(code === 'STAMP_REWARD_AMOUNT_CHANGED' ? { code } : {}), error: (err as Error).message })
      }
    },
  )
}
