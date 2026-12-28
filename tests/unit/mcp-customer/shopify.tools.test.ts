// Herramientas MCP del conector Shopify. Datos inventados: nada real.
// Catálogo, guardia y confirmación REALES; los servicios, simulados. El candado de plan es el REAL de la herramienta: sólo se
// simula el resolvedor de funciones (`venueHasFeatureAccess`), nunca `@/mcp/planGate` (L2).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ConflictError, ForbiddenError, NotFoundError } from '@/errors/AppError'

const mockAudit = jest.fn()
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))
const mockAccess = jest.fn()
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: (...a: unknown[]) => mockAccess(...a),
}))
const mockOverview = { getShopifyOverview: jest.fn(), listShopifyReviews: jest.fn(), listShopifyIssues: jest.fn() }
jest.mock('@/services/commerce-channels/shopify/shopify.overview.service', () => mockOverview)
const mockResolve = jest.fn()
jest.mock('@/services/commerce-channels/shopify/shopify.reconcile.service', () => ({
  resolveShopifyReview: (...a: unknown[]) => mockResolve(...a),
}))
const mockConnect = {
  getConnectReview: jest.fn(),
  requestApplyShopifyConnect: jest.fn(),
  disconnectShopify: jest.fn(),
  saveConnectChoices: jest.fn(),
}
jest.mock('@/services/commerce-channels/shopify/shopify.connect.service', () => mockConnect)
const mockPanel = { getShopifyReviewPreview: jest.fn(), requestShopifyResync: jest.fn(), exigirConexionActiva: jest.fn() }
jest.mock('@/services/commerce-channels/shopify/shopify.dashboard.service', () => mockPanel)

import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerShopifyTools } from '@/mcp/tools/shopify'

const DUENO = { role: 'OWNER', corePermissions: ['*:*'], isSuperAdmin: false }
const TODAS = [
  'shopify_connect_apply',
  'shopify_connect_preview',
  'shopify_disconnect',
  'shopify_resync',
  'shopify_review_list',
  'shopify_review_resolve',
  'shopify_status',
  'shopify_unmatched_list',
]
const scopeDe = (staffId: string, scopes: string[], acceso = DUENO, permitidos = ['centro', 'norte']) =>
  ({
    staffId,
    activeOrg: 'org',
    allowedVenueIds: permitidos,
    scopes,
    perVenueAccess: new Map([
      ['centro', acceso],
      ['norte', acceso],
    ]),
  }) as unknown as McpScope

const abiertos: Array<() => Promise<void>> = []
async function conectar(staffId = 'dueno', scopes = ['mcp:read', 'mcp:write'], acceso = DUENO, permitidos = ['centro', 'norte']) {
  const server = new McpServer({ name: 'shopify-prueba', version: '1' })
  const scope = scopeDe(staffId, scopes, acceso, permitidos)
  configureToolCatalog(server, scope)
  registerShopifyTools(server, scope)
  const client = new Client({ name: 'prueba', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  abiertos.push(async () => {
    await client.close()
    await server.close()
  })
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args })
    const crudo = (r.content as Array<{ text: string }>)[0].text
    try {
      return { ...JSON.parse(crudo), isError: r.isError === true }
    } catch {
      return { texto: crudo, isError: r.isError === true }
    }
  }
  return { client, call }
}
/** Primera llamada (vista previa) y segunda con los argumentos y el token que firmó el catálogo. */
async function enDosPasos(
  call: Awaited<ReturnType<typeof conectar>>['call'],
  name: string,
  args: Record<string, unknown>,
  /** Lo que pasa entre la vista previa y el «sí». */
  entretanto: () => unknown = () => {},
) {
  const p = await call(name, args)
  entretanto()
  return { p, r: await call(name, { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken }) }
}

/** [herramienta, permiso exacto, argumentos mínimos] */
const CASOS: Array<[string, string, Record<string, unknown>]> = [
  ['shopify_status', 'inventory:read', { venueId: 'centro' }],
  ['shopify_review_list', 'inventory:read', { venueId: 'centro' }],
  ['shopify_unmatched_list', 'inventory:read', { venueId: 'centro' }],
  ['shopify_connect_preview', 'settings:manage', { venueId: 'centro' }],
  ['shopify_review_resolve', 'inventory:adjust', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' }],
  ['shopify_resync', 'settings:manage', { venueId: 'centro' }],
  ['shopify_connect_apply', 'settings:manage', { venueId: 'centro' }],
  ['shopify_disconnect', 'settings:manage', { venueId: 'centro' }],
]

const VISTA = {
  ...{ reviewId: 'r1', producto: 'Camisa · M', sku: 'CAM-M', avoqadoQty: '5', shopifyQty: 4, suggestion: 'SHOPIFY' },
  ...{ atorados: 0, enPausa: false },
}
const RESUMEN = { emparejados: 30, cambian: 4, nuevos: 2, sinPareja: 1, porDecidir: 0 }
/**
 * El servicio, ya con todo escrito, enseña qué quedó elegido; si ahí se detiene (el ensayo, en la vista previa y al confirmar), no se guardó
 * nada. `mockGuardo` y `mockPidio` cuentan sólo lo que sí se guardó.
 */
const mockGuardo = jest.fn()
const mockPidio = jest.fn()
const REVISAR = { revisar: expect.any(Function) }
/** Los productos de la vista (`conFilas`), como los devuelve el servicio ya elegidos: los de este guardado van con `nueva`. */
let mockFilas: any[] = []
const queda = (elegidas: number, i: any = {}) => {
  const filas = mockFilas.flatMap(({ variantLinkId, name, sku, avoqadoQty, shopifyQty, quedara, eleccion }) => {
    const elige = i.elecciones?.find((e: any) => e.variantLinkId === variantLinkId)?.choice ?? (eleccion ? undefined : i.todos)
    const choice = elige === 'AVOQADO' && !Number.isInteger(Number(avoqadoQty)) ? undefined : (elige ?? eleccion)
    return choice ? [{ variantLinkId, name, sku, choice, avoqadoQty, shopifyQty, quedara, nueva: !!elige }] : []
  })
  const deAvoqado = (de: any[]) => de.filter(f => f.choice === 'AVOQADO').length
  const nuevas = filas.filter(f => f.nueva)
  return {
    ...{ elegidas, deAvoqado: deAvoqado(filas), nuevas: nuevas.length, nuevasDeAvoqado: deAvoqado(nuevas), porDecidir: 0 },
    ...{ huella: `huella-${elegidas}`, filas },
  }
}
const alGuardar = (guardadas: number, porDecidir: number, elegidas = guardadas) => {
  mockConnect.saveConnectChoices.mockImplementation(async (i: any) => {
    i.revisar({ ...queda(elegidas, i), guardadas, porDecidir, nuevas: guardadas })
    mockGuardo(i)
    return { guardadas, porDecidir }
  })
  alAplicar(elegidas)
}
const alAplicar = (elegidas = 0) =>
  mockConnect.requestApplyShopifyConnect.mockImplementation(async (i: any) => {
    i.revisar(queda(elegidas))
    mockPidio(i)
    return { applyRequestedAt: new Date('2026-10-08T12:00:00.000Z') }
  })
const CONEXION = {
  linkId: 'link1',
  generation: 1,
  tokenVersion: 1,
  shopDomain: 'mi-tienda.myshopify.com',
  locationName: 'Tienda México',
  estado: 'POR_APLICAR',
  conteos: { pendientes: 2, porRevisar: 3 },
}
/** P2-4 + D1: la huella ata la confirmación a la tienda, la ubicación, el enlace, la GENERACIÓN y la credencial que se vieron. */
const HUELLA = 'mi-tienda.myshopify.com|Tienda México|link1|1|1'
const ESPERADA = { linkId: 'link1', generation: 1 }
const PILOTO = 'El conector con Shopify está en piloto por invitación y este local no lo tiene activo; escríbenos para sumarte.'

beforeEach(() => {
  jest.clearAllMocks()
  mockAccess.mockResolvedValue(true)
  mockPanel.getShopifyReviewPreview.mockResolvedValue(VISTA)
  mockPanel.requestShopifyResync.mockResolvedValue({ programado: true })
  mockResolve.mockResolvedValue({ estado: 'RESUELTO' })
  mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: CONEXION })
  mockOverview.listShopifyReviews.mockResolvedValue({ items: [], total: 0, nextOffset: null })
  mockOverview.listShopifyIssues.mockResolvedValue({ items: [], total: 0, nextOffset: null })
  mockConnect.getConnectReview.mockResolvedValue({ items: [], total: 30, nextOffset: 20, resumen: RESUMEN })
  alAplicar()
  mockConnect.disconnectShopify.mockResolvedValue({ desconectada: true })
})
afterEach(async () => {
  while (abiertos.length) await abiertos.pop()!()
})

describe('herramientas MCP de Shopify', () => {
  it('registra las 8 herramientas', async () => {
    const { client } = await conectar()
    expect(
      (await client.listTools()).tools
        .map(t => t.name)
        .filter(n => n.startsWith('shopify_'))
        .sort(),
    ).toEqual(TODAS)
  })

  it('con sólo lectura: se anuncian las cuatro lecturas (la vista previa incluida) y ninguna escritura', async () => {
    const { client, call } = await conectar('dueno', ['mcp:read'])
    const nombres = (await client.listTools()).tools.map(t => t.name).filter(n => n.startsWith('shopify_'))
    expect(nombres.sort()).toEqual(['shopify_connect_preview', 'shopify_review_list', 'shopify_status', 'shopify_unmatched_list'])
    expect(await call('shopify_connect_preview', { venueId: 'centro', offset: 20, filtro: 'NUEVOS' })).toMatchObject({
      ok: true,
      total: 30,
      resumen: RESUMEN,
    })
    expect(mockConnect.getConnectReview).toHaveBeenCalledWith({ venueId: 'centro', offset: 20, limit: 20, filtro: 'NUEVOS' })
    expect(mockAccess).not.toHaveBeenCalled()
  })

  it('el estado no pasa por el candado del plan (la pausa se ve) y respeta el alcance', async () => {
    const { call } = await conectar()
    expect(await call('shopify_status', { venueId: 'centro' })).toMatchObject({ ok: true, venueId: 'centro', planActive: true })
    expect(mockAccess).not.toHaveBeenCalled()
    expect((await call('shopify_status', { venueId: 'otro-negocio' })).isError).toBe(true)
    expect(mockOverview.getShopifyOverview).toHaveBeenCalledTimes(1)
  })

  it('🔴 5a: el estado dice con qué app se conectó (metodo) y no deja pasar nada de las llaves a la IA, ni la terminación del Client ID', async () => {
    mockOverview.getShopifyOverview.mockResolvedValue({
      planActive: true,
      connection: { ...CONEXION, metodo: 'APP_DEL_COMERCIO', clientIdTerminacion: 'abcd' },
    })
    const { client, call } = await conectar()
    const r = await call('shopify_status', { venueId: 'centro' })
    expect(r.connection).toMatchObject({ metodo: 'APP_DEL_COMERCIO', shopDomain: 'mi-tienda.myshopify.com' })
    expect(r.connection).not.toHaveProperty('clientIdTerminacion')
    expect(JSON.stringify(r)).not.toContain('abcd')
    const desc = (await client.listTools()).tools.find(t => t.name === 'shopify_status')!.description!
    expect(desc).toContain('APP_DEL_COMERCIO')
    mockOverview.getShopifyOverview.mockResolvedValue({ planActive: false, connection: null })
    expect(await call('shopify_status', { venueId: 'centro' })).toMatchObject({ ok: true, planActive: false, connection: null })
  })

  it('las listas pasan página, búsqueda y motivo', async () => {
    const { call } = await conectar()
    await call('shopify_review_list', { venueId: 'centro', q: 'camisa' })
    expect(mockOverview.listShopifyReviews).toHaveBeenCalledWith('centro', { offset: 0, limit: 20, q: 'camisa' })
    await call('shopify_unmatched_list', { venueId: 'centro', offset: 20, limit: 50, reason: 'SIN_SKU' })
    expect(mockOverview.listShopifyIssues).toHaveBeenCalledWith('centro', { offset: 20, limit: 50, q: undefined, reason: 'SIN_SKU' })
  })

  describe('permiso exacto de cada herramienta (con todos los demás, pero sin ése, no pasa; sólo con ése, sí)', () => {
    const TODOS = ['inventory:read', 'inventory:adjust', 'settings:manage']
    const conPermisos = (corePermissions: string[]) => ({ ...DUENO, role: 'MANAGER', corePermissions })

    it.each(CASOS)('%s exige %s', async (name, permiso, args) => {
      const sin = await conectar('persona', ['mcp:read', 'mcp:write'], conPermisos(TODOS.filter(p => p !== permiso)))
      const negada = await sin.call(name, args)
      expect(negada).toMatchObject({ isError: true, texto: expect.stringContaining(`Missing permission ${permiso}`) })
      const solo = await conectar('persona', ['mcp:read', 'mcp:write'], conPermisos([permiso]))
      const ok = await solo.call(name, args)
      expect(ok.texto).toBeUndefined()
    })

    it('ninguna herramienta llegó a un servicio estando negada (las escrituras, con una confirmación VÁLIDA de la misma persona)', async () => {
      const ESCRITURAS = ['shopify_review_resolve', 'shopify_resync', 'shopify_connect_apply', 'shopify_disconnect']
      for (const [name, permiso, args] of CASOS) {
        let llamada: Record<string, unknown> = args
        if (ESCRITURAS.includes(name)) {
          // Con todos los permisos, la misma persona pide la vista previa y recibe su token firmado: la llamada de abajo
          // trae confirm:true y un token que el catálogo ACEPTA, así que sólo el permiso puede detenerla.
          const completo = await conectar('persona', ['mcp:read', 'mcp:write'], conPermisos(TODOS))
          const p = await completo.call(name, args)
          expect(p.confirmationToken).toEqual(expect.any(String))
          llamada = { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken }
        }
        jest.clearAllMocks() // lo que cuenta es lo que pasa DESPUÉS de negar
        const sin = await conectar('persona', ['mcp:read', 'mcp:write'], conPermisos(TODOS.filter(p => p !== permiso)))
        expect(await sin.call(name, llamada)).toMatchObject({
          isError: true,
          texto: expect.stringContaining(`Missing permission ${permiso}`),
        })
        expect(mockOverview.getShopifyOverview).not.toHaveBeenCalled()
        expect(mockOverview.listShopifyReviews).not.toHaveBeenCalled()
        expect(mockOverview.listShopifyIssues).not.toHaveBeenCalled()
        expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
        expect(mockPanel.getShopifyReviewPreview).not.toHaveBeenCalled()
        expect(mockPanel.requestShopifyResync).not.toHaveBeenCalled()
        expect(mockResolve).not.toHaveBeenCalled()
        expect(mockPidio).not.toHaveBeenCalled()
        expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
        expect(mockAccess).not.toHaveBeenCalled()
        expect(mockAudit).not.toHaveBeenCalled()
      }
    })
  })

  it.each(CASOS)(
    '🔴 %s: un local que tiene acceso pero no está en el alcance de la conexión se niega ANTES de tocar nada',
    async (name, _permiso, args) => {
      // `perVenueAccess` conoce a «norte» (permiso de sobra), pero la conexión se limitó a «centro».
      const { call } = await conectar('dueno', ['mcp:read', 'mcp:write'], DUENO, ['centro'])
      const r = await call(name, { ...args, venueId: 'norte' })
      expect(r).toMatchObject({ isError: true, texto: expect.stringContaining('is not in your scope') })
      expect(mockAccess).not.toHaveBeenCalled()
      expect(mockOverview.getShopifyOverview).not.toHaveBeenCalled()
      expect(mockOverview.listShopifyReviews).not.toHaveBeenCalled()
      expect(mockOverview.listShopifyIssues).not.toHaveBeenCalled()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
      expect(mockPanel.getShopifyReviewPreview).not.toHaveBeenCalled()
    },
  )

  describe('Z14 · tope de las lecturas', () => {
    it('limit mayor a 50 o desplazamiento fuera de tope: se rechazan en español, sin llamar al servicio', async () => {
      const { call } = await conectar()
      const largo = await call('shopify_review_list', { venueId: 'centro', limit: 51 })
      expect(largo.isError).toBe(true)
      expect(largo.texto).toContain('El límite máximo es 50')
      const lejos = await call('shopify_unmatched_list', { venueId: 'centro', offset: 100_001 })
      expect(lejos.isError).toBe(true)
      expect(lejos.texto).toContain('El desplazamiento máximo es 100000')
      const vista = await call('shopify_connect_preview', { venueId: 'centro', limit: 500 })
      expect(vista.isError).toBe(true)
      expect(mockOverview.listShopifyReviews).not.toHaveBeenCalled()
      expect(mockOverview.listShopifyIssues).not.toHaveBeenCalled()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
    })

    it('las listas sólo consultan el local pedido, y uno fuera de alcance ni llega al servicio', async () => {
      const { call } = await conectar()
      for (const name of ['shopify_review_list', 'shopify_unmatched_list', 'shopify_connect_preview']) {
        expect((await call(name, { venueId: 'otro-negocio' })).isError).toBe(true)
      }
      expect(mockOverview.listShopifyReviews).not.toHaveBeenCalled()
      expect(mockOverview.listShopifyIssues).not.toHaveBeenCalled()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
    })
  })

  describe('L10 · el motivo es un enum', () => {
    it('un motivo que no existe se rechaza con mensaje en español y no llega al servicio', async () => {
      const { call } = await conectar()
      const r = await call('shopify_unmatched_list', { venueId: 'centro', reason: 'INVENTADO' })
      expect(r.isError).toBe(true)
      expect(r.texto).toContain('Motivo no reconocido')
      expect(mockOverview.listShopifyIssues).not.toHaveBeenCalled()
    })
  })

  describe('L12 · descripciones del catálogo', () => {
    it('las tres lecturas con fechas dicen que son UTC con Z; la vista previa no nombra campos entre comillas inversas', async () => {
      const { client } = await conectar()
      const d = new Map((await client.listTools()).tools.map(t => [t.name, t.description ?? '']))
      for (const n of ['shopify_status', 'shopify_review_list', 'shopify_unmatched_list']) {
        expect(d.get(n)).toContain('fechas en UTC, ISO con Z')
      }
      expect(d.get('shopify_connect_preview')).not.toContain('`')
      expect(d.get('shopify_connect_preview')).toContain('quedara')
    })
  })

  it('resolver sin confirmar: sólo la vista previa, con las cantidades fijadas en la confirmación', async () => {
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(p).toMatchObject({ ok: false, requiresConfirmation: true, producto: 'Camisa · M', avoqado: '5', shopify: 4, quedara: '4' })
    expect(p.confirmationToken).toEqual(expect.any(String))
    expect(p.confirmationArguments).toEqual({
      venueId: 'centro',
      reviewId: 'r1',
      choice: 'SHOPIFY',
      expectedAvoqadoQty: '5',
      expectedShopifyQty: 4,
    })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('L18 · la vista previa dice qué número cambia: «usar Shopify» mueve Avoqado; «usar Avoqado» manda la diferencia a Shopify', async () => {
    const { call } = await conectar()
    const s = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(s.cambio).toBe('Avoqado 5 → 4')
    const a = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })
    expect(a.cambio).toBe('Shopify 4 → 5, se envía 1')
    // Con signo: A=3, S=4 ⇒ se envía −1 (Shopify baja una pieza).
    mockPanel.getShopifyReviewPreview.mockResolvedValue({ ...VISTA, avoqadoQty: '3' })
    const neg = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })
    expect(neg.cambio).toBe('Shopify 4 → 3, se envía -1')
  })

  it('«usar Avoqado» con una diferencia que no es de piezas enteras: lo dice desde la vista previa, sin token; «usar Shopify» sí se puede', async () => {
    mockPanel.getShopifyReviewPreview.mockResolvedValue({ ...VISTA, avoqadoQty: '2.5' })
    const { call } = await conectar()
    const a = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })
    expect(a).toMatchObject({ ok: false, codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA' })
    expect(a.error).toContain('piezas enteras')
    expect(a.error).toContain('-1.5')
    expect(a.requiresConfirmation).toBeUndefined()
    expect(a.confirmationToken).toBeUndefined()
    const s = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(s).toMatchObject({ requiresConfirmation: true, cambio: 'Avoqado 2.5 → 4' })
    expect(s.confirmationToken).toEqual(expect.any(String))
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('resolver confirmado con el token y los argumentos de la vista previa: aplica, con quién eligió', async () => {
    const { call } = await conectar()
    const { r } = await enDosPasos(call, 'shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(r).toMatchObject({ ok: true, reviewId: 'r1', eleccion: 'SHOPIFY', estado: 'RESUELTO' })
    expect(mockResolve).toHaveBeenCalledWith({
      venueId: 'centro',
      reviewId: 'r1',
      choice: 'SHOPIFY',
      expectedAvoqadoQty: '5',
      expectedShopifyQty: 4,
      staffId: 'dueno',
      ...REVISAR,
    })
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'dueno' }),
      expect.objectContaining({ action: 'MCP_SHOPIFY_REVIEW_RESOLVED', entityId: 'r1', venueId: 'centro' }),
    )
  })

  it('dice los envíos atorados que se descartan, la pausa que se quita y el aviso por quedar en negativo (hz:39ee10e9:D9)', async () => {
    mockPanel.getShopifyReviewPreview.mockResolvedValue({ ...VISTA, shopifyQty: -1, atorados: 2, enPausa: true })
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(p.message).toBe(
      'Las existencias de «Camisa · M» en Avoqado pasan de 5 a -1, como dice Shopify. Se descartan 2 envíos a Shopify que estaban atorados. Su sincronización con Shopify, que estaba en pausa, se reanuda. Quedan existencias en negativo: después se les avisa a dueños y administradores que se vendió dos veces la misma pieza, una vez al día.',
    )
    expect(p).toMatchObject({ enviosAtorados: 2, sincronizacionEnPausa: true, explicacion: p.message })
    expect(r.mensaje).toBe(
      'Las existencias de «Camisa · M» en Avoqado pasaron de 5 a -1, como dice Shopify. Se descartaron 2 envíos que estaban atorados. Su sincronización con Shopify, que estaba en pausa, se reanudó. El aviso de existencias en negativo para dueños y administradores sale aparte, y aquí no se confirma que haya llegado.',
    )
  })

  it('si ya coinciden, dice que sólo se cierra la diferencia', async () => {
    mockPanel.getShopifyReviewPreview.mockResolvedValue({ ...VISTA, shopifyQty: 5 })
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })
    expect(p.message).toBe('Avoqado y Shopify ya coinciden en 5 «Camisa · M»: sólo se cierra la diferencia.')
  })

  it('🔴 si se atora otro envío entre la vista previa y el «sí», no resuelve: pide otra vista previa', async () => {
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    mockPanel.getShopifyReviewPreview.mockResolvedValue({ ...VISTA, atorados: 1 })
    const r = await call('shopify_review_resolve', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
    expect(r).toMatchObject({ ok: false, stale: true })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('🔴 L18 · si las cantidades cambiaron (409), no es un error pelón: pide la vista previa otra vez y no audita', async () => {
    mockResolve.mockRejectedValue(
      new ConflictError('Los números cambiaron desde que los viste: ya se muestran los de ahora', 'SHOPIFY_REVISION_CAMBIO'),
    )
    const { call } = await conectar()
    const { r } = await enDosPasos(call, 'shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    expect(r).toMatchObject({ ok: false, needsInput: true, question: 'Las cantidades cambiaron; pide la vista previa otra vez' })
    expect(r.isError).toBe(false)
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 el token de OTRA sucursal no sirve', async () => {
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    const r = await call('shopify_review_resolve', {
      ...p.confirmationArguments,
      venueId: 'norte',
      confirm: true,
      confirmationToken: p.confirmationToken,
    })
    expect(r).toMatchObject({ needsInput: true, field: 'confirmationToken' })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('🔴 el token de OTRA operación no sirve (el de pedir cuadre no resuelve una diferencia)', async () => {
    const { call } = await conectar()
    const cuadre = await call('shopify_resync', { venueId: 'centro' })
    const r = await call('shopify_review_resolve', {
      venueId: 'centro',
      reviewId: 'r1',
      choice: 'SHOPIFY',
      expectedAvoqadoQty: '5',
      expectedShopifyQty: 4,
      confirm: true,
      confirmationToken: cuadre.confirmationToken,
    })
    expect(r).toMatchObject({ needsInput: true })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('🔴 el token de OTRO usuario no sirve', async () => {
    const dueno = await conectar('dueno')
    const otro = await conectar('otra-persona')
    const p = await dueno.call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    const r = await otro.call('shopify_review_resolve', {
      ...p.confirmationArguments,
      confirm: true,
      confirmationToken: p.confirmationToken,
    })
    expect(r).toMatchObject({ needsInput: true })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('🔴 cambiar a mano una cantidad de la vista previa invalida el token', async () => {
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })
    const r = await call('shopify_review_resolve', {
      ...p.confirmationArguments,
      expectedShopifyQty: 9,
      confirm: true,
      confirmationToken: p.confirmationToken,
    })
    expect(r).toMatchObject({ needsInput: true })
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('🔴 confirmar sin token no aplica nada (ninguna de las cuatro escrituras)', async () => {
    const { call } = await conectar()
    const sinToken = [
      call('shopify_review_resolve', {
        venueId: 'centro',
        reviewId: 'r1',
        choice: 'SHOPIFY',
        expectedAvoqadoQty: '5',
        expectedShopifyQty: 4,
        confirm: true,
      }),
      call('shopify_resync', { venueId: 'centro', confirm: true }),
      call('shopify_connect_apply', { venueId: 'centro', confirm: true }),
      call('shopify_disconnect', { venueId: 'centro', confirm: true }),
    ]
    for (const r of await Promise.all(sinToken)) expect(r).toMatchObject({ needsInput: true, field: 'confirmationToken' })
    expect(mockResolve).not.toHaveBeenCalled()
    expect(mockPanel.requestShopifyResync).not.toHaveBeenCalled()
    expect(mockPidio).not.toHaveBeenCalled()
    expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
  })

  it('pedir cuadre en dos pasos: primero explica, luego programa', async () => {
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_resync', { venueId: 'centro' })
    expect(p).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(r).toMatchObject({ ok: true, programado: true })
    expect(mockPanel.requestShopifyResync).toHaveBeenCalledTimes(1)
    expect(mockPanel.requestShopifyResync).toHaveBeenCalledWith({ venueId: 'centro', staffId: 'dueno' })
  })

  it('pedir cuadre con la conexión sin activar (409 SHOPIFY_NO_ACTIVA): lo dice en claro, sin error y sin auditar', async () => {
    mockPanel.requestShopifyResync.mockRejectedValue(new ConflictError('texto del servicio', 'SHOPIFY_NO_ACTIVA'))
    const { call } = await conectar()
    const { r } = await enDosPasos(call, 'shopify_resync', { venueId: 'centro' })
    expect(r).toMatchObject({ ok: false, codigo: 'SHOPIFY_NO_ACTIVA' })
    expect(r.error).toMatch(/no está activa/)
    expect(r.error).toContain('shopify_status')
    expect(r.texto).toBeUndefined() // JSON de la herramienta, no el mensaje crudo de una excepción
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('un error de negocio de Shopify (código SHOPIFY_*) vuelve como ok:false con su texto; uno ajeno sigue lanzando', async () => {
    const { call } = await conectar()
    const { r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro' }, () =>
      mockConnect.requestApplyShopifyConnect.mockRejectedValue(
        new ConflictError('La vista previa todavía no está lista, o ya se aplicó', 'SHOPIFY_NO_EN_REVISION'),
      ),
    )
    expect(r).toMatchObject({
      ok: false,
      codigo: 'SHOPIFY_NO_EN_REVISION',
      error: 'La vista previa todavía no está lista, o ya se aplicó',
    })
    expect(r.texto).toBeUndefined()
    expect(mockAudit).not.toHaveBeenCalled()

    alAplicar()
    const { r: ajeno } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro' }, () =>
      mockConnect.requestApplyShopifyConnect.mockRejectedValue(new Error('boom interno')),
    )
    // Lanzado: aquí no hay instrumento, así que el SDK entrega el mensaje crudo (en producción `instrumentTools` lo sanea).
    expect(ajeno).toMatchObject({ isError: true, texto: expect.stringContaining('boom interno') })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('una diferencia que ya no existe en la vista previa de resolver: el error de negocio vuelve como ok:false', async () => {
    mockPanel.getShopifyReviewPreview.mockRejectedValue(
      new NotFoundError('No encontré esa diferencia en este negocio.', 'SHOPIFY_REVISION_NO_EXISTE'),
    )
    const { call } = await conectar()
    const p = await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'nope', choice: 'SHOPIFY' })
    expect(p).toMatchObject({ ok: false, codigo: 'SHOPIFY_REVISION_NO_EXISTE', error: 'No encontré esa diferencia en este negocio.' })
    expect(p.confirmationToken).toBeUndefined()
  })

  it('aplicar la conexión en dos pasos: la vista previa enseña el resumen; confirmado, pide aplicar y lo audita', async () => {
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro' })
    expect(p).toMatchObject({ ok: false, requiresConfirmation: true, resumen: RESUMEN })
    expect(mockConnect.getConnectReview).toHaveBeenCalledWith({ venueId: 'centro', offset: 0, limit: 1, filtro: 'TODOS' })
    expect(r).toMatchObject({ ok: true, solicitado: true })
    expect(mockPidio).toHaveBeenCalledTimes(1)
    expect(p.confirmationArguments).toEqual({ venueId: 'centro', expectedSourceFingerprint: HUELLA })
    expect(mockPidio).toHaveBeenCalledWith({ venueId: 'centro', staffId: 'dueno', expected: ESPERADA, ...REVISAR })
    expect(mockAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'MCP_SHOPIFY_CONNECT_APPLIED', venueId: 'centro' }),
    )
  })

  it.each(['IMPORTANDO', 'APLICANDO', 'ACTIVA', 'PAUSADA', 'REVOCADA'])(
    'aplicar con la conexión en %s: lo dice en claro, sin token ni resumen',
    async estado => {
      mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: { ...CONEXION, estado } })
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro' })
      expect(p).toMatchObject({ ok: false, estado, error: expect.stringMatching(/.{25,}/) })
      expect(p.requiresConfirmation).toBeUndefined()
      expect(p.confirmationToken).toBeUndefined()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
      expect(mockPidio).not.toHaveBeenCalled()
    },
  )

  it('aplicar un local sin tienda conectada: lo dice y no pide confirmación', async () => {
    mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: null })
    const { call } = await conectar()
    const p = await call('shopify_connect_apply', { venueId: 'centro' })
    expect(p).toMatchObject({ ok: false, error: 'Este local no tiene una tienda Shopify conectada.' })
    expect(p.confirmationToken).toBeUndefined()
    expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
  })

  it('🔴 aplicar con el token de OTRA sucursal no aplica nada', async () => {
    const { call } = await conectar()
    const p = await call('shopify_connect_apply', { venueId: 'centro' })
    const r = await call('shopify_connect_apply', { venueId: 'norte', confirm: true, confirmationToken: p.confirmationToken })
    expect(r).toMatchObject({ needsInput: true })
    expect(mockPidio).not.toHaveBeenCalled()
  })

  it('desconectar en dos pasos y SIN candado de plan: quien lo perdió siempre puede salir', async () => {
    mockAccess.mockResolvedValue(false)
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_disconnect', { venueId: 'centro' })
    expect(p).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      tienda: 'mi-tienda.myshopify.com',
      ubicacion: 'Tienda México',
      cambiosEnCamino: 2,
      porRevisar: 3,
    })
    expect(p.explicacion).toContain('«Por revisar»')
    // La confirmación queda atada a la tienda y la ubicación que se vieron.
    expect(p.confirmationArguments).toEqual({ venueId: 'centro', expectedSourceFingerprint: HUELLA })
    expect(r).toMatchObject({ ok: true, desconectada: true })
    expect(mockConnect.disconnectShopify).toHaveBeenCalledWith({ venueId: 'centro', staffId: 'dueno', expected: ESPERADA })
    expect(mockAccess).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'MCP_SHOPIFY_DISCONNECTED', venueId: 'centro' }),
    )
  })

  it.each([
    ['la tienda', { shopDomain: 'otra-tienda.myshopify.com' }],
    ['la ubicación', { locationName: 'Bodega Norte' }],
  ])(
    '🔴 desconectar: si cambió %s entre la vista previa y la confirmación, pide otra vista previa y no desconecta',
    async (_que, cambio) => {
      const { call } = await conectar()
      const p = await call('shopify_disconnect', { venueId: 'centro' })
      mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: { ...CONEXION, ...cambio } })
      const r = await call('shopify_disconnect', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, needsInput: true })
      expect(r.question).toContain('otra vez')
      expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    },
  )

  it.each(['shopify_connect_apply', 'shopify_disconnect'])(
    '🔴 P2-4 · %s: desconectar y reconectar a la MISMA tienda y ubicación (otra generación) invalida la confirmación vieja',
    async herramienta => {
      const { call } = await conectar()
      const p = await call(herramienta, { venueId: 'centro' })
      expect(p.confirmationArguments.expectedSourceFingerprint).toBe(HUELLA)
      // Mientras tanto: alguien desconectó y volvió a conectar la misma tienda y ubicación; la nueva espera aplicarse.
      mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: { ...CONEXION, generation: 2 } })
      const r = await call(herramienta, { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, needsInput: true })
      expect(r.question).toContain('otra vez')
      expect(mockPidio).not.toHaveBeenCalled()
      expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    },
  )

  it.each(['shopify_connect_apply', 'shopify_disconnect'])(
    '🔴 P2-4 · %s: si la conexión cambia entre leerla y escribir, el 409 del servicio pide otra vista previa y no audita',
    async herramienta => {
      const cambio = new ConflictError('La conexión con Shopify cambió desde la vista previa', 'SHOPIFY_CONEXION_CAMBIO')
      const { call } = await conectar()
      const { r } = await enDosPasos(call, herramienta, { venueId: 'centro' }, () => {
        mockConnect.requestApplyShopifyConnect.mockRejectedValue(cambio)
        mockConnect.disconnectShopify.mockRejectedValue(cambio)
      })
      expect(r).toMatchObject({ ok: false, needsInput: true })
      expect(r.question).toContain('otra vez')
      expect(mockAudit).not.toHaveBeenCalled()
    },
  )

  it('desconectar: si la tienda ya no está al confirmar, lo dice y no llama al servicio', async () => {
    const { call } = await conectar()
    const p = await call('shopify_disconnect', { venueId: 'centro' })
    mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: null })
    const r = await call('shopify_disconnect', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
    expect(r).toMatchObject({ ok: false, error: 'Este local no tiene una tienda Shopify conectada.' })
    expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
  })

  it('🔴 la huella de la tienda es parte del token: cambiarla a mano lo invalida', async () => {
    const { call } = await conectar()
    const p = await call('shopify_disconnect', { venueId: 'centro' })
    const r = await call('shopify_disconnect', {
      venueId: 'centro',
      expectedSourceFingerprint: 'otra|cosa',
      confirm: true,
      confirmationToken: p.confirmationToken,
    })
    expect(r).toMatchObject({ needsInput: true, field: 'confirmationToken' })
    expect(mockConnect.disconnectShopify).not.toHaveBeenCalled()
  })

  it('desconectar con un nombre de ubicación larguísimo: la huella (tienda|ubicación) cabe en el campo y la confirmación pasa', async () => {
    // `locationName` no tiene tope en Shopify: una huella de 600+ caracteres tiene que pasar la validación (era max(300)).
    mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: { ...CONEXION, locationName: 'B'.repeat(600) } })
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_disconnect', { venueId: 'centro' })
    expect(p.confirmationArguments.expectedSourceFingerprint.length).toBeGreaterThan(600)
    expect(r).toMatchObject({ ok: true, desconectada: true })
    expect(mockConnect.disconnectShopify).toHaveBeenCalledWith({ venueId: 'centro', staffId: 'dueno', expected: ESPERADA })
  })

  it('desconectar cuando ya no había nada que desconectar (otra persona se adelantó): lo dice y no audita', async () => {
    mockConnect.disconnectShopify.mockResolvedValue({ desconectada: false })
    const { call } = await conectar()
    const { r } = await enDosPasos(call, 'shopify_disconnect', { venueId: 'centro' })
    expect(r).toMatchObject({ ok: true, desconectada: false })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('desconectar un local sin tienda conectada: lo dice y no pide confirmación', async () => {
    mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: null })
    const { call } = await conectar()
    const p = await call('shopify_disconnect', { venueId: 'centro' })
    expect(p).toMatchObject({ ok: false, error: 'Este local no tiene una tienda Shopify conectada.' })
    expect(p.confirmationToken).toBeUndefined()
  })

  describe('L2 · el candado de plan es el de una función en piloto, no un anuncio de venta', () => {
    it('sin el conector, resolver, cuadrar y aplicar lo dicen y ni muestran la vista previa', async () => {
      mockAccess.mockResolvedValue(false)
      const { call } = await conectar()
      for (const [name, args] of [
        ['shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' }],
        ['shopify_resync', { venueId: 'centro' }],
        ['shopify_connect_apply', { venueId: 'centro' }],
      ] as const) {
        expect(await call(name, args)).toMatchObject({ ok: false, planRequired: true, error: PILOTO })
      }
      expect(mockAccess).toHaveBeenCalledWith('centro', 'SHOPIFY_INTEGRATION')
      expect(mockPanel.getShopifyReviewPreview).not.toHaveBeenCalled()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
    })

    it('🔴 el texto de la negativa (el de la función real, con el resolvedor simulado) no promete ni «plan» ni «Premium»', async () => {
      mockAccess.mockResolvedValue(false)
      const { call } = await conectar()
      const textos = [
        (await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })).error,
        (await call('shopify_resync', { venueId: 'centro' })).error,
        (await call('shopify_connect_apply', { venueId: 'centro' })).error,
      ]
      for (const t of textos) {
        expect(t).toContain('piloto por invitación')
        expect(t).not.toMatch(/plan|premium|suscri|compr|pagar|subir/i)
      }
    })

    it('🔴 SHOPIFY_SIN_PLAN que viene del servicio se dice con el texto de piloto del MCP, diga lo que diga el servicio', async () => {
      const deServicio = (m: string) => new ForbiddenError(m, 'SHOPIFY_SIN_PLAN')
      // El texto de hoy del servicio (M2) y uno cualquiera: manda el código, nunca el mensaje.
      mockResolve.mockRejectedValue(deServicio('El conector con Shopify no está activo en esta sucursal (piloto por invitación).'))
      const { call } = await conectar()
      const resolver = (await enDosPasos(call, 'shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'SHOPIFY' })).r
      const aplicar = (
        await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro' }, () =>
          mockConnect.requestApplyShopifyConnect.mockRejectedValue(deServicio('texto que el MCP no debe repetir')),
        )
      ).r
      for (const r of [resolver, aplicar]) {
        expect(r).toMatchObject({ ok: false, planRequired: true, error: PILOTO })
        expect(r.codigo).toBeUndefined()
      }
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('🔴 ninguna descripción, vista previa ni negativa de Shopify habla de «plan» ni «Premium»', async () => {
      const PROHIBIDO = /\bplan\b|premium|actívalo|suscri/i
      const { client, call } = await conectar()
      const tools = (await client.listTools()).tools.filter(x => x.name.startsWith('shopify_'))
      expect(tools).toHaveLength(8)
      for (const t of tools) expect(`${t.name}: ${t.description ?? ''}`).not.toMatch(PROHIBIDO)
      const cadenas = (r: Record<string, unknown>) => Object.values(r).filter((v): v is string => typeof v === 'string')
      const salidas: Array<Record<string, unknown>> = []
      // Vistas previas (la del cuadre habla de cuándo corre).
      salidas.push(await call('shopify_resync', { venueId: 'centro' }))
      salidas.push(await call('shopify_connect_apply', { venueId: 'centro' }))
      salidas.push(await call('shopify_disconnect', { venueId: 'centro' }))
      // Negativa del candado.
      mockAccess.mockResolvedValue(false)
      salidas.push(await call('shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' }))
      salidas.push(await call('shopify_resync', { venueId: 'centro' }))
      salidas.push(await call('shopify_connect_apply', { venueId: 'centro' }))
      expect(salidas.every(x => cadenas(x).length > 0)).toBe(true)
      for (const x of salidas) for (const c of cadenas(x)) expect(c).not.toMatch(PROHIBIDO)
    })

    it('con el conector concedido pasa el candado y el resolvedor se pregunta por el local pedido', async () => {
      const { call } = await conectar()
      await call('shopify_resync', { venueId: 'norte' })
      expect(mockAccess).toHaveBeenCalledWith('norte', 'SHOPIFY_INTEGRATION')
    })
  })

  it('«usar Avoqado» con el envío pendiente lo dice así', async () => {
    mockResolve.mockResolvedValue({ estado: 'ENVIO_PENDIENTE' })
    const { call } = await conectar()
    const { p, r } = await enDosPasos(call, 'shopify_review_resolve', { venueId: 'centro', reviewId: 'r1', choice: 'AVOQADO' })
    expect(p.quedara).toBe('5')
    expect(r).toMatchObject({
      ok: true,
      estado: 'ENVIO_PENDIENTE',
      mensaje: 'Quedó por mandarse a Shopify sumar 1 «Camisa · M», para que pase de 4 a 5 como dice Avoqado. Tarda unos segundos.',
    })
  })

  describe('D1: elegir por producto al aplicar', () => {
    const VISTA_CONEXION = { linkId: 'link1', generation: 1, tokenVersion: 1 }
    const FILA = {
      variantLinkId: 'vl1',
      productId: 'p1',
      name: 'Camisa · M',
      sku: 'CAM-M',
      avoqadoQty: '5',
      shopifyQty: 6,
      nuevo: false,
      quedara: '6',
      requiereDecision: true,
      eleccion: null,
    }
    const ELECCION = { variantLinkId: 'vl1', choice: 'AVOQADO' }
    const VISTA_ELECCION = { variantLinkId: 'vl1', choice: 'AVOQADO', expectedAvoqadoQty: '5', expectedShopifyQty: 6 }
    const conFilas = (filas: unknown[], porDecidir: number) => {
      mockFilas = filas
      return mockConnect.getConnectReview.mockResolvedValue({
        items: filas,
        total: filas.length,
        nextOffset: null,
        resumen: { ...RESUMEN, porDecidir },
        conexion: VISTA_CONEXION,
      })
    }

    it('la vista previa enseña «actual → nuevo» por producto y ata elecciones y cantidades vistas; al confirmar guarda (con la conexión vista) y aplica', async () => {
      conFilas([FILA], 1)
      alGuardar(1, 0)
      const { call } = await conectar()
      const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p.message).toBe(
        '«Camisa · M»: Shopify pasa de 6 a 5, como dice Avoqado. La conexión se aplica en los próximos minutos, producto por producto: los nuevos toman el número que tenga Shopify en ese momento, con lo que haya entrado y salido en Avoqado mientras se conectaba. En los que ya tenías, si antes de llegar a uno cambian sus números y hace falta elegir otra vez, ahí se detiene: lo ya aplicado se queda así. Desde ahí, cada venta o devolución se refleja en los dos lados.',
      )
      expect(r.mensaje).toBe(
        'Se guardó 1 elección y ya se está aplicando la conexión: las existencias se ponen por partes en los próximos minutos.',
      )
      expect(mockConnect.getConnectReview).toHaveBeenCalledWith({ venueId: 'centro', offset: 0, limit: 50, filtro: 'TODOS', ids: ['vl1'] })
      expect(p).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        faltanPorDecidir: 0,
        cambios: [
          { producto: 'Camisa · M', eleccion: 'AVOQADO', avoqado: '5', shopify: 6, cambio: 'Shopify 6 → 5 (Avoqado se queda en 5)' },
        ],
      })
      expect(p.confirmationArguments).toEqual({
        venueId: 'centro',
        elecciones: [ELECCION],
        expectedElecciones: [VISTA_ELECCION],
        expectedSourceFingerprint: HUELLA,
      })
      expect(r).toMatchObject({ ok: true, solicitado: true })
      expect(mockGuardo).toHaveBeenCalledWith({
        venueId: 'centro',
        staffId: 'dueno',
        vista: VISTA_CONEXION,
        elecciones: [VISTA_ELECCION],
        ...REVISAR,
      })
      expect(mockPidio).toHaveBeenCalledWith({ venueId: 'centro', staffId: 'dueno', expected: ESPERADA, ...REVISAR })
      expect(mockAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'MCP_SHOPIFY_CONNECT_CHOICES_SAVED' }))
    })

    it('«Shopify» enseña cómo queda Avoqado', async () => {
      conFilas([{ ...FILA, avoqadoQty: '4', quedara: '5' }], 1)
      alGuardar(1, 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [{ variantLinkId: 'vl1', choice: 'SHOPIFY' }] })
      expect(p.cambios[0].cambio).toBe('Avoqado 4 → 5')
      expect(p.message).toContain(
        '«Camisa · M»: Avoqado pasa de 4 a 5, lo de Shopify con lo que entró y salió en Avoqado mientras se conectaba.',
      )
    })

    it('«en todos»: dice cuántos son, enseña hasta 50 y, al confirmar, guarda para todos los que faltan y aplica', async () => {
      conFilas([FILA], 30)
      alGuardar(30, 0)
      const { call } = await conectar()
      const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro', todos: 'SHOPIFY' })
      expect(p).toMatchObject({
        requiresConfirmation: true,
        todos: 'SHOPIFY',
        faltanPorDecidir: 30,
        cambios: [{ cambio: 'Avoqado 5 → 6' }],
      })
      expect(mockConnect.getConnectReview).toHaveBeenCalledWith({ venueId: 'centro', offset: 0, limit: 1, filtro: 'TODOS' })
      expect(p.message).toContain(
        'En los 30 productos que faltan por elegir se queda el número de Shopify. Aquí van 1 uno por uno: antes de decir que sí, pide ver los otros 29.',
      )
      expect(r).toMatchObject({ ok: true, solicitado: true })
      expect(mockGuardo).toHaveBeenCalledWith({
        venueId: 'centro',
        staffId: 'dueno',
        vista: VISTA_CONEXION,
        todos: 'SHOPIFY',
        ...REVISAR,
      })
    })

    it('🔴 «en todos»: si el conjunto cambia entre la vista previa y el «sí» (otro producto, otro número), no guarda ni aplica', async () => {
      conFilas([FILA], 30)
      alGuardar(30, 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', todos: 'SHOPIFY' })
      alGuardar(30, 0, 31)
      const r = await call('shopify_connect_apply', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, stale: true })
      expect(mockGuardo).not.toHaveBeenCalled()
      expect(mockPidio).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('🔴 si cambia justo al guardar, el servicio se detiene: no guarda, y lo dice', async () => {
      conFilas([FILA], 1)
      alGuardar(1, 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      // El ensayo al confirmar todavía ve lo mismo; al guardar ya es otra cosa.
      mockConnect.saveConnectChoices.mockImplementationOnce(async (i: any) => i.revisar({ ...queda(1), guardadas: 1, nuevas: 1 }))
      mockConnect.saveConnectChoices.mockImplementationOnce(async (i: any) => i.revisar({ ...queda(2), guardadas: 1, nuevas: 1 }))
      const r = await call('shopify_connect_apply', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, stale: true })
      expect(mockPidio).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('«en todos» con «Avoqado»: los que tienen decimales se quedan por elegir, y dice que por eso no se aplica', async () => {
      conFilas([FILA, { ...FILA, variantLinkId: 'vl2', name: 'Queso', avoqadoQty: '2.5' }], 2)
      alGuardar(1, 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', todos: 'AVOQADO' })
      expect(p.cambios).toHaveLength(1)
      expect(p.message).toBe(
        '«Camisa · M»: Shopify pasa de 6 a 5, como dice Avoqado. 1 producto se queda por elegir, porque en Avoqado tiene decimales y Shopify sólo cuenta piezas enteras: por ahora sólo se guarda y no se aplica nada.',
      )
    })

    it('«en todos» con «Avoqado» y puros decimales: no hay nada que confirmar, y dice por qué', async () => {
      conFilas([{ ...FILA, avoqadoQty: '2.5' }], 1)
      alGuardar(0, 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', todos: 'AVOQADO' })
      expect(p).toMatchObject({ ok: false, codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA', error: expect.stringContaining('decimales') })
      expect(p.confirmationToken).toBeUndefined()
    })

    it('🔴 si las elecciones se guardan pero aplicar ya no se puede, dice las dos cosas', async () => {
      conFilas([FILA], 1)
      alGuardar(1, 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      mockConnect.requestApplyShopifyConnect.mockRejectedValue(new ConflictError('Falta elegir en 1 producto', 'SHOPIFY_FALTAN_DECISIONES'))
      const r = await call('shopify_connect_apply', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({
        ...{ ok: true, guardadas: 1, aplicado: false },
        mensaje: 'Se guardó 1 elección, pero la conexión no se aplicó: Falta elegir en 1 producto',
      })
    })

    it('si todavía faltan decisiones: guarda las que vienen, NO aplica, y lo dice', async () => {
      conFilas([FILA], 4)
      alGuardar(1, 3)
      const { call } = await conectar()
      const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p).toMatchObject({ faltanPorDecidir: 3 })
      expect(p.message).toBe(
        '«Camisa · M»: Shopify pasa de 6 a 5, como dice Avoqado. Todavía faltan 3 productos por elegir: por ahora sólo se guarda y no se aplica nada.',
      )
      expect(r.mensaje).toBe('Se guardó 1 elección. Todavía faltan 3 productos por elegir, así que no se aplicó nada.')
      expect(r).toMatchObject({ ok: true, aplicado: false, faltanPorDecidir: 3, guardadas: 1 })
      expect(mockPidio).not.toHaveBeenCalled()
    })

    it('«todos» sin nada por elegir: la vista previa lo dice con todas sus letras y, al confirmar, aplica como siempre', async () => {
      conFilas([], 0)
      alGuardar(0, 0)
      const { call } = await conectar()
      const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro', todos: 'AVOQADO' })
      expect(p).toMatchObject({ ok: false, requiresConfirmation: true })
      expect(p.explicacion).toContain('No falta ningún producto por elegir.')
      expect(p.faltanPorDecidir).toBeUndefined()
      // Lo demás no cambia: se firma igual y aplica; un guardado que no encontró a nadie no se audita.
      expect(r).toMatchObject({ ok: true, solicitado: true })
      expect(mockAudit.mock.calls.map(c => c[1].action)).toEqual(['MCP_SHOPIFY_CONNECT_APPLIED'])
    })

    it('sin «todos» y sin nada por elegir: la explicación de siempre, sin hablar de «todos»', async () => {
      conFilas([], 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro' })
      expect(p).toMatchObject({ ok: false, requiresConfirmation: true })
      expect(p.message).toBe(
        'La conexión se aplica en los próximos minutos, producto por producto: los nuevos toman el número que tenga Shopify en ese momento, con lo que haya entrado y salido en Avoqado mientras se conectaba. En los que ya tenías, si antes de llegar a uno cambian sus números y hace falta elegir otra vez, ahí se detiene: lo ya aplicado se queda así. Desde ahí, cada venta o devolución se refleja en los dos lados.',
      )
    })

    it('🔴 P2-b · sin «todos», sin faltantes y con una elección «Avoqado» vigente: NO dice que cada producto tomará Shopify', async () => {
      conFilas([{ ...FILA, eleccion: 'AVOQADO' }], 0)
      alAplicar(1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro' })
      expect(p).toMatchObject({ ok: false, requiresConfirmation: true, cambios: [{ producto: 'Camisa · M', eleccion: 'AVOQADO' }] })
      expect(p.message).toContain(
        'Se aplica lo que ya estaba elegido en 1 producto: «Camisa · M»: Shopify pasa de 6 a 5, como dice Avoqado. La conexión',
      )
    })

    it('🔴 P2-b · con «todos», nada por elegir y una elección «Avoqado» vigente: conserva el prefijo y dice que se respeta lo guardado', async () => {
      conFilas([{ ...FILA, eleccion: 'AVOQADO' }], 0)
      alGuardar(0, 0, 1)
      const { call } = await conectar()
      const { p, r } = await enDosPasos(call, 'shopify_connect_apply', { venueId: 'centro', todos: 'SHOPIFY' })
      expect(p.explicacion).toContain('No falta ningún producto por elegir. ')
      expect(p.explicacion).toContain(
        'También se aplica lo que ya estaba elegido en 1 producto: «Camisa · M»: Shopify pasa de 6 a 5, como dice Avoqado.',
      )
      expect(r).toMatchObject({ ok: true, solicitado: true })
    })

    it('lo que falta después lo dice el servicio, que cuenta lo ya elegido: con un producto ya elegido entre los que se mandan, no baja de más', async () => {
      const YA_ELEGIDA = { ...FILA, variantLinkId: 'vl2', name: 'Camisa · L', sku: 'CAM-L', eleccion: 'SHOPIFY' }
      conFilas([FILA, YA_ELEGIDA], 5)
      alGuardar(2, 4)
      const { call } = await conectar()
      const args = { venueId: 'centro', elecciones: [ELECCION, { variantLinkId: 'vl2', choice: 'AVOQADO' }] }
      const p = await call('shopify_connect_apply', args)
      expect(p.faltanPorDecidir).toBe(4)
      expect(p.message).toContain('Todavía faltan 4 productos por elegir: por ahora sólo se guarda y no se aplica nada.')
      alGuardar(2, 0)
      expect((await call('shopify_connect_apply', args)).message).toContain('La conexión se aplica en los próximos minutos')
    })

    it('sin elecciones y con productos por decidir: no ofrece confirmar, pide elegir', async () => {
      conFilas([], 2)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro' })
      expect(p).toMatchObject({ ok: false, needsInput: true, faltanPorDecidir: 2 })
      expect(p.confirmationToken).toBeUndefined()
    })

    it('elecciones y todos a la vez, o un producto que ya no pide elegir: pide aclarar, sin firmar nada', async () => {
      conFilas([{ ...FILA, requiereDecision: false }], 0)
      const { call } = await conectar()
      expect(await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION], todos: 'AVOQADO' })).toMatchObject({
        needsInput: true,
      })
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p).toMatchObject({ ok: false, needsInput: true })
      expect(p.confirmationToken).toBeUndefined()
    })

    it('«Avoqado» con decimales: lo dice de entrada y no firma nada', async () => {
      conFilas([{ ...FILA, avoqadoQty: '2.5', quedara: '4' }], 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p).toMatchObject({ ok: false, codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA' })
      expect(p.confirmationToken).toBeUndefined()
    })

    it('🔴 P2-a · «Avoqado» con 4.5 y 0.5 pendientes (la diferencia sale entera, −1): lo dice de entrada, con el porqué, y no firma nada', async () => {
      // A 4.5, S 6, pendiente −0.5 ⇒ quedará 5.5 y A − quedará = −1 (entera), pero el mensajero rechaza el pendiente decimal.
      conFilas([{ ...FILA, avoqadoQty: '4.5', quedara: '5.5' }], 1)
      alGuardar(1, 0)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p).toMatchObject({ ok: false, codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA' })
      expect(p.error).toContain('decimales')
      expect(p.error).toContain('Camisa · M')
      expect(p.confirmationToken).toBeUndefined()
      // «Shopify» con el mismo producto sí se puede.
      const s = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [{ ...ELECCION, choice: 'SHOPIFY' }] })
      expect(s).toMatchObject({ requiresConfirmation: true })
    })

    it('P2-a · Avoqado entero pero con un pendiente decimal (la diferencia no es entera): también se niega, nombrando la diferencia', async () => {
      conFilas([{ ...FILA, avoqadoQty: '5', quedara: '5.5' }], 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      expect(p).toMatchObject({ ok: false, codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA' })
      expect(p.error).toContain('diferencia')
      expect(p.confirmationToken).toBeUndefined()
    })

    it('🔴 cambiar una cantidad firmada invalida la confirmación y no se guarda nada', async () => {
      conFilas([FILA], 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      const alterados = { ...p.confirmationArguments, expectedElecciones: [{ ...VISTA_ELECCION, expectedAvoqadoQty: '4' }] }
      const r = await call('shopify_connect_apply', { ...alterados, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, needsInput: true, field: 'confirmationToken' })
      expect(mockGuardo).not.toHaveBeenCalled()
    })

    it('🔴 P1-2: reautorizar entre la vista previa y el confirm cambia la huella: no se guarda ni se aplica', async () => {
      conFilas([FILA], 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION] })
      mockOverview.getShopifyOverview.mockResolvedValue({ planActive: true, connection: { ...CONEXION, tokenVersion: 2 } })
      const r = await call('shopify_connect_apply', { ...p.confirmationArguments, confirm: true, confirmationToken: p.confirmationToken })
      expect(r).toMatchObject({ ok: false, needsInput: true })
      expect(mockGuardo).not.toHaveBeenCalled()
      expect(mockPidio).not.toHaveBeenCalled()
    })

    it('las descripciones hablan de elegir, sin comillas invertidas ni nombres internos', async () => {
      const { client } = await conectar()
      const d = new Map((await client.listTools()).tools.map(t => [t.name, t.description ?? '']))
      expect(d.get('shopify_connect_preview')).toContain('requiereDecision')
      expect(d.get('shopify_connect_preview')).toContain('porDecidir')
      expect(d.get('shopify_connect_apply')).toContain('sin preselección')
      expect(d.get('shopify_connect_apply')).toContain('todos')
      // Un producto que ya coincide no «toma» el número de Shopify: si deja de coincidir, se detiene (Codex dinero r3 #4).
      expect(d.get('shopify_connect_apply')).toContain('los que ya coinciden se quedan como están')
      expect(d.get('shopify_connect_apply')).toContain('ahí se detiene')
      expect(d.get('shopify_connect_apply')).toContain('con lo que haya entrado y salido en Avoqado mientras se conectaba, y los que ya')
      for (const n of ['shopify_connect_preview', 'shopify_connect_apply']) expect(d.get(n)).not.toContain('`')
    })

    it('un producto repetido en elecciones: pide mandarlo una sola vez, sin firmar nada ni consultar la vista previa', async () => {
      conFilas([FILA], 1)
      const { call } = await conectar()
      const p = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [ELECCION, { ...ELECCION, choice: 'SHOPIFY' }] })
      expect(p).toMatchObject({ ok: false, needsInput: true })
      expect(p.confirmationToken).toBeUndefined()
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
    })

    it('la forma de las elecciones es la del cuerpo de guardar (una sola fuente): lista vacía o más de 50 se rechazan en español sin llamar a nada', async () => {
      const { call } = await conectar()
      const vacia = await call('shopify_connect_apply', { venueId: 'centro', elecciones: [] })
      expect(vacia.isError).toBe(true)
      expect(vacia.texto).toContain('Elige al menos un producto')
      const muchas = Array.from({ length: 51 }, (_, n) => ({ variantLinkId: `vl${n}`, choice: 'SHOPIFY' }))
      expect((await call('shopify_connect_apply', { venueId: 'centro', elecciones: muchas })).texto).toContain(
        'Máximo 50 productos por vez',
      )
      expect(mockConnect.getConnectReview).not.toHaveBeenCalled()
      expect(mockGuardo).not.toHaveBeenCalled()
    })
  })
})
