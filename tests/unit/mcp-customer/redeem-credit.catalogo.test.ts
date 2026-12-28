/**
 * `redeem_credit` atravesando el catálogo REAL (hz:b32ef103:D1, Codex r2 #1): se confirma sobre el paquete que se VIO. Si mientras tanto otra
 * persona usó sus créditos, no se canjea nada; antes, la confirmación volvía a elegir y descontaba de otro paquete de la clienta.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { issueConfirmation } from '@/mcp/confirmation'
import type { McpScope } from '@/mcp/scope'
import { BadRequestError } from '@/errors/AppError'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'

const mockRedeem = jest.fn()
jest.mock('@/services/dashboard/creditPack.dashboard.service', () => ({
  redeemItemManually: (...a: unknown[]) => mockRedeem(...a),
  adjustItemBalance: jest.fn(),
  getCreditPacks: jest.fn(),
  getCreditPackPurchases: jest.fn(),
  getPurchases: jest.fn(),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

/** `otras`: las demás clases del mismo total (hz:cf6cbc51:D5). */
type Saldo = { id: string; quedan: number; vence: string; servicio?: string; otras?: string[] }
/** Los paquetes de la clienta; la búsqueda de abajo respeta el `where` que le manda la herramienta (saldo, id, vencimiento y clase por nombre). */
let saldos: Saldo[] = []
const seLlama = (nombre: string, { name }: { name: { equals?: string; contains?: string } }) =>
  name.equals !== undefined
    ? nombre.toLowerCase() === name.equals.toLowerCase()
    : nombre.toLowerCase().includes(name.contains!.toLowerCase())
/** Como la base: la primera clase vive en `product` y las demás en `alsoCovers`. */
const cumple = (s: Saldo, { product, alsoCovers, OR }: any): boolean =>
  (!product || seLlama(s.servicio ?? 'Yoga', product)) &&
  (!alsoCovers || (s.otras ?? []).some(otra => seLlama(otra, alsoCovers.some.product))) &&
  (!OR || OR.some((o: any) => cumple(s, o)))
const susClases = (s: Saldo) => ({
  productId: s.servicio ?? 'Yoga',
  product: { name: s.servicio ?? 'Yoga' },
  alsoCovers: (s.otras ?? []).map(name => ({ productId: name, product: { name } })),
})
const mockBuscar = jest.fn(async ({ where }: any) => {
  const desde: Date | undefined = where.creditPackPurchase.OR?.find((o: any) => o.expiresAt?.gte)?.expiresAt.gte
  return saldos
    .filter(
      s =>
        s.quedan > (where.remainingQuantity?.gt ?? -1) &&
        (!where.id || where.id === s.id) &&
        (!desde || new Date(s.vence) >= desde) &&
        cumple(s, where),
    )
    .map(s => ({
      id: s.id,
      ...susClases(s),
      remainingQuantity: s.quedan,
      unlimited: false,
      creditPackPurchase: {
        itemBalances: [],
        expiresAt: new Date(s.vence),
        daysFromFirstClass: null,
        creditPack: { name: `Paquete ${s.id}` },
      },
    }))
})
/** El último canje a mano de la clienta, si hubo (lo de las 12 horas y a quién cuenta se prueba contra Postgres). */
let ultimo: string | null = null
const mockUltimo = jest.fn(async () =>
  ultimo
    ? [
        {
          id: ultimo,
          type: 'REDEEM',
          creditItemBalance: { id: 'A', product: { name: 'Yoga' } },
          reservationId: null,
          reservation: null,
          quantity: -1,
          createdAt: new Date('2026-12-22T15:55:00Z'),
          createdBy: { staff: { firstName: 'Lupita', lastName: null } },
        },
      ]
    : [],
)
/** Por llave: nadie ha confirmado antes. Por id: el que se acaba de hacer. */
const mockGuardado = jest.fn(async ({ where }: any) => {
  if (!where.id) return null
  const [, balanceId, , , , quantity] = mockRedeem.mock.calls[0]
  const s = saldos.find(({ id }) => id === balanceId)!
  return {
    id: where.id,
    quantity: -quantity,
    customer: { firstName: 'Ana', lastName: 'P' },
    creditItemBalance: { remainingQuantity: s.quedan - quantity, unlimited: false, ...susClases(s) },
    creditPackPurchase: { creditPack: { name: `Paquete ${s.id}` } },
  }
})
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    customer: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', firstName: 'Ana', lastName: 'P' }]) },
    creditItemBalance: {
      findMany: (a: unknown) => mockBuscar(a),
      findFirst: async ({ where }: any) => saldos.find(s => cumple(s, where)) ?? null,
      findUniqueOrThrow: async ({ where }: any) => ({ remainingQuantity: saldos.find(s => s.id === where.id)!.quedan }),
    },
    creditTransaction: {
      findUnique: (a: unknown) => mockGuardado(a),
      // Sólo lo hecho a mano: sin reservas (`reservation`) ni pedidos en línea (`OR`) de hoy.
      findMany: async ({ where }: any) => (where.reservation || where.OR ? [] : mockUltimo()),
    },
    order: { findMany: async () => [] },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv1' }) },
    venue: {
      findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }),
      findUniqueOrThrow: async () => ({ timezone: 'America/Mexico_City' }),
    },
  },
}))

const venueId = 'cm12345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: ['creditPacks:read', 'creditPacks:redeem'] } as never]]),
}

let server: McpServer
let client: Client
const call = async (a: Record<string, unknown>) => {
  const r = await client.callTool({ name: 'redeem_credit', arguments: { venueId, search: 'ana', ...a } })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}
const confirma = (previa: any) => call({ ...previa.confirmationArguments, confirm: true, confirmationToken: previa.confirmationToken })

beforeEach(async () => {
  jest.clearAllMocks()
  mockRedeem.mockResolvedValue({ id: 'txn1' })
  ultimo = null
  saldos = [
    { id: 'A', quedan: 3, vence: '2099-01-10T00:00:00Z' },
    { id: 'B', quedan: 5, vence: '2099-06-10T00:00:00Z' },
  ]
  server = new McpServer({ name: 'paquetes', version: '1' })
  configureToolCatalog(server, scope)
  registerCreditPackTools(server, scope)
  client = new Client({ name: 'canje-dos-pasos', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

describe('redeem_credit con el catálogo real: se confirma el paquete que se VIO', () => {
  it('camino normal: la vista previa dice cuál, y la confirmación descuenta de ése', async () => {
    const previa = await call({ quantity: 3 })
    expect(previa).toMatchObject({ requiresConfirmation: true, preview: { pack: 'Paquete A', remaining: 3, after: 0 } })
    expect(previa.confirmationArguments).toMatchObject({ quantity: 3, resolvedBalanceId: 'A' })
    expect(previa.confirmationArguments).not.toHaveProperty('lastSeenTransactionId')
    expect(await confirma(previa)).toMatchObject({ ok: true, redeemed: { pack: 'Paquete A', quantity: 3 } })
    // Con la llave de ESTA vista previa: repetirla no hace otro canje (contra Postgres, en llaveDeCanjeYAjuste.http.integration.test.ts).
    expect(mockRedeem.mock.calls).toEqual([[venueId, 'A', 'sv1', undefined, previa.idempotencyKey, 3, null]])
    expect(previa.idempotencyKey).toMatch(/^mcp-[0-9a-f-]{36}$/)
  })

  // hz:16b4e757:D3: que sea OTRO lo dice la persona, viendo quién y a qué hora. El asistente no lo puede dar por hecho.
  it('ya se le canjeó hace rato: la vista previa lo cuenta y la confirmación queda atada a ESE canje', async () => {
    ultimo = 'canje-de-lupita'
    const previa = await call({ quantity: 3 })
    expect(previa.message).toMatch(
      /^Lupita ya descontó 1 de Yoga a las 9:55\sa\.\s?m\. ¿Es otro\? Pregúntaselo a la persona antes de confirmar\. Se usan 3/,
    )
    expect(previa.confirmationArguments).toMatchObject({ lastSeenTransactionId: 'canje-de-lupita' })
    expect(await confirma(previa)).toMatchObject({ ok: true })
    expect(mockRedeem.mock.calls).toEqual([[venueId, 'A', 'sv1', undefined, previa.idempotencyKey, 3, 'canje-de-lupita']])
  })

  it.each([
    ['inventar uno que la vista previa no enseñó', null, 'canje-de-lupita'],
    ['cambiarlo por otro', 'canje-de-lupita', 'uno-mas-nuevo'],
    ['quitarlo', 'canje-de-lupita', undefined],
  ])('%s al confirmar no pasa: pide otra vista previa', async (_n, visto, mandado) => {
    ultimo = visto
    const previa = await call({ quantity: 3 })
    const r = await call({
      ...previa.confirmationArguments,
      lastSeenTransactionId: mandado,
      confirm: true,
      confirmationToken: previa.confirmationToken,
    })
    expect(r.needsInput).toBe(true)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  // Qué se contesta lo decide el servicio, que antes de decir «no alcanza» pregunta si no es el mismo canje (hz:16b4e757:D3, Codex código r8 #4).
  it.each([
    ['Codex r2 #1: otra persona usó 1 del A', 2, 'Sólo quedan 2 créditos: no alcanzan para canjear 3'],
    ['Codex r1 #4: el A se agotó', 0, 'No hay créditos disponibles para canjear'],
  ])('🔴 %s antes de confirmar ⇒ no toca el B: dice por qué no', async (_n, quedan, motivo) => {
    const previa = await call({ quantity: 3 })
    saldos[0].quedan = quedan
    mockRedeem.mockRejectedValueOnce(new BadRequestError(motivo))
    expect(await confirma(previa)).toEqual({ ok: false, error: motivo })
    expect(mockRedeem.mock.calls.map(c => c[1])).toEqual(['A'])
  })

  it('el paquete que se vio ya no es de esa clienta ⇒ no toca ninguno', async () => {
    const previa = await call({ quantity: 3 })
    saldos.shift()
    expect(await confirma(previa)).toEqual({ ok: false, error: 'No encontré el paquete que se vio. Pide otra vista previa.' })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('cambiar el paquete al confirmar no pasa: pide otra vista previa', async () => {
    const previa = await call({ quantity: 3 })
    const r = await call({
      ...previa.confirmationArguments,
      resolvedBalanceId: 'B',
      confirm: true,
      confirmationToken: previa.confirmationToken,
    })
    expect(r.needsInput).toBe(true)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 Codex r3 #1: una vista previa de antes de publicar esto (firmada sin el paquete) pide otra: no elige por su cuenta', async () => {
    const vieja = { venueId, search: 'ana', quantity: 1 }
    const r = await call({ ...vieja, confirm: true, confirmationToken: issueConfirmation(scope, 'redeem_credit', vieja) })
    expect(r).toEqual({
      ok: false,
      needsInput: true,
      error: 'Esta confirmación es de una vista previa anterior: pide la vista previa otra vez.',
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('Codex r2 #5: un paquete ya vencido no estorba: ofrece el vigente', async () => {
    saldos[0].vence = '2020-01-10T00:00:00Z'
    expect(await call({ quantity: 3 })).toMatchObject({ preview: { pack: 'Paquete B', remaining: 5, after: 2 } })
  })

  describe('hz:cf6cbc51:D5 · un paquete para varias clases con un solo total', () => {
    const OCHO_CLASES = {
      id: 'A',
      quedan: 8,
      vence: '2099-06-10T00:00:00Z',
      servicio: 'Hatha',
      otras: ['Yin', 'Vinyasa', 'Ashtanga', 'Restaurativo', 'Prenatal'],
    }

    it('«redímele una de Yin»: encuentra el paquete cuya primera clase es Hatha, y descuenta de ése', async () => {
      saldos = [OCHO_CLASES]
      const previa = await call({ product: 'yin' })
      expect(previa).toMatchObject({ preview: { product: 'Ashtanga, Hatha y 4 más', pack: 'Paquete A', remaining: 8, after: 7 } })
      expect(previa.message).toContain(
        'Se usa 1 crédito de «Ashtanga, Hatha y 4 más» del paquete «Paquete A» de Ana P: hoy tiene 8 y quedarían 7.',
      )
      expect(await confirma(previa)).toMatchObject({
        ok: true,
        redeemed: { product: 'Ashtanga, Hatha y 4 más', pack: 'Paquete A', remaining: 7 },
      })
      expect(mockRedeem.mock.calls.map(c => c[1])).toEqual(['A'])
    })

    // El de «Yin restaurativo» vence antes: sin mirar las adicionales en «¿lo ha tenido?» y en el filtro, saldría ése.
    it.each([
      ['la primera', { servicio: 'Yin restaurativo' }],
      ['adicional', { servicio: 'Vinyasa', otras: ['Yin restaurativo'] }],
    ])('«Yin» exacto, aunque sea adicional, gana a «Yin restaurativo» como %s; ya agotado, tampoco ofrece el otro', async (_n, otro) => {
      saldos = [{ ...OCHO_CLASES }, { id: 'B', quedan: 5, vence: '2099-01-10T00:00:00Z', ...otro }]
      expect(await call({ product: 'yin' })).toMatchObject({ preview: { pack: 'Paquete A' } })
      saldos[0].quedan = 0
      expect(await call({ product: 'yin' })).toEqual({ ok: false, error: 'Ana P no tiene créditos disponibles de "yin".' })
      expect(await call({ product: 'yin rest' })).toMatchObject({ preview: { pack: 'Paquete B' } })
    })
  })
})
