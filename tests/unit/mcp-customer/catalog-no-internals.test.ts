/**
 * The tool CATALOG is the one thing every connected customer reads — their AI receives all ~250
 * names + descriptions on connect. This test registers the whole catalog for a NON-SUPERADMIN
 * connection and asserts that:
 *   1. `avoqado_internal_docs` is not in it (it is superadmin-only, and must not even be listed),
 *   2. no description leaks stack / infra / ORM / schema / credential material.
 *
 * It is a guard for every FUTURE tool too: a new tool whose description says "Prisma" or
 * "Payment.processedById" fails here instead of shipping to customers.
 */
import { registerAllTools } from '../../../src/mcp/server'
import type { McpScope } from '../../../src/mcp/scope'
import { registerReservationDepositTools } from '../../../src/mcp/tools/reservationDeposits'
import { DIRECTORY_TOOLS } from '../../../src/mcp/directory/catalog'
import { directoryInputSchema } from '../../../src/mcp/directory/input'

/** Terms that must never appear in a customer-visible tool description. */
const FORBIDDEN: Array<[string, RegExp]> = [
  // NB: a bare `groupBy` is NOT listed — it is a legitimate tool PARAMETER name several report
  // tools document (`groupBy: "month" | "city"`). Only unambiguous ORM call shapes count.
  ['ORM / base de datos', /\bprisma\b|\bpostgres(ql)?\b|schema\.prisma|findMany|findUnique|\$transaction|\.groupBy\(/i],
  [
    'infraestructura',
    /\brabbitmq\b|\bcloudamqp\b|\bredis\b|\bsocket\.io\b|\bdocker\b|\brender\.com\b|\bfly\.io\b|\bfirebase\b|\bexpress\.js\b/i,
  ],
  ['modelos internos', /\bStaffVenue\b|\bSerializedItemCustodyEvent\b|\bJournalLine\b|\bActivityLog\b|\bVenueRolePermission\b/],
  ['campos internos', /\b[A-Z][a-zA-Z]+\.(id|venueId|staffId|createdById|processedById|customerId|slug|total)\b/],
  ['rutas de código / API', /\bsrc\/[a-z]+\/|\/api\/v1\/|\bavoqado-server\b/i],
  ['credenciales', /sk_live|pk_live|api[_-]?key|\bsecret\b|password/i],
  ['docs internos', /ARCHITECTURE_OVERVIEW|PAYMENT_ARCHITECTURE|PERMISSIONS_SYSTEM|DATABASE_SCHEMA|SCHEMA_MAP/],
]

function catalogFor(scope: Partial<McpScope>) {
  const tools: Array<{ name: string; desc: string; params: string }> = []
  const server = {
    tool: (...a: unknown[]) =>
      tools.push({
        name: a[0] as string,
        desc: typeof a[1] === 'string' ? a[1] : '',
        params: a
          .slice(1, -1)
          .flatMap(x => (x && typeof x === 'object' ? Object.values(x as Record<string, { description?: string }>) : []))
          .map(p => p?.description ?? '')
          .join('\n'),
      }),
  } as never
  registerAllTools(server, { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), ...scope } as McpScope, {
    serializedEnabled: true,
    whiteLabelEnabled: true,
    catalogEnabled: true,
  })
  return tools
}

describe('customer tool catalog', () => {
  const customer = catalogFor({ isSuperAdmin: undefined })

  // NEW
  it('registers a large catalog for a normal customer connection', () => {
    expect(customer.length).toBeGreaterThan(100)
    expect(customer.some(t => t.name === 'avoqado_help')).toBe(true)
  })

  it('does NOT list avoqado_internal_docs for a non-superadmin, and DOES for a superadmin', () => {
    expect(customer.some(t => t.name === 'avoqado_internal_docs')).toBe(false)
    expect(catalogFor({ isSuperAdmin: true }).some(t => t.name === 'avoqado_internal_docs')).toBe(true)
  })

  it('attach_customer_to_sale está en el catálogo libre y NO en el certificado (directorio)', () => {
    expect(customer.some(t => t.name === 'attach_customer_to_sale')).toBe(true)
    expect(DIRECTORY_TOOLS.has('attach_customer_to_sale')).toBe(false)
  })

  it('las dos del anticipo que pide el personal no se ofrecen todavía: se prenden con la pantalla del panel (hz:0e9fdf20:D1, fase 1c)', () => {
    for (const name of ['request_reservation_deposit', 'answer_reservation_deposit']) {
      expect(customer.some(t => t.name === name)).toBe(false)
      expect(DIRECTORY_TOOLS.has(name)).toBe(false)
    }
  })

  it('las del anticipo no suponen que el cliente es mujer (hz:24d26862:D2)', () => {
    const descs = new Map(customer.map(t => [t.name, t.desc]))
    registerReservationDepositTools({ tool: (name: string, desc: string) => descs.set(name, desc) } as never, {} as McpScope)
    for (const name of ['request_reservation_deposit', 'answer_reservation_deposit', 'undo_no_show']) {
      expect(descs.get(name)).toMatch(/^(?!.*\b(she|her)\b)/i)
    }
  })

  it('ninguna manda a las del anticipo mientras no se ofrezcan (hz:0e9fdf20:D4)', () => {
    for (const name of ['request_reservation_deposit', 'answer_reservation_deposit']) {
      if (customer.some(t => t.name === name)) continue
      expect(customer.filter(t => `${t.desc}\n${t.params}`.includes(name)).map(t => t.name)).toEqual([])
    }
  })

  it('«Sí llegó» dice que abre la cuenta con lo pagado en línea, lo pidiera el personal o no (hz:0e9fdf20:D4)', () => {
    const { desc } = customer.find(t => t.name === 'undo_no_show')!
    expect(desc).toContain('already paid a deposit online (while booking, or because the staff asked for it), their order is opened')
  })

  it('las que preguntan por el depósito no suponen que el cliente es mujer (hz:0e9fdf20:D4)', () => {
    const descs = new Map(customer.map(t => [t.name, t.desc]))
    for (const name of ['cancel_reservation', 'set_reservation_status']) expect(descs.get(name)).toMatch(/^(?!.*\b(she|her)\b)/i)
  })

  it('registers list_exchanges only in the free catalog', () => {
    expect(customer.some(t => t.name === 'list_exchanges')).toBe(true)
    expect(DIRECTORY_TOOLS.has('list_exchanges')).toBe(false)
  })

  it('my_businesses_overview (varias sucursales juntas) está en el catálogo libre y no en el certificado', () => {
    expect(customer.some(t => t.name === 'my_businesses_overview')).toBe(true)
    expect(DIRECTORY_TOOLS.has('my_businesses_overview')).toBe(false)
  })

  it('registers review_exchange only in the free catalog', () => {
    expect(customer.some(t => t.name === 'review_exchange')).toBe(true)
    expect(DIRECTORY_TOOLS.has('review_exchange')).toBe(false)
  })

  // Tarjeta de sellos fase 1: el premio ya no es «el más caro» a secas, y el dueño elige qué da sello desde el MCP.
  it('redeem_stamp_reward ya no promete «el más caro»; configure_loyalty describe qué da sello y qué se regala', () => {
    const redeem = customer.find(t => t.name === 'redeem_stamp_reward')!.desc
    expect(redeem).not.toMatch(/most expensive|priciest|el más caro/i)
    expect(redeem).toMatch(/preview/i)
    const configure = customer.find(t => t.name === 'configure_loyalty')!.desc
    expect(configure).toMatch(/earn a stamp|stamp card/i)
    expect(configure).toMatch(/category/i)
  })

  it('el catálogo certificado (directorio) no ofrece las listas nuevas de configure_loyalty: conserva lo que se revisó', () => {
    const entrada = {
      venueId: 'x',
      stampsRequired: 'x',
      maxStampsPerDay: 'x',
      stampEarnProductIds: 'x',
      stampEarnCategoryIds: 'x',
      stampRewardCategoryId: 'x',
    }
    expect(Object.keys(directoryInputSchema('configure_loyalty', entrada))).toEqual(['venueId', 'stampsRequired', 'maxStampsPerDay'])
    // Y no toca a las demás herramientas.
    expect(Object.keys(directoryInputSchema('loyalty_status', { venueId: 'x' }))).toEqual(['venueId'])
  })

  it.each(FORBIDDEN)('no customer-visible tool description exposes %s', (_label, pattern) => {
    const offenders = customer.filter(t => pattern.test(t.desc)).map(t => `${t.name}: ${t.desc.match(pattern)?.[0]}`)
    expect(offenders).toEqual([])
  })

  // REGRESSION — the catalog still describes the product in the operator's language
  it('still describes tools in operator language (Spanish/English business terms, not code)', () => {
    const help = customer.find(t => t.name === 'avoqado_help')!
    expect(help.desc).toMatch(/facturaci/i)
    expect(help.desc).toMatch(/plan/i)
  })
})

test('affiliation venue tools are registered only in the free superadmin catalog', () => {
  const names = [
    'list_venue_document_requests',
    'list_document_request_venue_options',
    'list_document_request_venue_links',
    'get_venue_document_request',
    'link_document_request_to_venue',
    'preview_document_request_document',
  ]
  const admin = catalogFor({ isSuperAdmin: true })
  const customer = catalogFor({ isSuperAdmin: false })
  for (const name of names) {
    expect(admin.some(t => t.name === name)).toBe(true)
    expect(customer.some(t => t.name === name)).toBe(false)
    expect(DIRECTORY_TOOLS.has(name)).toBe(false)
    for (const [, pattern] of FORBIDDEN) expect(admin.find(t => t.name === name)!.desc).not.toMatch(pattern)
  }
})

test('set_terminal_in_house_sdk (apagador del SDK propio) sólo aparece para un SUPERADMIN, en el catálogo libre', () => {
  const name = 'set_terminal_in_house_sdk'
  const admin = catalogFor({ isSuperAdmin: true })
  expect(admin.some(t => t.name === name)).toBe(true)
  expect(catalogFor({ isSuperAdmin: false }).some(t => t.name === name)).toBe(false)
  expect(catalogFor({ isSuperAdmin: undefined }).some(t => t.name === name)).toBe(false)
  expect(DIRECTORY_TOOLS.has(name)).toBe(false)
  for (const [, pattern] of FORBIDDEN) expect(admin.find(t => t.name === name)!.desc).not.toMatch(pattern)
})
