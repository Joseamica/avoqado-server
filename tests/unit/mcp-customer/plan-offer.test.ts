/**
 * Planes editables B1 (Task 10): las herramientas del MCP de la oferta de planes (`get_plan_offer`, `publish_plan_offer`,
 * `resolve_pending_plan_offer` y, desde B3, `plan_offer_versions` y `signups_left_unfinished`). Sólo SUPERADMIN, sólo en el modo libre. Dinero que se LEE en pesos; la `entrada` que se publica
 * es la del editor (centavos SIN IVA) y el token de confirmación la ata junto con `expectedRevision`.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog, TOOL_EFFECTS } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import { registerAllTools } from '@/mcp/server'
import { registerPlanOfferTools } from '@/mcp/tools/planOffer'
import type { McpScope } from '@/mcp/scope'
import { auditMcpWrite } from '@/mcp/audit'
import { text } from '@/mcp/respond'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { planOfferInput } from '@/services/billing/planOffer'
import { definicionV2DePrueba, entradaV2Valida } from '@tests/__helpers__/planOfferFixtures'
import {
  descartarPublicacion,
  estadoDeLaOferta,
  exigirPendiente,
  numeroSiEsLaVigente,
  publicarVersion,
  reintentarPublicacion,
  vistaPreviaDeLaOferta,
} from '@/services/billing/planOfferPublisher'
import { versionesConResultados } from '@/services/billing/planOfferVersionsReport'
import { altasAMediasDelDia } from '@/services/superadmin/altasAMedias.service'
import { pagadasAparteDeLaVersion, pagadasAparteTrasPublicar } from '@/services/billing/planOfferImpacto'

jest.mock('@/services/billing/planOfferPublisher', () => ({
  exigirPendiente: jest.fn(),
  numeroSiEsLaVigente: jest.fn(),
  estadoDeLaOferta: jest.fn(),
  vistaPreviaDeLaOferta: jest.fn(),
  publicarVersion: jest.fn(),
  reintentarPublicacion: jest.fn(),
  descartarPublicacion: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/services/billing/planOfferVersionsReport', () => ({ PAGE_SIZE: 10, versionesConResultados: jest.fn() }))
jest.mock('@/services/superadmin/altasAMedias.service', () => ({ altasAMediasDelDia: jest.fn() }))
jest.mock('@/services/billing/planOfferImpacto', () => ({ pagadasAparteDeLaVersion: jest.fn(), pagadasAparteTrasPublicar: jest.fn() }))

const TOOLS = [
  'get_plan_offer',
  'publish_plan_offer',
  'resolve_pending_plan_offer',
  'plan_offer_versions',
  'signups_left_unfinished',
  'plan_offer_paid_apart',
]
const superadmin = {
  staffId: 'staff-1',
  activeOrg: 'org-1',
  allowedVenueIds: [],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
  isSuperAdmin: true,
} as unknown as McpScope

const precio = (netCents: number) => ({ netCents, grossCents: Math.round((netCents * 116) / 100), stripePriceId: null })
const plan = (displayName: string, mensual: number, anual: number) => ({
  displayName,
  onSale: true,
  requiresCard: true,
  trialDays: 30,
  monthly: precio(mensual),
  annual: precio(anual),
  stripeProductName: null,
})
const definition = {
  schemaVersion: 1,
  FREE: { displayName: 'Gratis' },
  PRO: plan('Pro', 79900, 799000),
  PREMIUM: plan('Premium', 139900, 1399000),
}
const entradaVigente = {
  FREE: { displayName: 'Gratis' },
  PRO: { displayName: 'Pro', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 79900, annualNetCents: 799000 },
  PREMIUM: { displayName: 'Premium', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 139900, annualNetCents: 1399000 },
}
const entradaNueva = { ...entradaVigente, PRO: { ...entradaVigente.PRO, monthlyNetCents: 89900 } }
const estado = (extra: Record<string, unknown> = {}) => ({
  revision: 4,
  vigente: {
    number: 2,
    versionId: 'v2',
    definition,
    entrada: entradaVigente,
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    publishedById: 's',
  },
  pendiente: null,
  interruptor: { prendido: false, desde: null, actualizadoPor: null, faltan: ['SERVIDOR_LISTO'] },
  nombresEnStripe: null,
  destinatarios: ['alguien@example.com'],
  funcionesEditablesListas: false,
  funcionesEditables: [
    { code: 'PROMOTIONS', name: 'Promociones', category: 'sales', leCuestaAAvoqado: false, precioSuelto: true, dependeDe: [] },
  ],
  ...extra,
})
const vistaPrevia = {
  cambios: [{ plan: 'PRO', campo: 'monthlyNetCents', antes: 79900, despues: 89900 }],
  preciosNuevos: ['PRO:monthly'],
  bloqueos: { campanas: [], promociones: [] },
  conservanSuPrecio: { 'PRO:monthly': 3, 'PRO:annual': 0, 'PREMIUM:monthly': 0, 'PREMIUM:annual': 0 },
  problemas: [],
}

type Handler = (args: any) => Promise<any>
function toolsFor(overrides: Partial<McpScope> = {}) {
  const handlers = new Map<string, Handler>()
  const descriptions = new Map<string, string>()
  const shapes = new Map<string, z.ZodRawShape>()
  const server = {
    tool: (...args: any[]) => {
      handlers.set(args[0], args[args.length - 1])
      descriptions.set(args[0], args[1])
      if (args.length === 4) shapes.set(args[0], args[2])
    },
  } as any
  registerPlanOfferTools(server, { ...superadmin, ...overrides })
  return { handlers, descriptions, shapes }
}
const call = (name: string, args: object, overrides: Partial<McpScope> = {}) => toolsFor(overrides).handlers.get(name)!(args)
const read = (value: any) => JSON.parse(value.content[0].text)

beforeEach(() => {
  jest.clearAllMocks()
  ;(estadoDeLaOferta as jest.Mock).mockResolvedValue(estado())
  ;(vistaPreviaDeLaOferta as jest.Mock).mockResolvedValue(vistaPrevia)
  ;(publicarVersion as jest.Mock).mockResolvedValue({ number: 3, versionId: 'v3' })
  ;(reintentarPublicacion as jest.Mock).mockResolvedValue({ number: 3, versionId: 'v3' })
  ;(descartarPublicacion as jest.Mock).mockResolvedValue({ revision: 5, pendiente: null, parcial: true })
  ;(pagadasAparteTrasPublicar as jest.Mock).mockResolvedValue(undefined)
})

async function conectar(scope: McpScope, registrar: (server: McpServer) => void) {
  const server = new McpServer({ name: 'planes', version: '1' })
  configureToolCatalog(server, scope)
  registrar(server)
  const client = new Client({ name: 'prueba', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return { server, client }
}

describe('catálogo', () => {
  async function listar(scope: McpScope): Promise<string[]> {
    const { server, client } = await conectar(scope, s =>
      registerAllTools(s, scope, { serializedEnabled: true, whiteLabelEnabled: true, catalogEnabled: true }),
    )
    try {
      return (await client.listTools()).tools.map(t => t.name)
    } finally {
      await client.close()
      await server.close()
    }
  }

  it('tools/list de un SUPERADMIN incluye las seis; la de un OWNER con mcp:write no', async () => {
    const nombres = await listar(superadmin)
    for (const t of TOOLS) expect(nombres).toContain(t)
    const owner = {
      ...superadmin,
      isSuperAdmin: false,
      allowedVenueIds: ['v1'],
      perVenueAccess: new Map([['v1', { role: 'OWNER', corePermissions: ['*:*'], isSuperAdmin: false }]]),
    } as unknown as McpScope
    const delOwner = await listar(owner)
    expect(delOwner.length).toBeGreaterThan(100)
    for (const t of TOOLS) expect(delOwner).not.toContain(t)
  })

  it('declara sus efectos y ninguna aparece en el catálogo del directorio', () => {
    expect(TOOL_EFFECTS.get_plan_offer).toBe('read')
    expect(TOOL_EFFECTS.publish_plan_offer).toBe('write')
    expect(TOOL_EFFECTS.resolve_pending_plan_offer).toBe('write')
    expect(TOOL_EFFECTS.plan_offer_versions).toBe('read')
    expect(TOOL_EFFECTS.signups_left_unfinished).toBe('read')
    expect(TOOL_EFFECTS.plan_offer_paid_apart).toBe('read')
    for (const t of TOOLS) expect(DIRECTORY_TOOLS.has(t)).toBe(false)
  })

  it('el dinero de la entrada se describe en centavos SIN IVA', () => {
    const { descriptions } = toolsFor()
    expect(descriptions.get('publish_plan_offer')).toMatch(/centavos SIN IVA/)
  })
})

describe('get_plan_offer', () => {
  it('lee la oferta con los precios en pesos, sin y con IVA, y no suelta los correos', async () => {
    const r = read(await call('get_plan_offer', {}))
    expect(r.ok).toBe(true)
    expect(r.revision).toBe(4)
    expect(r.vigente.numero).toBe(2)
    expect(r.vigente.planes.PRO).toMatchObject({
      nombre: 'Pro',
      enVenta: true,
      pideTarjeta: true,
      diasDePrueba: 30,
      mensual: { sinIva: 799, conIva: 926.84 },
      anual: { sinIva: 7990, conIva: 9268.4 },
    })
    expect(r.entrada).toEqual(entradaVigente)
    expect(r.interruptor.faltan).toEqual(['SERVIDOR_LISTO'])
    expect(JSON.stringify(r)).not.toContain('example.com')
  })

  it('muestra la pendiente con su motivo', async () => {
    ;(estadoDeLaOferta as jest.Mock).mockResolvedValue(
      estado({
        pendiente: {
          versionId: 'v3',
          definition,
          creadaAt: new Date('2026-11-02T00:00:00Z'),
          preparacion: { ultimoError: { motivo: 'STRIPE' } },
        },
      }),
    )
    const r = read(await call('get_plan_offer', {}))
    expect(r.pendiente).toMatchObject({ versionId: 'v3', preparacion: { ultimoError: { motivo: 'STRIPE' } } })
  })

  it('un no SUPERADMIN recibe ok:false', async () => {
    const r = read(await call('get_plan_offer', {}, { isSuperAdmin: false }))
    expect(r.ok).toBe(false)
    expect(estadoDeLaOferta).not.toHaveBeenCalled()
  })
})

describe('publish_plan_offer', () => {
  it('sin confirm devuelve requiresConfirmation con antes → después en pesos y no escribe', async () => {
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }))
    expect(r.requiresConfirmation).toBe(true)
    expect(r.preview.precios).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          plan: 'PRO',
          periodo: 'mensual',
          actual: { sinIva: 799, conIva: 926.84 },
          nuevo: { sinIva: 899, conIva: 1042.84 },
        }),
      ]),
    )
    expect(r.mensaje).toMatch(/conserva el suyo/)
    expect(publicarVersion).not.toHaveBeenCalled()
    expect(auditMcpWrite).not.toHaveBeenCalled()
  })

  it('B4: dice cuántos negocios quedaron por confirmar en «conservan su precio», y sin ninguno no trae el campo', async () => {
    const preview = async () => read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 })).preview
    expect(await preview()).toMatchObject({ negociosQueConservanSuPrecio: vistaPrevia.conservanSuPrecio })
    expect(await preview()).not.toHaveProperty('negociosPorConfirmar')
    ;(vistaPreviaDeLaOferta as jest.Mock).mockResolvedValue({ ...vistaPrevia, negociosPorConfirmar: 2 })
    expect(await preview()).toMatchObject({ negociosPorConfirmar: 2 })
  })

  it('con confirm publica exactamente la entrada y la revisión, y audita', async () => {
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    expect(publicarVersion).toHaveBeenCalledWith(entradaNueva, 4, 'staff-1')
    expect(r).toMatchObject({ ok: true, publicada: { number: 3, versionId: 'v3' } })
    expect(auditMcpWrite).toHaveBeenCalledWith(superadmin, expect.objectContaining({ action: 'MCP_PLAN_OFFER_PUBLISHED', venueId: null }))
  })

  it('si otra publicación movió el puntero → { ok: false, codigo: PLAN_OFFER_STALE }', async () => {
    ;(publicarVersion as jest.Mock).mockRejectedValue(new ConflictError('La oferta cambió.', 'PLAN_OFFER_STALE', {}))
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    expect(r).toMatchObject({ ok: false, codigo: 'PLAN_OFFER_STALE' })
    expect(auditMcpWrite).not.toHaveBeenCalled()
  })

  it('un 409 PLAN_PRICE_BLOCKED_BY_CAMPAIGNS regresa las campañas como datos', async () => {
    const detalles = { motivo: 'PRECIO', campaigns: [{ code: 'C1' }] }
    ;(publicarVersion as jest.Mock).mockRejectedValue(new ConflictError('Hay campañas.', 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS', detalles))
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    expect(r).toMatchObject({ ok: false, codigo: 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS', detalles })
  })

  it('con el interruptor de planes libres apagado, una v2 con confirm regresa PLANES_LIBRES_APAGADO como dato, sin lanzar', async () => {
    ;(publicarVersion as jest.Mock).mockRejectedValue(
      new ConflictError('Los planes nuevos todavía no están listos para publicarse.', 'PLANES_LIBRES_APAGADO'),
    )
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    expect(r).toMatchObject({ ok: false, codigo: 'PLANES_LIBRES_APAGADO' })
    expect(auditMcpWrite).not.toHaveBeenCalled()
  })

  it('un error desconocido se lanza', async () => {
    ;(publicarVersion as jest.Mock).mockRejectedValue(new Error('boom'))
    await expect(call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true })).rejects.toThrow('boom')
  })

  it('sin mcp:write se niega', async () => {
    await expect(
      call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }, { scopes: ['mcp:read'] }),
    ).rejects.toThrow(/mcp:write/)
    expect(publicarVersion).not.toHaveBeenCalled()
  })

  it('un no SUPERADMIN recibe ok:false', async () => {
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }, { isSuperAdmin: false }))
    expect(r.ok).toBe(false)
    expect(vistaPreviaDeLaOferta).not.toHaveBeenCalled()
  })
})

describe('resolve_pending_plan_offer', () => {
  it('si otra petición la termina de publicar durante la vista previa, reintentar sigue pidiendo el «sí»', async () => {
    let publicada = false
    const alLeer = async <T>(respuesta: () => T): Promise<T> => {
      try {
        return respuesta()
      } finally {
        publicada = true // termina justo después de la primera lectura, sea cual sea
      }
    }
    jest.mocked(exigirPendiente).mockImplementationOnce(() =>
      alLeer(() => {
        if (publicada) throw new ConflictError('La oferta cambió', 'PLAN_OFFER_STALE')
      }),
    )
    jest.mocked(numeroSiEsLaVigente).mockImplementationOnce(() => alLeer(() => (publicada ? 7 : null)))
    expect(read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'reintentar' }))).toMatchObject({
      requiresConfirmation: true,
    })
  })
  it('descartar sin confirm pide confirmación y no escribe', async () => {
    const r = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar' }))
    expect(r.requiresConfirmation).toBe(true)
    expect(descartarPublicacion).not.toHaveBeenCalled()
  })

  it('descartar con confirm llama a descartarPublicacion, pasa el estado parcial tal cual y audita', async () => {
    const r = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar', confirm: true }))
    expect(descartarPublicacion).toHaveBeenCalledWith('v3', 'staff-1')
    expect(r).toMatchObject({ ok: true, estado: { revision: 5, pendiente: null, parcial: true } })
    expect(auditMcpWrite).toHaveBeenCalledWith(superadmin, expect.objectContaining({ action: 'MCP_PLAN_OFFER_DISCARDED', entityId: 'v3' }))
  })

  it('reintentar con confirm llama a reintentarPublicacion y audita', async () => {
    const r = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'reintentar', confirm: true }))
    expect(reintentarPublicacion).toHaveBeenCalledWith('v3', 'staff-1')
    expect(r).toMatchObject({ ok: true, publicada: { number: 3, versionId: 'v3' } })
    expect(auditMcpWrite).toHaveBeenCalledWith(superadmin, expect.objectContaining({ action: 'MCP_PLAN_OFFER_RETRIED' }))
  })

  it('PLAN_EDIT_DISABLED al reintentar regresa como dato', async () => {
    ;(reintentarPublicacion as jest.Mock).mockRejectedValue(new ConflictError('Apagado.', 'PLAN_EDIT_DISABLED', {}))
    const r = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'reintentar', confirm: true }))
    expect(r).toMatchObject({ ok: false, codigo: 'PLAN_EDIT_DISABLED' })
  })

  it('sin mcp:write se niega', async () => {
    await expect(
      call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar', confirm: true }, { scopes: ['mcp:read'] }),
    ).rejects.toThrow(/mcp:write/)
  })
})

/** Por `tools/call` real, con el token que firma el catálogo. */
describe('publish_plan_offer: el token de confirmación ata la entrada y la revisión', () => {
  let server: McpServer
  let client: Client
  beforeEach(async () => {
    ;({ server, client } = await conectar(superadmin, s => registerPlanOfferTools(s, superadmin)))
  })
  afterEach(async () => {
    await client.close()
    await server.close()
  })
  const llamar = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }

  it('🔴 confirmar con el token real publica la entrada y la revisión de la vista previa y audita', async () => {
    const vista = await llamar('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 })
    expect(vista.requiresConfirmation).toBe(true)
    expect(vista.confirmationToken).toEqual(expect.any(String))
    expect(vista.confirmationArguments).toMatchObject({ expectedRevision: 4 })
    const r = await llamar('publish_plan_offer', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: true, publicada: { versionId: 'v3' } })
    expect(publicarVersion).toHaveBeenCalledTimes(1)
    expect(publicarVersion).toHaveBeenCalledWith(entradaNueva, 4, 'staff-1')
    expect(auditMcpWrite).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'MCP_PLAN_OFFER_PUBLISHED' }))
  })

  it('🔴 confirmar con otra entrada o con otra revisión que la de la vista previa no publica', async () => {
    const vista = await llamar('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 })
    const otraEntrada = { ...entradaNueva, PREMIUM: { ...entradaNueva.PREMIUM, monthlyNetCents: 1 } }
    const a = await llamar('publish_plan_offer', {
      ...vista.confirmationArguments,
      entrada: otraEntrada,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(a).toMatchObject({ ok: false, needsInput: true, field: 'confirmationToken' })
    const b = await llamar('publish_plan_offer', {
      ...vista.confirmationArguments,
      expectedRevision: 5,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(b).toMatchObject({ ok: false, needsInput: true, field: 'confirmationToken' })
    expect(publicarVersion).not.toHaveBeenCalled()
  })

  it('resolve_pending_plan_offer: el token ata la versión y la acción', async () => {
    const vista = await llamar('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar' })
    const otra = await llamar('resolve_pending_plan_offer', {
      ...vista.confirmationArguments,
      accion: 'reintentar',
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(otra).toMatchObject({ needsInput: true })
    expect(reintentarPublicacion).not.toHaveBeenCalled()
    const bien = await llamar('resolve_pending_plan_offer', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(bien.ok).toBe(true)
    expect(descartarPublicacion).toHaveBeenCalledWith('v3', 'staff-1')
  })
})

/** Todas las llaves de un JSON, sin la `entrada` de get_plan_offer (la forma de ENTRADA de publish: centavos, por contrato). */
const llaves = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(llaves)
    : value && typeof value === 'object'
      ? Object.entries(value).flatMap(([k, v]) => [k, ...llaves(v)])
      : []
const sinCentavos = (value: unknown) => expect(llaves(value).filter((k: string) => /cents$/i.test(k))).toEqual([])

describe('ningún dato que sale del MCP lleva centavos', () => {
  it('get_plan_offer (salvo la `entrada` para publicar), la vista previa y un rechazo con detalles', async () => {
    const lectura = read(await call('get_plan_offer', {}))
    delete lectura.entrada
    sinCentavos(lectura)
    const vista = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }))
    sinCentavos(vista)
    expect(vista.preview.cambios[0]).toMatchObject({ plan: 'PRO', campo: 'Pro mensual sin IVA', antes: 799, despues: 899 })
    expect(vista.preview.cambios[0].resumen).toBe('Pro mensual: $799.00 → $899.00 sin IVA ($926.84 → $1,042.84 con IVA)')
    ;(publicarVersion as jest.Mock).mockRejectedValue(
      new ConflictError('Hay campañas.', 'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS', {
        motivo: 'PRECIO',
        campaigns: [{ code: 'C1', priceCents: 2200 }],
      }),
    )
    const rechazo = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    sinCentavos(rechazo)
    expect(rechazo.detalles.campaigns[0]).toEqual({ code: 'C1', pricePesos: 22 })
  })

  it('Codex B1 #5: descartar con el estado COMPLETO lo devuelve con el mismo formato en pesos que get_plan_offer; reintentar tampoco suelta centavos', async () => {
    const pendiente = {
      versionId: 'v3',
      definition,
      creadaAt: new Date('2026-11-02T00:00:00Z'),
      preparacion: { ultimoError: { motivo: 'STRIPE' }, montoCents: 115884 },
    }
    ;(descartarPublicacion as jest.Mock).mockResolvedValue(
      estado({ revision: 5, pendiente, nombresEnStripe: { PRO: { estado: 'FALLO' } } }),
    )
    ;(estadoDeLaOferta as jest.Mock).mockResolvedValue(estado({ revision: 5, pendiente, nombresEnStripe: { PRO: { estado: 'FALLO' } } }))

    const descarte = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar', confirm: true }))
    const lectura = read(await call('get_plan_offer', {}))
    expect(descarte.ok).toBe(true)
    expect(descarte.aviso).toBeUndefined()
    // El mismo formateador: lo que dice get_plan_offer (sin su `ok`) es exactamente el `estado` del descarte.
    expect(lectura.ok).toBe(true)
    delete lectura.ok
    expect(descarte.estado).toEqual(lectura)
    expect(descarte.estado.vigente.planes.PRO.mensual).toEqual({ sinIva: 799, conIva: 926.84 })
    expect(descarte.estado.pendiente.preparacion.montoPesos).toBe(1158.84)
    // Salvo la `entrada` para publicar (centavos sin IVA por contrato, como en get_plan_offer), ninguna llave en centavos.
    delete descarte.estado.entrada
    sinCentavos(descarte)

    // El parcial sigue igual, y reintentar responde sin centavos.
    ;(descartarPublicacion as jest.Mock).mockResolvedValue({ revision: 5, pendiente: null, parcial: true })
    const parcial = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar', confirm: true }))
    expect(parcial.estado).toEqual({ revision: 5, pendiente: null, parcial: true })
    const reintento = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'reintentar', confirm: true }))
    expect(reintento).toEqual({ ok: true, publicada: { number: 3, versionId: 'v3' } })
    sinCentavos(reintento)
  })

  it('M2: si la revisión ya no es la que se leyó, la vista previa avisa y dice la vigente', async () => {
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 3 }))
    expect(r.preview.aviso).toBe('La oferta cambió desde que la leíste; vuelve a leerla antes de confirmar.')
    expect(r.preview.revisionVigente).toBe(4)
    const ok = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }))
    expect(ok.preview.aviso).toBeUndefined()
  })
})

describe('la entrada local no se separa de planOfferInput', () => {
  const esquema = () => {
    const captured: { shape?: any } = {}
    const server = { tool: (...a: any[]) => a[0] === 'publish_plan_offer' && (captured.shape = a[2]) } as any
    registerPlanOfferTools(server, superadmin)
    return captured.shape.entrada as { safeParse: (v: unknown) => { success: boolean } }
  }
  const clon = () => JSON.parse(JSON.stringify(entradaNueva))
  const casos: Array<[string, unknown]> = [['válida', clon()]]
  const niveles: Array<[string, (o: any) => any]> = [
    ['raíz', (o: any) => o],
    ['FREE', (o: any) => o.FREE],
    ['PRO', (o: any) => o.PRO],
    ['PREMIUM', (o: any) => o.PREMIUM],
  ]
  for (const [nombre, nivel] of niveles) {
    const extra = clon()
    nivel(extra).desconocido = 1
    casos.push([`llave desconocida en ${nombre}`, extra])
    const falta = clon()
    delete nivel(falta)[Object.keys(nivel(falta))[0]]
    casos.push([`falta una llave en ${nombre}`, falta])
  }
  for (const campo of ['monthlyNetCents', 'annualNetCents']) {
    const texto = clon()
    texto.PRO[campo] = '79900'
    casos.push([`${campo} como texto`, texto])
  }
  it.each(casos)('coinciden en aceptar o rechazar: %s', (_nombre: string, valor: unknown) => {
    expect(esquema().safeParse(valor).success).toBe(planOfferInput.safeParse(valor).success)
  })
})

describe('resolve_pending_plan_offer: descarte parcial', () => {
  it('pasa { revision: -1, pendiente: null, parcial: true } tal cual y dice que el descarte SÍ se hizo', async () => {
    ;(descartarPublicacion as jest.Mock).mockResolvedValue({ revision: -1, pendiente: null, parcial: true })
    const r = read(await call('resolve_pending_plan_offer', { versionId: 'v3', accion: 'descartar', confirm: true }))
    expect(r.estado).toEqual({ revision: -1, pendiente: null, parcial: true })
    expect(r.aviso).toMatch(/SÍ se hizo/)
    expect(toolsFor().descriptions.get('resolve_pending_plan_offer')).toMatch(/descarte SÍ se hizo/)
  })
})

describe('los demás rechazos regresan como datos', () => {
  it.each(['PLAN_OFFER_PENDING', 'PLAN_OFFER_PREPARING', 'HYBRID_LIST_BREAKS_PROMOTIONS', 'PLAN_OFFER_INVALID', 'PLAN_OFFER_UNCHANGED'])(
    '%s',
    async (codigo: string) => {
      ;(publicarVersion as jest.Mock).mockRejectedValue(new ConflictError('Motivo.', codigo, { x: 1 }))
      const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
      expect(r).toEqual({ ok: false, codigo, error: 'Motivo.', detalles: { x: 1 } })
    },
  )
})

describe('plan_offer_versions (B3)', () => {
  const planVisto = (displayName: string, monthlyNetCents: number) => ({
    displayName,
    onSale: true,
    requiresCard: true,
    trialDays: 30,
    monthlyNetCents,
  })
  const pagina = {
    versiones: [
      {
        number: 2,
        vigente: true,
        desde: '2026-11-30T01:50:18.000Z',
        hasta: null,
        recortada: false,
        publicadaPor: 'Beto Editor',
        oferta: {
          FREE: { displayName: 'Gratis' },
          PRO: planVisto('Pro', 79900),
          PREMIUM: planVisto('Premium', 139900),
          planes: [
            {
              id: 'FREE',
              displayName: 'Gratis',
              rango: 0,
              estado: 'EN_VENTA',
              usuarios: 2,
              monthlyNetCents: null,
              requiresCard: null,
              trialDays: null,
            },
            {
              id: 'BASICO_2',
              displayName: 'Básico',
              rango: 1,
              estado: 'OCULTO',
              usuarios: 3,
              monthlyNetCents: 49900,
              requiresCard: false,
              trialDays: 30,
            },
          ],
        },
        registros: 10,
        enPrueba: 3,
        pagan: { total: 2, pro: 1, premium: 1, porPlan: { PRO: 1, PREMIUM: 1 } },
        enPausa: 1,
        cobroRechazado: 1,
        seQuedaronEnElAlta: 2,
        pagaDeCada100: 20,
      },
    ],
    total: 2,
    page: 1,
    pageSize: 10,
  }
  beforeEach(() => (versionesConResultados as jest.Mock).mockResolvedValue(pagina))

  it('un negocio recibe la respuesta de forbidden() y no se consulta nada', async () => {
    const r = read(await call('plan_offer_versions', {}, { isSuperAdmin: false }))
    expect(r).toEqual({ ok: false, error: 'Solo Avoqado puede ver o cambiar la oferta de los planes.' })
    expect(versionesConResultados).not.toHaveBeenCalled()
  })

  it('SUPERADMIN: la página pedida (1 por default), los conteos, cómo se cuenta y la oferta en pesos sin y con IVA', async () => {
    const r = read(await call('plan_offer_versions', {}))
    expect(versionesConResultados).toHaveBeenCalledWith({ page: 1 })
    expect(r).toMatchObject({ ok: true, total: 2, page: 1, pageSize: 10 })
    expect(r.comoSeCuenta).toMatch(/con las reglas del CRM/)
    expect(r.comoSeCuenta).toMatch(/cobro fallido que no se ha pagado van aparte/) // Codex código r5: no siempre lo rechazó el banco
    const v = r.versiones[0]
    expect(v).toMatchObject({
      number: 2,
      vigente: true,
      publicadaPor: 'Beto Editor',
      registros: 10,
      enPrueba: 3,
      pagan: { total: 2, pro: 1, premium: 1 },
      enPausa: 1,
      cobroRechazado: 1,
      seQuedaronEnElAlta: 2,
      pagaDeCada100: 20,
    })
    expect(v.oferta.FREE).toEqual({ nombre: 'Gratis' })
    expect(v.oferta.PRO).toEqual({
      nombre: 'Pro',
      enVenta: true,
      pideTarjeta: true,
      diasDePrueba: 30,
      mensual: { sinIva: 799, conIva: 926.84 },
    })
    expect(v.oferta.PREMIUM.mensual).toEqual({ sinIva: 1399, conIva: 1622.84 })
    // P4 (planes libres): todos los planes de la versión, en pesos; Gratis sin precio.
    expect(v.oferta.planes).toEqual([
      { id: 'FREE', nombre: 'Gratis', estado: 'EN_VENTA', usuarios: 2, pideTarjeta: null, diasDePrueba: null, mensual: null },
      {
        id: 'BASICO_2',
        nombre: 'Básico',
        estado: 'OCULTO',
        usuarios: 3,
        pideTarjeta: false,
        diasDePrueba: 30,
        mensual: { sinIva: 499, conIva: 578.84 },
      },
    ])
    expect(v.pagan.porPlan).toEqual({ PRO: 1, PREMIUM: 1 })
    sinCentavos(r)

    await call('plan_offer_versions', { page: 2 })
    expect(versionesConResultados).toHaveBeenLastCalledWith({ page: 2 })
  })

  it('una versión pasada que no se pudo leer sale con `oferta: null` y sus conteos', async () => {
    const vieja = { ...pagina.versiones[0], number: 1, vigente: false, oferta: null }
    ;(versionesConResultados as jest.Mock).mockResolvedValue({ ...pagina, versiones: [pagina.versiones[0], vieja] })
    const r = read(await call('plan_offer_versions', {}))
    expect(r.versiones[1]).toMatchObject({ number: 1, oferta: null, registros: 10 })
    expect(r.versiones[0].oferta.PRO.mensual).toEqual({ sinIva: 799, conIva: 926.84 })
  })

  it('la página tiene el mismo techo que la ruta HTTP (100,000)', () => {
    const forma = z.object(toolsFor().shapes.get('plan_offer_versions')!)
    expect(forma.safeParse({ page: 100_000 }).success).toBe(true)
    expect(forma.safeParse({ page: 100_001 }).success).toBe(false)
  })

  it('su descripción no habla de centavos y dice que sólo lee', () => {
    const d = toolsFor().descriptions.get('plan_offer_versions')!
    expect(d).toMatch(/Sólo lectura/)
    expect(d).not.toMatch(/centavos/)
  })

  it('B4 (Codex código r6 H8): su descripción dice «cobro fallido», no «rechazado»: no siempre lo rechazó el banco', () => {
    const d = toolsFor().descriptions.get('plan_offer_versions')!
    expect(d).toMatch(/con un cobro fallido/)
    expect(d).not.toMatch(/rechazad/)
  })
})

describe('signups_left_unfinished (B3)', () => {
  const lista = {
    altas: [
      {
        organizationId: 'corgaltasamedias000000001',
        registradoEn: '2026-11-29T18:30:00.000Z',
        nombre: 'Ana Prueba',
        negocio: 'Café Luna',
        giro: 'CAFE',
        telefono: '5512345678',
        whatsapp: 'https://wa.me/525512345678',
        correo: 'dueno@ejemplo.test',
        paso: 'Eligió el giro',
        version: 3,
        origen: 'landing_oferta',
        fichaCrm: null,
      },
    ],
    total: 1,
  }
  beforeEach(() => (altasAMediasDelDia as jest.Mock).mockResolvedValue(lista))
  afterEach(() => jest.useRealTimers())

  it('un negocio recibe la respuesta de forbidden() y no se consulta nada', async () => {
    const r = read(await call('signups_left_unfinished', {}, { isSuperAdmin: false }))
    expect(r).toEqual({ ok: false, error: 'Solo Avoqado puede ver o cambiar la oferta de los planes.' })
    expect(altasAMediasDelDia).not.toHaveBeenCalled()
  })

  it('SUPERADMIN: la lista de ayer (CDMX) por default, o la del día pedido', async () => {
    // 30-nov a las 00:30 de CDMX (06:30 UTC): «ayer» es el 29, no el 30 de UTC.
    jest.useFakeTimers({ now: new Date('2026-11-30T06:30:00Z'), doNotFake: ['setImmediate', 'nextTick'] })
    const r = read(await call('signups_left_unfinished', {}))
    expect(altasAMediasDelDia).toHaveBeenCalledWith('2026-11-29')
    expect(r).toEqual({ ok: true, dia: '2026-11-29', ...lista })

    await call('signups_left_unfinished', { day: '2026-11-02' })
    expect(altasAMediasDelDia).toHaveBeenLastCalledWith('2026-11-02')
  })

  it('un día que no existe se contesta como dato, sin consultar', async () => {
    const r = read(await call('signups_left_unfinished', { day: '2026-02-30' }))
    expect(r.ok).toBe(false)
    expect(altasAMediasDelDia).not.toHaveBeenCalled()
  })

  it('su descripción dice que sólo lee y es sólo para Avoqado', () => {
    const d = toolsFor().descriptions.get('signups_left_unfinished')!
    expect(d).toMatch(/Sólo lectura/)
    expect(d).toMatch(/Sólo para Avoqado/)
  })
})

describe('plan_offer_paid_apart (F2 Task 13)', () => {
  const resultado = {
    version: 3,
    porFuncion: [{ code: 'RESERVATIONS', plan: 'FREE', total: 1 }],
    total: 1,
    page: 1,
    pageSize: 50,
    negocios: [{ code: 'RESERVATIONS', plan: 'FREE', venueId: 'cvenue000000000000000001', nombre: 'Un negocio' }],
  }
  beforeEach(() => (pagadasAparteDeLaVersion as jest.Mock).mockResolvedValue(resultado))

  it('un negocio recibe la respuesta de forbidden() y no se consulta nada', async () => {
    const r = read(await call('plan_offer_paid_apart', {}, { isSuperAdmin: false }))
    expect(r).toEqual({ ok: false, error: 'Solo Avoqado puede ver o cambiar la oferta de los planes.' })
    expect(pagadasAparteDeLaVersion).not.toHaveBeenCalled()
  })

  it('SUPERADMIN: la página 1 de la vigente por default; con version y page, ésas; no pide permiso de escritura', async () => {
    const lectura = { ...superadmin, scopes: ['mcp:read'] } as unknown as McpScope
    const r = read(await call('plan_offer_paid_apart', {}, lectura))
    expect(r).toEqual({ ok: true, ...resultado })
    expect(pagadasAparteDeLaVersion).toHaveBeenCalledWith({ version: undefined, page: 1 })
    await call('plan_offer_paid_apart', { version: 3, page: 2 })
    expect(pagadasAparteDeLaVersion).toHaveBeenLastCalledWith({ version: 3, page: 2 })
    expect(auditMcpWrite).not.toHaveBeenCalled()
  })

  it('una versión que no existe regresa como dato; otro error se propaga', async () => {
    ;(pagadasAparteDeLaVersion as jest.Mock).mockRejectedValueOnce(
      new NotFoundError('No hay una versión publicada de la oferta con ese número.', 'PLAN_OFFER_VERSION_NOT_FOUND'),
    )
    expect(read(await call('plan_offer_paid_apart', { version: 99 }))).toEqual({
      ok: false,
      error: 'No hay una versión publicada de la oferta con ese número.',
      codigo: 'PLAN_OFFER_VERSION_NOT_FOUND',
    })
    ;(pagadasAparteDeLaVersion as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    await expect(call('plan_offer_paid_apart', {})).rejects.toThrow('base caída')
  })

  it('su descripción dice que sólo lee, que confirma en Stripe y que nada se cancela solo; version y page acotados', () => {
    const { descriptions, shapes } = toolsFor()
    const d = descriptions.get('plan_offer_paid_apart')!
    expect(d).toMatch(/Sólo lectura/)
    expect(d).toMatch(/Stripe/)
    expect(d).toMatch(/Nada se cancela/)
    const forma = z.object(shapes.get('plan_offer_paid_apart')!)
    expect(forma.safeParse({}).success).toBe(true)
    expect(forma.safeParse({ version: 0 }).success).toBe(false)
    expect(forma.safeParse({ page: 100_001 }).success).toBe(false)
  })
})

describe('las funciones de cada plan (F2 Task 14)', () => {
  const conFunciones = (pro: string[]) => ({ ...entradaNueva, PRO: { ...entradaNueva.PRO, features: pro } })
  const sinPromos = () => conFunciones(['ADVANCED_REPORTS'])

  it('get_plan_offer trae las funciones de cada plan con su nombre y las editables', async () => {
    const r = read(await call('get_plan_offer', {}))
    expect(r.vigente.planes.FREE.funciones).toEqual([])
    expect(r.vigente.planes.PRO.funciones).toEqual(expect.arrayContaining([{ code: 'PROMOTIONS', nombre: expect.any(String) }]))
    expect(r.vigente.planes.PREMIUM.funciones.length).toBeGreaterThanOrEqual(r.vigente.planes.PRO.funciones.length)
    expect(r.funcionesEditables).toEqual([expect.objectContaining({ code: 'PROMOTIONS', name: 'Promociones' })])
    expect(r.funcionesEditablesListas).toBe(false)
  })

  it('publish_plan_offer acepta features por plan y la entrada local coincide con la del servicio', () => {
    const { shapes } = toolsFor()
    const entradaZ = shapes.get('publish_plan_offer')!.entrada as unknown as { safeParse: (v: unknown) => { success: boolean } }
    const valor = conFunciones(['PROMOTIONS'])
    expect(entradaZ.safeParse(valor).success).toBe(true)
    expect(planOfferInput.safeParse(valor).success).toBe(true)
    const malo = conFunciones('PROMOTIONS' as never)
    expect(entradaZ.safeParse(malo).success).toBe(planOfferInput.safeParse(malo).success)
  })

  it('sin confirm devuelve quiénes conservan y quiénes pierden, y lo demás de la vista previa', async () => {
    const funciones = {
      porPlan: [{ plan: 'PRO', gana: [], pierde: ['PROMOTIONS'] }],
      conservan: [{ plan: 'PRO', code: 'PROMOTIONS', total: 2, negocios: [] }],
      pierden: [{ plan: 'PRO', code: 'PROMOTIONS', total: 5, negocios: [] }],
      pagadasAparte: [],
      sinPlan: [],
      destacadasQueSeMueven: [],
      basicoDejaDeVenderse: { codes: ['X'] },
    }
    ;(vistaPreviaDeLaOferta as jest.Mock).mockResolvedValue({
      ...vistaPrevia,
      funciones,
      listasQueSeRecompilan: [{ plan: 'PRO', motivo: { entran: [], salen: ['PROMOTIONS'] } }],
    })
    const r = read(await call('publish_plan_offer', { entrada: sinPromos(), expectedRevision: 4 }))
    expect(r.preview.funciones.conservan).toEqual(funciones.conservan)
    expect(r.preview.funciones.pierden).toEqual(funciones.pierden)
    expect(r.preview.listasQueSeRecompilan).toHaveLength(1)
    expect(r.preview.funciones.basicoDejaDeVenderse).toEqual({ codes: ['X'] })
  })

  it('sin funciones en la vista previa, no inventa el campo', async () => {
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }))
    expect(r.preview.funciones).toBeUndefined()
  })

  it('al publicar con otras funciones suma lo que ya pagan aparte y avisa del PDF de la presentación', async () => {
    const aparte = [{ code: 'PROMOTIONS', plan: 'PRO', total: 1, negocios: [] }]
    ;(pagadasAparteTrasPublicar as jest.Mock).mockResolvedValue(aparte)
    const r = read(await call('publish_plan_offer', { entrada: sinPromos(), expectedRevision: 4, confirm: true }))
    expect(pagadasAparteTrasPublicar).toHaveBeenCalledWith(3)
    expect(r).toMatchObject({ ok: true, publicada: { number: 3 }, pagadasAparte: aparte })
    expect(r.avisos).toEqual([expect.stringMatching(/Falta regenerar el PDF de la presentación de ventas/)])
  })

  it('publicar sólo un precio no pide regenerar el PDF; contar lo pagado aparte nunca tumba la publicación', async () => {
    ;(pagadasAparteTrasPublicar as jest.Mock).mockRejectedValue(new Error('stripe'))
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4, confirm: true }))
    expect(r.ok).toBe(true)
    expect(r.avisos).toBeUndefined()
    expect(r.pagadasAparte).toBeUndefined()
  })
})

describe('A7: el MCP lee y publica una oferta v2 (planes libres)', () => {
  const LIGA = 'liga_del_basico_aaaaaa'
  const LIGA_DEL_ALTA = `https://panel.example/signup?plan=${LIGA}`
  const estadoV2 = () => {
    const d = definicionV2DePrueba()
    d.planes[1].estado = 'OCULTO'
    d.planes[1].ligaToken = LIGA
    const entradaV2 = entradaV2Valida()
    entradaV2.planes[1].estado = 'OCULTO'
    const ligas = { ligasDeOcultos: { BASICO_2: LIGA }, ligasDelAlta: { BASICO_2: LIGA_DEL_ALTA } }
    return estado({ vigente: { ...estado().vigente, definition: d, entradaV2, ...ligas } })
  }
  /** La v2 que se quiere publicar: Básico de vuelta a la venta a $599 + IVA y un plan nuevo «Plus» de $1,199 + IVA. */
  const nuevaV2 = () => {
    const e = entradaV2Valida()
    e.planes[1].monthlyNetCents = 59900
    e.planes.push({
      id: 'PLUS_1',
      displayName: 'Plus',
      rango: 4,
      estado: 'EN_VENTA',
      features: [],
      usuarios: 10,
      monthlyNetCents: 119900,
      annualNetCents: 1199000,
      requiresCard: true,
      trialDays: 14,
    })
    return e
  }
  beforeEach(() => (estadoDeLaOferta as jest.Mock).mockResolvedValue(estadoV2()))

  it('get_plan_offer trae la entradaV2 (centavos sin IVA, lo que acepta publish_plan_offer) y la liga de cada plan oculto', async () => {
    const r = read(await call('get_plan_offer', {}))
    expect(r.entradaV2.schemaVersion).toBe(2)
    expect(r.entradaV2.planes.map((p: { id: string }) => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(r.ligasDeOcultos).toEqual({ BASICO_2: LIGA })
    expect(r.ligasDelAlta).toEqual({ BASICO_2: LIGA_DEL_ALTA })
    expect(r.vigente.planes.BASICO_2).toMatchObject({ estado: 'OCULTO', usuarios: 3, mensual: { sinIva: 499, conIva: 578.84 } })
  })

  it('publish_plan_offer con una v2 sin confirm: vista previa con precio actual → nuevo por plan (uno nuevo sin actual) y no escribe', async () => {
    const entrada = nuevaV2()
    const r = read(await call('publish_plan_offer', { entrada, expectedRevision: 4 }))
    expect(r.requiresConfirmation).toBe(true)
    expect(vistaPreviaDeLaOferta).toHaveBeenCalledWith(entrada)
    expect(r.preview.precios).toEqual(
      expect.arrayContaining([
        { plan: 'BASICO_2', periodo: 'mensual', actual: { sinIva: 499, conIva: 578.84 }, nuevo: { sinIva: 599, conIva: 694.84 } },
        { plan: 'PLUS_1', periodo: 'mensual', actual: null, nuevo: { sinIva: 1199, conIva: 1390.84 } },
      ]),
    )
    expect(r.mensaje).toMatch(/BASICO_2 mensual/)
    expect(r.mensaje).toMatch(/PLUS_1 mensual: nuevo/)
    expect(publicarVersion).not.toHaveBeenCalled()
  })

  it('con confirm publica exactamente la v2 y la revisión, y audita', async () => {
    const entrada = nuevaV2()
    const r = read(await call('publish_plan_offer', { entrada, expectedRevision: 4, confirm: true }))
    expect(publicarVersion).toHaveBeenCalledWith(entrada, 4, 'staff-1')
    expect(r).toMatchObject({ ok: true, publicada: { number: 3 } })
    expect(auditMcpWrite).toHaveBeenCalledWith(superadmin, expect.objectContaining({ action: 'MCP_PLAN_OFFER_PUBLISHED' }))
  })

  it('un cuerpo clásico sobre una v2 regresa EDITOR_DESACTUALIZADO como dato', async () => {
    ;(vistaPreviaDeLaOferta as jest.Mock).mockRejectedValue(
      new ConflictError('La oferta ya tiene planes nuevos. Recarga la página para editarla', 'EDITOR_DESACTUALIZADO'),
    )
    const r = read(await call('publish_plan_offer', { entrada: entradaNueva, expectedRevision: 4 }))
    expect(r).toMatchObject({ ok: false, codigo: 'EDITOR_DESACTUALIZADO' })
    expect(publicarVersion).not.toHaveBeenCalled()
  })

  it('🔴 por el servidor MCP real: el token ata la v2 de la vista previa; confirmar con otra v2 no publica', async () => {
    const { server, client } = await conectar(superadmin, s => registerPlanOfferTools(s, superadmin))
    try {
      const llamar = async (args: Record<string, unknown>) =>
        JSON.parse(((await client.callTool({ name: 'publish_plan_offer', arguments: args })).content as Array<{ text: string }>)[0].text)
      const vista = await llamar({ entrada: nuevaV2(), expectedRevision: 4 })
      expect(vista.requiresConfirmation).toBe(true)
      const otra = nuevaV2()
      otra.planes[4].monthlyNetCents = 1
      const a = await llamar({ ...vista.confirmationArguments, entrada: otra, confirm: true, confirmationToken: vista.confirmationToken })
      expect(a).toMatchObject({ ok: false, needsInput: true, field: 'confirmationToken' })
      expect(publicarVersion).not.toHaveBeenCalled()
      const b = await llamar({ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
      expect(b).toMatchObject({ ok: true })
      expect(publicarVersion).toHaveBeenCalledWith(nuevaV2(), 4, 'staff-1')
    } finally {
      await client.close()
      await server.close()
    }
  })
})

// ---- Codex r5 (Planes libres, bloque A) ----
// El esquema `entrada` de la base (eb0aec4ce), copiado tal cual (`git show eb0aec4ce:src/mcp/tools/planOffer.ts`).
const CENTAVOS_DE_LA_BASE = 'en centavos SIN IVA (p. ej. 79900 = $799.00)'
const FUNCIONES_DE_LA_BASE =
  'Códigos de las funciones que trae el plan (get_plan_offer dice cuáles se pueden mover). Si falta, el plan conserva las de la vigente.'
const entradaDelPlanDeLaBase = z
  .object({
    displayName: z.string().describe('Nombre del plan que verá el cliente'),
    onSale: z.boolean().describe('Si el plan se vende'),
    requiresCard: z.boolean().describe('Si la prueba pide tarjeta'),
    trialDays: z.number().int().describe('Días de prueba'),
    monthlyNetCents: z.number().int().describe(`Precio mensual ${CENTAVOS_DE_LA_BASE}`),
    annualNetCents: z.number().int().describe(`Precio anual ${CENTAVOS_DE_LA_BASE}`),
    features: z.array(z.string()).optional().describe(FUNCIONES_DE_LA_BASE),
  })
  .strict()
const entradaDeLaBase = z
  .object({
    FREE: z
      .object({
        displayName: z.string().describe('Nombre del plan gratis'),
        features: z.array(z.string()).optional().describe(FUNCIONES_DE_LA_BASE),
      })
      .strict(),
    PRO: entradaDelPlanDeLaBase,
    PREMIUM: entradaDelPlanDeLaBase,
  })
  .strict()
  .describe(`La oferta completa que se quiere publicar. Todo precio va ${CENTAVOS_DE_LA_BASE}: no pesos, no con IVA.`)
// La `entradaV2` de hoy (f8c1bd895), copiada tal cual: una v2 se valida sólo con ella.
const entradaDelPlanV2DeHoy = z
  .object({
    id: z.string().describe('Id del plan: FREE, PRO y PREMIUM, o uno nuevo en MAYÚSCULAS (un id nunca se reusa)'),
    displayName: z.string().describe('Nombre del plan que verá el cliente'),
    rango: z.number().int().describe('Orden del plan: 0 es Gratis; más alto, más arriba'),
    estado: z
      .enum(['EN_VENTA', 'OCULTO', 'RETIRADO'])
      .describe('EN_VENTA se vende; OCULTO sólo con su liga (la genera el servidor); RETIRADO ya no se vende y quien lo tiene lo conserva'),
    features: z.array(z.string()).describe('Códigos de las funciones que trae el plan'),
    usuarios: z.number().int().nullable().describe('Tope de usuarios del plan; null = sin tope'),
    monthlyNetCents: z.number().int().optional().describe(`Precio mensual ${CENTAVOS_DE_LA_BASE}; Gratis no lleva`),
    annualNetCents: z.number().int().optional().describe(`Precio anual ${CENTAVOS_DE_LA_BASE}; Gratis no lleva`),
    requiresCard: z.boolean().optional().describe('Si la prueba pide tarjeta; Gratis no lleva'),
    trialDays: z.number().int().optional().describe('Días de prueba; Gratis no lleva'),
  })
  .strict()
const entradaV2DeHoy = z
  .object({ schemaVersion: z.literal(2), planes: z.array(entradaDelPlanV2DeHoy).describe('Todos los planes, también los retirados') })
  .strict()
  .describe(`La oferta de planes libres completa (la entradaV2 de get_plan_offer). Todo precio va ${CENTAVOS_DE_LA_BASE}.`)
/** `publish_plan_offer` de la base (sus otros campos son los de hoy), con la entrada que se le pase: mismo catálogo y mismo SDK. */
const laDeLaBaseCon = (entradaDeLaHerramienta: z.ZodTypeAny) => (s: McpServer) =>
  s.tool(
    'publish_plan_offer',
    'La de la base',
    {
      entrada: entradaDeLaHerramienta,
      expectedRevision: z.number().int().min(0).describe('La revisión vigente según get_plan_offer'),
      confirm: z.boolean().optional().describe('true sólo después de revisar y aceptar la vista previa'),
    },
    async () => text({ ok: true }),
  )

describe('Codex r5 · publish_plan_offer: una entrada clásica se valida como en la base; una v2, sólo con entradaV2', () => {
  const deLaHerramienta = () => toolsFor().shapes.get('publish_plan_offer')!.entrada as z.ZodTypeAny
  const resultado = (schema: z.ZodTypeAny, input: unknown) => {
    const r = schema.safeParse(input)
    return r.success ? { ok: true, data: r.data } : { ok: false, issues: r.error.issues }
  }
  const resultadoAsync = async (schema: z.ZodTypeAny, input: unknown) => {
    const r = await schema.safeParseAsync(input)
    return r.success ? { ok: true, data: r.data } : { ok: false, issues: r.error.issues }
  }
  /** Mismo dato o mismos errores, y en el mismo orden de llaves (el SDK los responde con JSON.stringify). */
  const igual = (hoy: unknown, base: unknown) => {
    expect(hoy).toEqual(base)
    expect(JSON.stringify(hoy)).toBe(JSON.stringify(base))
  }
  const sin = (tier: 'PRO' | 'PREMIUM', campo: string) => {
    const { [campo]: _quitado, ...resto } = entradaVigente[tier] as Record<string, unknown>
    return { ...entradaVigente, [tier]: resto }
  }
  const conPro = (campos: Record<string, unknown>) => ({ ...entradaVigente, PRO: { ...entradaVigente.PRO, ...campos } })

  const CLASICAS: Array<[string, unknown]> = [
    ['la vigente', entradaVigente],
    ['con funciones', conPro({ features: ['PROMOTIONS'] })],
    ['un precio negativo (la forma lo admite; lo revisa el servicio)', conPro({ monthlyNetCents: -1 })],
    ['sin PRO.onSale (el caso de la auditoría)', sin('PRO', 'onSale')],
    ['sin PREMIUM.monthlyNetCents', sin('PREMIUM', 'monthlyNetCents')],
    ['sin PREMIUM', { FREE: entradaVigente.FREE, PRO: entradaVigente.PRO }],
    ['días de prueba con decimales', conPro({ trialDays: 1.5 })],
    ['un precio como texto', conPro({ monthlyNetCents: '79900' })],
    ['PRO en null', { ...entradaVigente, PRO: null }],
    ['una llave de más en PRO', conPro({ extra: 1 })],
    ['una llave de más arriba', { ...entradaVigente, BASICO: { displayName: 'Básico' } }],
    ['schemaVersion 1', { ...entradaVigente, schemaVersion: 1 }],
    ['schemaVersion "2" como texto', { ...entradaVigente, schemaVersion: '2' }],
    ['vacía', {}],
    ['null', null],
    ['un texto', 'entrada'],
    ['un arreglo', [entradaVigente]],
    ['undefined', undefined],
  ]

  it.each(CLASICAS)('%s: el mismo dato o los mismos errores que la base (código, ruta, mensaje y orden)', (_caso, entrada) => {
    igual(resultado(deLaHerramienta(), entrada), resultado(entradaDeLaBase, entrada))
  })

  it.each(CLASICAS)('%s: igual en asíncrono, como valida el SDK', async (_caso, entrada) => {
    igual(await resultadoAsync(deLaHerramienta(), entrada), await resultadoAsync(entradaDeLaBase, entrada))
  })

  it('una v2 válida pasa con el mismo dato', async () => {
    const v2 = entradaV2Valida()
    igual(resultado(deLaHerramienta(), v2), { ok: true, data: v2 })
    igual(await resultadoAsync(deLaHerramienta(), v2), { ok: true, data: v2 })
  })

  it.each<[string, unknown]>([
    ['sin planes', { schemaVersion: 2 }],
    ['un plan incompleto', { schemaVersion: 2, planes: [{ id: 'PRO' }] }],
    ['planes como texto', { schemaVersion: 2, planes: 'PRO' }],
    ['una llave de más', { ...entradaV2Valida(), extra: 1 }],
    ['las llaves de la clásica', { ...entradaVigente, schemaVersion: 2 }],
  ])('una v2 inválida (%s) da los errores de entradaV2, sin invalid_union', async (_caso, entrada) => {
    igual(resultado(deLaHerramienta(), entrada), resultado(entradaV2DeHoy, entrada))
    igual(await resultadoAsync(deLaHerramienta(), entrada), await resultadoAsync(entradaV2DeHoy, entrada))
    expect(JSON.stringify(resultado(deLaHerramienta(), entrada))).not.toContain('invalid_union')
  })

  describe('por tools/call real: el texto que recibe el cliente', () => {
    const PREFIJO = 'MCP error -32602: Input validation error: Invalid arguments for tool publish_plan_offer: '
    const deHoy = (s: McpServer) => registerPlanOfferTools(s, superadmin)
    const respuesta = async (registrar: (s: McpServer) => void, args: Record<string, unknown>) => {
      const { server, client } = await conectar(superadmin, registrar)
      try {
        const r = await client.callTool({ name: 'publish_plan_offer', arguments: args })
        return { isError: r.isError, text: (r.content as Array<{ text: string }>)[0].text }
      } finally {
        await client.close()
        await server.close()
      }
    }

    it('🔴 el caso de la auditoría: sin PRO.onSale nombra entrada.PRO.onSale, sin invalid_union, con el texto de la base', async () => {
      const args = { entrada: sin('PRO', 'onSale'), expectedRevision: 4 }
      const hoy = await respuesta(deHoy, args)
      expect(hoy.isError).toBe(true)
      expect(hoy.text.startsWith(PREFIJO)).toBe(true)
      expect(hoy.text).not.toContain('invalid_union')
      expect(JSON.parse(hoy.text.slice(PREFIJO.length))).toEqual([
        {
          code: 'invalid_type',
          expected: 'boolean',
          received: 'undefined',
          path: ['entrada', 'PRO', 'onSale'],
          message: 'Falta el dato «onSale»',
        },
      ])
      expect(hoy).toEqual(await respuesta(laDeLaBaseCon(entradaDeLaBase), args))
    })

    it.each<[string, Record<string, unknown>]>([
      ['sin la revisión', { entrada: sin('PRO', 'onSale') }],
      ['una entrada que no es objeto y la revisión negativa', { entrada: 'oferta', expectedRevision: -1 }],
      [
        'una llave de más, la revisión con decimales y confirm como texto',
        { entrada: conPro({ extra: 1 }), expectedRevision: 4.5, confirm: 'sí' },
      ],
      ['sin entrada', { expectedRevision: 4 }],
    ])('con otro campo mal (%s): los mismos errores, en el mismo orden, que la base', async (_caso, args) => {
      expect(await respuesta(deHoy, args)).toEqual(await respuesta(laDeLaBaseCon(entradaDeLaBase), args))
    })

    it('una v2 inválida y sin la revisión: los errores de entradaV2, en el mismo orden', async () => {
      const args = { entrada: { schemaVersion: 2, planes: [{ id: 'PRO' }] } }
      const hoy = await respuesta(deHoy, args)
      expect(hoy.text).not.toContain('invalid_union')
      expect(hoy).toEqual(await respuesta(laDeLaBaseCon(entradaV2DeHoy), args))
    })

    it('el JSON Schema que anuncia en tools/list es el de f8c1bd895, byte a byte', async () => {
      const { server, client } = await conectar(superadmin, deHoy)
      try {
        const tool = (await client.listTools()).tools.find(t => t.name === 'publish_plan_offer')!
        const fijado = JSON.parse(readFileSync(join(__dirname, '../../fixtures/mcp/publish_plan_offer.inputSchema.json'), 'utf8'))
        expect(JSON.stringify(tool.inputSchema)).toBe(JSON.stringify(fijado))
      } finally {
        await client.close()
        await server.close()
      }
    })
  })
})
