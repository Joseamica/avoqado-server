/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 5: ver y quitar huellas por el MCP libre. Las dos tools se prueban POR EL CATÁLOGO real
 * (`configureToolCatalog`: permiso, scope de escritura y confirmación firmada). La base es la copia simulada de siempre; el servicio de
 * quitar está simulado (sus candados y cruces se prueban en el servicio y en su prueba de integración).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerFingerprintTools } from '@/mcp/tools/huellasDactilares'
import { operationHash } from '@/utils/operationHash'
import { ServiceUnavailableError } from '@/errors/AppError'

const mockQuitar = jest.fn()
const mockQuienAutoriza = jest.fn()
const mockAudit = jest.fn()
jest.mock('@/services/mobile/dactilar/plantillaDactilar.service', () => ({
  TOPE_POR_SUCURSAL: 500,
  quitarPlantillaDactilar: (...a: unknown[]) => mockQuitar(...a),
  quienAutoriza: (...a: unknown[]) => mockQuienAutoriza(...a),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))

const VENUE = 'cvenue000000000000000000a'
const OTRO_VENUE = 'cvenue000000000000000000b'
const STAFF = 'cstaff00000000000000000gt'
const ANA = 'csvana0000000000000000000'
const GERENTE_SV = 'csvgerente000000000000000'
const REVISION = 'crevision00000000000000000a'
const OTRA_REVISION = 'crevision00000000000000000b'
const PLANTILLA_SECRETA = 'PLANTILLA-SECRETA-NO-SALE'
const REGISTRADA = new Date('2026-12-03T15:00:00.000Z')

const scopeCon = (permisos: string[], scopes = ['mcp:read', 'mcp:write']): McpScope => ({
  staffId: STAFF,
  activeOrg: 'corg0000000000000000000a',
  scopes,
  allowedVenueIds: [VENUE],
  perVenueAccess: new Map([[VENUE, { role: 'MANAGER', corePermissions: permisos } as never]]),
})

let server: McpServer
let client: Client
async function abrir(scope: McpScope) {
  server = new McpServer({ name: 'huellas', version: '1' })
  configureToolCatalog(server, scope)
  registerFingerprintTools(server, scope)
  client = new Client({ name: 'huellas-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
}
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args })
  const raw = (r.content as Array<{ text: string }>)[0].text
  try {
    return { isError: r.isError, ...JSON.parse(raw) }
  } catch {
    return { isError: true, error: raw } // los errores de alcance llegan como texto plano
  }
}

/** Lo que la base devuelve de la huella de Ana (de más a propósito: la tool sólo escoge lo suyo). */
const filaDeAna = (extra: Record<string, unknown> = {}) => ({
  id: 'cplantilla00000000000000a',
  staffVenueId: ANA,
  revision: REVISION,
  cambio: 2,
  quitadaAt: null,
  registradaAt: REGISTRADA,
  registradaPorNombre: 'Gerente Prueba',
  plantillasCifradas: Buffer.from(PLANTILLA_SECRETA),
  venue: { timezone: 'America/Mexico_City' },
  staffVenue: { role: 'CASHIER', staff: { firstName: 'Ana', lastName: 'López' } },
  ...extra,
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
  prismaMock.plantillaDactilar.findMany.mockResolvedValue([filaDeAna()] as never)
  prismaMock.plantillaDactilar.findFirst.mockResolvedValue(filaDeAna() as never)
  prismaMock.plantillaDactilar.count.mockResolvedValue(1 as never)
  mockQuienAutoriza.mockResolvedValue(GERENTE_SV)
  mockQuitar.mockResolvedValue({ quitada: true })
})
afterEach(async () => {
  await client?.close()
  await server?.close()
})

it('las tools nacen sólo en modo libre: ninguna está en el catálogo certificado', () => {
  for (const n of ['list_fingerprints', 'remove_fingerprint']) expect(DIRECTORY_TOOLS.has(n)).toBe(false)
})

describe('list_fingerprints (teams:read)', () => {
  it('sin teams:read no lee nada', async () => {
    await abrir(scopeCon(['venues:read']))
    const r = await call('list_fingerprints', { venueId: VENUE })
    expect(r.isError).toBe(true)
    expect(r.error).toMatch(/teams:read/)
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
  })

  it('lista sólo las vigentes, con tope, y nunca trae la plantilla', async () => {
    await abrir(scopeCon(['teams:read']))
    const r = await call('list_fingerprints', { venueId: VENUE })

    expect(r).toMatchObject({
      total: 1,
      huellas: [{ staffVenueId: ANA, name: 'Ana López', role: 'CASHIER', revision: REVISION, registeredBy: 'Gerente Prueba' }],
    })
    expect(r.huellas[0].registeredAt).toBe(REGISTRADA.toISOString())
    // La hora que se lee es la del negocio (09:00 en México), no la UTC.
    expect(r.huellas[0].registeredAtLocal).toMatch(/3 de diciembre de 2026, 09:00/)

    const consulta = prismaMock.plantillaDactilar.findMany.mock.calls[0][0] as {
      where: unknown
      take: number
      select: Record<string, unknown>
    }
    expect(consulta.where).toEqual({ venueId: { in: [VENUE] }, quitadaAt: null })
    expect(consulta.take).toBe(500)
    expect(consulta.select).not.toHaveProperty('plantillasCifradas')
    // Aunque la base devuelva la plantilla de más, no sale en la respuesta.
    expect(JSON.stringify(r)).not.toContain(PLANTILLA_SECRETA)
    expect(JSON.stringify(r)).not.toContain('plantillasCifradas')
  })

  it('si hay más que las que caben, lo dice (nunca corta en silencio)', async () => {
    prismaMock.plantillaDactilar.count.mockResolvedValue(501 as never)
    await abrir(scopeCon(['teams:read']))
    const r = await call('list_fingerprints', { venueId: VENUE })
    expect(r).toMatchObject({ total: 501, shown: 1, truncated: true })
  })

  it('venue fuera del alcance ⇒ ScopeError y no toca la base', async () => {
    await abrir(scopeCon(['teams:read']))
    const r = await call('list_fingerprints', { venueId: OTRO_VENUE })
    expect(r.isError).toBe(true)
    expect(r.error).toMatch(/not in your scope/)
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
  })
})

describe('remove_fingerprint (teams:update, confirmación firmada)', () => {
  const args = { venueId: VENUE, staffVenueId: ANA, revision: REVISION }

  it('sin teams:update ni la vista previa', async () => {
    await abrir(scopeCon(['teams:read']))
    const r = await call('remove_fingerprint', args)
    expect(r.isError).toBe(true)
    expect(r.error).toMatch(/teams:update/)
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('una conexión de sólo lectura no quita (falta mcp:write)', async () => {
    await abrir(scopeCon(['teams:update'], ['mcp:read']))
    const r = await call('remove_fingerprint', args)
    expect(r.isError).toBe(true)
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('venue fuera del alcance ⇒ ScopeError y no quita', async () => {
    await abrir(scopeCon(['teams:update']))
    const r = await call('remove_fingerprint', { ...args, venueId: OTRO_VENUE })
    expect(r.isError).toBe(true)
    expect(r.error).toMatch(/not in your scope/)
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('quitar sin confirm no quita: enseña quién, cuándo y quién la registró', async () => {
    await abrir(scopeCon(['teams:update']))
    const r = await call('remove_fingerprint', args)

    expect(r).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      preview: { member: 'Ana López', revision: REVISION, registeredBy: 'Gerente Prueba' },
      expectedSourceFingerprint: operationHash({ id: 'cplantilla00000000000000a', staffVenueId: ANA, revision: REVISION, cambio: 2 }),
    })
    expect(r.preview.registeredAt).toBe(REGISTRADA.toISOString())
    expect(r.message).toMatch(/Ana López/)
    expect(r.message).toMatch(/3 de diciembre de 2026/)
    expect(r.message).toMatch(/Gerente Prueba/)
    expect(r.confirmationToken).toEqual(expect.any(String))
    expect(mockQuitar).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
    expect(JSON.stringify(r)).not.toContain(PLANTILLA_SECRETA)
  })

  it('la vista previa no pide confirmar una huella que ya no es la que se vio', async () => {
    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(filaDeAna({ revision: OTRA_REVISION }) as never)
    await abrir(scopeCon(['teams:update']))
    const r = await call('remove_fingerprint', args)
    expect(r).toMatchObject({ ok: false, quitada: false, motivo: 'cambio' })
    expect(r.requiresConfirmation).toBeUndefined()
    expect(r.confirmationToken).toBeUndefined()
  })

  it('la vista previa dice que ya no estaba si no hay huella vigente', async () => {
    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(filaDeAna({ quitadaAt: new Date() }) as never)
    await abrir(scopeCon(['teams:update']))
    expect(await call('remove_fingerprint', args)).toMatchObject({ ok: false, quitada: false, motivo: 'ya-no-estaba' })

    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(null as never)
    expect(await call('remove_fingerprint', args)).toMatchObject({ ok: false, quitada: false, motivo: 'ya-no-estaba' })
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('con confirm quita sólo esa revisión, por el MCP, atribuida a quien la quita, y lo deja en la bitácora', async () => {
    await abrir(scopeCon(['teams:update']))
    const vista = await call('remove_fingerprint', args)
    const r = await call('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(mockQuienAutoriza).toHaveBeenCalledWith({ venueId: VENUE, staffId: STAFF })
    expect(mockQuitar).toHaveBeenCalledTimes(1)
    expect(mockQuitar).toHaveBeenCalledWith({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: REVISION,
      quitadaPorStaffVenueId: GERENTE_SV,
      // La bitácora nombra a quien tiene la conexión aunque no tenga ficha aquí (revisión de la ola final, menor 3).
      actorStaffId: STAFF,
      rolDeQuienQuita: 'MANAGER', // el rol de la conexión en esta sucursal (hz:4f44541a:D3)
      por: 'mcp',
    })
    expect(r).toMatchObject({ ok: true, quitada: true })
    expect(r.message).toMatch(/Ana López/)
    expect(mockAudit).toHaveBeenCalledTimes(1)
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'DACTILAR_QUITADA_MCP',
      entity: 'PlantillaDactilar',
      entityId: 'cplantilla00000000000000a',
      venueId: VENUE,
    })
    // La bitácora lleva a quién y qué revisión; nunca la plantilla.
    expect(JSON.stringify(mockAudit.mock.calls[0][1])).not.toContain(PLANTILLA_SECRETA)
  })

  it('con confirm pero sin la vista previa firmada, no quita', async () => {
    await abrir(scopeCon(['teams:update']))
    const r = await call('remove_fingerprint', { ...args, confirm: true })
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('con otra revisión dice que cambió y no audita', async () => {
    mockQuitar.mockResolvedValue({ quitada: false, motivo: 'cambio' })
    await abrir(scopeCon(['teams:update']))
    const vista = await call('remove_fingerprint', args)
    const r = await call('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(r).toMatchObject({ ok: false, quitada: false, motivo: 'cambio' })
    expect(r.message).toMatch(/cambió/)
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('el token de una revisión no sirve para quitar otra', async () => {
    await abrir(scopeCon(['teams:update']))
    const vista = await call('remove_fingerprint', args)
    const r = await call('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      revision: OTRA_REVISION,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(mockQuitar).not.toHaveBeenCalled()
  })

  it('si ya no estaba, lo dice tal cual y no audita', async () => {
    mockQuitar.mockResolvedValue({ quitada: false, motivo: 'ya-no-estaba' })
    await abrir(scopeCon(['teams:update']))
    const vista = await call('remove_fingerprint', args)
    const r = await call('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, quitada: false, motivo: 'ya-no-estaba' })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('un bloqueo cruzado del servicio sale como aviso de reintentar, sin audit', async () => {
    mockQuitar.mockRejectedValue(new ServiceUnavailableError('No se pudo guardar. Intenta otra vez.', 'HUELLA_REINTENTA'))
    await abrir(scopeCon(['teams:update']))
    const vista = await call('remove_fingerprint', args)
    const r = await call('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(r).toMatchObject({ ok: false, code: 'HUELLA_REINTENTA' })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})
