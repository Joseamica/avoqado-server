/**
 * hz:39ee10e9:D5, contra Postgres REAL y con el catálogo de verdad: lo que el asistente crea SIN pedir confirmación (una póliza, un activo,
 * una reserva, un producto…) se crea una vez, aunque se pierda la respuesta y lo vuelva a pedir igual. No hay firma de dónde agarrarse:
 * se reconoce por quién lo pide y con qué datos.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpProfile } from '@/mcp/directory/catalog'
import { text } from '@/mcp/respond'
import type { McpScope } from '@/mcp/scope'
import { registerAccountingTools } from '@/mcp/tools/accounting'
import { registerCustomerTools } from '@/mcp/tools/customers'
import { registerDiscountTools } from '@/mcp/tools/discounts'
import { registerInterVenueTransferTools } from '@/mcp/tools/interVenueTransfers'
import { registerMenuTools } from '@/mcp/tools/menu'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { createInterVenueTransfer } from '@/services/dashboard/interVenueTransfer.service'
import { createModifierGroup } from '@/services/dashboard/menu.dashboard.service'
import { seedBaseChart } from '@/services/fiscal/chartOfAccounts.service'
import { registerFixedAsset } from '@/services/fiscal/fixedAsset.service'
import prisma from '@/utils/prismaClient'
import { quedaHecho } from '@/utils/quedaHecho'
import { conectarPorElCatalogo, masTarde } from '@tests/__helpers__/mcp-por-el-catalogo'

jest.setTimeout(60000)

const orgId = `itest-d5-${randomUUID()}`
const venueId = orgId
const tiendaId = `${orgId}-tienda`
const rfc = `ITD${Date.now().toString(36).slice(-6).toUpperCase()}AB1`
const corePermissions = [
  'accounting:manage',
  'inventory-transfers:request',
  'reservations:create',
  'menu:create',
  'customers:update',
  'discounts:create',
]
let staffId: string
const abiertos: Array<{ close(): Promise<void> }> = []
type Llamar = (name: string, args: Record<string, unknown>) => Promise<any>

async function conectar(registrar: Array<(s: McpServer, scope: McpScope) => void>, quien: Partial<McpScope> = {}, perfil?: McpProfile) {
  const scope = {
    staffId,
    activeOrg: orgId,
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [venueId, tiendaId],
    perVenueAccess: new Map([venueId, tiendaId].map(id => [id, { corePermissions }])),
    ...quien,
  } as unknown as McpScope
  const c = await conectarPorElCatalogo(s => registrar.forEach(r => r(s, scope)), scope, perfil)
  abiertos.push(c)
  return c.call as Llamar
}

let asistente: Llamar

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await prisma.organization.create({ data: { id: orgId, name: orgId, email: `${orgId}@test.example`, phone: '5500000000' } })
  for (const id of [venueId, tiendaId])
    await prisma.venue.create({ data: { id, organizationId: orgId, name: id, slug: id, rfc, seatCapExempt: true } })
  staffId = (await prisma.staff.create({ data: { email: `${orgId}@staff.test`, firstName: 'Gerente', lastName: 'X' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  await prisma.menuCategory.create({ data: { venueId, name: 'Catálogo', slug: 'catalogo' } })
  await seedBaseChart(venueId, { staffId: null })
  asistente = await conectar([
    registerAccountingTools,
    registerCustomerTools,
    registerDiscountTools,
    registerInterVenueTransferTools,
    registerMenuTools,
    registerReservationTools,
  ])
})

afterAll(async () => {
  for (const c of abiertos) await c.close()
  const deAqui = { venueId: { in: [venueId, tiendaId] } }
  await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
  await prisma.fixedAsset.deleteMany({ where: { organizationId: orgId } })
  await prisma.journalLine.deleteMany({ where: { journalEntry: { organizationId: orgId } } })
  await prisma.journalEntry.deleteMany({ where: { organizationId: orgId } })
  await prisma.accountMapping.deleteMany({ where: { organizationId: orgId } })
  await prisma.ledgerAccount.updateMany({ where: { organizationId: orgId }, data: { parentId: null } })
  await prisma.ledgerAccount.deleteMany({ where: { organizationId: orgId } })
  await prisma.reservation.deleteMany({ where: deAqui })
  await prisma.reservationWaitlistEntry.deleteMany({ where: deAqui })
  await prisma.discount.deleteMany({ where: deAqui })
  await prisma.modifierGroup.deleteMany({ where: deAqui })
  await prisma.product.deleteMany({ where: deAqui })
  await prisma.menuCategory.deleteMany({ where: deAqui })
  await prisma.rawMaterial.deleteMany({ where: deAqui })
  await prisma.mcpConfirmationReceipt.deleteMany({ where: { orgId } })
  await prisma.activityLog.deleteMany({ where: deAqui })
  await prisma.customer.deleteMany({ where: deAqui })
  await prisma.staffVenue.deleteMany({ where: deAqui })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const unico = (prefijo: string) => `${prefijo} ${randomUUID().slice(0, 8)}`
const enDias = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10)
const insumo = (en: string) =>
  prisma.rawMaterial.create({
    data: {
      venueId: en,
      name: unico('Harina'),
      sku: unico('H'),
      category: 'OTHER',
      unit: 'KILOGRAM',
      unitType: 'WEIGHT',
      currentStock: 100,
      minimumStock: 0,
      reorderPoint: 0,
      costPerUnit: 20,
      avgCostPerUnit: 20,
    },
  })

/** Cada una: cómo se pide y cuántas quedan en la base. */
const CASOS: Array<[string, () => Promise<{ args: Record<string, unknown>; cuantas: () => Promise<number> }>]> = [
  [
    'add_journal_entry',
    async () => {
      const cuenta = async (code: string) => (await prisma.ledgerAccount.findFirstOrThrow({ where: { organizationId: orgId, code } })).id
      const concept = unico('Renta')
      const lines = [
        { ledgerAccountId: await cuenta('101.01'), debitCents: 11_600, creditCents: 0 },
        { ledgerAccountId: await cuenta('401.01'), debitCents: 0, creditCents: 11_600 },
      ]
      return {
        args: { venueId, date: '2026-06-15', concept, lines },
        cuantas: () => prisma.journalEntry.count({ where: { organizationId: orgId, concept } }),
      }
    },
  ],
  [
    'register_fixed_asset',
    async () => {
      const descripcion = unico('Laptop')
      return {
        args: { venueId, descripcion, tipo: 'EQUIPO_COMPUTO', monto: 30_000, fechaAdquisicion: '2026-06-15' },
        cuantas: () => prisma.fixedAsset.count({ where: { organizationId: orgId, description: descripcion } }),
      }
    },
  ],
  [
    'create_inter_venue_transfer',
    async () => {
      const [de, a] = [await insumo(venueId), await insumo(tiendaId)]
      const items = [{ sourceRawMaterialId: de.id, destinationRawMaterialId: a.id, quantity: 5 }]
      return {
        args: { venueId, mode: 'PUSH', sourceVenueId: venueId, destinationVenueId: tiendaId, items },
        cuantas: () => prisma.interVenueTransfer.count({ where: { items: { some: { sourceRawMaterialId: de.id } } } }),
      }
    },
  ],
  [
    'add_to_waitlist',
    async () => {
      const guestName = unico('Ana')
      return {
        args: { venueId, desiredStartAt: `${enDias(3)}T20:00:00`, guestName, guestPhone: '5511112222' },
        cuantas: () => prisma.reservationWaitlistEntry.count({ where: { venueId, guestName } }),
      }
    },
  ],
  [
    'create_reservation',
    async () => {
      const guestName = unico('Ana')
      return {
        args: { venueId, startsAt: `${enDias(3)}T20:00:00`, partySize: 4, guestName },
        cuantas: () => prisma.reservation.count({ where: { venueId, guestName } }),
      }
    },
  ],
  [
    'create_product',
    async () => {
      const name = unico('Pan')
      return {
        args: { venueId, name, price: 50, type: 'product', category: 'Catálogo' },
        cuantas: () => prisma.product.count({ where: { venueId, name } }),
      }
    },
  ],
  [
    'create_modifier_group',
    async () => {
      const name = unico('Extras')
      return {
        args: { venueId, name, options: [{ name: 'Queso', extraPrice: 15 }] },
        cuantas: () => prisma.modifierGroup.count({ where: { venueId, name } }),
      }
    },
  ],
  [
    'add_customer_note',
    async () => {
      const { id, firstName } = await prisma.customer.create({ data: { venueId, firstName: unico('Ana') } })
      return {
        args: { venueId, search: firstName, note: 'Prefiere ventana' },
        cuantas: async () =>
          ((await prisma.customer.findUniqueOrThrow({ where: { id } })).notes ?? '').split('Prefiere ventana').length - 1,
      }
    },
  ],
  [
    'create_discount',
    async () => {
      const name = unico('Martes')
      return {
        args: { venueId, name, type: 'percentage', value: 10 },
        cuantas: () => prisma.discount.count({ where: { venueId, name } }),
      }
    },
  ],
]

describe.each(CASOS)('%s: pedirlo otra vez igual no crea otro', (name, sembrar) => {
  it('se pierde la respuesta y lo vuelve a pedir', async () => {
    const { args, cuantas } = await sembrar()
    const primera = await asistente(name, args)
    expect(primera).toMatchObject({ ok: true })
    const segunda = await asistente(name, args)
    expect({ quedaron: await cuantas(), segunda }).toEqual({
      quedaron: 1,
      segunda: {
        ok: false,
        needsInput: true,
        yaSeHizo: true,
        lastSeenCreationId: expect.any(String),
        question: expect.stringMatching(/ya se hizo con el asistente .*hace menos de 1 min/),
        ultimaRespuesta: primera,
      },
    })
  })

  it('dos veces al mismo tiempo', async () => {
    const { args, cuantas } = await sembrar()
    const r = await Promise.all([asistente(name, args), asistente(name, args)])
    expect({ quedaron: await cuantas(), hechas: r.filter(x => x.ok).length }).toEqual({ quedaron: 1, hechas: 1 })
  })

  /** Mete algo antes o después de cada transacción de la herramienta. La primera es la que aparta el recibo. */
  const conTransaccion = async (envolver: (hacer: () => Promise<unknown>, vez: number) => Promise<unknown>, llamar: () => Promise<any>) => {
    const deVerdad = prisma.$transaction.bind(prisma) as (...a: any[]) => Promise<unknown>
    let vez = 0
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((...a: any[]) => envolver(() => deVerdad(...a), ++vez)) as never)
    const r = await llamar().catch(() => ({ ok: false }))
    espia.mockRestore()
    return r
  }
  const falla = (code: string) => new Prisma.PrismaClientKnownRequestError('Se perdió la respuesta', { code, clientVersion: '6' })

  it.each(['P1017', 'P2028'])('se guardó y la respuesta de la base se perdió (%s): dice que sí quedó y no hace otra', async code => {
    const { args, cuantas } = await sembrar()
    const yGuardadoSePierde = async (hacer: () => Promise<unknown>) => {
      const r = await hacer()
      if ((await cuantas()) > 0) throw falla(code)
      return r
    }
    const primera = await conTransaccion(yGuardadoSePierde, () => asistente(name, args))
    expect({ quedaron: await cuantas(), primera }).toMatchObject({
      quedaron: 1,
      primera: { ok: true, aviso: expect.stringMatching(/^Sí quedó guardado/) },
    })
    expect(await asistente(name, args)).toMatchObject({ ok: false, yaSeHizo: true, lastSeenCreationId: expect.any(String) })
    expect(await cuantas()).toBe(1)
  })

  it('la base lo deshizo: se puede pedir otra vez en ese momento, y queda uno', async () => {
    const { args, cuantas } = await sembrar()
    const seDeshace = async (hacer: () => Promise<unknown>, vez: number) => {
      if (vez > 1) throw falla('P2028')
      return hacer()
    }
    expect(await conTransaccion(seDeshace, () => asistente(name, args))).toMatchObject({ ok: false })
    expect(await cuantas()).toBe(0)
    expect(await asistente(name, args)).toMatchObject({ ok: true })
    expect(await cuantas()).toBe(1)
  })

  it('si mientras tanto se canceló su recibo, no guarda nada: van juntos o no va ninguno', async () => {
    const { args, cuantas } = await sembrar()
    const antesSeCancela = async (hacer: () => Promise<unknown>) => {
      await prisma.mcpConfirmationReceipt.deleteMany({ where: { orgId, outcome: null } })
      return hacer()
    }
    expect(await conTransaccion(antesSeCancela, () => asistente(name, args))).toMatchObject({ ok: false })
    expect(await cuantas()).toBe(0)
  })
})

/** Una herramienta de mentira con el nombre de una de las nueve, para provocar lo que las de verdad no dejan. */
function deMentira(hacer: (vez: number) => unknown, name = 'create_product') {
  const hechas: unknown[] = []
  const registrar = (s: McpServer) => {
    s.tool(name, 'De mentira', { venueId: z.string(), dato: z.string() }, async args => {
      hechas.push(args)
      return hacer(hechas.length) as ReturnType<typeof text>
    })
  }
  return { hechas, registrar }
}
const pedido = () => ({ venueId, dato: randomUUID() })

describe('cuándo sí se hace otra vez', () => {
  it('otro dato, otra persona u otra organización son otro pedido', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    expect(await llamar('create_product', p)).toEqual({ ok: true })
    expect(await llamar('create_product', { ...p, dato: `${p.dato} 2` })).toEqual({ ok: true })
    for (const quien of [{ staffId: 'otra-persona' }, { activeOrg: 'otra-organizacion' }])
      expect(await (await conectar([registrar], quien))('create_product', p)).toEqual({ ok: true })
    expect(hechas).toHaveLength(4)
    await prisma.mcpConfirmationReceipt.deleteMany({ where: { orgId: 'otra-organizacion' } })
  })

  it('la persona dice que quiere OTRO igual: se hace uno más, y sólo uno', async () => {
    const { hechas, registrar } = deMentira(vez => text({ ok: true, vez }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    const { lastSeenCreationId, question } = await llamar('create_product', p)
    expect(question).toContain('lastSeenCreationId')
    expect(await llamar('create_product', { ...p, lastSeenCreationId })).toEqual({ ok: true, vez: 2 })
    expect(await llamar('create_product', { ...p, lastSeenCreationId })).toMatchObject({
      yaSeHizo: true,
      ultimaRespuesta: { ok: true, vez: 2 },
    })
    expect(hechas).toEqual([p, p]) // la herramienta nunca ve ese campo
  })

  it('manda lo ÚLTIMO que se creó: repetir sin el id a los 61 min lo que se pidió con id a los 59 (r3)', async () => {
    const { hechas, registrar } = deMentira(vez => text({ ok: true, vez }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    const { lastSeenCreationId } = await llamar('create_product', p)
    await llamar('create_product', { ...p, lastSeenCreationId })
    await prisma.mcpConfirmationReceipt.update({
      where: { id: lastSeenCreationId },
      data: { createdAt: new Date(Date.now() - 61 * 60_000) },
    })
    expect(await llamar('create_product', p)).toMatchObject({ yaSeHizo: true, ultimaRespuesta: { vez: 2 } })
    // Ni con el id del que ya no hay recibo (Codex r2 #1).
    await prisma.mcpConfirmationReceipt.delete({ where: { id: lastSeenCreationId } })
    expect(await llamar('create_product', { ...p, lastSeenCreationId })).toMatchObject({ yaSeHizo: true, ultimaRespuesta: { vez: 2 } })
    expect(hechas).toHaveLength(2)
  })

  it('un id ya vencido es un pedido nuevo como cualquiera: uno solo, también dos a la vez y luego sin él (Codex r3 #1)', async () => {
    const { hechas, registrar } = deMentira(vez => text({ ok: true, vez }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    const { lastSeenCreationId } = await llamar('create_product', p)
    await llamar('create_product', { ...p, lastSeenCreationId })
    await prisma.mcpConfirmationReceipt.updateMany({ where: { orgId }, data: { createdAt: new Date(Date.now() - 61 * 60_000) } })
    await Promise.all([1, 2].map(() => llamar('create_product', { ...p, lastSeenCreationId })))
    expect(await llamar('create_product', p)).toMatchObject({ yaSeHizo: true, ultimaRespuesta: { vez: 3 } })
    expect(hechas).toHaveLength(3)
  })

  it('el id de OTRA creación no autoriza nada: es una repetición como cualquiera (Codex r1 #6)', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const [switch_, cable] = [pedido(), pedido()]
    await llamar('create_product', switch_)
    const { lastSeenCreationId } = await llamar('create_product', switch_)
    await llamar('create_product', cable)
    for (const id of [lastSeenCreationId, 'inventado'])
      expect(await llamar('create_product', { ...cable, lastSeenCreationId: id })).toMatchObject({ yaSeHizo: true })
    expect(hechas).toHaveLength(2)
  })

  it('un `confirm: false` o un dato vacío de más no lo vuelven otro pedido (Codex r1 #5)', async () => {
    const args = { venueId, name: `Promo ${randomUUID().slice(0, 6)}`, type: 'percentage', value: 5 }
    expect(await asistente('create_discount', args)).toMatchObject({ ok: true })
    expect(await asistente('create_discount', { ...args, confirm: false })).toMatchObject({ yaSeHizo: true })
    expect(await prisma.discount.count({ where: { venueId, name: args.name } })).toBe(1)
  })

  it('un dato vacío tampoco, ni dentro de los renglones de un traslado (Codex r2 #3)', async () => {
    const [, sembrar] = CASOS.find(([name]) => name === 'create_inter_venue_transfer')!
    const { args, cuantas } = await sembrar()
    const con = (extra: object) => ({ ...args, items: (args.items as object[]).map(i => ({ ...i, ...extra })) })
    expect(await asistente('create_inter_venue_transfer', args)).toMatchObject({ ok: true })
    for (const igual of [
      con({ presentationPrice: null }),
      con({ destinationArea: '' }),
      con({ destinationArea: '  ' }),
      { ...args, notes: '' },
    ])
      expect(await asistente('create_inter_venue_transfer', igual)).toMatchObject({ yaSeHizo: true })
    expect(await cuantas()).toBe(1)
  })

  it('un espacio de más entre palabras tampoco (Codex r4 #2)', async () => {
    const { id } = await prisma.customer.create({ data: { venueId, firstName: unico('Ana'), lastName: 'Pérez' } })
    const { firstName } = await prisma.customer.findUniqueOrThrow({ where: { id } })
    const args = { venueId, search: `${firstName} Pérez`, note: 'Prefiere mensajes' }
    expect(await asistente('add_customer_note', args)).toMatchObject({ ok: true })
    expect(await asistente('add_customer_note', { ...args, search: `${firstName}  Pérez` })).toMatchObject({ yaSeHizo: true })
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).notes).toBe('Prefiere mensajes')
  })

  it.each(['Networking', 'P1234', 'Accesorios "Networking"', 'Monitores 24"'])(
    'falta la categoría y otra se llama %s: ya creada, sí se hace (Codex r2 #4, r3 #3)',
    async otra => {
      await prisma.menuCategory.create({ data: { venueId, name: otra, slug: unico('c') } })
      const args = { venueId, name: unico('Cable'), price: 50, type: 'product', category: unico('Redes') }
      expect(await asistente('create_product', args)).toMatchObject({ ok: false, error: expect.stringContaining(otra) })
      await prisma.menuCategory.create({ data: { venueId, name: args.category, slug: unico('c') } })
      expect(await asistente('create_product', args)).toMatchObject({ ok: true })
    },
  )

  it('el código lo tenía otro producto: ya liberado, sí se hace (Codex r3 #2)', async () => {
    const args = { venueId, name: unico('Cable'), price: 50, type: 'product', category: 'Catálogo', sku: 'P1234' }
    const { product } = await asistente('create_product', { ...args, name: unico('Viejo') })
    expect(await asistente('create_product', args)).toMatchObject({ ok: false })
    await prisma.product.update({ where: { id: product.id }, data: { sku: unico('OTRO') } })
    expect(await asistente('create_product', args)).toMatchObject({ ok: true })
  })

  it('una hora después vuelve a ser un pedido nuevo', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    expect(await masTarde(59, () => llamar('create_product', p))).toMatchObject({
      yaSeHizo: true,
      question: expect.stringContaining('hace 59 min'),
    })
    expect(await masTarde(61, () => llamar('create_product', p))).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })

  it('llegó a los 59:59 y tardó en pasar por los permisos: sigue siendo una repetición (Codex r6 #1)', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    expect(await masTarde(60.5, () => llamar('create_product', p))).toMatchObject({ ok: false, yaSeHizo: true })
    expect(hechas).toHaveLength(1)
  })

  it('la hora se cuenta desde que llega la petición, no desde que le toca su turno (Codex r5 #3)', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    const [recibo] = await prisma.mcpConfirmationReceipt.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' }, take: 1 })
    let repetida!: Promise<unknown>
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-crear:${recibo.changeHash}`}, 0))::text`
        await prisma.mcpConfirmationReceipt.update({
          where: { id: recibo.id },
          data: { createdAt: new Date(Date.now() - 3_600_000 + 1_000) },
        })
        repetida = llamar('create_product', p) // llega a los 59:59 y espera su turno hasta pasada la hora
        await new Promise(r => setTimeout(r, 2_000))
      },
      { timeout: 10_000 },
    )
    expect(await repetida).toMatchObject({ ok: false, yaSeHizo: true })
    expect(hechas).toHaveLength(1)
  })

  it.each([
    ['contestó que no', () => text({ ok: false, error: 'No encontré la categoría' })],
    ['pidió un dato', () => text({ ok: false, needsInput: true, question: '¿Cuánto dura?' })],
    // El nombre lo escribió la persona: no es una falla de la red (Codex r1 #7).
    ['contestó que no, con un nombre que parece falla', () => text({ ok: false, error: 'No la encontré. Hay: Networking, P1234' })],
  ])('si %s, no se hizo nada: pedirlo otra vez sí corre', async (_caso, falla) => {
    const { hechas, registrar } = deMentira(vez => (vez === 1 ? falla() : text({ ok: true })))
    const llamar = await conectar([registrar])
    const p = pedido()
    expect(await llamar('create_product', p)).toMatchObject({ ok: false })
    expect(await llamar('create_product', p)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })
})

it('dos personas anotan lo mismo a la vez: quedan las dos notas, no una con dos recibos (Codex r5 #1)', async () => {
  const { id, firstName } = await prisma.customer.create({ data: { venueId, firstName: unico('Ana'), notes: 'Frecuente' } })
  const args = { venueId, search: firstName, note: 'Llamé, no contestó' }
  const otra = await conectar([registerCustomerTools], { staffId: 'otra-persona' })
  let dos!: Promise<any[]>
  await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${id} FOR UPDATE`
      dos = Promise.all([asistente('add_customer_note', args), otra('add_customer_note', args)]) // las dos ya leyeron la ficha
      await new Promise(r => setTimeout(r, 1_000))
    },
    { timeout: 10_000 },
  )
  expect((await dos).map(r => r.ok)).toEqual([true, true])
  expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).notes).toBe('Frecuente\nLlamé, no contestó\nLlamé, no contestó')
})

it('desde el panel no cambia nada: una base lenta (más de 5 s) guarda igual que antes (Codex r5 #2)', async () => {
  const [de, a, name] = [await insumo(venueId), await insumo(tiendaId), unico('Lento')]
  let tres!: Promise<unknown>
  await prisma.$transaction(
    async tx => {
      await tx.$executeRaw`LOCK TABLE "ModifierGroup", "FixedAsset", "InterVenueTransfer" IN SHARE MODE`
      tres = Promise.allSettled([
        createModifierGroup(venueId, { name }),
        registerFixedAsset(venueId, { description: name, assetType: 'EQUIPO_COMPUTO', moiCents: 3_000_000, acquisitionDate: '2026-06-15' }),
        createInterVenueTransfer(
          venueId,
          {
            mode: 'PUSH',
            sourceVenueId: venueId,
            destinationVenueId: tiendaId,
            items: [{ sourceRawMaterialId: de.id, destinationRawMaterialId: a.id, quantity: 5 }],
          },
          staffId,
        ),
      ]).then(r => r.map(x => (x.status === 'rejected' ? String(x.reason) : 'guardado')))
      await new Promise(r => setTimeout(r, 6_000))
    },
    { timeout: 15_000 },
  )
  expect(await tres).toEqual(['guardado', 'guardado', 'guardado'])
})

describe('lo que quedó a medias lo decide la base', () => {
  /** Guarda como las de verdad: marca su recibo dentro de su transacción. `antes` y `despues` son las pausas. */
  const queGuarda = (antes: (vez: number) => Promise<unknown> = async () => {}, despues: typeof antes = async () => {}) => {
    const guardadas: number[] = []
    const { hechas, registrar } = deMentira(async vez => {
      await prisma.$transaction(
        async tx => {
          await antes(vez)
          await quedaHecho(tx, 'create_product')
          await despues(vez)
        },
        { timeout: 20_000 },
      )
      guardadas.push(vez)
      return text({ ok: true, vez })
    })
    return { hechas, registrar, guardadas }
  }
  const haceTresMinutos = () =>
    prisma.mcpConfirmationReceipt.updateMany({ where: { orgId, outcome: null }, data: { createdAt: new Date(Date.now() - 3 * 60_000) } })
  const compuerta = () => {
    let abrir!: () => void
    const abierta = new Promise<void>(r => (abrir = r))
    return { abierta, abrir }
  }

  it('sigue corriendo: pide esperar. El SERVIDOR murió a la mitad: a los 2 min se hace, una sola', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    await prisma.mcpConfirmationReceipt.updateMany({
      where: { orgId, toolName: 'create_product' },
      data: { outcome: null, response: null },
    })
    expect(await llamar('create_product', p)).toMatchObject({ ok: false, error: expect.stringContaining('puede seguir en curso') })
    expect(hechas).toHaveLength(1)
    await haceTresMinutos()
    const dos = await Promise.all([llamar('create_product', p), llamar('create_product', p)])
    expect(dos.filter(r => r.ok)).toHaveLength(1)
    expect(hechas).toHaveLength(2)
  })

  it('estaba por terminar cuando la repiten: la espera y contesta que ya se hizo', async () => {
    const [marcada, terminar] = [compuerta(), compuerta()]
    const { registrar, guardadas } = queGuarda(haceTresMinutos, async () => {
      marcada.abrir()
      await terminar.abierta
    })
    const llamar = await conectar([registrar])
    const p = pedido()
    const lenta = llamar('create_product', p)
    await marcada.abierta
    const repetida = llamar('create_product', p)
    await new Promise(r => setTimeout(r, 500))
    terminar.abrir()
    expect(await lenta).toEqual({ ok: true, vez: 1 })
    expect(await repetida).toMatchObject({ ok: false, yaSeHizo: true })
    expect(guardadas).toEqual([1])
  })

  it('la repiten antes de que guarde: la nueva se hace y la vieja, al llegar, no guarda', async () => {
    const [corriendo, seguir] = [compuerta(), compuerta()]
    const { registrar, guardadas } = queGuarda(async vez => {
      if (vez > 1) return
      await haceTresMinutos()
      corriendo.abrir()
      await seguir.abierta
    })
    const llamar = await conectar([registrar])
    const p = pedido()
    const vieja = llamar('create_product', p).catch(e => ({ ok: false, error: String(e) }))
    await corriendo.abierta
    expect(await llamar('create_product', p)).toEqual({ ok: true, vez: 2 })
    seguir.abrir()
    expect(await vieja).toMatchObject({ ok: false })
    expect(guardadas).toEqual([2])
  })

  it('quería OTRO, se quedó a medias y lo repite sin el id: contesta el primero, no crea', async () => {
    const { hechas, registrar } = deMentira(vez => text({ ok: true, vez }))
    const llamar = await conectar([registrar])
    const p = pedido()
    await llamar('create_product', p)
    const { lastSeenCreationId } = await llamar('create_product', p)
    await llamar('create_product', { ...p, lastSeenCreationId })
    await prisma.mcpConfirmationReceipt.updateMany({
      where: { orgId, toolName: 'create_product', id: { not: lastSeenCreationId }, createdAt: { gte: new Date(Date.now() - 5_000) } },
      data: { outcome: null, response: null, createdAt: new Date(Date.now() - 3 * 60_000) },
    })
    await prisma.mcpConfirmationReceipt.update({
      where: { id: lastSeenCreationId },
      data: { createdAt: new Date(Date.now() - 4 * 60_000) },
    })
    expect(await llamar('create_product', p)).toMatchObject({ yaSeHizo: true, ultimaRespuesta: { vez: 1 } })
    expect(await llamar('create_product', { ...p, lastSeenCreationId })).toEqual({ ok: true, vez: 3 })
    expect(hechas).toHaveLength(3)
  })

  it('un texto que parece falla no decide nada: si no guardó, se vuelve a pedir y corre', async () => {
    const { hechas, registrar } = deMentira(vez =>
      vez === 1 ? text({ ok: false, error: 'Invalid `prisma.product.create()` invocation: Connection reset' }) : text({ ok: true }),
    )
    const llamar = await conectar([registrar])
    const p = pedido()
    expect(await llamar('create_product', p)).toMatchObject({ ok: false })
    expect(await llamar('create_product', p)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })

  it('la base no contesta ni para preguntarle: sale el error de la herramienta y luego se resuelve', async () => {
    const { hechas, registrar } = deMentira(vez => text(vez === 1 ? { ok: false, error: 'No se pudo' } : { ok: true }))
    const llamar = await conectar([registrar])
    const p = pedido()
    const espia = jest.spyOn(prisma.mcpConfirmationReceipt, 'deleteMany').mockRejectedValueOnce(new Error('sin conexión'))
    expect(await llamar('create_product', p)).toMatchObject({ ok: false, error: 'No se pudo' })
    espia.mockRestore()
    expect(await llamar('create_product', p)).toMatchObject({ error: expect.stringContaining('puede seguir en curso') })
    await haceTresMinutos()
    expect(await llamar('create_product', p)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })
})

it('un descuento que sí se confirma avisa que ya se hizo, aunque arrastre el id de otra creación (Codex r1 #8)', async () => {
  const args = { venueId, name: `Auto ${randomUUID().slice(0, 6)}`, type: 'percentage', value: 5, automatic: true }
  const vista = await asistente('create_discount', args)
  expect(vista).toMatchObject({ requiresConfirmation: true })
  await asistente('create_discount', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
  for (const otra of [args, { ...args, lastSeenCreationId: 'de-otra' }])
    expect(await asistente('create_discount', otra)).toMatchObject({ avisoDeRepeticion: expect.stringContaining('ya se confirmó') })
})

describe('el MCP certificado', () => {
  it('no repite, contesta filtrado y no gana un parámetro que nadie revisó', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true, rfc: 'XAXX010101000', nombre: 'P' }))
    const manual = await conectar([registrar])
    const certificado = await conectar([registrar], {}, 'directory')
    const p = pedido()
    expect(await manual('create_product', p)).toEqual({ ok: true, rfc: 'XAXX010101000', nombre: 'P' })
    const segunda = await certificado('create_product', p)
    expect(segunda).toEqual({
      ok: false,
      needsInput: true,
      yaSeHizo: true,
      question: expect.stringContaining('un dato que lo distinga'),
      ultimaRespuesta: { ok: true, nombre: 'P' },
    })
    expect(hechas).toHaveLength(1)
  })
})
