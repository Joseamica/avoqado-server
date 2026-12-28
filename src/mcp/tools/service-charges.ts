import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { cayoEnOtro } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { planGateMessage } from '../planGate'
import {
  listServiceCharges,
  applyServiceCharge,
  exigirCargoSinAplicar,
  rechazarCargoSiYaHayDinero,
} from '@/services/mobile/service-charge.mobile.service'
import {
  createServiceCharge,
  exigirCambioPosible,
  exigirQueCabe,
  listServiceChargeCatalog,
  updateServiceCharge,
} from '@/services/dashboard/serviceCharge.dashboard.service'
import { createServiceChargeBodySchema, updateServiceChargeBodySchema } from '@/schemas/dashboard/serviceCharge.schema'
import AppError, { BadRequestError } from '@/errors/AppError'
import { Prisma } from '@prisma/client'
import { baseDeCargos, importeDeCargo } from '@/services/shared/serviceCharges'

export function registerServiceChargeTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'service_charges',
    'Los cobros por servicio configurados en un local al que tienes acceso: servicio por grupo grande, descorche, cargo por entrega, etc. Para cada uno devuelve si es porcentaje o monto fijo, su valor, si causa IVA, y a partir de cuántos comensales se aplica solo. A DIFERENCIA de la propina (que va al mesero y no causa IVA), un cobro por servicio es ingreso GRAVABLE del negocio y suma al total de la cuenta. Responde "¿cobro servicio a grupos? ¿cuánto es el descorche?".',
    {
      venueId: z.string().describe('Venue whose service charges to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      const gate = await planGateMessage(venueId, 'TABLE_SERVICE', 'El servicio de mesas')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const charges = await listServiceCharges(venueId)
      if (charges.length === 0) {
        return text({ ok: true, charges: [], message: 'Este local no tiene cobros por servicio configurados.' })
      }
      return text({
        ok: true,
        charges: charges.map(c => ({
          id: c.id,
          nombre: c.name,
          valor: c.type === 'PERCENTAGE' ? `${c.value}%` : `$${c.value.toFixed(2)}`,
          causaIva: c.taxable,
          automatico: c.autoApplyMinCovers ? `desde ${c.autoApplyMinCovers} comensales` : 'solo manual',
        })),
      })
    },
  )

  server.tool(
    'apply_service_charge',
    '🔴 CRITICAL (mueve dinero en una cuenta abierta). Aplica un cobro por servicio (descorche, cargo por entrega, servicio de grupo…) a una cuenta ABIERTA de un local al que tienes acceso: SUMA al total y cuenta como ingreso gravable del negocio. Pasa el orderId de la cuenta y el serviceChargeId del catálogo (usa service_charges para verlos). Por DEFECTO solo hace PREVIEW (total actual → total nuevo); llama otra vez con confirm:true para aplicarlo. Los cobros con regla por comensales casi siempre se ponen SOLOS: mira antes si la cuenta ya lo trae. Úsala si falta: la mesa se abrió sin internet o antes de guardar la regla, o alguien lo quitó. ESCRIBE — requiere orders:update.',
    {
      venueId: z.string().describe('Venue that owns the check (must be in your scope)'),
      orderId: z.string().describe('The OPEN order/check to charge'),
      serviceChargeId: z.string().describe('Catalog service-charge id (from service_charges)'),
      confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview'),
    },
    async ({ venueId, orderId, serviceChargeId, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:update', venueId)
      const gate = await planGateMessage(venueId, 'TABLE_SERVICE', 'El servicio de mesas')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const order = await prisma.order.findFirst({
        where: { id: orderId, venueId },
        select: { id: true, subtotal: true, discountAmount: true, total: true, paymentStatus: true, paidAmount: true },
      })
      if (!order) return text({ ok: false, error: 'No encontré esa cuenta en este local.' })
      // La misma regla que el alta, ANTES de la vista previa: no se pide confirmar algo que se va a rechazar (hz:518a5782:D11).
      try {
        await rechazarCargoSiYaHayDinero(prisma, venueId, order)
      } catch (error) {
        if (!(error instanceof BadRequestError)) throw error
        return text({ ok: false, error: error.message })
      }

      const charge = await prisma.serviceCharge.findFirst({ where: { id: serviceChargeId, venueId, active: true } })
      if (!charge) return text({ ok: false, error: 'No encontré ese cobro por servicio en el catálogo del local.' })

      // La misma fórmula que el alta y el recálculo (Codex r4 #2): lo que se aprueba es lo que se cobra.
      const amount = importeDeCargo(charge.type, charge.value, baseDeCargos(order.subtotal, order.discountAmount)).toNumber()
      const otro = cayoEnOtro([orderId, charge.id, charge.name, charge.type, String(charge.value), amount, String(order.total)])
      if (otro) return otro
      if (!confirm) {
        const no = await noSePuede(() => exigirCargoSinAplicar(prisma, orderId, serviceChargeId))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            cobro: charge.name,
            monto: amount,
            totalActual: Number(order.total),
            totalNuevo: new Prisma.Decimal(order.total).plus(amount).toNumber(),
          },
          message: `Esto agregará "${charge.name}" por $${amount.toFixed(2)} a la cuenta (total ${Number(order.total).toFixed(2)} → ${(Number(order.total) + amount).toFixed(2)}). Vuelve a llamar con confirm:true para aplicarlo.`,
        })
      }

      try {
        const totals = await applyServiceCharge(venueId, orderId, serviceChargeId, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'ORDER_SERVICE_CHARGE_APPLIED',
          entity: 'Order',
          entityId: orderId,
          venueId,
          data: { serviceChargeId, name: charge.name },
        })
        return text({
          ok: true,
          cobro: charge.name,
          cargosTotales: totals.serviceChargeAmount,
          totalCuenta: totals.total,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'save_service_charge',
    'Da de alta un cobro por servicio de un local (descorche, servicio por grupo, cargo por pastel…) o cambia, enciende o apaga uno que ya existe. Sin serviceChargeId crea; con serviceChargeId edita sólo los campos que mandes. El valor va en pesos o en % y con el IVA INCLUIDO. autoApplyMinCovers = desde cuántas personas se pone solo en la mesa (null = sólo a mano). Sólo se pone solo en las cuentas que se abran después de guardarlo: crear, editar o apagar NO cambia las que ya están abiertas. La propina NO va aquí (es voluntaria y el cliente la deja al pagar): un nombre con «propina» se rechaza. En la factura sale en su propio renglón, con el 16 % de IVA incluido; sólo se detiene si la cuenta trae productos al 8 % (frontera). No se borra: se apaga con active:false. Avisa siempre al operador: en México el cliente debe conocer y aceptar el cobro antes del servicio, y el mesero lo puede quitar. Por DEFECTO sólo hace PREVIEW (actual → nuevo); llama otra vez con confirm:true (y, al editar, el expectedUpdatedAt del preview) para guardarlo. ESCRIBE — requiere service-charges:manage y el servicio de mesas.',
    {
      venueId: z.string().describe('Venue that owns the catalog (must be in your scope)'),
      serviceChargeId: z.string().optional().describe('Omit to create; pass it to edit an existing one'),
      name: z.string().optional().describe('Name staff see when adding it to a check, up to 60 characters'),
      type: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']).optional().describe('PERCENTAGE (10 = 10%) or FIXED_AMOUNT (pesos)'),
      value: z.number().optional().describe('Whole percentage (1-100) or pesos with up to 2 decimals, tax included'),
      autoApplyMinCovers: z.number().nullable().optional().describe('Party size that adds it automatically; null = manual only'),
      active: z.boolean().optional().describe('Editing only: false turns it off, true turns it back on'),
      expectedUpdatedAt: z.string().optional().describe('Editing only: the value returned by the preview'),
      confirm: z.boolean().optional().describe('Must be true to actually save; without it you get a preview'),
    },
    async ({ venueId, serviceChargeId, expectedUpdatedAt, confirm, active, ...campos }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('service-charges:manage', venueId)
      const gate = await planGateMessage(venueId, 'TABLE_SERVICE', 'El servicio de mesas')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const AVISO = 'Avísalo en la carta y antes de servir: si el cliente no lo acepta, el mesero lo puede quitar.'
      try {
        if (!serviceChargeId) {
          const nuevo = createServiceChargeBodySchema.safeParse(campos)
          if (!nuevo.success) return text({ ok: false, error: nuevo.error.issues[0].message })
          if (!confirm) {
            await exigirQueCabe(prisma, venueId, nuevo.data.name)
            return text({
              ok: false,
              requiresConfirmation: true,
              nuevo: nuevo.data,
              ivaIncluido: true,
              message: `Se dará de alta «${nuevo.data.name}». ${AVISO} Confirma con el usuario y vuelve a llamar con confirm:true.`,
            })
          }
          const cobro = await createServiceCharge(venueId, nuevo.data, scope.staffId, await mcpProvenance(scope))
          return text({ ok: true, cobro })
        }

        const catalogo = await listServiceChargeCatalog(venueId)
        const actual = catalogo.find(c => c.id === serviceChargeId)
        if (!actual) return text({ ok: false, error: 'No encontré ese cobro por servicio en este local.', catalogo })
        const cambio = updateServiceChargeBodySchema.safeParse({
          ...campos,
          active,
          expectedUpdatedAt: confirm ? expectedUpdatedAt : actual.updatedAt.toISOString(),
        })
        if (!cambio.success) return text({ ok: false, error: cambio.error.issues[0].message })
        const { expectedUpdatedAt: visto, ...cambios } = cambio.data
        if (!confirm) {
          await exigirCambioPosible(prisma, venueId, actual, cambios)
          return text({
            ok: false,
            requiresConfirmation: true,
            actual,
            nuevo: { ...actual, ...cambios },
            expectedUpdatedAt: visto,
            message: `Las cuentas que ya están abiertas no cambian. Confirma con el usuario y vuelve a llamar con confirm:true y este expectedUpdatedAt.`,
          })
        }
        const cobro = await updateServiceCharge(
          venueId,
          serviceChargeId,
          new Date(visto),
          cambios,
          scope.staffId,
          await mcpProvenance(scope),
        )
        return text({ ok: true, cobro })
      } catch (error) {
        if (error instanceof AppError) return text({ ok: false, error: error.message })
        throw error
      }
    },
  )
}
