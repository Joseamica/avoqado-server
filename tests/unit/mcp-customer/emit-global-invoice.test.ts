/**
 * C1 · Tarea 11: la factura global se emite a mano también por el MCP (`emit_global_invoice`), en dos pasos y con el mismo permiso que el
 * botón del panel (`cfdi:configure`): la PRINCIPAL de un periodo cerrado reciente (por `desde`) o la COMPLEMENTARIA de una principal (por su id).
 * Online a propósito: es un timbrado ante el SAT.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerCfdiTools } from '../../../src/mcp/tools/cfdi'
import { configureToolCatalog } from '../../../src/mcp/catalog'
import type { McpScope } from '../../../src/mcp/scope'
import { conectarPorElCatalogo, pasoUnoYDos } from '../../__helpers__/mcp-por-el-catalogo'

const mockAudit = jest.fn()
const mockVenueFilter = jest.fn((v?: string) => ({ venueId: { in: [v ?? 'v1'] } }))
const mockRequirePermission = jest.fn()
const mockVenuesWithFeatureAccess = jest.fn()
const mockEmisorFindMany = jest.fn()
const mockVistaPreviaComplementaria = jest.fn()
const mockVistaPreviaPrincipal = jest.fn()
const mockIssueGlobalForEmisor = jest.fn()
const mockEmitirComplementaria = jest.fn()

jest.mock('@/services/fiscal/cfdiGlobal.service', () => ({
  vistaPreviaComplementaria: (...a: unknown[]) => mockVistaPreviaComplementaria(...a),
  vistaPreviaPrincipal: (...a: unknown[]) => mockVistaPreviaPrincipal(...a),
  issueGlobalForEmisor: (...a: unknown[]) => mockIssueGlobalForEmisor(...a),
  emitirGlobalComplementaria: (...a: unknown[]) => mockEmitirComplementaria(...a),
}))
// Viven en el mismo archivo: se mockean para que registrar las tools no cargue su cadena real (Storage, PAC…).
jest.mock('@/services/fiscal/cfdiEmail.service', () => ({ sendCfdiByEmail: jest.fn() }))
jest.mock('@/services/fiscal/cfdiCreditNote.service', () => ({ emitRefundCreditNote: jest.fn(), getRefundCreditNoteStatus: jest.fn() }))
jest.mock('@/services/fiscal/confirmarContratoDePrecio.service', () => ({
  vistaPreviaContrato: jest.fn(),
  confirmarContratoIvaIncluido: jest.fn(),
}))
jest.mock('@/services/access/access.service', () => ({ hasPermission: jest.fn(() => true) }))
jest.mock('@/services/access/basePlan.service', () => ({
  venuesWithFeatureAccess: (...a: unknown[]) => mockVenuesWithFeatureAccess(...(a as [])),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (...a: unknown[]) => mockVenueFilter(...(a as [string | undefined])),
    requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    cfdi: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalCents: 0 }, _count: { _all: 0 } }),
    },
    fiscalEmisor: { findMany: (...a: unknown[]) => mockEmisorFindMany(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('emit_global_invoice')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  const reg = {
    tool: (...a: unknown[]) => {
      handlers.set(a[0] as string, a[a.length - 1] as never)
    },
  } as never
  registerCfdiTools(reg, scope)
})

const PERIODO = { desde: '2026-05-01T06:00:00.000Z', hasta: '2026-06-01T06:00:00.000Z', meses: '05', anio: 2026 }
/** Lo que haría el «sí» (`loQueSeTimbraria`): el cálculo real se prueba contra la base en `integration/mcp/ensena/facturaGlobal`. */
const HOY = { intento: null, ventas: 3, completo: true, totalCents: 34800, taxCents: 4800, motivo: null, zona: 'America/Mexico_City' }
const VISTA_COMPLEMENTARIA = {
  hoy: HOY,
  folioPrincipal: 'G5',
  periodo: PERIODO,
  estadoPrincipal: 'TIMBRADA',
  corregidasPendientes: { n: 3, completo: true },
  siguienteLlave: 'k-c2',
  motivo: null,
}
const VISTA_PRINCIPAL = {
  hoy: { ...HOY, ventas: 7, completo: false },
  periodo: PERIODO,
  estado: 'SIN_GLOBAL',
  cfdiId: null,
  ventas: { n: 7, completo: false },
  motivo: null,
}
const TIMBRADA = {
  status: 'STAMPED',
  cfdi: { id: 'g-c2', uuid: 'U2', serie: 'G', folio: '7', entrada: { ajustes: [], complementariaDe: 'g1' } },
  period: { meses: '05', anio: 2026 },
  candidateCount: 3,
  excluidas: { PRODUCTO_POR_REVISAR: 1 },
  excluidasPorIvaMixto: 0,
  complementariaDe: 'g1',
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVenuesWithFeatureAccess.mockResolvedValue(new Set(['v1']))
  mockEmisorFindMany.mockResolvedValue([{ id: 'e1', rfc: 'AAA010101AAA', legalName: 'Café', csdStatus: 'ACTIVE' }])
  mockVistaPreviaComplementaria.mockResolvedValue(VISTA_COMPLEMENTARIA)
  mockVistaPreviaPrincipal.mockResolvedValue(VISTA_PRINCIPAL)
  mockEmitirComplementaria.mockResolvedValue(TIMBRADA)
  mockIssueGlobalForEmisor.mockResolvedValue({ ...TIMBRADA, complementariaDe: undefined })
})

describe('emit_global_invoice — dos pasos, `cfdi:configure`, feature CFDI', () => {
  it('🔴 sin confirm: vista previa de la COMPLEMENTARIA (periodo, estado, cuántas ventas) y NADA se emite', async () => {
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1' }))
    expect(r).toMatchObject({
      ok: true,
      requiresConfirmation: true,
      periodo: PERIODO,
      estado: 'TIMBRADA',
      ventas: { n: 3, completo: true },
      confirmationArgs: { venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true },
    })
    expect(r).not.toHaveProperty('needsConfirmation')
    // El texto es para la persona (hz:39ee10e9:D9): de quién, qué días, cuánto y que no se deshace; nada de argumentos ni de token.
    expect(r.message).toBe(
      'Se timbra ante el SAT la factura global complementaria de la G5 (ventas del 1 de mayo de 2026 al 31 de mayo de 2026) de tu RFC AAA010101AAA (Café). Hoy son 3 ventas por $348.00, con $48.00 de IVA. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura. Ya timbrada no se puede deshacer: sólo se cancela ante el SAT.',
    )
    expect(r).toMatchObject({ totalMxn: 348, ivaMxn: 48 })
    expect(mockVistaPreviaComplementaria).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'v1', emisorId: 'e1', principalId: 'g1' }),
    )
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
  })
  it('🔴 sin confirm: la PRINCIPAL de un periodo reciente dice «al menos N» cuando la revisión no fue completa', async () => {
    const r = parse(await call({ venueId: 'v1', tipo: 'PRINCIPAL', desde: PERIODO.desde }))
    expect(r).toMatchObject({
      ok: true,
      requiresConfirmation: true,
      periodo: PERIODO,
      estado: 'SIN_GLOBAL',
      ventas: { n: 7, completo: false },
    })
    expect(r.message).toContain('Hoy son al menos 7 ventas por al menos $348.00, con al menos $48.00 de IVA.')
    expect(r.importesParciales).toBe(true)
    expect(mockVistaPreviaPrincipal).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v1', emisorId: 'e1', desde: PERIODO.desde }))
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
  })
  it.each([
    ['🔴 cerró antes de prender la global o de agregarle ventas ⇒ avisa del contador', '2026-06-01T06:00:00Z', true],
    ['control — cerró ya prendida', '2026-05-31T06:00:00Z', false],
    ['control — prendida desde antes de guardar la fecha', null, false],
  ])('hz:9d7aece9:D3 · %s (principal y complementaria)', async (_caso, globalDesde, avisa) => {
    mockEmisorFindMany.mockResolvedValue([
      { id: 'e1', rfc: 'AAA010101AAA', legalName: 'Café', csdStatus: 'ACTIVE', globalDesde: globalDesde && new Date(globalDesde) },
    ])
    for (const args of [
      { tipo: 'PRINCIPAL', desde: PERIODO.desde },
      { tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1' },
    ]) {
      const r = parse(await call({ venueId: 'v1', ...args }))
      expect(r.requiresConfirmation).toBe(true)
      expect(/Si tu contador ya facturó esas ventas, no la timbres/.test(r.message)).toBe(avisa)
    }
  })
  it('lo que el motor va a detener se dice en la vista previa: sin ventas, montos que no cuadran o el certificado inactivo', async () => {
    const args = { venueId: 'v1', tipo: 'PRINCIPAL', desde: PERIODO.desde }
    mockVistaPreviaPrincipal.mockResolvedValue({
      ...VISTA_PRINCIPAL,
      ventas: { n: 0, completo: true },
      hoy: { ...HOY, ventas: 0, totalCents: 0, taxCents: 0 },
    })
    expect(parse(await call(args))).toEqual({ ok: false, error: 'No hay ventas por facturar en este periodo.' })
    mockVistaPreviaPrincipal.mockResolvedValue({ ...VISTA_PRINCIPAL, hoy: { ...HOY, motivo: 'no cuadra' } })
    expect(parse(await call(args))).toEqual({ ok: false, error: 'no cuadra' })
    mockVistaPreviaPrincipal.mockResolvedValue(VISTA_PRINCIPAL)
    mockEmisorFindMany.mockResolvedValue([{ id: 'e1', rfc: 'AAA010101AAA', legalName: 'Café', csdStatus: 'EXPIRED' }])
    expect(parse(await call(args))).toMatchObject({ ok: false, error: expect.stringContaining('certificado de sello digital') })
    expect(parse(await call({ ...args, confirm: true }))).toMatchObject({ ok: false })
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
  })
  it('🔴 con confirm y COMPLEMENTARIA ⇒ `emitirGlobalComplementaria` con `principalId`; se audita CFDI_GLOBAL_ISSUED con su principal', async () => {
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))
    expect(mockEmitirComplementaria).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'v1', emisorId: 'e1', principalId: 'g1', now: expect.any(Date), sandbox: true }),
    )
    expect(r).toMatchObject({ ok: true, status: 'STAMPED', folio: 'G7', excluidas: { PRODUCTO_POR_REVISAR: 1 } })
    expect(mockAudit).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        action: 'CFDI_GLOBAL_ISSUED',
        entityId: 'g-c2',
        venueId: 'v1',
        data: expect.objectContaining({ complementariaDe: 'g1' }),
      }),
    )
  })
  it('🔴 con confirm y PRINCIPAL ⇒ `issueGlobalForEmisor({ …, desde })`', async () => {
    await call({ venueId: 'v1', tipo: 'PRINCIPAL', desde: PERIODO.desde, confirm: true })
    expect(mockIssueGlobalForEmisor).toHaveBeenCalledWith(
      expect.objectContaining({ emisorId: 'e1', now: expect.any(Date), sandbox: true, desde: PERIODO.desde }),
    )
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
  })
  it('🔴 un periodo que no es reciente o un año fuera: el motivo, sin emitir', async () => {
    mockVistaPreviaPrincipal.mockResolvedValue({ ...VISTA_PRINCIPAL, motivo: 'Ese periodo ya no se emite desde aquí; pídelo a soporte.' })
    const r = parse(await call({ venueId: 'v1', tipo: 'PRINCIPAL', desde: '2026-01-01T06:00:00.000Z', confirm: true }))
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/soporte/) })
    mockVistaPreviaComplementaria.mockResolvedValue({ ...VISTA_COMPLEMENTARIA, motivo: 'año fuera; pídela a soporte.' })
    expect(parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))).toMatchObject({ ok: false })
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
  })
  it('🔴 un resultado que no se timbró sale con su estado y su motivo (ok: false)', async () => {
    mockEmitirComplementaria.mockResolvedValue({ status: 'VALIDATION_FAILED', reasons: ['no cuadra'], excluidas: {} })
    expect(parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))).toMatchObject({
      ok: false,
      status: 'VALIDATION_FAILED',
      motivo: 'no cuadra',
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })
  it('si al confirmar ya no quedaban ventas, no dice que se emitió (hz:39ee10e9:D4, Codex r4 #9)', async () => {
    mockEmitirComplementaria.mockResolvedValue({ status: 'NOTHING_TO_INVOICE', excluidas: {} })
    expect(parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))).toMatchObject({
      ok: false,
      status: 'NOTHING_TO_INVOICE',
      motivo: 'No hay ventas por facturar en este periodo.',
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })
  it('🔴 COMPLEMENTARIA sin `principalCfdiId` o PRINCIPAL sin `desde` ⇒ error claro, sin consultar', async () => {
    expect(parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA' }))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/principalCfdiId/),
    })
    expect(parse(await call({ venueId: 'v1', tipo: 'PRINCIPAL' }))).toMatchObject({ ok: false, error: expect.stringMatching(/desde/) })
    expect(mockVistaPreviaComplementaria).not.toHaveBeenCalled()
    expect(mockVistaPreviaPrincipal).not.toHaveBeenCalled()
  })
  it('🔴 sin `cfdi:configure` ⇒ forbidden (el error del guard), sin emitir', async () => {
    mockRequirePermission.mockImplementationOnce(() => {
      throw new Error('forbidden: cfdi:configure')
    })
    await expect(call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true })).rejects.toThrow(/forbidden/)
    expect(mockRequirePermission).toHaveBeenCalledWith('cfdi:configure', 'v1')
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
  })
  it('🔴 sin la facturación (feature CFDI) ⇒ planRequired', async () => {
    mockVenuesWithFeatureAccess.mockResolvedValue(new Set())
    expect(parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1' }))).toMatchObject({
      ok: false,
      planRequired: true,
      feature: 'CFDI',
    })
  })
  it('🔴 varios RFC y sin `emisorId` ⇒ pregunta cuál (sin emitir)', async () => {
    mockEmisorFindMany.mockResolvedValue([
      { id: 'e1', rfc: 'AAA010101AAA', legalName: 'Café' },
      { id: 'e2', rfc: 'BBB010101BBB', legalName: 'Panadería' },
    ])
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))
    expect(r).toMatchObject({ needsInput: true, field: 'emisorId' })
    expect(r.opciones.map((o: any) => o.emisorId)).toEqual(['e1', 'e2'])
    expect(mockEmitirComplementaria).not.toHaveBeenCalled()
  })
})

describe('emit_global_invoice — ronda 1 (I3, m4 de la revisión de la T11)', () => {
  it.each(['TIMBRADA', 'CANCELADA'])(
    '🔴 I3: PRINCIPAL de un periodo %s ⇒ error con su `principalCfdiId` (usa COMPLEMENTARIA), sin vista previa ni emisión, también con confirm',
    async estado => {
      mockVistaPreviaPrincipal.mockResolvedValue({ ...VISTA_PRINCIPAL, estado, cfdiId: 'g-mayo', ventas: { n: 3, completo: true } })
      for (const confirm of [undefined, true]) {
        const r = parse(await call({ venueId: 'v1', tipo: 'PRINCIPAL', desde: PERIODO.desde, ...(confirm ? { confirm } : {}) }))
        expect(r).toEqual({
          ok: false,
          error:
            'Ese periodo ya tiene su factura global principal; para las ventas que no entraron usa tipo COMPLEMENTARIA con principalCfdiId.',
          principalCfdiId: 'g-mayo',
        })
      }
      expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    },
  )
  it('🔴 m4: una complementaria que YA estaba timbrada no se audita ni se reporta como emisión nueva', async () => {
    mockEmitirComplementaria.mockResolvedValue({ ...TIMBRADA, yaTimbrada: true })
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))
    expect(r).toMatchObject({
      ok: true,
      status: 'STAMPED',
      yaTimbrada: true,
      folio: 'G7',
      message: expect.stringMatching(/^Esta factura global ya estaba timbrada por \$[\d,.]+, con \$[\d,.]+ de IVA; no se emitió otra\.$/),
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

describe('emit_global_invoice — el paso 2 a través del catálogo (token de confirmación)', () => {
  async function conectado() {
    const server = new McpServer({ name: 'emit-global-test', version: '1' })
    configureToolCatalog(server, { ...scope, scopes: ['mcp:read', 'mcp:write'] } as McpScope)
    registerCfdiTools(server, scope)
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return {
      call: async (args: Record<string, unknown>) =>
        JSON.parse(((await client.callTool({ name: 'emit_global_invoice', arguments: args })).content as Array<{ text: string }>)[0].text),
      close: async () => {
        await client.close()
        await server.close()
      },
    }
  }
  it('🔴 la vista previa emite un token; con él, `confirm: true` emite UNA vez; sin él, nada', async () => {
    const c = await conectado()
    try {
      const args = { venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1' }
      expect(await c.call({ ...args, confirm: true })).toMatchObject({ needsInput: true, field: 'confirmationToken' })
      expect(mockEmitirComplementaria).not.toHaveBeenCalled()
      const vista = await c.call(args)
      expect(vista.confirmationToken).toEqual(expect.any(String))
      expect(await c.call({ ...args, confirm: true, confirmationToken: vista.confirmationToken })).toMatchObject({
        ok: true,
        status: 'STAMPED',
      })
      expect(mockEmitirComplementaria).toHaveBeenCalledTimes(1)
      // El token no autoriza OTRA principal.
      expect(await c.call({ ...args, principalCfdiId: 'otra', confirm: true, confirmationToken: vista.confirmationToken })).toMatchObject({
        needsInput: true,
      })
      expect(mockEmitirComplementaria).toHaveBeenCalledTimes(1)
    } finally {
      await c.close()
    }
  })
})

// ─── C2 · T9 ronda 1 (los hermanos de I-2): con los confirmationArgs DE LA HERRAMIENTA tal cual (no los del catálogo) ───
describe('emit_global_invoice — T9 ronda 1 · por el catálogo, con los confirmationArgs de la herramienta', () => {
  it.each([
    ['COMPLEMENTARIA', { tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1' }],
    ['PRINCIPAL', { tipo: 'PRINCIPAL', desde: PERIODO.desde }],
  ])(
    'control — %s: paso 1 y paso 2 con los confirmationArgs de la herramienta y el token ⇒ emite UNA vez; alterados ⇒ no',
    async (tipo, extra) => {
      const c = await conectarPorElCatalogo(server => registerCfdiTools(server as never, scope), scope)
      try {
        const emitir = tipo === 'COMPLEMENTARIA' ? mockEmitirComplementaria : mockIssueGlobalForEmisor
        const { vista, resultado } = await pasoUnoYDos(c, 'emit_global_invoice', { venueId: 'v1', ...extra })
        expect(vista.requiresConfirmation).toBe(true)
        expect(vista.confirmationArgs).toEqual({ ...vista.confirmationArguments, confirm: true })
        expect(resultado).toMatchObject({ ok: true, status: 'STAMPED' })
        expect(emitir).toHaveBeenCalledTimes(1)
        const otro = tipo === 'COMPLEMENTARIA' ? { principalCfdiId: 'otra' } : { desde: '2026-04-01T06:00:00.000Z' }
        expect(
          await c.call('emit_global_invoice', { ...vista.confirmationArgs, ...otro, confirmationToken: vista.confirmationToken }),
        ).toMatchObject({ needsInput: true })
        expect(emitir).toHaveBeenCalledTimes(1)
      } finally {
        await c.close()
      }
    },
  )
})

// Ronda QA (hermanos): la global que quedó EN DUDA no se reporta como «El PAC rechazó el timbrado» ni con el error crudo.
describe('emit_global_invoice — ronda QA (hermanos): timbre en duda', () => {
  it('🔴 complementaria en duda ⇒ `enDuda: true` y el motivo «sin respuesta clara… no la vuelvas a emitir»', async () => {
    mockEmitirComplementaria.mockResolvedValue({
      status: 'STAMP_FAILED',
      cfdi: {
        status: 'STAMP_FAILED',
        protocoloIva: 1,
        enviadoAt: new Date('2026-10-05T18:00:00Z'),
        falloDefinitivo: false,
        lastError: 'fetch failed',
      },
      excluidas: {},
    })
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))
    expect(r).toMatchObject({ ok: false, status: 'STAMP_FAILED', enDuda: true })
    expect(r.motivo).toMatch(/^No hubo respuesta clara del PAC: la factura global/)
    expect(r.motivo).not.toMatch(/fetch failed|rechaz/i)
  })
  it('control — un rechazo definitivo de la global sigue con el porqué del PAC', async () => {
    mockEmitirComplementaria.mockResolvedValue({
      status: 'STAMP_FAILED',
      cfdi: {
        ...{
          status: 'STAMP_FAILED',
          protocoloIva: 1,
          enviadoAt: new Date('2026-10-05T18:00:00Z'),
          falloDefinitivo: false,
          lastError: 'fetch failed',
        },
        falloDefinitivo: true,
        lastError: 'CFDI40999 rechazo',
      },
      excluidas: {},
    })
    const r = parse(await call({ venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g1', confirm: true }))
    expect(r).toMatchObject({ ok: false, motivo: 'CFDI40999 rechazo' })
    expect(r).not.toHaveProperty('enDuda')
  })
})

// ─── hz:eebc2dd4:D2 · una factura global por forma de pago ───
describe('emit_global_invoice — una por forma de pago', () => {
  const PROCESANDO = 'La factura de esta venta se está procesando; intenta de nuevo en unos minutos.'
  const porTimbrar = (forma: string, extra: Record<string, unknown> = {}) => ({
    forma,
    estado: 'SIN_GLOBAL',
    cfdiId: null,
    intento: null,
    ventas: 1,
    totalCents: 11600,
    taxCents: 1600,
    motivo: null,
    ...extra,
  })
  const yaEsta = (forma: string, estado = 'TIMBRADA') =>
    porTimbrar(forma, { estado, cfdiId: `g-${forma}`, ventas: 0, totalCents: 0, taxCents: 0 })
  const principal = (porForma: unknown[], extra: Record<string, unknown> = {}) =>
    mockVistaPreviaPrincipal.mockResolvedValue({
      periodo: PERIODO,
      estado: 'SIN_GLOBAL',
      cfdiId: null,
      ventas: { n: porForma.length, completo: true },
      motivo: null,
      porForma,
      ...extra,
    })
  const complementaria = (extra: Record<string, unknown>) =>
    mockVistaPreviaComplementaria.mockResolvedValue({ ...VISTA_COMPLEMENTARIA, forma: '04', formasSinFactura: [], ...extra })
  const pedir = { venueId: 'v1', tipo: 'PRINCIPAL', desde: PERIODO.desde }
  const pedirComp = { venueId: 'v1', tipo: 'COMPLEMENTARIA', principalCfdiId: 'g-04' }
  const salio = (forma: string, extra: Record<string, unknown> = {}) => ({
    forma,
    status: 'STAMPED',
    candidateCount: 1,
    cfdi: { id: `g-${forma}`, uuid: `U-${forma}`, serie: 'G', folio: forma, totalCents: 11600, taxCents: 1600, entrada: {} },
    ...extra,
  })
  const resultado = (status: string, porForma: unknown[]) => ({ status, porForma, period: { meses: '05', anio: 2026 }, excluidas: {} })

  it('🔴 la vista previa dice CADA factura que saldría, con su importe, y el total', async () => {
    principal([porTimbrar('01'), porTimbrar('04', { ventas: 2, totalCents: 23200, taxCents: 3200 }), yaEsta('28')])
    const r = parse(await call(pedir))
    expect(r.message).toBe(
      'Se timbran ante el SAT 2 facturas globales, una por forma de pago (ventas del 1 de mayo de 2026 al 31 de mayo de 2026), de tu RFC AAA010101AAA (Café): Efectivo, 1 venta por $116.00, con $16.00 de IVA; Tarjeta de crédito, 2 ventas por $232.00, con $32.00 de IVA. En total, 3 ventas por $348.00, con $48.00 de IVA. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura. Ya timbrada no se puede deshacer: sólo se cancela ante el SAT.',
    )
    expect(r).toMatchObject({ requiresConfirmation: true, ventas: { n: 3, completo: true }, totalMxn: 348, ivaMxn: 48 })
    expect(r.porForma).toEqual([
      { formaDePago: 'Efectivo', ventas: 1, totalMxn: 116, ivaMxn: 16 },
      { formaDePago: 'Tarjeta de crédito', ventas: 2, totalMxn: 232, ivaMxn: 32 },
    ])
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
  })
  it('🔴 un intento anterior se dice en SU forma', async () => {
    principal([
      porTimbrar('04', { estado: 'SIN_TIMBRAR', intento: 'ENVIADA' }),
      porTimbrar('28', { estado: 'SIN_TIMBRAR', intento: 'POR_PREGUNTAR' }),
    ])
    const { message } = parse(await call(pedir))
    expect(message).toMatch(/Tarjeta de crédito, 1 venta por \$116\.00, con \$16\.00 de IVA \(ya se había mandado y no se supo/)
    expect(message).toMatch(/Tarjeta de débito, 1 venta por \$116\.00, con \$16\.00 de IVA \(es otro intento/)
  })
  it('una que no cuadra se dice y no detiene a las demás; si ninguna puede, no hay confirmación; sin ventas, tampoco', async () => {
    principal([porTimbrar('01'), porTimbrar('08', { motivo: 'no cuadra' })])
    const r = parse(await call(pedir))
    expect(r.message).toContain('Hoy no se podría timbrar Vales de despensa (papel): no cuadra')
    expect(r.totalMxn).toBe(116)
    principal([porTimbrar('08', { motivo: 'no cuadra' })])
    expect(parse(await call(pedir))).toEqual({ ok: false, error: 'Vales de despensa (papel): no cuadra' })
    principal([])
    expect(parse(await call(pedir))).toEqual({ ok: false, error: 'No hay ventas por facturar en este periodo.' })
  })
  it('🔴 todas ya timbradas ⇒ manda a la COMPLEMENTARIA con el id de CADA forma', async () => {
    principal([yaEsta('04'), yaEsta('28', 'CANCELADA')], { estado: 'TIMBRADA' })
    for (const confirm of [undefined, true]) {
      expect(parse(await call({ ...pedir, ...(confirm ? { confirm } : {}) }))).toMatchObject({
        ok: false,
        principales: [
          { formaDePago: 'Tarjeta de crédito', principalCfdiId: 'g-04' },
          { formaDePago: 'Tarjeta de débito', principalCfdiId: 'g-28' },
        ],
      })
    }
    expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
  })
  it('🔴 complementaria: dice la suya Y las formas que no tienen factura; sin las suyas y sin cupo, éstas salen igual', async () => {
    complementaria({ hoy: { ...HOY, ventas: 1, totalCents: 11600, taxCents: 1600 }, formasSinFactura: [porTimbrar('08')] })
    expect(parse(await call(pedirComp)).message).toContain(
      'Tarjeta de crédito (complementaria de la G5), 1 venta por $116.00, con $16.00 de IVA; Vales de despensa (papel), 1 venta',
    )
    complementaria({
      hoy: undefined,
      siguienteLlave: null,
      corregidasPendientes: { n: 0, completo: true },
      formasSinFactura: [porTimbrar('08')],
    })
    const r = parse(await call(pedirComp))
    expect(r.requiresConfirmation).toBe(true)
    expect(r.message).toContain('Se timbra ante el SAT 1 factura global de una forma de pago')
    complementaria({ hoy: { ...HOY, ventas: 0 }, corregidasPendientes: { n: 0, completo: true } })
    expect(parse(await call(pedirComp))).toEqual({ ok: false, error: 'No hay ventas por facturar en este periodo.' })
  })
  it('🔴 al confirmar: cuáles salieron y cuál no; una auditoría por cada una NUEVA', async () => {
    principal([porTimbrar('01'), porTimbrar('04'), porTimbrar('28')])
    mockIssueGlobalForEmisor.mockResolvedValue(
      resultado('STAMP_FAILED', [
        salio('01', { yaTimbrada: true }),
        salio('04'),
        {
          forma: '28',
          status: 'STAMP_FAILED',
          cfdi: { id: 'g-28', status: 'STAMP_FAILED', falloDefinitivo: true, lastError: 'Lo dijo el SAT' },
        },
      ]),
    )
    const r = parse(await call({ ...pedir, confirm: true }))
    expect(r).toMatchObject({ ok: true, status: 'STAMPED' })
    expect(r.message).toBe(
      'Se timbró 1 factura global: Tarjeta de crédito G04 con 1 venta por $116.00, con $16.00 de IVA. Faltó Tarjeta de débito: Lo dijo el SAT',
    )
    expect(r.porForma.map((f: any) => [f.formaDePago, f.timbrada, f.motivo ?? null])).toEqual([
      ['Efectivo', true, null],
      ['Tarjeta de crédito', true, null],
      ['Tarjeta de débito', false, 'Lo dijo el SAT'],
    ])
    expect(mockAudit.mock.calls.map(([, a]) => [a.action, a.entityId, a.venueId, a.data.formaPago])).toEqual([
      ['CFDI_GLOBAL_ISSUED', 'g-04', 'v1', '04'],
    ])
  })
  it('🔴 ninguna salió ⇒ ok: false con el motivo de cada una; ya estaban todas ⇒ no se reporta como nueva; nada se audita', async () => {
    principal([porTimbrar('04'), porTimbrar('28')])
    mockIssueGlobalForEmisor.mockResolvedValue(resultado('SKIPPED', [{ forma: '28', status: 'SKIPPED', reason: PROCESANDO }]))
    expect(parse(await call({ ...pedir, confirm: true }))).toMatchObject({
      ok: false,
      motivo: 'Tarjeta de débito: Se está emitiendo; intenta en un minuto',
    })
    mockIssueGlobalForEmisor.mockResolvedValue(resultado('STAMPED', [salio('04', { yaTimbrada: true })]))
    expect(parse(await call({ ...pedir, confirm: true }))).toMatchObject({ ok: true, yaTimbrada: true })
    expect(mockAudit).not.toHaveBeenCalled()
  })
  it('🔴 en duda: se marca y nunca sale el error crudo', async () => {
    principal([porTimbrar('28')])
    const cfdi = {
      id: 'g-28',
      status: 'STAMP_FAILED',
      protocoloIva: 1,
      enviadoAt: new Date(),
      falloDefinitivo: false,
      lastError: 'fetch failed',
    }
    mockIssueGlobalForEmisor.mockResolvedValue(resultado('STAMP_FAILED', [{ forma: '28', status: 'STAMP_FAILED', cfdi }]))
    const r = parse(await call({ ...pedir, confirm: true }))
    expect(r).toMatchObject({ ok: false, enDuda: true })
    expect(JSON.stringify(r)).not.toContain('fetch failed')
  })
  it('🔴 si entre los dos pasos apareció otra forma, no se timbra nada: pide otra vista previa', async () => {
    const c = await conectarPorElCatalogo(server => registerCfdiTools(server as never, scope), scope)
    try {
      principal([porTimbrar('04')])
      const vista = await c.call('emit_global_invoice', pedir)
      principal([porTimbrar('04'), porTimbrar('08')])
      expect(await c.call('emit_global_invoice', { ...vista.confirmationArgs, confirmationToken: vista.confirmationToken })).toMatchObject({
        ok: false,
        stale: true,
      })
      expect(mockIssueGlobalForEmisor).not.toHaveBeenCalled()
    } finally {
      await c.close()
    }
  })
})
