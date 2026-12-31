import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import { quedaHecho } from '@/utils/quedaHecho'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { clientesQueCoinciden, nombreVisible, veContacto } from '../contactoOculto'
import { cayoEnOtro } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import { planGateMessage } from '../planGate'
import {
  CUSTOMER_EMAIL_TAKEN,
  CUSTOMER_PHONE_TAKEN,
  createCustomer,
  decideCustomerApprovalFromDashboard,
  updateCustomer,
  exigirContactoLibre,
} from '@/services/dashboard/customer.dashboard.service'
import { venueRequiresApproval } from '@/services/public/customerBookingAccess.service'
import { MobileUpdateCustomerSchema } from '@/schemas/dashboard/customer.schema'
import { sinPisarLoOculto } from '@/services/customers/contactoOculto'
import { YA_ES_VENTA } from '@/services/shared/cuentaDeEncargo'

const RESERVATIONS_GATE = ['RESERVATIONS', 'Las reservaciones'] as const

/** Pure: merge tag changes onto a customer's current tags — add, remove, dedupe (case-insensitive, keeps first-seen casing & order). */
export function applyTagChanges(current: string[], add: string[] = [], remove: string[] = []): string[] {
  const removeSet = new Set(remove.map(t => t.toLowerCase()))
  const seen = new Set<string>()
  const result: string[] = []
  for (const t of [...current, ...add]) {
    const key = t.toLowerCase()
    if (removeSet.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(t)
  }
  return result
}

/** Sin espacios, guiones ni paréntesis; un `+` sólo al principio. Igual que las apps del POS. */
export function normalizarTelefono(texto: string): string {
  const limpio = texto.trim()
  const digitos = limpio.replace(/\D/g, '')
  return limpio.startsWith('+') ? `+${digitos}` : digitos
}

export function registerCustomerTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'find_customer',
    'Find customers of a venue you can access by name, email or phone (partial, case-insensitive), OR omit the search term to list your top customers by total spent. Returns each with visits, total spent, loyalty points, tags (e.g. VIP), and contact — ranked by total spent. Answers "busca al cliente X / ¿es VIP? / ¿cuánto ha gastado?" and "¿quiénes son mis mejores clientes?". Pass venueId.',
    {
      venueId: z.string().describe('Venue whose customers to search (must be in your scope)'),
      search: z.string().optional().describe('Name, email or phone (partial). Omit to list your top customers by spend.'),
      limit: z.number().int().positive().max(25).optional().describe('Max results (default 10)'),
    },
    async ({ venueId, search, limit }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:read', venueId) // read gate — mirror the dashboard's checkPermission
      const customers = await prisma.customer.findMany({
        where: {
          active: true,
          ...where,
          ...(search
            ? {
                ...(await clientesQueCoinciden(guard, venueId, search)),
              }
            : {}),
        },
        select: {
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          totalVisits: true,
          totalSpent: true,
          loyaltyPoints: true,
          tags: true,
          createdAt: true,
        },
        orderBy: { totalSpent: 'desc' },
        take: limit ?? 10,
      })
      return text({
        venueId,
        count: customers.length,
        customers: customers.map(c => ({
          name: `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || null,
          email: c.email,
          phone: c.phone,
          visits: c.totalVisits,
          totalSpent: Number(c.totalSpent),
          loyaltyPoints: c.loyaltyPoints,
          tags: c.tags,
          since: c.createdAt.toISOString(),
        })),
      })
    },
  )

  server.tool(
    'customer_history',
    'Order history for ONE customer of a venue you can access: find them by name, email or phone, then see their recent orders (number, total, status, date) plus their lifetime summary (visits, total & average spend, loyalty points, tags). The natural drill-down after find_customer — answers "¿qué ha pedido Juan?", "¿cuándo vino por última vez?", "¿cuánto gasta por visita?". Pass venueId + a search term.',
    {
      venueId: z.string().describe('Venue whose customer to look up (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      limit: z.number().int().positive().max(50).optional().describe('Max recent orders to return (default 20, newest first)'),
    },
    async ({ venueId, search, limit }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:read', venueId) // read gate — mirror the dashboard's checkPermission
      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          totalVisits: true,
          totalSpent: true,
          averageOrderValue: true,
          loyaltyPoints: true,
          tags: true,
          createdAt: true,
        },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ found: false, message: `No encontré ningún cliente que coincida con "${search}" en este local.` })
      }

      const c = matches[0]
      // Customers link to orders TWO ways: the direct Order.customerId FK AND the OrderCustomer
      // junction (what the TPV payment flow uses — see payment.tpv.service `oc.customerId`). Match
      // EITHER so a customer's orders aren't silently dropped when only the junction is set.
      const orders = await prisma.order.findMany({
        where: { ...base, OR: [{ customerId: c.id }, { orderCustomers: { some: { customerId: c.id } } }], AND: [YA_ES_VENTA] },
        select: { orderNumber: true, total: true, status: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: limit ?? 20,
      })
      return text({
        found: true,
        venueId,
        customer: {
          name: `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || null,
          email: c.email,
          phone: c.phone,
          visits: c.totalVisits,
          totalSpent: Number(c.totalSpent),
          averageOrderValue: Number(c.averageOrderValue),
          loyaltyPoints: c.loyaltyPoints,
          tags: c.tags,
          since: c.createdAt.toISOString(),
        },
        // If the search was ambiguous, surface the runners-up so the model can disambiguate.
        ...(matches.length > 1
          ? { otherMatches: matches.slice(1).map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || m.email || m.phone) }
          : {}),
        orderCount: orders.length,
        orders: orders.map(o => ({
          orderNumber: o.orderNumber,
          total: Number(o.total),
          status: o.status, // PENDING | CONFIRMED | PREPARING | READY | COMPLETED | CANCELLED | DELETED
          date: o.createdAt.toISOString(),
        })),
      })
    },
  )

  server.tool(
    'set_customer_tags',
    'Add and/or remove tags on a customer of a venue you can access — e.g. mark VIP, flag an allergy, note a birthday month. Find them by name/email/phone, then pass tags to add and/or remove (tags are free-text segmentation labels, merged onto their existing ones). This WRITES — it changes the customer; requires customers:update. If the search matches several customers it returns them so you can be specific. Does NOT touch money, balances or loyalty points.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      add: z.array(z.string().min(1)).optional().describe('Tags to add, e.g. ["VIP","Alergico-Nueces"]'),
      remove: z.array(z.string().min(1)).optional().describe('Tags to remove (case-insensitive)'),
    },
    async ({ venueId, search, add, remove }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:update', venueId) // write gate (per-venue role; custom roles honored)
      if (!add?.length && !remove?.length) return text({ ok: false, error: 'Pasa al menos un tag en add o remove.' })

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
        select: { id: true, firstName: true, lastName: true, tags: true },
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
      const newTags = applyTagChanges(c.tags, add ?? [], remove ?? [])
      try {
        // Customer was resolved from a venue-scoped query, so update-by-id stays in-tenant.
        const updated = await withDeadlockRetry(
          tx =>
            tx.customer.update({
              where: { id: c.id },
              data: { tags: newTags },
              select: { firstName: true, lastName: true, tags: true },
            }),
          { etiqueta: 'registerCustomerTools' },
        )
        await auditMcpWrite(scope, {
          action: 'CUSTOMER_TAGS_SET',
          entity: 'Customer',
          entityId: c.id,
          venueId,
          data: { added: add ?? [], removed: remove ?? [], tags: updated.tags },
        })
        return text({
          ok: true,
          customer: { name: `${updated.firstName ?? ''} ${updated.lastName ?? ''}`.trim() || null, tags: updated.tags },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'add_customer_note',
    'Append a free-text note to a customer of a venue you can access — for longer context than a tag (e.g. "prefiere mesa junto a la ventana", "se quejó del servicio el 5/jun"). Find them by name/email/phone; the note is APPENDED to their existing notes (nothing is overwritten). This WRITES — requires customers:update. If the search matches several customers it returns them so you can be specific. Does NOT touch money, balances or loyalty.',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z.string().min(1).describe('Customer name, email or phone (partial, case-insensitive)'),
      note: z.string().min(1).describe('The note text to append'),
    },
    async ({ venueId, search, note }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:update', venueId) // write gate (per-venue role; custom roles honored)

      const matches = await prisma.customer.findMany({
        where: {
          active: true,
          ...base,
          ...(await clientesQueCoinciden(guard, venueId, search)),
        },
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
      try {
        const updated = await withDeadlockRetry(
          async tx => {
            // Se agrega a lo que la ficha dice AHORA: leída antes, dos notas a la vez dejaban una.
            const [ahora] = await tx.$queryRaw<
              { notes: string | null }[]
            >`SELECT notes FROM "Customer" WHERE id = ${c.id} FOR NO KEY UPDATE`
            const ficha = await tx.customer.update({
              where: { id: c.id },
              data: { notes: ahora?.notes ? `${ahora.notes}\n${note}` : note }, // append — never overwrite existing context
              select: { firstName: true, lastName: true, notes: true },
            })
            await quedaHecho(tx, 'add_customer_note')
            return ficha
          },
          { etiqueta: 'registerCustomerTools' },
        )
        await auditMcpWrite(scope, {
          action: 'CUSTOMER_NOTE_ADDED',
          entity: 'Customer',
          entityId: c.id,
          venueId,
          data: { note },
        })
        return text({
          ok: true,
          customer: { name: `${updated.firstName ?? ''} ${updated.lastName ?? ''}`.trim() || null, notes: updated.notes },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'create_customer',
    'Create a NEW customer in a venue you can access. Requires at least an email OR a phone (one is enough); optionally first/last name, notes, tags, marketing consent. Fails if a customer with the same email or phone already exists in the venue. This WRITES — requires customers:create. Capturing marketing consent requires the venue to have a registered privacy notice (aviso de privacidad) — if it does not, the customer is still created but consent is NOT recorded, and the response carries a consentWarning explaining why.',
    {
      venueId: z.string().describe('Venue to create the customer in (must be in your scope)'),
      firstName: z.string().optional().describe('First name'),
      lastName: z.string().optional().describe('Last name'),
      email: z.string().optional().describe('Email (email or phone required)'),
      phone: z.string().optional().describe('Phone (email or phone required)'),
      notes: z.string().optional().describe('Free-text notes'),
      tags: z.array(z.string().min(1)).optional().describe('Tags, e.g. ["VIP"]'),
      marketingConsent: z.boolean().optional().describe('Whether the customer consented to marketing'),
    },
    async ({ venueId, firstName, lastName, email, phone, notes, tags, marketingConsent }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:create', venueId) // write gate (per-venue role)
      if (!email && !phone) return text({ ok: false, error: 'Pasa al menos un email o un teléfono.' })

      try {
        // `performedBy: scope.staffId` — sin esto, createCustomer no puede atribuir el
        // ConsentEvent a nadie (mismo patrón que decideCustomerApprovalFromDashboard abajo).
        // hz:a3cf9914:D28: el servicio ya escribe la bitácora del alta con quién la hizo; aquí el renglón es el del MCP (abajo,
        // esperado y con su procedencia), así que se le pide que no escriba el suyo: saldrían dos altas al filtrar por empleado.
        const created = await createCustomer(venueId, { firstName, lastName, email, phone, notes, tags, marketingConsent }, scope.staffId, {
          sinBitacora: true,
        })
        // 🔴 `consentWarning` viaja cuando marketingConsent:true se pidió pero el venue no
        // tiene aviso de privacidad registrado (Task 5) — el customer SÍ se crea, pero el
        // consentimiento no se pudo capturar. Descartarlo aquí (como hacía antes de esta
        // corrección) deja al llamador creyendo que el cliente quedó suscrito sin estarlo.
        // Mismo patrón de cast que `customer.dashboard.controller.ts` createCustomer/updateCustomer.
        const { consentWarning, ...customer } = created as typeof created & {
          consentWarning?: { code: string; reason: string }
        }
        await auditMcpWrite(scope, {
          action: 'CUSTOMER_CREATED',
          entity: 'Customer',
          entityId: customer.id,
          venueId,
          data: { email: email ?? null, phone: phone ?? null, name: `${firstName ?? ''} ${lastName ?? ''}`.trim() || null },
        })
        return text({
          ok: true,
          customer: {
            id: customer.id,
            name: `${customer.firstName ?? ''} ${customer.lastName ?? ''}`.trim() || null,
            email: customer.email,
            phone: customer.phone,
          },
          ...(consentWarning ? { consentWarning } : {}),
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'update_customer_contact',
    "Change the first name, last name, phone and/or email of an existing customer of a venue you can access (e.g. put a name on a customer that only had a phone). Find them by name/email/phone. TWO STEPS: the first call returns requiresConfirmation with a 'before → after' preview and the customerId, and writes NOTHING; call again with the returned confirmationArguments (they carry expectedCustomerId), confirm:true and the confirmationToken (the confirmation only applies to that customer). Only the fields that actually change are written; a field cannot be emptied. This WRITES — requires customers:update. If the search matches several customers it returns them so you can be specific. Does NOT touch money, balances, loyalty, tags or notes.",
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      search: z
        .string()
        .optional()
        .describe('Customer name, email or phone (partial, case-insensitive); not needed once you have customerId'),
      expectedCustomerId: z.string().optional().describe('The customer shown in the preview; required with confirm:true'),
      firstName: z.string().optional().describe('New first name'),
      lastName: z.string().optional().describe('New last name'),
      phone: z.string().optional().describe('New phone, digits with optional leading + (spaces and dashes are removed)'),
      email: z.string().optional().describe('New email'),
      confirm: z.boolean().optional().describe('true = save; omit to get the before → after preview first'),
    },
    async ({ venueId, search, expectedCustomerId, firstName, lastName, phone, email, confirm }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('customers:update', venueId) // write gate (per-venue role; custom roles honored)

      let pedido: { firstName?: string; lastName?: string; phone?: string; email?: string } = {
        firstName: firstName?.trim() || undefined,
        lastName: lastName?.trim() || undefined,
        phone: phone ? normalizarTelefono(phone) || undefined : undefined,
        email: email?.trim() || undefined,
      }
      if (!pedido.firstName && !pedido.lastName && !pedido.phone && !pedido.email) {
        return text({ ok: false, error: 'Pasa al menos un dato nuevo: nombre, apellido, teléfono o correo.' })
      }

      // 🔴 La confirmación queda amarrada al cliente REVISADO (Codex r4 #1): repetir la búsqueda podía apuntar a otra
      // persona si entre la vista previa y el «sí» alguien renombró a un cliente.
      if (confirm && !expectedCustomerId) {
        return text({
          ok: false,
          error: 'Para guardar usa los datos de la vista previa (traen expectedCustomerId), junto con confirm:true.',
        })
      }
      if (!expectedCustomerId && !search?.trim()) return text({ ok: false, error: 'Pasa una búsqueda (nombre, correo o teléfono).' })
      const matches = await prisma.customer.findMany({
        where: expectedCustomerId
          ? { ...base, active: true, id: expectedCustomerId }
          : { ...base, active: true, ...(await clientesQueCoinciden(guard, venueId, search!)) },
        select: { id: true, firstName: true, lastName: true, phone: true, email: true },
        orderBy: { totalSpent: 'desc' },
        take: 5,
      })
      if (matches.length === 0) {
        return text({ ok: false, error: `No encontré ningún cliente que coincida con "${expectedCustomerId ?? search}" en este local.` })
      }
      if (matches.length > 1) {
        return text({
          ok: false,
          ambiguous: true,
          error: `"${search}" coincide con varios clientes — sé más específico.`,
          matches: matches.map(m => ({
            expectedCustomerId: m.id,
            name: `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || m.phone || m.email || '(sin nombre)',
          })),
        })
      }
      const c = matches[0]
      // Quien no ve el contacto puede llenarlo si falta, nunca reemplazarlo (hz:e255fb63:D1): se niega antes de enseñar el que hay.
      const sinContacto = !veContacto(guard, venueId)
      if (sinContacto) {
        const no = await noSePuede(() => (pedido = sinPisarLoOculto(c, pedido)))
        if (no) return no
      }

      // Sólo lo que cambia de verdad: no se pisa lo que otro editó en los demás campos.
      const cambios: Record<string, string> = {}
      const preview: string[] = []
      const campos = [
        ['firstName', 'Nombre', nombreVisible(guard, venueId, c.firstName)],
        ['lastName', 'Apellido', nombreVisible(guard, venueId, c.lastName)],
        ['phone', 'Teléfono', c.phone],
        ['email', 'Correo', c.email],
      ] as const
      for (const [campo, etiqueta, actual] of campos) {
        const nuevo = pedido[campo]
        const igual = campo === 'email' ? nuevo?.toLowerCase() === actual?.toLowerCase() : nuevo === actual
        if (nuevo && !igual) {
          cambios[campo] = nuevo
          preview.push(`${etiqueta}: ${actual || '(vacío)'} → ${nuevo}`)
        }
      }
      if (preview.length === 0) return text({ ok: false, error: 'El cliente ya tiene esos datos; no hay nada que cambiar.' })

      // Los mismos formatos que la puerta del POS (y mensajes en español).
      const forma = MobileUpdateCustomerSchema.shape.body.safeParse(cambios)
      if (!forma.success) return text({ ok: false, error: forma.error.errors.map(e => e.message).join(', ') })

      if (!confirm) {
        const no = await noSePuede(() => exigirContactoLibre(venueId, c, cambios))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          // El candado de confirmación del catálogo (catalog.ts) ata este campo a la confirmación.
          expectedCustomerId: c.id,
          preview,
          message: 'Revisa el cambio con el usuario antes de guardarlo.',
        })
      }

      try {
        const updated = await updateCustomer(venueId, c.id, cambios, scope.staffId, ...(sinContacto ? [{ sinContacto }] : []))
        await auditMcpWrite(scope, {
          action: 'CUSTOMER_CONTACT_UPDATED',
          entity: 'Customer',
          entityId: c.id,
          venueId,
          data: { cambios: preview },
        })
        // Sólo contacto: el registro completo trae la contraseña cifrada del portal del cliente.
        return text({
          ok: true,
          customer: {
            id: updated.id,
            firstName: updated.firstName,
            lastName: updated.lastName,
            phone: updated.phone,
            email: updated.email,
          },
        })
      } catch (err) {
        const code = (err as { code?: string }).code
        if (code === CUSTOMER_PHONE_TAKEN) return text({ ok: false, error: 'Ese teléfono ya es de otro cliente.' })
        if (code === CUSTOMER_EMAIL_TAKEN) return text({ ok: false, error: 'Ese correo ya es de otro cliente.' })
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // ==========================================================================
  // Fase 1 — aprobación de clientes (el negocio decide quién reserva en línea)
  // ==========================================================================

  server.tool(
    'customers_awaiting_approval',
    "List the customers waiting for the venue to approve their online-booking account (Fase 1). Oldest first — whoever has been waiting longest is served first. Returns each customer's approvalVersion, which decide_customer_approval needs.",
    {
      venueId: z.string().describe('Venue whose waiting list you want (must be in your scope)'),
      limit: z.number().int().min(1).max(100).optional().describe('Max customers to return (default 20)'),
    },
    async ({ venueId, limit }) => {
      const where = guard.venueFilter(venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      guard.requirePermission('customers:approve', venueId, 'read')

      const take = limit ?? 20
      const [customers, total] = await Promise.all([
        prisma.customer.findMany({
          where: { ...where, active: true, approvalStatus: 'PENDING' },
          // `id` de desempate: `approvalRequestedAt` no es único, y sin él la paginación
          // puede perder filas.
          orderBy: [{ approvalRequestedAt: 'asc' }, { id: 'asc' }],
          take,
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            approvalVersion: true,
            approvalRequestedAt: true,
          },
        }),
        prisma.customer.count({ where: { ...where, active: true, approvalStatus: 'PENDING' } }),
      ])

      return text({ ok: true, total, customers })
    },
  )

  server.tool(
    'decide_customer_approval',
    'Approve or reject a customer so they can (or cannot) book online at this venue (Fase 1). This WRITES and is hard to undo for the person on the other side, so it is CONFIRM-GATED: the first call returns a preview and you must call again with confirm:true. Requires customers:approve (OWNER/ADMIN by default).',
    {
      venueId: z.string().describe('Venue that owns the customer (must be in your scope)'),
      customerId: z.string().min(1).describe('Customer id, from customers_awaiting_approval'),
      decision: z.enum(['APPROVED', 'REJECTED']).describe('APPROVED lets them book; REJECTED does not'),
      reason: z.string().max(500).optional().describe('Why — shown to the customer in the rejection email'),
      confirm: z.boolean().optional().describe('Must be true to actually decide; without it you get a preview'),
    },
    async ({ venueId, customerId, decision, reason, confirm }) => {
      const where = guard.venueFilter(venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      guard.requirePermission('customers:approve', venueId)

      // El cliente se resuelve DENTRO del venue: un id de otro negocio simplemente no existe
      // aquí, y decidir a ciegas sobre un id que el LLM inventó es justo lo que no puede pasar.
      const [customer] = await prisma.customer.findMany({
        where: { ...where, active: true, id: customerId },
        take: 1,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          approvalStatus: true,
          approvalVersion: true,
          approvalDecidedAt: true,
        },
      })
      if (!customer) {
        return text({ ok: false, error: `No encontré al cliente ${customerId} en ese negocio.` })
      }

      const nombre = [customer.firstName, customer.lastName].filter(Boolean).join(' ') || customer.email || customer.id
      const etiqueta = decision === 'APPROVED' ? 'APROBAR' : 'RECHAZAR'
      const pideAprobacion = await venueRequiresApproval(prisma, venueId)
      const otro = cayoEnOtro([customer.id, customer.approvalVersion, customer.email, pideAprobacion])
      if (otro) return otro

      if (!confirm) {
        // El correo sale de la misma fila que la decisión (`decideCustomerApproval`): también al aprobar, y no si ya estaba decidido así.
        const yaDecidido = customer.approvalStatus === decision && !!customer.approvalDecidedAt
        const correo = yaDecidido ? null : customer.email
        const aviso = yaDecidido
          ? 'Ya estaba decidido así: no cambia nada, ni el motivo, ni sale correo.'
          : [
              pideAprobacion
                ? `${decision === 'APPROVED' ? 'Aprobar le permite' : 'Rechazar le impide'} reservar en línea.`
                : 'Hoy el negocio no pide aprobación: puede reservar en línea con esta decisión o sin ella.',
              // El aviso sale segundos después y lee la ficha en ese momento (`customerApprovalOutbox`): se dice la de hoy, no se promete.
              correo
                ? veContacto(guard, venueId)
                  ? `Le llega un correo; hoy su ficha tiene ${correo}.`
                  : 'Le llega un correo al que hoy tiene su ficha.'
                : 'Le llegaría un correo, pero hoy su ficha no tiene.',
            ].join(' ')
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            customer: nombre,
            from: customer.approvalStatus,
            to: decision,
            reason: reason ?? null,
            correo: veContacto(guard, venueId) ? correo : null,
          },
          message:
            `Vas a ${etiqueta} a ${nombre}: ${customer.approvalStatus} → ${decision}` +
            // La plantilla de aprobación no lleva el motivo; la de rechazo, sí. Si ya estaba decidido así, ni se guarda.
            (reason && !yaDecidido
              ? `\nMotivo (${decision === 'REJECTED' ? 'va en el correo de rechazo' : 'sólo queda guardado, no va en el correo'}): ${reason}`
              : '') +
            `\n\n${aviso}` +
            '\n\nConfirma con el operador que esto es lo que pidió; luego vuelve a llamar con confirm:true.',
        })
      }

      try {
        // 🔴 `expectedVersion` sale de la fila que se acaba de leer, NUNCA de un parámetro
        // del LLM: es el write-CAS que evita pisar la decisión de otra persona.
        const result = await decideCustomerApprovalFromDashboard(venueId, customerId, {
          decision,
          reason,
          expectedVersion: customer.approvalVersion,
          actorStaffId: scope.staffId,
        })
        await auditMcpWrite(scope, {
          action: decision === 'APPROVED' ? 'CUSTOMER_APPROVAL_APPROVED' : 'CUSTOMER_APPROVAL_REJECTED',
          entity: 'Customer',
          entityId: customerId,
          venueId,
          data: { from: customer.approvalStatus, to: decision, reason: reason ?? null },
        })
        return text({ ok: true, customer: nombre, ...result })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
