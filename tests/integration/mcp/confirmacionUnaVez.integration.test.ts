/**
 * hz:39ee10e9:D4, contra Postgres REAL y con el catálogo, la firma y los permisos de verdad: una confirmación del asistente (`/mcp`) se
 * aplica UNA vez, aunque se pierda la respuesta y la repita. El mecanismo vive en el catálogo, no en cada herramienta.
 */
import { randomUUID } from 'crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { issueConfirmation } from '@/mcp/confirmation'
import type { McpProfile } from '@/mcp/directory/catalog'
import { ScopeError } from '@/mcp/errors'
import { instrumentTools } from '@/mcp/instrument'
import { text } from '@/mcp/respond'
import type { McpScope } from '@/mcp/scope'
import { siSeRepite } from '@/mcp/loQueSeVio'
import { registerCatalogInBulkTools } from '@/mcp/tools/catalogInBulk'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { registerDiscountTools } from '@/mcp/tools/discounts'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import { registerLoyaltyTools } from '@/mcp/tools/loyalty'
import { registerLoyaltyPromotionTools } from '@/mcp/tools/loyaltyPromotions'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerPaymentLinkTools } from '@/mcp/tools/paymentLinks'
import { registerPassIntegrationTools } from '@/mcp/tools/passIntegrations'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { registerProductVariantTools } from '@/mcp/tools/productVariants'
import { registerPromotionTools } from '@/mcp/tools/promotions'
import { registerRecipeTools } from '@/mcp/tools/recipes'
import { registerReferralTools } from '@/mcp/tools/referrals'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { registerScreenLockTools } from '@/mcp/tools/screenLock'
import { registerServiceChargeTools } from '@/mcp/tools/service-charges'
import { registerStaffTools } from '@/mcp/tools/staff'
import { runWithContext, type RequestCancellation } from '@/observability/executionContext'
import prisma from '@/utils/prismaClient'
import jwt from 'jsonwebtoken'
import { z } from 'zod'

jest.setTimeout(60000)

const venueId = `itest-d4-${randomUUID()}`
const corePermissions = [
  'inventory:adjust',
  'reservations:configure',
  'menu:update',
  'loyalty:adjust',
  'loyalty:update',
  'creditPacks:sell',
  'orders:update',
  'discounts:create',
  'coupons:create',
  'payment-link:create',
  'payment-link:update',
  'payment:create-manual',
  'orders:cancel-unpaid',
  'inventory:update',
  'discounts:apply',
  'discounts:read',
  'menu:create',
  'customers:read',
  'inventory:create',
  'tpv-settings:update',
  'reservations:update',
  'referral:configure',
  'reservations:cancel',
  'reservations:manage-passes',
  'attendance:manage',
]
let staffId: string
let categoryId: string
const abiertos: Array<{ close(): Promise<void> }> = []

type Previa = { confirmationArguments: Record<string, unknown>; confirmationToken: string; [k: string]: unknown }
type Llamar = (name: string, args: Record<string, unknown>) => Promise<any>

/** Un asistente conectado por el catálogo de verdad, como en `server.ts`. */
async function conectar(registrar: Array<(s: McpServer, scope: McpScope) => void>, quien: Partial<McpScope> = {}, perfil?: McpProfile) {
  const scope = {
    staffId,
    activeOrg: venueId,
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [venueId],
    perVenueAccess: new Map([[venueId, { corePermissions }]]),
    ...quien,
  } as unknown as McpScope
  const server = new McpServer({ name: 'd4', version: '1' })
  instrumentTools(server, { staffId: scope.staffId, org: scope.activeOrg })
  configureToolCatalog(server, scope, perfil)
  for (const r of registrar) r(server, scope)
  const client = new Client({ name: 'd4', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  abiertos.push(client, server)
  const llamar: Llamar = async (name, args) => {
    const r = await client.callTool({ name, arguments: args })
    const texto = (r.content as Array<{ text: string }>)[0].text
    try {
      return JSON.parse(texto)
    } catch {
      return { ok: false, lanzado: texto }
    }
  }
  return llamar
}
/** Lo que hace el asistente: los `confirmationArguments` tal cual, con confirm:true y su token. */
const confirmar = (llamar: Llamar, name: string, p: Previa) =>
  llamar(name, { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
/** Lo mismo, `minutos` después (la firma dura 10). */
async function masTarde<T>(minutos: number, hacer: () => Promise<T>): Promise<T> {
  const real = Date.now
  const reloj = jest.spyOn(Date, 'now').mockImplementation(() => real() + minutos * 60_000)
  try {
    return await hacer()
  } finally {
    reloj.mockRestore()
  }
}

let asistente: Llamar

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, seatCapExempt: true } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Gerente', lastName: 'X' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Catálogo', slug: 'catalogo' } })).id
  await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.1, minPointsRedeem: 10 } })
  const provider = await prisma.paymentProvider.upsert({
    where: { code: 'MERCADO_PAGO' },
    create: { code: 'MERCADO_PAGO', name: 'Mercado Pago', type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  await prisma.ecommerceMerchant.create({
    data: {
      venueId,
      businessName: 'Canal en línea',
      contactEmail: `${venueId}@canal.test`,
      publicKey: `pk_test_${venueId}`,
      secretKeyHash: `hash-${venueId}`,
      providerId: provider.id,
      providerCredentials: {},
      chargesEnabled: true,
    },
  })
  asistente = await conectar([
    registerCatalogInBulkTools,
    registerInventoryTools,
    registerLoyaltyTools,
    registerCreditPackTools,
    registerServiceChargeTools,
    registerDiscountTools,
    registerPromotionTools,
    registerLoyaltyPromotionTools,
    registerPaymentLinkTools,
    registerProductVariantTools,
    registerPaymentTools,
    registerOrderTools,
  ])
})

afterAll(async () => {
  for (const c of abiertos) await c.close()
  await prisma.paymentLink.deleteMany({ where: { venueId } })
  await prisma.ecommerceMerchant.deleteMany({ where: { venueId } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.timeEntry.deleteMany({ where: { venueId } })
  await prisma.aggregatorCapacityRule.deleteMany({ where: { venueId } })
  await prisma.loyaltyPromotion.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.mcpConfirmationReceipt.deleteMany({ where: { orgId: venueId } })
  await prisma.mcpToolCall.deleteMany({ where: { orgId: venueId } })
  await prisma.creditTransaction.deleteMany({ where: { venueId } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId } })
  await prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.serviceCharge.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.recipe.deleteMany({ where: { product: { venueId } } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.rawMaterial.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.productGroup.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

const unico = (prefijo: string) => `${prefijo}${randomUUID().slice(0, 8)}`
const producto = (name = unico('Pan'), existencia = 0) =>
  prisma.product.create({
    data: {
      venueId,
      categoryId,
      name,
      sku: unico('S'),
      price: 50,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: existencia, minimumStock: 0 } },
    },
  })
const clienta = (loyaltyPoints = 0) => prisma.customer.create({ data: { venueId, firstName: unico('Ana'), loyaltyPoints } })

/** Cada una: cómo se pide y cuánto se movió en la base. */
const CASOS: Array<[string, () => Promise<{ args: Record<string, unknown>; medir: () => Promise<number>; unaVez: number }>]> = [
  [
    'adjust_stock',
    async () => {
      const { id, name } = await producto()
      return {
        args: { venueId, name, delta: 10 },
        medir: async () => Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: id } })).currentStock),
        unaVez: 10,
      }
    },
  ],
  [
    'adjust_raw_material_stock',
    async () => {
      const { id } = await prisma.rawMaterial.create({
        data: {
          venueId,
          name: unico('Harina'),
          sku: unico('H'),
          category: 'OTHER',
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          currentStock: 0,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 20,
          avgCostPerUnit: 20,
        },
      })
      return {
        args: { venueId, rawMaterialId: id, delta: 10, unit: 'KILOGRAM', reason: 'llegó mercancía' },
        medir: async () => Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock),
        unaVez: 10,
      }
    },
  ],
  [
    'adjust_loyalty_points',
    async () => {
      const { id, firstName } = await clienta()
      return {
        args: { venueId, search: firstName, points: 10, reason: 'compensación' },
        medir: async () => (await prisma.customer.findUniqueOrThrow({ where: { id } })).loyaltyPoints,
        unaVez: 10,
      }
    },
  ],
  [
    'sell_credit_pack',
    async () => {
      const { id, firstName } = await clienta()
      const clase = await prisma.product.create({
        data: { venueId, categoryId, name: unico('Clase'), sku: unico('C'), price: 200, type: 'CLASS', allowCreditRedemption: true },
      })
      const pack = await prisma.creditPack.create({
        data: { venueId, name: unico('Paquete'), price: 1000, items: { create: { productId: clase.id, quantity: 10 } } },
      })
      return {
        args: { venueId, customerSearch: firstName, packSearch: pack.name },
        medir: () => prisma.creditPackPurchase.count({ where: { venueId, customerId: id } }),
        unaVez: 1,
      }
    },
  ],
  [
    'apply_service_charge',
    async () => {
      const { id: productId } = await producto()
      const cargo = await prisma.serviceCharge.create({ data: { venueId, name: unico('Descorche'), type: 'FIXED_AMOUNT', value: 100 } })
      const orden = await prisma.order.create({
        data: {
          venueId,
          orderNumber: randomUUID(),
          subtotal: 500,
          discountAmount: 0,
          taxAmount: 0,
          total: 500,
          remainingBalance: 500,
          items: { create: [{ productId, productName: 'Corte', quantity: 1, unitPrice: 500, taxAmount: 0, total: 500 }] },
        },
      })
      return {
        args: { venueId, orderId: orden.id, serviceChargeId: cargo.id },
        medir: async () => Number((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).total),
        unaVez: 600,
      }
    },
  ],
  [
    'create_discount',
    async () => {
      const name = unico('Automático')
      return {
        args: { venueId, name, type: 'percentage', value: 10, automatic: true },
        medir: () => prisma.discount.count({ where: { venueId, name } }),
        unaVez: 1,
      }
    },
  ],
  [
    'create_promotion',
    async () => {
      const { id: productId } = await producto()
      const name = unico('Combo')
      const options = [{ productId, quantity: 1, chargedQuantity: 1, priceDelta: 0 }]
      return {
        args: { venueId, name, type: 'BUNDLE', pricingMode: 'FIXED_TOTAL', price: 40, groups: [{ name: 'Elige', options }] },
        medir: () => prisma.promotion.count({ where: { venueId, name } }),
        unaVez: 1,
      }
    },
  ],
  [
    'create_loyalty_promotion',
    async () => {
      const name = unico('Doble')
      const startDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10)
      return {
        args: { venueId, name, kind: 'MULTIPLY', multiplier: 2, startDate, endDate: startDate },
        medir: () => prisma.loyaltyPromotion.count({ where: { venueId, name } }),
        unaVez: 1,
      }
    },
  ],
  [
    'create_payment_link',
    async () => {
      const title = unico('Liga')
      return {
        args: { venueId, title, amount: 150 },
        medir: () => prisma.paymentLink.count({ where: { venueId, title } }),
        unaVez: 1,
      }
    },
  ],
  [
    'create_customer_payment_link',
    async () => {
      const title = unico('Liga')
      return {
        args: { venueId, customerId: (await clienta()).id, title, amount: 150 },
        medir: () => prisma.paymentLink.count({ where: { venueId, title } }),
        unaVez: 1,
      }
    },
  ],
  [
    'create_product_with_variants',
    async () => {
      const name = unico('Playera')
      return {
        args: { venueId, name, category: 'Catálogo', options: [{ name: 'Talla', values: ['S', 'M'] }], price: 200 },
        medir: () => prisma.productGroup.count({ where: { venueId, name } }),
        unaVez: 1,
      }
    },
  ],
]

describe.each(CASOS)('%s: una confirmación se aplica una sola vez', (name, sembrar) => {
  it('se pierde la respuesta y repite la misma confirmación', async () => {
    const { args, medir, unaVez } = await sembrar()
    const p = await asistente(name, args)
    expect(p).toMatchObject({ requiresConfirmation: true, confirmationToken: expect.any(String) })
    const primera = await confirmar(asistente, name, p)
    expect(primera).toMatchObject({ ok: true })
    expect(await medir()).toBe(unaVez)

    const segunda = await confirmar(asistente, name, p)
    expect({ movido: await medir(), segunda }).toEqual({
      movido: unaVez,
      segunda: {
        ok: true,
        alreadyConfirmed: true,
        avisoDeRepeticion: expect.stringMatching(/ya se usó hace menos de 1 min: no se aplicó otra vez/),
        primeraRespuesta: primera,
      },
    })
  })

  it('la misma confirmación dos veces al mismo tiempo', async () => {
    const { args, medir, unaVez } = await sembrar()
    const p = await asistente(name, args)
    const r = await Promise.all([confirmar(asistente, name, p), confirmar(asistente, name, p)])
    expect({ movido: await medir(), aplicaron: r.filter(x => x.ok && !x.alreadyConfirmed).length }).toEqual({
      movido: unaVez,
      aplicaron: 1,
    })
  })
})

/** Una herramienta de mentira (con un nombre real del catálogo) para lo que las de verdad no dejan provocar a la hora que se quiere. */
function deMentira(
  hacer: (args: Record<string, unknown>) => unknown,
  previa: (args: Record<string, unknown>) => unknown = () => null,
  name = 'create_position',
) {
  const hechas: Array<Record<string, unknown>> = []
  const registrar = (s: McpServer) => {
    s.tool(
      name,
      'De mentira',
      {
        venueId: z.string(),
        dato: z.string().optional(),
        idempotencyKey: z.string().optional(),
        confirm: z.boolean().optional(),
      },
      async args => {
        if (!args.confirm) siSeRepite()
        if (!args.confirm) return text(previa(args) ?? { ok: false, requiresConfirmation: true, message: 'Vista previa' })
        hechas.push(args)
        return hacer(args) as ReturnType<typeof text>
      },
    )
  }
  return { hechas, registrar }
}
const nota = () => unico('nota ')
const recibos = () => prisma.mcpConfirmationReceipt.findMany({ where: { orgId: venueId }, orderBy: { createdAt: 'desc' }, take: 50 })
/** Con llave propia el recibo se anota DESPUÉS de contestar, sin que nadie lo espere. */
async function yaAnotado(cuantos: number) {
  for (;;) {
    const todos = await prisma.mcpConfirmationReceipt.findMany({ where: { orgId: venueId }, orderBy: { createdAt: 'desc' } })
    if (todos.length >= cuantos) return todos
    await new Promise(r => setTimeout(r, 10))
  }
}
const cuantosRecibos = () => prisma.mcpConfirmationReceipt.count({ where: { orgId: venueId } })
describe('lo que contesta una confirmación repetida', () => {
  it('sin respuesta guardada no asegura que siga corriendo (Codex r5 #1); si nunca terminó, que no se sabe: jamás la repite', async () => {
    const { hechas, registrar } = deMentira(() => new Promise(() => {}))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    void confirmar(llamar, 'create_position', p).catch(() => null)
    while (!hechas.length) await new Promise(r => setTimeout(r, 5))
    expect(await confirmar(llamar, 'create_position', p)).toMatchObject({
      ok: false,
      outcomeUnknown: true,
      error: expect.stringMatching(/ya se usó y todavía no hay una respuesta guardada: puede seguir en curso/),
    })
    const duda = {
      ok: false,
      outcomeUnknown: true,
      error: expect.stringContaining('No se sabe si este cambio quedó. Revísalo antes de pedir'),
    }
    expect(await masTarde(3, () => confirmar(llamar, 'create_position', p))).toMatchObject(duda)
    expect(await masTarde(11, () => confirmar(llamar, 'create_position', p))).toMatchObject(duda)
    expect(hechas).toHaveLength(1)
  })

  it.each([
    [
      'lanza un error interno',
      () => {
        throw new Error('se cayó a la mitad')
      },
    ],
    ['devuelve un error interno', () => text({ ok: false, error: 'Invalid `prisma.order.update()` invocation' })],
    [
      'devuelve que la transacción se cerró',
      () =>
        text({
          ok: false,
          countId: 'c1',
          error: 'Transaction API error: Transaction already closed: A commit cannot be executed on an expired transaction.',
        }),
    ],
  ])('truena después de empezar (%s): no se sabe si quedó, y no la repite', async (_como, hacer) => {
    const { hechas, registrar } = deMentira(hacer)
    const llamar = await conectar([registrar])
    const pedido = { venueId, dato: nota() }
    const p = await llamar('create_position', pedido)
    const primera = await confirmar(llamar, 'create_position', p)
    expect(JSON.stringify(primera)).toContain('error interno de Avoqado')
    const repetida = await confirmar(llamar, 'create_position', p)
    // Si alcanzó a contestar algo (el folio), eso va aparte; si no, no se sabe.
    if (primera.countId) expect(repetida).toMatchObject({ ok: false, alreadyConfirmed: true, primeraRespuesta: { countId: 'c1' } })
    else expect(repetida.ok === false && (repetida.outcomeUnknown || repetida.alreadyConfirmed)).toBe(true)
    expect(JSON.stringify(repetida)).not.toMatch(/prisma|Transaction/)
    expect(hechas).toHaveLength(1)
    expect((await llamar('create_position', pedido)).avisoDeRepeticion).toContain('ya se confirmó hace menos de 1 min')
  })

  it.each([
    ['un rechazo de negocio', () => text({ ok: false, code: 'OCUPADA', error: 'La terminal está ocupada' }), 'La terminal está ocupada'],
    [
      'un permiso que falta',
      () => {
        throw new ScopeError('Te falta el permiso X')
      },
      'Te falta el permiso X',
    ],
  ])('%s no deja atorada a la persona: dice qué pasó y cómo seguir, y otra vista previa sí aplica', async (_que, rechazar, motivo) => {
    let rechaza = true
    const { hechas, registrar } = deMentira(() => (rechaza ? rechazar() : text({ ok: true })))
    const llamar = await conectar([registrar])
    const pedido = { venueId, dato: nota() }
    const p = await llamar('create_position', pedido)
    expect(JSON.stringify(await confirmar(llamar, 'create_position', p))).toContain(motivo)
    rechaza = false
    // Venza o no, contesta lo de AQUEL intento aparte y con su antigüedad: no describe cómo está hoy.
    const repetida = {
      ok: false,
      alreadyConfirmed: true,
      avisoDeRepeticion: expect.stringMatching(/ya se usó hace (menos de )?\d+ min: no se aplicó otra vez.*Consulta cómo está hoy/),
      primeraRespuesta: { ok: false, error: motivo },
    }
    expect(await confirmar(llamar, 'create_position', p)).toMatchObject(repetida)
    expect(await masTarde(11, () => confirmar(llamar, 'create_position', p))).toMatchObject(repetida)
    expect(hechas).toHaveLength(1)

    // No se aplicó: pedirlo otra vez es lo correcto y no se avisa.
    const otra = await llamar('create_position', pedido)
    expect(otra).not.toHaveProperty('avisoDeRepeticion')
    expect(await confirmar(llamar, 'create_position', otra)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })

  // Codex r1 y r2: lo que contestó entonces (el folio, lo que falta, «falta devolver», «ACTIVE», «confírmalo») no se pierde ni se lee como de hoy.
  it.each([
    ['guardó una parte', false, { ok: false, countId: 'c1', aplicados: 1, error: 'Falló', message: 'No vuelvas a cargar la lista.' }],
    ['no pudo leer cómo quedó', true, { ok: false, countId: 'c1', outcomeUnknown: true, message: 'Revísalo en el POS.' }],
    ['la terminal no contestó', true, { ok: false, status: 'timeout', requestId: 'r1', error: 'La terminal no respondió' }],
    ['el banco quedó en duda', false, { ok: false, code: 'CONFIRMING_PAYMENT', message: 'Se está confirmando el cobro.' }],
    ['volvió a pedir confirmación', false, { ok: false, requiresConfirmation: true, preview: { tienda: 'T' } }],
    ['se perdió la respuesta del correo', true, { ok: false, error: 'No se pudo enviar la factura por correo: fetch failed' }],
    ['abrió la devolución', true, { ok: true, status: 'opened', message: 'Falta que alguien la confirme ahí: NO se ha devuelto nada.' }],
    // Contestó `ok` sin hacer nada: nadie dice que «ya estaba hecha» (Codex r4 #6 a #10).
    ['no hizo nada', true, { ok: true, empleados: 0, polizaPosteada: false }],
    ['creó una liga', true, { ok: true, status: 'ACTIVE', url: 'https://liga' }],
  ])('%s: al repetir lo cuenta aparte, como de aquel intento, y otra vista previa avisa si pudo quedar', async (_que, avisa, primera) => {
    const { hechas, registrar } = deMentira(() => text(primera))
    const llamar = await conectar([registrar])
    const pedido = { venueId, dato: nota() }
    const p = await llamar('create_position', pedido)
    expect(await confirmar(llamar, 'create_position', p)).toEqual(primera)
    expect(await masTarde(62, () => confirmar(llamar, 'create_position', p))).toEqual({
      ok: primera.ok,
      alreadyConfirmed: true,
      avisoDeRepeticion: expect.stringMatching(
        /ya se usó hace 1 h: .*primeraRespuesta: dice cómo salió aquella vez, no cómo está ahora\. Consulta cómo está hoy/,
      ),
      primeraRespuesta: primera,
    })
    expect(hechas).toHaveLength(1)
    const otra = await llamar('create_position', pedido)
    if (avisa) expect(otra.avisoDeRepeticion).toMatch(/ya se confirmó hace .* Que la persona revise si es el mismo y cómo quedó/)
    else expect(otra).not.toHaveProperty('avisoDeRepeticion')
  })

  it('la cajera que registró cómo devolver el efectivo recibe otra vez «no se lo den otra vez» (Codex r1 #3)', async () => {
    const aviso = 'Revisen si ya se le entregó el dinero: no se lo den otra vez.'
    // Y `cancel_reservation`, que contesta en qué va hoy la devolución del depósito (founder, 7-dic: hz:ea4f509b:D2; Codex r3 #3).
    for (const tool of ['online_order_card_refund_resolve', 'resolve_payment_link_card_refund', 'cancel_reservation']) {
      const { hechas, registrar } = deMentira(
        () => text(hechas.length > 1 ? { ok: true, replay: true, message: aviso } : { ok: true, replay: false }),
        () => null,
        tool,
      )
      const llamar = await conectar([registrar])
      const p = await llamar(tool, { venueId, dato: nota() })
      expect(await confirmar(llamar, tool, p)).toEqual({ ok: true, replay: false })
      expect(await confirmar(llamar, tool, p)).toEqual({ ok: true, replay: true, message: aviso })
    }
  })

  it('una confirmación de antes de publicar esto pudo aplicarse sin recibo: no se aplica, se dice que no se sabe (Codex r1 #1)', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    // Y al revés, si se regresa la publicación: el servidor anterior no la reconoce y pide otra vista previa (Codex r3 #1).
    expect(() => jwt.verify(p.confirmationToken, process.env.ACCESS_TOKEN_SECRET!, { audience: 'avoqado-mcp-confirmation' })).toThrow(
      'audience',
    )
    const vieja = issueConfirmation({ staffId, activeOrg: venueId } as McpScope, 'create_position', p.confirmationArguments)
    for (const minutos of [0, 20])
      expect(await masTarde(minutos, () => confirmar(llamar, 'create_position', { ...p, confirmationToken: vieja }))).toMatchObject({
        ok: false,
        outcomeUnknown: true,
        error: expect.stringContaining('No se sabe si este cambio quedó. Revísalo'),
      })
    expect(hechas).toHaveLength(0)
  })

  it('cambian la llave de sesión entre la vista previa y la confirmación: se aplica una vez y al repetir contesta lo mismo (hz:1122f93f:D4)', async () => {
    const { id: productId, name } = await producto()
    const vista = await asistente('adjust_stock', { venueId, name, delta: 10 })
    const antes = process.env.ACCESS_TOKEN_SECRET
    process.env.ACCESS_TOKEN_SECRET_ANTERIOR = antes
    process.env.ACCESS_TOKEN_SECRET = `${antes}-nueva`
    try {
      expect(await confirmar(asistente, 'adjust_stock', vista)).toMatchObject({ ok: true })
      expect(await confirmar(asistente, 'adjust_stock', vista)).toMatchObject({ ok: true, alreadyConfirmed: true })
    } finally {
      process.env.ACCESS_TOKEN_SECRET = antes
      delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR
    }
    expect(await prisma.inventoryMovement.count({ where: { inventory: { productId } } })).toBe(1)
  })

  it('vencida: contesta lo que ya se hizo y nunca empieza nada', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true, folio: 'A1' }))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    expect(await masTarde(11, () => confirmar(llamar, 'create_position', p))).toMatchObject({
      needsInput: true,
      field: 'confirmationToken',
    })
    expect(hechas).toHaveLength(0)
    expect(await confirmar(llamar, 'create_position', p)).toEqual({ ok: true, folio: 'A1' })
    expect(await masTarde(11, () => confirmar(llamar, 'create_position', p))).toMatchObject({
      ok: true,
      alreadyConfirmed: true,
      primeraRespuesta: { ok: true, folio: 'A1' },
    })
    expect(hechas).toHaveLength(1)
  })

  it('dos vistas previas idénticas en el mismo segundo son dos cambios', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const pedido = { venueId, dato: nota() }
    const segundo = Date.now()
    const reloj = jest.spyOn(Date, 'now').mockReturnValue(segundo)
    const [a, b] = [await llamar('create_position', pedido), await llamar('create_position', pedido)]
    reloj.mockRestore()
    expect(a.confirmationToken).not.toBe(b.confirmationToken)
    expect(await confirmar(llamar, 'create_position', a)).toEqual({ ok: true })
    expect(await confirmar(llamar, 'create_position', b)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })

  it('la que trae su propia llave sigue contestando ella misma: aquí no se frena, y sólo se anota que se confirmó, sin su respuesta', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true, alreadyDone: hechas.length > 1 }))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota(), idempotencyKey: randomUUID() })
    const antes = await cuantosRecibos()
    expect(await confirmar(llamar, 'create_position', p)).toEqual({ ok: true, alreadyDone: false })
    expect(await confirmar(llamar, 'create_position', p)).toEqual({ ok: true, alreadyDone: true })
    expect(await masTarde(11, () => confirmar(llamar, 'create_position', p))).toMatchObject({
      needsInput: true,
      field: 'confirmationToken',
    })
    const nuevos = await yaAnotado(antes + 1)
    expect([nuevos[0].outcome, nuevos[0].response]).toEqual(['ok', null])
    expect(await llamar('create_position', p.confirmationArguments)).not.toHaveProperty('avisoDeRepeticion')
  })

  it('ni otra persona ni otra organización leen lo que contestó, y la base no guarda la confirmación ni la respuesta en claro', async () => {
    const secreto = `liga-${randomUUID()}`
    const { hechas, registrar } = deMentira(() => text({ ok: true, liga: secreto }))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    expect(await confirmar(llamar, 'create_position', p)).toMatchObject({ liga: secreto })
    for (const quien of [{ staffId: 'otra-persona' }, { activeOrg: 'otra-organizacion' }]) {
      const ajena = await confirmar(await conectar([registrar], quien), 'create_position', p)
      expect(ajena).toMatchObject({ needsInput: true, field: 'confirmationToken' })
      expect(JSON.stringify(ajena)).not.toContain(secreto)
    }
    expect(hechas).toHaveLength(1)
    const [fila] = await recibos()
    expect(fila.outcome).toBe('ok')
    const guardado = JSON.stringify({ ...fila, response: Buffer.from(fila.response!).toString('latin1') })
    expect(guardado).not.toContain(secreto)
    expect(guardado).not.toContain(p.confirmationToken)
  })

  it('una respuesta enorme no se guarda, pero repetir sigue diciendo que contestó que sí', async () => {
    const { hechas, registrar } = deMentira(() => text({ ok: true, lista: 'x'.repeat(600_000) }))
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    expect((await confirmar(llamar, 'create_position', p)).lista).toHaveLength(600_000)
    expect((await recibos())[0]).toMatchObject({ outcome: 'ok', response: null })
    expect(await confirmar(llamar, 'create_position', p)).toEqual({
      ok: true,
      alreadyConfirmed: true,
      avisoDeRepeticion: expect.stringContaining('no se aplicó otra vez. Entonces contestó que sí, pero el detalle no se guardó.'),
    })
    expect(hechas).toHaveLength(1)
  })

  it('no poder guardar el recibo no convierte lo ya hecho en un error', async () => {
    const { hechas, registrar } = deMentira(async () => {
      await prisma.mcpConfirmationReceipt.delete({ where: { id: (await recibos())[0].id } })
      return text({ ok: true, folio: 'B2' })
    })
    const llamar = await conectar([registrar])
    const p = await llamar('create_position', { venueId, dato: nota() })
    expect(await confirmar(llamar, 'create_position', p)).toEqual({ ok: true, folio: 'B2' })
    expect(hechas).toHaveLength(1)

    // La fila sigue y lo que falla es guardar su respuesta: al repetir no se sabe, y no se aplica otra vez.
    const falla = jest.spyOn(prisma.mcpConfirmationReceipt, 'update').mockRejectedValueOnce(new Error('sin conexión'))
    const otra = deMentira(() => text({ ok: true }))
    const conOtra = await conectar([otra.registrar])
    const q = await conOtra('create_position', { venueId, dato: nota() })
    expect(await confirmar(conOtra, 'create_position', q)).toEqual({ ok: true })
    falla.mockRestore()
    expect(await masTarde(3, () => confirmar(conOtra, 'create_position', q))).toMatchObject({ ok: false, outcomeUnknown: true })
    // Sí contestó que quedó; lo que falta es su copia: el aviso no opina qué contestó (Codex r3 #5, r5 #8).
    const nueva = await conOtra('create_position', { venueId, dato: q.confirmationArguments.dato })
    expect(nueva.avisoDeRepeticion).toContain('ya se confirmó')
    expect(otra.hechas).toHaveLength(1)
  })

  it('si el cliente cuelga cuando ya se aplicó, queda como hecho; si cuelga antes de escribir, queda claro que no se completó', async () => {
    const conFreno = async (hacer: (llamar: Llamar) => Promise<unknown>, registrar: (s: McpServer) => void) => {
      const corte = new AbortController()
      const cancellation: RequestCancellation = { signal: corte.signal, hasWritten: false, refused: false }
      const llamar = await conectar([registrar])
      cortar = () => corte.abort()
      return runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /mcp', cancellation }, () => hacer(llamar))
    }
    let cortar = () => {}
    const etiqueta = unico('E')
    const aplicada = deMentira(async () => {
      const { id } = await clienta(1)
      cortar()
      const { loyaltyPoints } = await prisma.customer.findUniqueOrThrow({ where: { id } })
      return text({ ok: true, etiqueta, loyaltyPoints })
    })
    const p = (await conFreno(async llamar => {
      const previa = await llamar('create_position', { venueId, dato: nota() })
      expect(await confirmar(llamar, 'create_position', previa)).toEqual({ ok: true, etiqueta, loyaltyPoints: 1 })
      return previa
    }, aplicada.registrar)) as Previa
    const llamar = await conectar([aplicada.registrar])
    expect(await confirmar(llamar, 'create_position', p)).toMatchObject({
      ok: true,
      alreadyConfirmed: true,
      primeraRespuesta: { etiqueta },
    })
    expect(aplicada.hechas).toHaveLength(1)

    const cortada = deMentira(async () => {
      cortar()
      await prisma.customer.findFirst({ where: { venueId } })
      return text({ ok: true })
    })
    const q = (await conFreno(async llamar => {
      const previa = await llamar('create_position', { venueId, dato: nota() })
      expect(JSON.stringify(await confirmar(llamar, 'create_position', previa))).toContain('se detuvo')
      return previa
    }, cortada.registrar)) as Previa
    expect(await confirmar(await conectar([cortada.registrar]), 'create_position', q)).toMatchObject({
      ok: false,
      alreadyConfirmed: true,
      avisoDeRepeticion: expect.stringContaining('no se aplicó otra vez'),
    })
    expect(cortada.hechas).toHaveLength(1)
  })

  it('por el perfil certificado sale filtrado, también si se confirmó por el otro', async () => {
    const { registrar } = deMentira(
      () => text({ ok: true, rfc: 'XAXX010101000', proveedor: 'P' }),
      () => null,
      'create_supplier',
    )
    const manual = await conectar([registrar])
    const directorio = await conectar([registrar], {}, 'directory')
    const p = await manual('create_supplier', { venueId, dato: nota() })
    expect(await confirmar(manual, 'create_supplier', p)).toEqual({ ok: true, rfc: 'XAXX010101000', proveedor: 'P' })
    const repetida = await confirmar(directorio, 'create_supplier', p)
    expect(repetida).toMatchObject({ ok: true, alreadyConfirmed: true })
    expect(repetida.primeraRespuesta).toEqual({ ok: true, proveedor: 'P' })
    const q = await directorio('create_supplier', { venueId, dato: nota() })
    expect(await confirmar(directorio, 'create_supplier', q)).toEqual({ ok: true, proveedor: 'P' })
  })
})

describe('perdió la respuesta y pide otra vista previa', () => {
  it('le dice que ese mismo cambio ya se confirmó; no confunde otro cambio ni lo de hace días, y sin nada que confirmar no estorba', async () => {
    let sePuede = true
    const { hechas, registrar } = deMentira(
      () => text({ ok: true }),
      () => (sePuede ? null : { ok: false, error: 'Ya no alcanza' }),
    )
    const llamar = await conectar([registrar])
    const pedido = { venueId, dato: unico('nota ') }
    const primera = await llamar('create_position', pedido)
    expect(primera).not.toHaveProperty('avisoDeRepeticion')
    await confirmar(llamar, 'create_position', primera)

    const otra = await llamar('create_position', pedido)
    expect(otra.avisoDeRepeticion).toBe(
      'Un cambio igual ya se confirmó hace menos de 1 min con el asistente (el motivo o la nota pueden ser otros). Que la persona revise si es el mismo y cómo quedó, aunque sea una parte, antes de confirmarlo otra vez.',
    )
    expect(otra.confirmationInstruction).toContain(otra.avisoDeRepeticion)
    expect((await masTarde(50, () => llamar('create_position', pedido))).avisoDeRepeticion).toContain('hace 50 min')
    expect(await masTarde(61, () => llamar('create_position', pedido))).not.toHaveProperty('avisoDeRepeticion')
    expect(await llamar('create_position', { ...pedido, dato: 'otra' })).not.toHaveProperty('avisoDeRepeticion')
    // Lo mismo en otra sucursal es otro cambio.
    expect(await llamar('create_position', { ...pedido, venueId: 'otra' })).not.toHaveProperty('avisoDeRepeticion')
    sePuede = false
    expect(await llamar('create_position', pedido)).toEqual({ ok: false, error: 'Ya no alcanza' })
    // Avisar no es negar: si sí lo quiere dos veces, se hace.
    expect(await confirmar(llamar, 'create_position', otra)).toEqual({ ok: true })
    expect(hechas).toHaveLength(2)
  })

  it('si no se pudo revisar, lo dice y no estorba (Codex r4 #5)', async () => {
    const { registrar } = deMentira(() => text({ ok: true }))
    const llamar = await conectar([registrar])
    const falla = jest.spyOn(prisma.mcpConfirmationReceipt, 'findFirst').mockRejectedValueOnce(new Error('sin conexión'))
    const p = await llamar('create_position', { venueId, dato: nota() })
    falla.mockRestore()
    expect(p.avisoDeRepeticion).toContain('No se pudo revisar si un cambio igual')
    expect(await confirmar(llamar, 'create_position', p)).toEqual({ ok: true })
  })

  it('con una herramienta de verdad, aunque su vista previa cambie al aplicarse o se escriba con otras mayúsculas; las existencias también', async () => {
    const { firstName } = await clienta(5)
    const puntos = { venueId, search: firstName, points: 10, reason: 'compensación' }
    await confirmar(asistente, 'adjust_loyalty_points', await asistente('adjust_loyalty_points', puntos))
    for (const search of [firstName, ` ${(firstName as string).toUpperCase()} `])
      expect((await asistente('adjust_loyalty_points', { ...puntos, search })).avisoDeRepeticion).toContain(
        'ya se confirmó hace menos de 1 min',
      )

    const { name } = await producto()
    const existencia = { venueId, name, delta: 10 }
    await confirmar(asistente, 'adjust_stock', await asistente('adjust_stock', existencia))
    expect((await asistente('adjust_stock', existencia)).avisoDeRepeticion).toContain('ya se confirmó hace menos de 1 min')
  })

  it('los puntos van a quien se VIO: si la búsqueda cae en otra, no se suman ni hereda el aviso (Codex r5 #4)', async () => {
    const una = await clienta(5)
    const puntos = { venueId, search: una.firstName, points: 10, reason: 'compensación' }
    await confirmar(asistente, 'adjust_loyalty_points', await asistente('adjust_loyalty_points', puntos))
    const vista = await asistente('adjust_loyalty_points', puntos)
    expect(vista.avisoDeRepeticion).toContain('ya se confirmó')
    // La ficha se corrige y entra otra con el nombre de antes.
    await prisma.customer.update({ where: { id: una.id }, data: { firstName: unico('Corregida ') } })
    const otra = await clienta(0)
    await prisma.customer.update({ where: { id: otra.id }, data: { firstName: una.firstName } })
    expect(await confirmar(asistente, 'adjust_loyalty_points', vista)).toMatchObject({
      ok: false,
      error: expect.stringContaining('ya cambió: no se aplicó nada'),
    })
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: otra.id } })).toMatchObject({ loyaltyPoints: 0 })
    expect(await asistente('adjust_loyalty_points', puntos)).not.toHaveProperty('avisoDeRepeticion')
  })

  it('la misma búsqueda que hoy cae en otro producto ni se ajusta ni hereda el aviso (Codex r6 #2)', async () => {
    const uno = await producto()
    const pedido = { venueId, name: uno.name, delta: 10 }
    await confirmar(asistente, 'adjust_stock', await asistente('adjust_stock', pedido))
    const igual = await asistente('adjust_stock', pedido)
    expect(igual.avisoDeRepeticion).toContain('ya se confirmó')
    await prisma.product.update({ where: { id: uno.id }, data: { name: unico('Botella ') } })
    const otro = await producto()
    await prisma.product.update({ where: { id: otro.id }, data: { name: uno.name } })
    expect(await confirmar(asistente, 'adjust_stock', igual)).toMatchObject({ ok: false, stale: true })
    expect(Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: otro.id } })).currentStock)).toBe(0)
    expect(await asistente('adjust_stock', pedido)).not.toHaveProperty('avisoDeRepeticion')
  })

  const casoDelCargo = async () => {
    const { args, medir } = await CASOS.find(([n]) => n === 'apply_service_charge')![1]()
    return { args: args as { venueId: string; orderId: string; serviceChargeId: string }, medir }
  }

  it('el cobro por servicio se aplica por lo que se VIO: si el dueño lo cambió, no', async () => {
    const { args, medir } = await casoDelCargo()
    const vista = await asistente('apply_service_charge', args)
    expect(vista.preview.monto).toBe(100)
    await prisma.serviceCharge.update({ where: { id: args.serviceChargeId }, data: { value: 300 } })
    expect(await confirmar(asistente, 'apply_service_charge', vista)).toMatchObject({ ok: false, stale: true })
    expect(await medir()).toBe(500)
  })

  it('se cancela la cuenta que se VIO: si le agregaron algo, no', async () => {
    const { args } = await casoDelCargo()
    const pedido = { venueId, orderId: args.orderId, reason: 'El cliente se fue' }
    const vista = await asistente('cancel_unpaid_order', pedido)
    expect(vista.preview.total).toBe(500)
    await prisma.order.update({ where: { id: args.orderId }, data: { total: 900 } })
    expect(await confirmar(asistente, 'cancel_unpaid_order', vista)).toMatchObject({ ok: false, stale: true })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: args.orderId } })).status).not.toBe('CANCELLED')
  })

  it('las presentaciones se cambian sobre las que se VIERON: la que agregó otra persona no se borra sin verse', async () => {
    const { args } = await CASOS.find(([n]) => n === 'adjust_raw_material_stock')![1]()
    const insumo = { id: args.rawMaterialId as string }
    const pedido = { venueId, rawMaterialId: insumo.id, presentations: [{ name: 'Caja', factorToBase: 10 }] }
    const vista = await asistente('set_raw_material_presentations', pedido)
    expect(vista).toHaveProperty('confirmationToken')
    await prisma.rawMaterialPresentation.create({ data: { venueId, rawMaterialId: insumo.id, name: 'Costal', factorToBase: 25 } })
    expect(await confirmar(asistente, 'set_raw_material_presentations', vista)).toMatchObject({ ok: false, stale: true })
    expect((await prisma.rawMaterialPresentation.findMany({ where: { rawMaterialId: insumo.id } })).map(p => p.name)).toEqual(['Costal'])
  })

  describe('con su propia llave', () => {
    const pago = (idempotencyKey: string, amount: number) => ({
      venueId,
      idempotencyKey,
      amount,
      method: 'cash',
      source: 'other',
      externalSource: 'Feria',
    })

    it('pedir el mismo pago con OTRA llave avisa; con la misma no, porque no lo repite', async () => {
      const a = unico('pago-a-')
      const primera = await asistente('record_manual_payment', pago(a, 431))
      expect(primera).not.toHaveProperty('avisoDeRepeticion')
      const antes = await cuantosRecibos()
      const hecho = await confirmar(asistente, 'record_manual_payment', primera)
      await yaAnotado(antes + 1)
      expect(hecho).toMatchObject({ ok: true })
      // La misma confirmación sigue contestando el mismo pago, no el recibo.
      expect((await confirmar(asistente, 'record_manual_payment', primera)).payment.id).toBe(hecho.payment.id)
      expect(await asistente('record_manual_payment', pago(a, 431))).not.toHaveProperty('avisoDeRepeticion')
      expect((await asistente('record_manual_payment', pago(unico('pago-b-'), 431))).avisoDeRepeticion).toContain('ya se confirmó')
      expect(await asistente('record_manual_payment', pago(unico('pago-c-'), 432))).not.toHaveProperty('avisoDeRepeticion')
      expect(await prisma.payment.count({ where: { venueId, amount: 431 } })).toBe(1)
      // El motivo se redacta distinto: sigue siendo igual, y el aviso lo dice. Otra clienta es otro pago (Codex r9 #10).
      const otroMotivo = await asistente('record_manual_payment', { ...pago(unico('pago-e-'), 431), reason: 'dicho de otra forma' })
      expect(otroMotivo.avisoDeRepeticion).toContain('el motivo o la nota pueden ser otros')
      const beto = await asistente('record_manual_payment', { ...pago(unico('pago-f-'), 431), customerId: 'beto' })
      expect(beto).not.toHaveProperty('avisoDeRepeticion')
    })

    it('lo que contestó que no se aplicó no se anota: corregir el importe con la misma llave avisa por el bueno (Codex r9 #9)', async () => {
      const { args } = await casoDelCargo()
      const llave = unico('pago-g-')
      const pedido = (idempotencyKey: string, amount: number) => ({
        venueId,
        idempotencyKey,
        amount,
        method: 'cash',
        orderId: args.orderId,
      })
      const antes = await cuantosRecibos()
      expect(
        await confirmar(asistente, 'record_manual_payment', await asistente('record_manual_payment', pedido(llave, 900))),
      ).toMatchObject({ ok: false })
      expect(
        await confirmar(asistente, 'record_manual_payment', await asistente('record_manual_payment', pedido(llave, 50))),
      ).toMatchObject({ ok: true })
      await yaAnotado(antes + 1)
      expect(await asistente('record_manual_payment', pedido(unico('pago-h-'), 900))).not.toHaveProperty('avisoDeRepeticion')
      expect((await asistente('record_manual_payment', pedido(unico('pago-i-'), 50))).avisoDeRepeticion).toContain('ya se confirmó')
    })

    it('un recibo que tarda no retrasa la respuesta ni frena el pago (Codex r9 #7)', async () => {
      const vista = await asistente('record_manual_payment', pago(unico('pago-j-'), 434))
      const colgado = jest.spyOn(prisma.mcpConfirmationReceipt, 'createMany').mockReturnValueOnce(new Promise(() => {}) as never)
      expect(await confirmar(asistente, 'record_manual_payment', vista)).toMatchObject({ ok: true })
      colgado.mockRestore()
      expect(await prisma.payment.count({ where: { venueId, amount: 434 } })).toBe(1)
    })

    it('lo que anota no guarda la respuesta', async () => {
      const guardados = await prisma.mcpConfirmationReceipt.findMany({ where: { staffId, toolName: 'record_manual_payment' } })
      expect(new Set(guardados.map(g => `${g.outcome} ${g.response}`))).toEqual(new Set(['ok null']))
    })

    it('si no se puede anotar, el pago se registra igual', async () => {
      const vista = await asistente('record_manual_payment', pago(unico('pago-d-'), 433))
      const falla = jest.spyOn(prisma.mcpConfirmationReceipt, 'createMany').mockRejectedValueOnce(new Error('sin base'))
      expect(await confirmar(asistente, 'record_manual_payment', vista)).toMatchObject({ ok: true })
      falla.mockRestore()
      expect(await prisma.payment.count({ where: { venueId, amount: 433 } })).toBe(1)
    })
  })

  it('el paquete se entrega con la foto que se VIO aunque lo editen mientras se registra (Codex r9 #5)', async () => {
    const [, preparar] = CASOS.find(([n]) => n === 'sell_credit_pack')!
    const { args } = await preparar()
    const vista = await asistente('sell_credit_pack', args)
    const buscar = prisma.staffVenue.findFirst.bind(prisma.staffVenue)
    // Entre la comprobación y el servicio.
    const edita = jest.spyOn(prisma.staffVenue, 'findFirst').mockImplementationOnce((async (q: never) => {
      await prisma.creditPack.updateMany({ where: { venueId, name: args.packSearch as string }, data: { price: 600 } })
      return buscar(q)
    }) as never)
    const r = await confirmar(asistente, 'sell_credit_pack', vista)
    edita.mockRestore()
    const compra = await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: r.sold.purchaseId } })
    expect(Number(compra.amountPaid)).toBe(vista.preview.amountPaid)
  })

  it('completar la cartilla da el premio que se VIO; con otro premio no avisa que ya se hizo (Codex r9 #2 y #8)', async () => {
    const clienta = await prisma.customer.create({ data: { venueId, firstName: unico('Ana'), phone: String(Date.now()).slice(-10) } })
    await prisma.loyaltyConfig.update({
      where: { venueId },
      data: { stampsEnabled: true, stampsRequired: 5, stampRewardLabel: 'Jugo gratis' },
    })
    const pedido = { venueId, search: clienta.firstName, stampsEarned: 5, reason: 'Los traía en papel' }
    const vista = await asistente('adjust_stamps', pedido)
    expect(vista.preview).toMatchObject({ completes: true, rewardLabel: 'Jugo gratis' })
    await prisma.loyaltyConfig.update({ where: { venueId }, data: { stampRewardLabel: 'Ensalada gratis' } })
    expect(await confirmar(asistente, 'adjust_stamps', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.stampReward.count({ where: { venueId } })).toBe(0)
    expect(await confirmar(asistente, 'adjust_stamps', await asistente('adjust_stamps', pedido))).toMatchObject({
      ok: true,
      completed: true,
    })
    expect((await asistente('adjust_stamps', pedido)).avisoDeRepeticion).toContain('ya se confirmó')
    await prisma.loyaltyConfig.update({ where: { venueId }, data: { stampRewardLabel: 'Postre gratis' } })
    expect(await asistente('adjust_stamps', pedido)).not.toHaveProperty('avisoDeRepeticion')
  })

  it('la liga de una clienta no se crea en la ficha con la que la juntaron después (Codex r9 #4)', async () => {
    const [a, b] = await Promise.all(
      ['A', 'B'].map(n =>
        prisma.customer.create({
          data: { venueId, firstName: unico(n), phone: randomUUID().replace(/\D/g, '').padEnd(10, '7').slice(0, 10) },
        }),
      ),
    )
    const pedido = { venueId, customerId: a.id, title: unico('Anticipo'), amount: 100 }
    const vista = await asistente('create_customer_payment_link', pedido)
    await prisma.customer.update({ where: { id: a.id }, data: { active: false, juntadaConId: b.id } })
    expect(await confirmar(asistente, 'create_customer_payment_link', vista)).toMatchObject({ ok: false })
    expect(await prisma.paymentLink.count({ where: { venueId, title: pedido.title } })).toBe(0)
  })

  it('el paquete se vende con el precio que se VIO y se cobró: si lo cambiaron, no se entrega otro (Codex r8 #3)', async () => {
    const [, preparar] = CASOS.find(([n]) => n === 'sell_credit_pack')!
    const { args, medir } = await preparar()
    const vista = await asistente('sell_credit_pack', args)
    await prisma.creditPack.updateMany({ where: { venueId, name: args.packSearch as string }, data: { price: 600 } })
    expect(await confirmar(asistente, 'sell_credit_pack', vista)).toMatchObject({ ok: false, stale: true })
    expect(await medir()).toBe(0)
  })

  it('la liga se crea con el descuento que se VIO (Codex r8 #4); y otra descripción es otra liga (#7)', async () => {
    const descuento = await prisma.discount.create({ data: { venueId, name: unico('Buen fin'), type: 'PERCENTAGE', value: 10 } })
    const pedido = {
      venueId,
      title: unico('Anticipo'),
      amount: 1000,
      description: 'Pedido 101',
      discount: { mode: 'CATALOG', discountId: descuento.id },
    }
    const vista = await asistente('create_payment_link', pedido)
    expect(vista.preview.discount).toMatchObject({ net: 900 })
    await prisma.discount.update({ where: { id: descuento.id }, data: { value: 20 } })
    expect(await confirmar(asistente, 'create_payment_link', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.paymentLink.count({ where: { venueId, title: pedido.title } })).toBe(0)
    expect(await confirmar(asistente, 'create_payment_link', await asistente('create_payment_link', pedido))).toMatchObject({ ok: true })
    expect((await asistente('create_payment_link', pedido)).avisoDeRepeticion).toContain('ya se confirmó')
    expect(await asistente('create_payment_link', { ...pedido, description: 'Pedido 102' })).not.toHaveProperty('avisoDeRepeticion')
    // Una referencia que sólo cambia en mayúsculas es otra referencia (Codex r10 #6).
    expect(await asistente('create_payment_link', { ...pedido, description: 'PEDIDO 101' })).not.toHaveProperty('avisoDeRepeticion')
  })

  it('un descuento de la mitad de $99.99 se enseña y se guarda en $50.00; el de 33.3333 % conserva sus 4 decimales (Codex r16)', async () => {
    const todas = await conectar([registerDiscountTools])
    for (const [type, value, queda] of [
      ['fixed_amount', 99.99 / 2, 50],
      ['fixed_amount', 0.05005, 0.05], // una sola vuelta, desde lo que se pidió (r17)
      ['fixed_amount', 5.00495, 5],
      ['percentage', 100 / 3, 33.3333],
    ] as const) {
      const name = unico('Mitad')
      const vista = await todas('create_discount', { venueId, name, type, value, automatic: true })
      expect(vista.preview).toMatchObject({ value: queda })
      expect(await confirmar(todas, 'create_discount', vista)).toMatchObject({ ok: true })
      expect(Number((await prisma.discount.findFirstOrThrow({ where: { venueId, name } })).value)).toBe(queda)
    }
  })

  it.each([
    ['percentage', 0.00015],
    ['fixed_amount', 0.075],
  ])('un descuento %s de %s no se ofrece: al redondear sería otro número', async (type, value) => {
    const todas = await conectar([registerDiscountTools])
    const r = await todas('create_discount', { venueId, name: unico('Otro'), type, value, automatic: true })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('decimales') })
    expect(r).not.toHaveProperty('confirmationToken')
  })

  it.each(['create_payment_link', 'create_customer_payment_link'])(
    '%s enseña y guarda el mismo número aunque traiga fracciones de centavo (Codex r10 #3 y r15)',
    async tool => {
      const { id: customerId } = await clienta()
      const title = unico('Mitad')
      const pedido = { venueId, title, ...(tool === 'create_customer_payment_link' ? { customerId } : {}) }
      expect((await asistente(tool, { ...pedido, amount: 0.075 })).lanzado).toContain('Hasta 2 decimales')
      const vista = await asistente(tool, { ...pedido, amount: 10.075 })
      expect(vista.message).toContain('$10.08')
      expect(vista.confirmationArguments.amount).toBe(10.08)
      expect(await confirmar(asistente, tool, vista)).toMatchObject({ ok: true })
      expect(Number((await prisma.paymentLink.findFirstOrThrow({ where: { venueId, title } })).amount)).toBe(10.08)
    },
  )

  it('la clienta se agrega a la liga que se VIO: si ya es reutilizable, no (Codex r10 #2)', async () => {
    const { id: customerId } = await clienta()
    const title = unico('Anticipo')
    await confirmar(asistente, 'create_payment_link', await asistente('create_payment_link', { venueId, title, amount: 100 }))
    const { id } = await prisma.paymentLink.findFirstOrThrow({ where: { venueId, title } })
    const liga = await prisma.paymentLink.update({ where: { id }, data: { isReusable: false } })
    const pedido = { venueId, linkId: liga.id, customerId }
    const vista = await asistente('add_customer_to_payment_link', pedido)
    expect(vista).toMatchObject({ requiresConfirmation: true })
    await prisma.paymentLink.update({ where: { id: liga.id }, data: { isReusable: true, title: 'Pagos de todos' } })
    expect(await confirmar(asistente, 'add_customer_to_payment_link', vista)).toMatchObject({ ok: false, stale: true })
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: liga.id } })).customerId).toBeNull()
    expect(
      await confirmar(asistente, 'add_customer_to_payment_link', await asistente('add_customer_to_payment_link', pedido)),
    ).toMatchObject({
      ok: true,
    })
  })

  it('un paquete que no se puede armar no se vende: ni al enseñarlo ni al confirmar (Codex r10 #1)', async () => {
    const [, preparar] = CASOS.find(([n]) => n === 'sell_credit_pack')!
    const { args, medir } = await preparar()
    const deEste = { where: { venueId, name: args.packSearch as string } }
    const vista = await asistente('sell_credit_pack', args)
    await prisma.creditPack.updateMany({ ...deEste, data: { currency: '', price: 700 } })
    expect(await confirmar(asistente, 'sell_credit_pack', vista)).toMatchObject({ ok: false, notSellable: true })
    expect(await asistente('sell_credit_pack', args)).toMatchObject({ ok: false, notSellable: true })
    expect(await medir()).toBe(0)
  })

  it('la receta se crea con el costo que se VIO: si una compra lo cambió, no (Codex r11 #1)', async () => {
    const chef = await conectar([registerRecipeTools])
    const { id: productId, name: product } = await producto(unico('Frasco'))
    const name = unico('Miel')
    const insumo = await prisma.rawMaterial.create({
      data: {
        venueId,
        name,
        sku: unico('I'),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: 5,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 100,
        avgCostPerUnit: 100,
      },
    })
    const pedido = { venueId, product, lines: [{ ingredient: name, quantity: 0.1, unit: 'KILOGRAM' }] }
    const vista = await chef('create_recipe', pedido)
    expect(vista.receta).toMatchObject({ costoPorPorcion: 10 })
    await prisma.rawMaterial.update({ where: { id: insumo.id }, data: { costPerUnit: 150, avgCostPerUnit: 150 } })
    expect(await confirmar(chef, 'create_recipe', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.recipe.count({ where: { productId } })).toBe(0)
    const otra = await chef('create_recipe', pedido)
    expect(otra.receta).toMatchObject({ costoPorPorcion: 15 })
    expect(await confirmar(chef, 'create_recipe', otra)).toMatchObject({ ok: true, receta: { costoPorPorcion: 15 } })
  })

  it('la lealtad se prende con las condiciones que se VIERON: si alguien las movió, no (Codex r11 #2)', async () => {
    const config = { where: { venueId } }
    await prisma.loyaltyConfig.update({ ...config, data: { active: false, pointsExpireDays: 365 } })
    try {
      const vista = await asistente('configure_loyalty', { venueId, active: true })
      expect(vista.message).toContain('365 días')
      await prisma.loyaltyConfig.update({ ...config, data: { pointsExpireDays: 1 } })
      expect(await confirmar(asistente, 'configure_loyalty', vista)).toMatchObject({ ok: false, stale: true })
      expect(await prisma.loyaltyConfig.findUniqueOrThrow(config)).toMatchObject({ active: false, pointsExpireDays: 1 })
      const otra = await asistente('configure_loyalty', { venueId, active: true })
      expect(await confirmar(asistente, 'configure_loyalty', otra)).toMatchObject({
        ok: true,
        program: { active: true, pointsExpireDays: 1 },
      })
      // La misma confirmación otra vez contesta lo de antes, aunque ella misma haya cambiado la configuración.
      expect(await confirmar(asistente, 'configure_loyalty', otra)).toMatchObject({ ok: true })
    } finally {
      await prisma.loyaltyConfig.update({ ...config, data: { active: true, pointsExpireDays: null } })
    }
  })

  it('el bloqueo de la caja se prende con los minutos que se VIERON (Codex r11 #2)', async () => {
    const dueno = await conectar([registerScreenLockTools], {
      perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions }]]),
    } as unknown as Partial<McpScope>)
    const { id: terminalId } = await prisma.terminal.create({
      data: { venueId, name: 'Caja 1', type: 'POS_ANDROID', screenLockEnabled: false, screenLockMinutes: 1 },
    })
    const vista = await dueno('set_device_screen_lock', { venueId, terminalId, enabled: true })
    expect(vista.preview.new).toEqual({ enabled: true, minutes: 1 })
    await prisma.terminal.update({ where: { id: terminalId }, data: { screenLockMinutes: 10 } })
    expect(await confirmar(dueno, 'set_device_screen_lock', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.terminal.findUniqueOrThrow({ where: { id: terminalId } })).toMatchObject({ screenLockEnabled: false })
  })

  it('las existencias se enseñan con los 3 decimales con que se guardan (Codex r11 #4)', async () => {
    const { id: productId, name } = await producto()
    const vista = await asistente('adjust_stock', { venueId, name, delta: 0.435 })
    expect(vista.change).toMatchObject({ from: 0, to: 0.435 })
    expect(await confirmar(asistente, 'adjust_stock', vista)).toMatchObject({ ok: true })
    expect(Number((await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock)).toBe(0.435)
  })

  it.each([
    ['configure_loyalty', { pointsPerDollar: 0.005 }, { pointsPerDollar: 0.01 }],
    ['configure_loyalty', { redemptionRate: 0.00015 }, { redemptionRate: 0.0015 }],
    ['configure_loyalty', { stampRewardValue: 0.075 }, { stampRewardValue: 10.07 }],
    ['configure_reservations', { depositFixedAmount: 0.075 }, { depositFixedAmount: 1.1 }],
    ['configure_reservations', { depositPercentage: 12.5 }, { depositPercentage: 12 }],
    ['configure_reservations', { noShowFeePercent: 12.5 }, { noShowFeePercent: 12 }],
    ['configure_reservations', { creditLateRefundPercent: 12.5 }, { creditLateRefundPercent: 12 }],
    ['configure_referral', { newCustomerDiscountPercent: 0.015 }, { newCustomerDiscountPercent: 12.34 }],
    ['configure_referral', { tiers: [{ tier: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 0.015 }] }, null],
    ['adjust_stock', { name: 'Pan', delta: 0.0015 }, { delta: 0.001 }],
    ['create_recipe', { product: 'x', lines: [{ ingredient: 'x', quantity: 0.0015, unit: 'KILOGRAM' }] }, null],
    ['set_raw_material_presentations', { rawMaterialId: 'x', presentations: [{ name: 'Caja', factorToBase: 0.0000015 }] }, null],
    [
      'set_raw_material_presentations',
      { rawMaterialId: 'x', presentations: [{ name: 'Caja', factorToBase: 1, tareWeight: 0.0000015 }] },
      null,
    ],
  ])('%s no ofrece confirmar %j: la base guardaría otro número (Codex r11 #3 y #4)', async (tool, mal, bien) => {
    const todas = await conectar([
      registerLoyaltyTools,
      registerReservationTools,
      registerReferralTools,
      registerDiscountTools,
      registerInventoryTools,
      registerRecipeTools,
    ])
    expect((await todas(tool, { venueId, ...mal })).lanzado).toContain('decimales')
    if (bien) expect((await todas(tool, { venueId, ...mal, ...bien })).lanzado ?? '').not.toContain('decimales')
  })

  it.each([
    ['1.2 − 0.9', 1.2 - 0.9, 0.3],
    ['10 − 9.9', 10 - 9.9, 0.1],
    ['10 − 9.99', 10 - 9.99, 0.01],
    ['9.9 − 10', 9.9 - 10, -0.1],
    ['1000.1 − 1000', 1000.1 - 1000, 0.1],
  ])('%s no son «demasiados decimales»: se enseña y se guarda lo que es (Codex r12 #4 y dirección B1)', async (_, delta, queda) => {
    const { id: productId, name } = await producto(undefined, 1)
    const vista = await asistente('adjust_stock', { venueId, name, delta })
    expect(vista.change).toMatchObject({ from: 1, to: Math.round((1 + queda) * 1000) / 1000 })
    expect(vista.confirmationArguments.delta).toBe(queda)
    expect(await confirmar(asistente, 'adjust_stock', vista)).toMatchObject({ ok: true })
    expect(Number((await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock)).toBeCloseTo(1 + queda, 6)
  })

  it('un anticipo de 275 sobre 500 es 55 %, aunque la cuenta dé 55.00000000000001 (Codex r13 B1)', async () => {
    const recepcion = await conectar([registerReservationTools])
    const pedido = { depositPercentage: (275 / 500) * 100, noShowFeePercent: 0.07 * 100, creditLateRefundPercent: 0.28 * 100 }
    const vista = await recepcion('configure_reservations', { venueId, ...pedido })
    expect(vista.confirmationArguments).toMatchObject({ depositPercentage: 55, noShowFeePercent: 7, creditLateRefundPercent: 28 })
  })

  it.each([0.0005, -0.0015, 1e-10])('%s sí se rechaza: al redondear sería otro número', async delta => {
    const { name } = await producto()
    expect((await asistente('adjust_stock', { venueId, name, delta })).lanzado).toContain('decimales')
  })

  it('la cita se cancela a la hora que se VIO: si la movieron, no (Codex r12 #2)', async () => {
    const recepcion = await conectar([registerReservationTools])
    const startsAt = new Date(Date.now() + 3 * 86_400_000)
    const endsAt = new Date(startsAt.getTime() + 3_600_000)
    const confirmationCode = unico('RES-')
    const cita = await prisma.reservation.create({
      data: { venueId, confirmationCode, status: 'CONFIRMED', startsAt, endsAt, blockedEndsAt: endsAt, duration: 60, guestName: 'Ana' },
    })
    const vista = await recepcion('cancel_reservation', { venueId, confirmationCode })
    expect(vista).toMatchObject({ requiresConfirmation: true })
    const otroDia = (d: Date) => new Date(d.getTime() + 86_400_000)
    await prisma.reservation.update({
      where: { id: cita.id },
      data: { startsAt: otroDia(startsAt), endsAt: otroDia(endsAt), blockedEndsAt: otroDia(endsAt) },
    })
    expect(await confirmar(recepcion, 'cancel_reservation', vista)).toMatchObject({
      ok: false,
      error: expect.stringContaining('cambió de hora'),
    })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: cita.id } })).status).toBe('CONFIRMED')
    const otra = await recepcion('cancel_reservation', { venueId, confirmationCode })
    expect(await confirmar(recepcion, 'cancel_reservation', otra)).toMatchObject({ ok: true })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: cita.id } })).status).toBe('CANCELLED')
    // Se perdió la respuesta y repite la misma: contesta lo de antes, aunque la cita ya esté cancelada.
    expect(await confirmar(recepcion, 'cancel_reservation', otra)).toMatchObject({ ok: true })
  })

  it('la checada agregada por error se quita con su confirmación; si cambió su revisión, no (Codex r12 #5)', async () => {
    const gerente = await conectar([registerStaffTools])
    const persona = await prisma.staff.create({ data: { email: `${unico('p')}@staff.test`, firstName: 'Ana', lastName: 'Y' } })
    const checada = () =>
      prisma.timeEntry.create({
        data: {
          venueId,
          staffId: persona.id,
          clockInTime: new Date('2026-12-19T15:00:00Z'),
          clockOutTime: new Date('2026-12-19T23:00:00Z'),
          status: 'CLOCKED_OUT',
          agregadaAMano: true,
        },
      })
    const pedir = (timeEntryId: string) => gerente('remove_added_time_entry', { venueId, timeEntryId })
    const queda = (id: string) => prisma.timeEntry.count({ where: { id } })
    try {
      const cambiada = await checada()
      const vista = await pedir(cambiada.id)
      expect(vista.confirmationArguments).toMatchObject({ expectedRevision: 'PENDING' })
      await prisma.timeEntry.update({ where: { id: cambiada.id }, data: { validationStatus: 'REJECTED' } })
      expect((await confirmar(gerente, 'remove_added_time_entry', vista)).ok).toBe(false)
      expect(await queda(cambiada.id)).toBe(1)
      const buena = await checada()
      expect(await confirmar(gerente, 'remove_added_time_entry', await pedir(buena.id))).toMatchObject({ ok: true })
      expect(await queda(buena.id)).toBe(0)
    } finally {
      await prisma.timeEntry.deleteMany({ where: { staffId: persona.id } })
      await prisma.staff.delete({ where: { id: persona.id } })
    }
  })

  it('retener un lote caducado no anuncia que baja el disponible; si caducó mientras tanto, se vuelve a enseñar (Codex r12 #6)', async () => {
    const insumo = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: unico('Leche'),
        sku: unico('L'),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: 5,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 20,
        avgCostPerUnit: 20,
      },
    })
    const { id: batchId } = await prisma.stockBatch.create({
      data: {
        venueId,
        rawMaterialId: insumo.id,
        batchNumber: unico('LOTE-'),
        initialQuantity: 5,
        remainingQuantity: 5,
        unit: 'KILOGRAM',
        costPerUnit: 20,
        receivedDate: new Date(),
      },
    })
    const pedido = { venueId, batchId, accion: 'retener', motivo: 'olor raro' }
    const vista = await asistente('quarantine_batch', pedido)
    expect(vista.message).toContain('Salen 5 kg de existencias')
    await prisma.stockBatch.update({ where: { id: batchId }, data: { status: 'EXPIRED' } })
    expect(await confirmar(asistente, 'quarantine_batch', vista)).toMatchObject({ ok: false, stale: true })
    const otra = await asistente('quarantine_batch', pedido)
    expect(otra.message).toContain('No cambia las existencias: ese lote ya estaba caducado.')
    expect(await confirmar(asistente, 'quarantine_batch', otra)).toMatchObject({ ok: true })
    expect(Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: insumo.id } })).currentStock)).toBe(5)
  })

  it('quitar el tope de una hora dice el que queda de verdad, el de ese día; si lo movieron, no se aplica (Codex r12 #7)', async () => {
    const estudio = await conectar([registerPassIntegrationTools])
    const regla = (startMinute: number | null, maxSpots: number) => ({
      venueId,
      scope: 'WEEKLY' as const,
      weekday: 1,
      startMinute,
      maxSpots,
    })
    await prisma.aggregatorCapacityRule.create({ data: { venueId, scope: 'DEFAULT', maxSpots: 8 } })
    const delDia = await prisma.aggregatorCapacityRule.create({ data: regla(null, 3) })
    const deLas9 = await prisma.aggregatorCapacityRule.create({ data: regla(540, 1) })
    const pedido = { venueId, scope: 'WEEKLY', weekday: 1, startTime: '09:00', maxSpots: null }
    const vista = await estudio('set_aggregator_capacity_rule', pedido)
    expect(vista.preview.nuevo).toContain('3 lugar(es)')
    await prisma.aggregatorCapacityRule.update({ where: { id: delDia.id }, data: { maxSpots: 5 } })
    expect(await confirmar(estudio, 'set_aggregator_capacity_rule', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.aggregatorCapacityRule.count({ where: { id: deLas9.id } })).toBe(1)
    const otra = await estudio('set_aggregator_capacity_rule', pedido)
    expect(await confirmar(estudio, 'set_aggregator_capacity_rule', otra)).toMatchObject({ ok: true })
    expect(await prisma.aggregatorCapacityRule.count({ where: { id: deLas9.id } })).toBe(0)
  })

  it('la promoción se crea con los productos y beneficios que se VIERON; lo que ya no da puntos no es «lo mismo» (Codex r12 #8)', async () => {
    const [, preparar] = CASOS.find(([n]) => n === 'create_loyalty_promotion')!
    const { args, medir } = await preparar()
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: unico('Postres'), slug: unico('postres-') } })
    const pedido = { ...args, categoryIds: [categoria.id] }
    const vista = await asistente('create_loyalty_promotion', pedido)
    const { id } = await producto()
    await prisma.product.update({ where: { id }, data: { categoryId: categoria.id } })
    expect(await confirmar(asistente, 'create_loyalty_promotion', vista)).toMatchObject({ ok: false, stale: true })
    expect(await medir()).toBe(0)
    expect(await confirmar(asistente, 'create_loyalty_promotion', await asistente('create_loyalty_promotion', pedido))).toMatchObject({
      ok: true,
    })
    expect((await asistente('create_loyalty_promotion', pedido)).avisoDeRepeticion).toContain('ya se confirmó')
    const config = { where: { venueId } }
    const { stampsEnabled } = await prisma.loyaltyConfig.findUniqueOrThrow(config)
    await prisma.loyaltyConfig.update({ ...config, data: { stampsEnabled: !stampsEnabled } })
    try {
      expect(await asistente('create_loyalty_promotion', pedido)).not.toHaveProperty('avisoDeRepeticion')
    } finally {
      await prisma.loyaltyConfig.update({ ...config, data: { stampsEnabled } })
    }
  })

  it('el reorden automático enseña el tope y la urgencia con que se queda; si alguien los movió, no se prende (Codex r12 #9)', async () => {
    const config = (autoReorderConfig: object) =>
      prisma.venue.update({ where: { id: venueId }, data: { address: 'Calle 1', autoReorderConfig } })
    await config({ enabled: false, dailyCapMxn: 500, minUrgency: 'HIGH' })
    const pedido = { venueId, enabled: true, minUrgency: 'LOW' }
    const vista = await asistente('configure_auto_reorder', pedido)
    expect(vista.message).toContain('$500 al día')
    expect(vista.message).toContain('alta → baja')
    await config({ enabled: false, dailyCapMxn: null, minUrgency: 'HIGH' })
    expect(await confirmar(asistente, 'configure_auto_reorder', vista)).toMatchObject({ ok: false, stale: true })
    expect((await asistente('configure_auto_reorder', pedido)).message).toContain('sin tope')
  })

  it('la vista previa dice las condiciones de dinero que se guardan (Codex r12 #9)', async () => {
    const { id: customerId, firstName } = await clienta()
    const pago = await asistente('record_manual_payment', {
      venueId,
      idempotencyKey: unico('pago-'),
      amount: 100,
      method: 'cash',
      customerId,
      waiterId: staffId,
    })
    expect(pago.message).toContain(firstName)
    expect(pago.message).toContain('Gerente X')
    const datosDeLiga = { venueId, customerId, title: 'Boda', amount: 100, purpose: 'donation', expiresAt: '2030-01-01T00:00:00.000Z' }
    const liga = await asistente('create_customer_payment_link', datosDeLiga)
    for (const dice of ['donativo', '$100.00 MXN', '2030-01-01']) expect(liga.message).toContain(dice)
    // hz:37752219:D8: en dólares ni siquiera hay vista previa, y la razón le llega al dueño.
    const enDolares = await asistente('create_customer_payment_link', { ...datosDeLiga, currency: 'USD' })
    expect(enDolares).toMatchObject({ ok: false, lanzado: expect.stringContaining('pesos mexicanos (MXN)') })
    const { name } = await prisma.discount.create({ data: { venueId, name: unico('Cupón'), type: 'PERCENTAGE', value: 10 } })
    const cupon = await asistente('create_coupon', { venueId, discountName: name, code: unico('C'), minPurchase: 300 })
    expect(cupon.message).toContain('compra mínima de $300.00')
    const { args } = await CASOS.find(([n]) => n === 'create_promotion')![1]()
    const promo = await asistente('create_promotion', {
      ...args,
      groups: [{ name: 'Elige', options: [{ ...(args.groups as any)[0].options[0], priceDelta: 15 }] }],
    })
    expect(promo.message).toContain('(+$15.00)')
  })

  it('una compra y una corrección de la misma cantidad son dos movimientos (Codex r8 #6)', async () => {
    const { name } = await producto()
    const pedido = { venueId, name, delta: 2, type: 'purchase' }
    await confirmar(asistente, 'adjust_stock', await asistente('adjust_stock', pedido))
    expect((await asistente('adjust_stock', pedido)).avisoDeRepeticion).toContain('ya se confirmó')
    expect(await asistente('adjust_stock', { ...pedido, type: 'adjustment' })).not.toHaveProperty('avisoDeRepeticion')
  })

  it('el paquete se le vende a quien se VIO, y sólo el paquete que se VIO', async () => {
    const [, preparar] = CASOS.find(([n]) => n === 'sell_credit_pack')!
    const { args } = await preparar()
    const vista = await asistente('sell_credit_pack', args)
    const antes = await prisma.customer.findFirstOrThrow({ where: { venueId, firstName: args.customerSearch as string } })
    await prisma.customer.update({ where: { id: antes.id }, data: { firstName: unico('Corregida ') } })
    const otra = await clienta()
    await prisma.customer.update({ where: { id: otra.id }, data: { firstName: antes.firstName } })
    expect(await confirmar(asistente, 'sell_credit_pack', vista)).toMatchObject({ ok: false, stale: true })
    expect(await prisma.creditPackPurchase.count({ where: { venueId, customerId: { in: [antes.id, otra.id] } } })).toBe(0)
  })

  it.each(CASOS.filter(([n]) => !['apply_service_charge', 'create_product_with_variants'].includes(n)))(
    '%s, pedida otra vez, sumaría o crearía de nuevo: avisa',
    async (tool, preparar) => {
      const { args } = await preparar()
      const primera = await asistente(tool, args)
      expect(primera).not.toHaveProperty('avisoDeRepeticion')
      await confirmar(asistente, tool, primera)
      // El asistente redacta otra vez el motivo: sigue siendo el mismo cambio.
      const otra = await asistente(tool, 'reason' in args ? { ...args, reason: 'dicho de otra forma' } : args)
      expect(otra.avisoDeRepeticion).toContain('ya se confirmó hace menos de 1 min')
    },
  )

  it('lo que fija un valor no avisa: repetirlo deja lo mismo, y un aviso de más frena un cambio bueno (Codex r7)', async () => {
    const p = await producto()
    const pedido = { venueId, items: [{ code: p.sku, price: 21 }] }
    expect(await confirmar(asistente, 'set_prices_by_code', await asistente('set_prices_by_code', pedido))).toMatchObject({ ok: true })
    await prisma.product.update({ where: { id: p.id }, data: { price: 10 } })
    const otra = await asistente('set_prices_by_code', pedido)
    expect(otra).toMatchObject({ requiresConfirmation: true })
    expect(otra).not.toHaveProperty('avisoDeRepeticion')
  })
})
