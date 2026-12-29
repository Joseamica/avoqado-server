/**
 * «Ver teléfono y correo del cliente» en el MCP (hz:e255fb63:D1). La respuesta se tapa en un solo lugar, el registro de herramientas, así
 * que se prueba por el catálogo real; la búsqueda y la edición, con sus herramientas reales.
 */
import fs from 'fs'
import path from 'path'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { prismaMock } from '@tests/__helpers__/setup'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { HAY_QUE_PODER_LLAMAR } from '@/mcp/contactoOculto'
import { registerCustomerTools } from '@/mcp/tools/customers'
import { laCuenta } from '@/mcp/tools/payments'
import { createGuard } from '@/mcp/guard'
import { text } from '@/mcp/respond'
import type { McpScope } from '@/mcp/scope'

const mockUpdate = jest.fn()
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: jest.fn(),
  mcpProvenance: async () => ({ source: 'customer-mcp', mcpClientId: 'app-1' }),
}))
jest.mock('@/services/dashboard/customer.dashboard.service', () => ({
  createCustomer: jest.fn(),
  decideCustomerApprovalFromDashboard: jest.fn(),
  exigirContactoLibre: jest.fn(),
  updateCustomer: (...a: unknown[]) => mockUpdate(...a),
  CUSTOMER_PHONE_TAKEN: 'CUSTOMER_PHONE_TAKEN',
  CUSTOMER_EMAIL_TAKEN: 'CUSTOMER_EMAIL_TAKEN',
}))

const VE = 'cvenue00000000000000000001'
const NO_VE = 'cvenue00000000000000000002'
const TEL = '+525512345678'
const CORREO = 'ana@ejemplo.mx'

const puesto = (...corePermissions: string[]) => ({ role: 'CASHIER', corePermissions, venueId: 'x' })
const scope = {
  staffId: 'staff-1',
  activeOrg: 'org-1',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [VE, NO_VE],
  perVenueAccess: new Map([
    [VE, puesto('customers:read', 'customers:update', 'customers:view-contact')],
    [NO_VE, puesto('customers:read', 'customers:update')],
  ]),
} as unknown as McpScope

/** Una herramienta cualquiera que contesta `datos`. */
async function contesta(tool: string, datos: unknown, args: Record<string, unknown>, quien = scope) {
  const c = await conectarPorElCatalogo((server: McpServer) => {
    ;(server as any).tool(tool, 'prueba', { venueId: z.string().optional() }, async () => text(datos))
  }, quien)
  try {
    return await c.call(tool, args)
  } finally {
    await c.close()
  }
}
const conHerramientas = async <T>(hacer: (c: Awaited<ReturnType<typeof conectarPorElCatalogo>>) => Promise<T>) => {
  const c = await conectarPorElCatalogo(server => registerCustomerTools(server, scope), scope)
  try {
    return await hacer(c)
  } finally {
    await c.close()
  }
}

beforeEach(() => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  mockUpdate.mockReset()
})
afterEach(() => {
  delete process.env.CONTACTO_SE_PUEDE_OCULTAR
})

const FICHA = { customers: [{ id: 'c1', name: 'Ana', phone: TEL, email: CORREO }], total: 1 }

describe('la respuesta', () => {
  it('sin el permiso en ESE negocio sale sin teléfono ni correo; con él, igual', async () => {
    const tapada = await contesta('list_reviews', FICHA, { venueId: NO_VE })
    expect(tapada.customers[0]).toEqual({
      id: 'c1',
      name: 'Ana',
      phone: null,
      email: null,
      contactoOculto: { telefono: true, correo: true },
    })
    expect(await contesta('list_reviews', FICHA, { venueId: VE })).toEqual(FICHA)
  })

  it('con la constante apagada nada cambia, ni sin el permiso', async () => {
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    expect(await contesta('list_reviews', FICHA, { venueId: NO_VE })).toEqual(FICHA)
  })

  it('sin negocio en el pedido decide el de cada renglón, y el que no lo dice se tapa', async () => {
    const r = await contesta(
      'list_reviews',
      {
        rows: [{ venueId: VE, customer: { phone: TEL } }, { venueId: NO_VE, customer: { phone: TEL } }, { customer: { phone: TEL } }],
      },
      {},
    )
    expect(r.rows.map((x: any) => x.customer.phone)).toEqual([TEL, null, null])
  })

  it('un nombre que ES un teléfono sale «Cliente», también dentro de la frase', async () => {
    const r = await contesta(
      'list_reviews',
      { customer: TEL, otherMatches: [CORREO, 'Beto'], cuenta: '5512345678', message: `Se le entrega a ${TEL} el paquete.` },
      { venueId: NO_VE },
    )
    expect(r).toEqual({
      customer: 'Cliente',
      otherMatches: ['Cliente', 'Beto'],
      cuenta: 'Cliente',
      message: 'Se le entrega a Cliente el paquete.',
    })
  })

  it('`matches` de productos no se toca: un código de barras no es un teléfono', async () => {
    const productos = { matches: ['7501234567890'] }
    expect(await contesta('adjust_stock', productos, { venueId: NO_VE })).toEqual(productos)
    expect(await contesta('redeem_credit', { ok: false, ambiguous: true, matches: [TEL] }, { venueId: NO_VE })).toMatchObject({
      matches: ['Cliente'],
    })
  })

  it('la bitácora de un cliente no dice el contacto que cambió', async () => {
    const r = await contesta(
      'get_activity_log',
      { rows: [{ venueId: NO_VE, entity: 'Customer', data: { cambios: ['Nombre: Ana → Eva', `Teléfono: ${TEL} → 5511112222`] } }] },
      {},
    )
    expect(r.rows[0].data.cambios).toEqual(['Nombre: Ana → Eva', 'Teléfono: (oculto)'])
  })

  it('lo de proveedores y personal no se toca', async () => {
    const otros = { supplier: { phone: TEL, email: CORREO }, staff: [{ email: CORREO }], venue: { phone: TEL } }
    expect(await contesta('list_reviews', otros, { venueId: NO_VE })).toEqual(otros)
  })

  it('reservas y pedidos en línea quedan fuera: hay que poder llamarle a la clienta', async () => {
    const cita = { customer: { phone: TEL } }
    expect(await contesta('reservation_detail', cita, { venueId: NO_VE })).toEqual(cita)
  })

  it('toda herramienta de reservas, depósitos de reserva y pedidos en línea está en la lista de exentas, y nada más', () => {
    const nombres = ['reservations', 'reservationDeposits', 'onlineOrdering'].flatMap(f =>
      [
        ...fs
          .readFileSync(path.join(process.cwd(), `src/mcp/tools/${f}.ts`), 'utf8')
          .matchAll(/server\.(?:tool|registerTool)\(\s*'([a-z_]+)'/g),
      ].map(m => m[1]),
    )
    expect([...HAY_QUE_PODER_LLAMAR].sort()).toEqual([...new Set(nombres)].sort())
  })
})

describe('el nombre dentro de una frase', () => {
  const cuenta = { orderNumber: '12', customer: { firstName: TEL, lastName: null }, orderCustomers: [] }
  it('«la cuenta 12 de …» no dice el teléfono a quien no lo ve', () => {
    expect(laCuenta(createGuard(scope), NO_VE, cuenta as any)).toBe('la cuenta 12 de Cliente')
    expect(laCuenta(createGuard(scope), VE, cuenta as any)).toBe(`la cuenta 12 de ${TEL}`)
  })
})

describe('la búsqueda', () => {
  it('sin el permiso no busca por pedazos de teléfono o correo', async () => {
    prismaMock.customer.findMany.mockResolvedValue([] as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'c1' }] as any)
    await conHerramientas(c => c.call('find_customer', { venueId: NO_VE, search: '5512' }))
    expect(JSON.stringify(prismaMock.customer.findMany.mock.calls[0][0]!.where)).not.toMatch(/phone|email/)
  })

  it('ninguna herramienta busca clientes por contacto sin preguntar por el permiso', () => {
    const dir = path.join(process.cwd(), 'src/mcp/tools')
    const directas = fs
      .readdirSync(dir)
      .filter(f => /personSearchWhere\([^)]*contact: true/.test(fs.readFileSync(path.join(dir, f), 'utf8')))
    expect(directas).toEqual([])
  })

  it('con el permiso busca como siempre', async () => {
    prismaMock.customer.findMany.mockResolvedValue([] as any)
    await conHerramientas(c => c.call('find_customer', { venueId: VE, search: '5512' }))
    expect(JSON.stringify(prismaMock.customer.findMany.mock.calls[0][0]!.where)).toContain('"phone":{"contains":"5512"}')
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('la edición', () => {
  const ana = { id: 'c1', firstName: 'Ana', lastName: null, phone: TEL, email: null }
  beforeEach(() => {
    prismaMock.customer.findMany.mockResolvedValue([ana] as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'c1' }] as any)
  })

  it('reemplazar el teléfono que no ve se niega en la vista previa, sin enseñarlo', async () => {
    const r = await conHerramientas(c => c.call('update_customer_contact', { venueId: NO_VE, search: 'Ana', phone: '5511112222' }))
    expect(r).toMatchObject({ ok: false, code: 'CONTACTO_OCULTO' })
    expect(JSON.stringify(r)).not.toContain('5512345678')
  })

  it('llenar el que falta sí, y el servicio sabe que no ve el contacto', async () => {
    mockUpdate.mockResolvedValue({ ...ana, email: 'nuevo@ejemplo.mx' })
    await conHerramientas(async c => {
      const vista = await c.call('update_customer_contact', { venueId: NO_VE, search: 'Ana', email: 'nuevo@ejemplo.mx' })
      expect(vista.preview).toEqual(['Correo: (vacío) → nuevo@ejemplo.mx'])
      // Lo que la persona mandó regresa igual en la confirmación.
      expect(vista.confirmationArguments).toMatchObject({ email: 'nuevo@ejemplo.mx', expectedCustomerId: 'c1' })
      await c.call('update_customer_contact', {
        ...vista.confirmationArguments,
        confirm: true,
        confirmationToken: vista.confirmationToken,
      })
    })
    expect(mockUpdate).toHaveBeenCalledWith(NO_VE, 'c1', { email: 'nuevo@ejemplo.mx' }, 'staff-1', { sinContacto: true })
  })

  it('con el permiso, la misma edición de siempre', async () => {
    await conHerramientas(async c => {
      const vista = await c.call('update_customer_contact', { venueId: VE, search: 'Ana', phone: '5511112222' })
      expect(vista.preview).toEqual([`Teléfono: ${TEL} → 5511112222`])
    })
  })
})

it.each([
  ['5512345678', 'Esto AGREGARÁ 30 puntos a 5512345678 (120 → 150). Vuelve a llamar.'],
  ['+52 55 1234 5678', 'Faltan 20 +52 55 1234 5678 - 3 usos'],
  ['ana@ejemplo.mx', 'Se registra 1 uso de «Yoga» del paquete de ana@ejemplo.mx. Se anota hoy.'],
])(
  '🔴 el nombre que ES un contacto (%s) tampoco sale pegado a lo que lo rodea en la frase (Codex código r2 #2)',
  async (nombre, message) => {
    const r = await contesta('adjust_loyalty_points', { preview: { customer: nombre }, message }, { venueId: NO_VE })
    expect(JSON.stringify(r)).not.toContain(nombre)
    expect(JSON.stringify(r)).toContain('Cliente')
  },
)
