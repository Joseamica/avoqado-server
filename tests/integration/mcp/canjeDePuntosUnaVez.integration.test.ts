/**
 * hz:39ee10e9:D3, contra Postgres REAL y con el catálogo, la firma y los permisos de verdad: por el asistente
 * (`redeem_loyalty_on_check`), una confirmación descuenta los puntos UNA vez, aunque se pierda la respuesta y se repita.
 */
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerLoyaltyTools } from '@/mcp/tools/loyalty'
import { logAction } from '@/services/dashboard/activity-log.service'
import { removeOrderDiscount } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60000)

const venueId = `itest-d3-${randomUUID()}`
let staffId: string
let productId: string
let conector: McpServer
let asistente: Client

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, seatCapExempt: true } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Gerente', lastName: 'X' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Catálogo', slug: 'catalogo' } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: category.id, name: 'Corte', sku: 'D3-1', price: 500 } })).id
  await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.1, minPointsRedeem: 10 } })

  const scope = {
    staffId,
    activeOrg: venueId,
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [venueId],
    perVenueAccess: new Map([[venueId, { corePermissions: ['orders:update'] }]]),
  } as unknown as McpScope
  conector = new McpServer({ name: 'canje', version: '1' })
  configureToolCatalog(conector, scope)
  registerLoyaltyTools(conector, scope)
  asistente = new Client({ name: 'canje', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([conector.connect(a), asistente.connect(b)])
})

afterAll(async () => {
  await asistente?.close()
  await conector?.close()
  await prisma.posSyncIntent.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

async function clientaConCuenta(puntos = 300, importe = 500) {
  const firstName = `Ana${randomUUID().slice(0, 8)}`
  const customerId = (await prisma.customer.create({ data: { venueId, firstName, loyaltyPoints: puntos } })).id
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      customerId,
      subtotal: importe,
      discountAmount: 0,
      taxAmount: 0,
      total: importe,
      remainingBalance: importe,
      items: { create: [{ productId, productName: 'Corte', quantity: 1, unitPrice: importe, taxAmount: 0, total: importe }] },
    },
  })
  return { firstName, customerId, orderId }
}
const llamar = async (args: Record<string, unknown>) => {
  const r = await asistente.callTool({ name: 'redeem_loyalty_on_check', arguments: { venueId, ...args } })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}
const previa = (c: { firstName: string; orderId: string }, points = 100) => llamar({ orderId: c.orderId, search: c.firstName, points })
/** Lo que hace el asistente: los `confirmationArguments` tal cual, con confirm:true y su token. */
const confirmar = (p: { confirmationArguments: object; confirmationToken: string }) =>
  llamar({ ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
/** La misma confirmación, con su firma ya vencida. */
const vencida = <T extends { confirmationToken: string }>(p: T): T => {
  const { iat: _iat, exp: _exp, ...firmado } = jwt.decode(p.confirmationToken) as jwt.JwtPayload
  const exp = Math.floor(Date.now() / 1000) - 60
  return { ...p, confirmationToken: jwt.sign({ ...firmado, exp }, process.env.ACCESS_TOKEN_SECRET as string, { algorithm: 'HS256' }) }
}
const estado = async (c: { customerId: string; orderId: string }) => ({
  puntos: (await prisma.customer.findUniqueOrThrow({ where: { id: c.customerId } })).loyaltyPoints,
  canjes: await prisma.orderDiscount.count({ where: { orderId: c.orderId, loyaltyTransactionId: { not: null } } }),
  total: Number((await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })).total),
})
/** `logAction` va simulada en toda la integración (integration-setup.ts): se cuentan sus llamadas. */
const enBitacora = (c: { orderId: string }) =>
  jest
    .mocked(logAction)
    .mock.calls.map(([a]) => a)
    .filter(a => a.entityId === c.orderId && a.action === 'LOYALTY_POINTS_REDEEMED')

describe('El asistente canjea puntos en una cuenta', () => {
  it('se pierde la respuesta y repite la misma confirmación: descuenta una vez y contesta lo que quedó', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    expect(p).toMatchObject({ requiresConfirmation: true, preview: { pointsToRedeem: 100, discount: 10 } })

    expect(await confirmar(p)).toMatchObject({ ok: true, pointsRedeemed: 100, discountAmount: 10, newBalance: 200, orderTotal: 490 })
    expect(await confirmar(p)).toMatchObject({
      ok: true,
      alreadyRedeemed: true,
      pointsRedeemed: 100,
      discountAmount: 10,
      newBalance: 200,
      message: expect.stringContaining('no se descontó otra vez'),
    })
    expect(await estado(c)).toEqual({ puntos: 200, canjes: 1, total: 490 })
  })

  it('eran sus últimos puntos: repetir contesta que ya quedó, no «Puntos insuficientes»', async () => {
    const c = await clientaConCuenta(100)
    const p = await previa(c)
    await confirmar(p)
    expect(await confirmar(p)).toMatchObject({ ok: true, alreadyRedeemed: true, newBalance: 0 })
    expect(await estado(c)).toEqual({ puntos: 0, canjes: 1, total: 490 })
  })

  it('la misma confirmación dos veces al mismo tiempo: un solo descuento', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    const r = await Promise.all([confirmar(p), confirmar(p)])
    expect(r.map(x => x.ok)).toEqual([true, true])
    expect(await estado(c)).toEqual({ puntos: 200, canjes: 1, total: 490 })
  })

  it('repetir también contesta si la clienta ya no sale igual en la búsqueda, o si la cuenta ya se cobró', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    await confirmar(p)
    await prisma.customer.create({ data: { venueId, firstName: c.firstName, lastName: 'Homónima' } })
    await prisma.order.update({ where: { id: c.orderId }, data: { paymentStatus: 'PAID', status: 'COMPLETED' } })
    expect(await confirmar(p)).toMatchObject({ ok: true, alreadyRedeemed: true })
    expect((await estado(c)).canjes).toBe(1)
  })

  it('un segundo canje de verdad sigue pudiéndose, y su vista previa avisa que la cuenta ya trae uno', async () => {
    const c = await clientaConCuenta()
    await confirmar(await previa(c))
    const otra = await previa(c)
    expect(otra.message).toMatch(/ya trae un canje de 100 puntos.*¿Es otro\?/)
    expect(await confirmar(otra)).toMatchObject({ ok: true, newBalance: 100 })
    expect(await estado(c)).toEqual({ puntos: 100, canjes: 2, total: 480 })
  })

  it('si se quitó ese descuento, repetir la confirmación vieja no lo vuelve a poner, y la vista previa nueva ya no avisa', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    await confirmar(p)
    const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: c.orderId } })
    await removeOrderDiscount(venueId, c.orderId, fila.id, staffId)
    expect(await confirmar(p)).toMatchObject({ ok: true, alreadyRedeemed: true })
    expect(await estado(c)).toEqual({ puntos: 300, canjes: 0, total: 500 })
    expect((await previa(c)).message).not.toMatch(/ya trae un canje/)
  })

  it('el negocio perdió la lealtad: repetir lo ya hecho contesta que quedó, y lo ya ganado se sigue pudiendo canjear una vez (hz:39ee10e9:D2)', async () => {
    const [hecho, nuevo] = [await clientaConCuenta(), await clientaConCuenta()]
    const [p, q] = [await previa(hecho), await previa(nuevo)]
    await confirmar(p)
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: false } })
    try {
      expect(await confirmar(p)).toMatchObject({ ok: true, alreadyRedeemed: true })
      expect(await confirmar(q)).toMatchObject({ ok: true, pointsRedeemed: 100 })
      expect(await confirmar(q)).toMatchObject({ ok: true, alreadyRedeemed: true })
      expect(await estado(nuevo)).toEqual({ puntos: 200, canjes: 1, total: 490 })
    } finally {
      await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    }
  })

  it('una confirmación de otra cuenta, con otra llave o sin los datos de la vista previa no descuenta nada', async () => {
    const [c, otra] = [await clientaConCuenta(), await clientaConCuenta()]
    const p = await previa(c)
    const con = (cambio: object) => confirmar({ ...p, confirmationArguments: { ...p.confirmationArguments, ...cambio } })
    for (const cambio of [{ orderId: otra.orderId }, { idempotencyKey: randomUUID() }, { points: 200 }, { idempotencyKey: undefined }])
      expect(await con(cambio)).toMatchObject({ ok: false, needsInput: true })
    expect(await estado(c)).toEqual({ puntos: 300, canjes: 0, total: 500 })
    expect(await estado(otra)).toEqual({ puntos: 300, canjes: 0, total: 500 })
  })

  it('queda a nombre de quien lo confirmó y con un solo renglón de cada bitácora', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    for (let i = 0; i < 3; i++) await confirmar(p)
    const renglones = enBitacora(c)
    expect(renglones.map(r => r.staffId)).toEqual([staffId, staffId]) // la del canje, como la caja, y la del asistente
    expect(renglones.filter(r => (r.data as { source?: string })?.source === 'customer-mcp')).toHaveLength(1)
  })

  it('ya vencieron los 10 minutos: repetir contesta lo que ya quedó; si no se había hecho, no canjea y pide otra vista previa', async () => {
    const [hecho, nuevo] = [await clientaConCuenta(), await clientaConCuenta()]
    const [p, q] = [await previa(hecho), await previa(nuevo)]
    await confirmar(p)
    expect(await confirmar(vencida(p))).toMatchObject({ ok: true, alreadyRedeemed: true, newBalance: 200 })
    expect(await estado(hecho)).toEqual({ puntos: 200, canjes: 1, total: 490 })

    expect(await confirmar(vencida(q))).toMatchObject({ ok: false, needsInput: true })
    // Con otros datos, una firma vencida no sirve ni para preguntar.
    const cambiada = vencida(p)
    expect(await confirmar({ ...cambiada, confirmationArguments: { ...cambiada.confirmationArguments, points: 200 } })).toMatchObject({
      needsInput: true,
      field: 'confirmationToken',
    })
    expect(await estado(nuevo)).toEqual({ puntos: 300, canjes: 0, total: 500 })
  })

  it.each([
    ['eran sus últimos puntos', 100, 500],
    ['el descuento cubrió toda la cuenta', 300, 10],
  ])('%s: una vista previa nueva dice que la cuenta ya trae ese canje', async (_caso, puntos, importe) => {
    const c = await clientaConCuenta(puntos, importe)
    await confirmar(await previa(c))
    expect(await previa(c)).toMatchObject({ ok: false, error: expect.stringMatching(/ya trae un canje de 100 puntos \(\$10\.00\)/) })
  })

  it('la clienta ya no sale en la búsqueda, o salen dos, o se perdió el plan: la vista previa nueva también lo dice (auditoría r2 #2)', async () => {
    const c = await clientaConCuenta()
    await confirmar(await previa(c))
    const dice = { ok: false, error: expect.stringMatching(/ya trae un canje de 100 puntos/) }
    const tocaya = await prisma.customer.create({ data: { venueId, firstName: c.firstName } })
    expect(await previa(c)).toMatchObject({ ...dice, ambiguous: true })
    await prisma.customer.delete({ where: { id: tocaya.id } })
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: false } })
    try {
      // Sin el plan, la clienta que ya ganó puede usar lo suyo (D2): se ofrece, con el aviso.
      expect(await previa(c)).toMatchObject({
        requiresConfirmation: true,
        message: expect.stringMatching(/ya trae un canje de 100 puntos/),
      })
      // Quien nunca ganó nada recibe el aviso del plan, también con lo que la cuenta ya trae.
      const sinNada = await prisma.customer.create({ data: { venueId, firstName: `Nadie${randomUUID().slice(0, 8)}` } })
      expect(await previa({ firstName: sinNada.firstName as string, orderId: c.orderId })).toMatchObject({ ...dice, planRequired: true })
    } finally {
      await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    }
    await prisma.customer.update({ where: { id: c.customerId }, data: { firstName: 'Otra' } })
    expect(await previa(c)).toMatchObject(dice)
  })

  it('se rechazó y la confirmación ya venció: pide otra vista previa, no repite un rechazo que ya no aplica (auditoría r2 #1)', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    await prisma.customer.update({ where: { id: c.customerId }, data: { loyaltyPoints: 0 } })
    expect(await confirmar(p)).toMatchObject({ ok: false, error: expect.stringMatching(/insuficientes/) })
    await prisma.customer.update({ where: { id: c.customerId }, data: { loyaltyPoints: 300 } })
    const r = await confirmar(vencida(p))
    expect(r).toMatchObject({ ok: false, needsInput: true, error: expect.stringMatching(/vista previa/) })
    expect(r.error).not.toMatch(/insuficientes/)
    expect(await estado(c)).toEqual({ puntos: 300, canjes: 0, total: 500 })
  })

  /** Otra persona hace `algo` mientras la vista previa ya empezó y todavía no lee los puntos. */
  const mientrasSeArma = async (c: { firstName: string; orderId: string }, algo: () => Promise<unknown>) => {
    const buscar = prisma.customer.findMany.bind(prisma.customer)
    const espia = jest.spyOn(prisma.customer, 'findMany').mockImplementationOnce((async (args: any) => {
      await algo()
      return buscar(args)
    }) as any)
    try {
      return await previa(c)
    } finally {
      espia.mockRestore()
    }
  }

  it('otra persona canjea, o quita el canje, mientras se arma la vista previa: el aviso dice lo de ahora (auditoría r3 #2)', async () => {
    const c = await clientaConCuenta()
    const suya = await previa(c)
    const mia = await mientrasSeArma(c, () => confirmar(suya))
    expect(mia).toMatchObject({ requiresConfirmation: true, preview: { currentPoints: 200 } })
    expect(mia.message).toMatch(/ya trae un canje de 100 puntos.*¿Es otro\?/)

    const { id } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: c.orderId } })
    const luego = await mientrasSeArma(c, () => removeOrderDiscount(venueId, c.orderId, id, staffId))
    expect(luego).toMatchObject({ requiresConfirmation: true, preview: { currentPoints: 300 } })
    expect(luego.message).not.toMatch(/ya trae un canje/)
  })

  it('se rechazó, los puntos volvieron y repite antes de que venza: cuenta el rechazo como de aquel intento (auditoría r3 #3)', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    await prisma.customer.update({ where: { id: c.customerId }, data: { loyaltyPoints: 0 } })
    await confirmar(p)
    await prisma.customer.update({ where: { id: c.customerId }, data: { loyaltyPoints: 300 } })
    expect(await confirmar(p)).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /^No se canjeó nada\. El motivo en ese intento fue: «.*insuficientes.*» Si ya cambió, pide otra vista previa\.$/,
      ),
    })
    expect(await previa(c)).toMatchObject({ requiresConfirmation: true, preview: { currentPoints: 300 } })
    expect(await estado(c)).toEqual({ puntos: 300, canjes: 0, total: 500 })
  })

  it('la cuenta ya se cobró: la vista previa nueva también lo dice', async () => {
    const c = await clientaConCuenta()
    await confirmar(await previa(c))
    await prisma.order.update({ where: { id: c.orderId }, data: { paymentStatus: 'PAID', status: 'COMPLETED' } })
    expect(await previa(c)).toMatchObject({ ok: false, error: expect.stringMatching(/ya trae un canje de 100 puntos/) })
  })

  it('el canje entró y luego falla la lectura del nombre: contesta que quedó', async () => {
    const c = await clientaConCuenta()
    const p = await previa(c)
    const lectura = jest.spyOn(prisma.customer, 'findFirst').mockRejectedValueOnce(new Error('sin conexión disponible'))
    try {
      expect(await confirmar(p)).toMatchObject({ ok: true, pointsRedeemed: 100, newBalance: 200 })
      expect(lectura).toHaveBeenCalled()
    } finally {
      lectura.mockRestore()
    }
    expect(await estado(c)).toEqual({ puntos: 200, canjes: 1, total: 490 })
  })

  it('la cuenta cambió entre la vista previa y el sí: no canjea, y repetir contesta lo mismo', async () => {
    const c = await clientaConCuenta(6000, 500)
    const p = await previa(c, 6000) // cabe hasta $500: 5000 puntos
    expect(p.preview).toMatchObject({ pointsToRedeem: 5000, discount: 500 })
    await prisma.order.update({ where: { id: c.orderId }, data: { subtotal: 300, total: 300 } })
    for (const r of [await confirmar(p), await confirmar(p)]) expect(r).toMatchObject({ ok: false, code: 'LOYALTY_OFFER_CHANGED' })
    expect((await estado(c)).puntos).toBe(6000)
    expect(enBitacora(c)).toHaveLength(0)
  })
})
