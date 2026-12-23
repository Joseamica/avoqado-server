// Tool `kitchen_ticket_history` (hz:nube0000:na45839e): dice en texto la misma lectura que el DASHBOARD; no calcula nada por su cuenta.
import { registerKitchenHistoryTools } from '../../../src/mcp/tools/kitchenHistory'
import type { McpScope } from '../../../src/mcp/scope'
import { BadRequestError } from '../../../src/errors/AppError'

const mockLeer = jest.fn()
const mockAcceso = jest.fn()
const mockFrase = jest.fn()
const mockVenue = jest.fn()
let descripcion = ''
jest.mock('@/services/dashboard/historialDeCocina.service', () => ({
  leerHistorialDeCocina: (...a: unknown[]) => mockLeer(...(a as [])),
}))
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: (...a: unknown[]) => mockAcceso(...(a as [])) }))
jest.mock('@/mcp/planGate', () => ({ fraseDelCandado: (...a: unknown[]) => mockFrase(...(a as [])) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUniqueOrThrow: (...a: unknown[]) => mockVenue(...(a as [])) } },
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (perm: string, v: string) => {
      if (v === 'no-perm') throw new Error(`Forbidden: missing ${perm}`)
    },
  }),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = async (args: Record<string, unknown>) => JSON.parse((await handlers.get('kitchen_ticket_history')!(args, {})).content[0].text)

beforeAll(() => {
  const tool = (...a: unknown[]) => {
    descripcion = a[1] as string
    handlers.set(a[0] as string, a[a.length - 1] as never)
  }
  registerKitchenHistoryTools({ tool } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockAcceso.mockResolvedValue(true)
  mockVenue.mockResolvedValue({ timezone: 'America/Mexico_City' })
})

/** 14:00 en la Ciudad de México. */
const ENTRO = new Date('2026-12-10T20:00:00Z')
const despues = (s: number) => new Date(ENTRO.getTime() + s * 1000)

const comanda = (c: Record<string, unknown>) => ({
  id: 'k1',
  orderId: 'o1',
  folio: 'F-1',
  cuenta: 'Mesa 5',
  sePidioEn: null,
  tipo: 'DINE_IN',
  estacion: 'Cocina',
  entro: ENTRO,
  estado: 'LISTA',
  lista: despues(840),
  segundos: 840,
  deGolpe: false,
  productos: [],
  ...c,
})

const lectura = (l: Record<string, unknown> = {}) => ({
  from: new Date('2026-12-10T10:00:00Z'),
  to: new Date('2026-12-11T09:59:59.999Z'),
  conPantalla: true,
  estaciones: [{ id: 'est-1', name: 'Cocina' }],
  resumen: { comandas: 1, listas: 1, canceladas: 0, enCocina: 0, enPapel: 0, sinMarcar: 0, deGolpe: 0, tiempoTipico: null },
  rows: [],
  pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
  ...l,
})

describe('kitchen_ticket_history (read)', () => {
  it('rechaza un negocio fuera de alcance o sin reports:read, sin leer nada', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    await expect(call({ venueId: 'no-perm' })).rejects.toThrow('reports:read')
    expect(mockAcceso).not.toHaveBeenCalled()
    expect(mockLeer).not.toHaveBeenCalled()
  })

  it('sin plan contesta planRequired con la frase del candado, sin leer el historial', async () => {
    mockAcceso.mockResolvedValue(false)
    mockFrase.mockResolvedValue('la frase del candado')
    expect(await call({ venueId: 'v1' })).toEqual({ ok: false, planRequired: true, error: 'la frase del candado' })
    expect(mockAcceso).toHaveBeenCalledWith('v1', 'KITCHEN_DISPLAY')
    const [code, venueId, frases] = mockFrase.mock.calls[0]
    expect([code, venueId]).toEqual(['KITCHEN_DISPLAY', 'v1'])
    expect([frases.conPlan('X'), frases.retirada, frases.escribenos]).toEqual([
      'El historial de cocina viene con la pantalla de cocina, en el plan X.',
      'El historial de cocina ya no se incluye en los planes.',
      'El historial de cocina no viene en tu plan. Escríbenos para agregarlo.',
    ])
    expect(mockLeer).not.toHaveBeenCalled()
  })

  it('pasa los filtros con el día de negocio y dice las horas del negocio y las duraciones en texto', async () => {
    mockLeer.mockResolvedValueOnce(
      lectura({
        resumen: {
          comandas: 5,
          listas: 3,
          canceladas: 0,
          enCocina: 0,
          enPapel: 1,
          sinMarcar: 1,
          deGolpe: 0,
          tiempoTipico: { segundos: 840, de: 5 },
        },
        rows: [
          comanda({
            productos: [
              {
                id: 'i1',
                nombre: 'Sopa',
                cantidad: 2,
                cancelados: 0,
                modificadores: ['Sin sal'],
                notas: null,
                tiempo: null,
                empezo: null,
                lista: despues(30),
                segundos: 30,
              },
            ],
          }),
          comanda({ segundos: 6120, cuenta: 'Mesa 12', sePidioEn: 'Mesa 7' }),
          comanda({ segundos: 3600 }),
          comanda({ cuenta: null, folio: 'F-9', estado: 'SIN_MARCAR', lista: null, segundos: null }),
          comanda({ estado: 'EN_PAPEL', lista: null, segundos: null }),
        ],
      }),
    )
    const out = await call({
      venueId: 'v1',
      from: '2026-12-10',
      to: '2026-12-10',
      stationId: 'est-1',
      search: 'mesa 5',
      page: 2,
      pageSize: 10,
    })
    expect(mockLeer).toHaveBeenCalledWith('v1', {
      from: '2026-12-10',
      to: '2026-12-10',
      stationId: 'est-1',
      q: 'mesa 5',
      page: 2,
      pageSize: 10,
      diaDeNegocio: true,
    })
    expect(out).toMatchObject({
      ok: true,
      periodo: { from: '2026-12-10 04:00', to: '2026-12-11 03:59' },
      resumen: { comandas: 5, enPapel: 1, tiempoTipico: { duracion: '14 min', comandasMedidas: 5 } },
      estaciones: [{ id: 'est-1', name: 'Cocina' }],
      pagination: { total: 1 },
    })
    expect(out.comandas.map((c: { duracion: string | null }) => c.duracion)).toEqual(['14 min', '1 h 42 min', '1 h', null, null])
    expect(out.comandas[0]).toMatchObject({
      cuenta: 'Mesa 5',
      entro: '2026-12-10 14:00',
      lista: '2026-12-10 14:14',
      productos: [{ nombre: 'Sopa', cantidad: 2, empezo: null, lista: '2026-12-10 14:00', duracion: 'menos de 1 min' }],
    })
    expect(out.comandas[1]).toMatchObject({ cuenta: 'Mesa 12', sePidioEn: 'Mesa 7' }) // la cambiaron de mesa
    expect(out.comandas[3]).toMatchObject({ cuenta: 'F-9', estado: 'SIN_MARCAR', lista: null, duracion: null })
    expect(out.comandas[4]).toMatchObject({ estado: 'EN_PAPEL', lista: null })
  })

  it('con algo retenido la comanda no se mide, y cada producto sale completo con lo suyo', async () => {
    // 14:19 liberado, 14:31 listo.
    const producto = {
      id: 'i2',
      nombre: 'Pasta',
      cantidad: 2,
      cancelados: 1,
      modificadores: ['Sin queso'],
      notas: 'Al final',
      tiempo: 'Segundo tiempo',
      empezo: despues(19 * 60),
      lista: despues(31 * 60),
      segundos: 720,
    }
    mockLeer.mockResolvedValueOnce(lectura({ rows: [comanda({ lista: despues(31 * 60), segundos: null, productos: [producto] })] }))
    const out = await call({ venueId: 'v1' })
    expect(out.timezone).toBe('America/Mexico_City')
    expect(out.resumen.tiempoTipico).toBeNull()
    expect(out.comandas[0]).toEqual({
      cuenta: 'Mesa 5',
      sePidioEn: null,
      folio: 'F-1',
      tipo: 'DINE_IN',
      estacion: 'Cocina',
      entro: '2026-12-10 14:00',
      estado: 'LISTA',
      lista: '2026-12-10 14:31',
      duracion: null,
      deGolpe: false,
      productos: [
        {
          nombre: 'Pasta',
          cantidad: 2,
          cancelados: 1,
          modificadores: ['Sin queso'],
          notas: 'Al final',
          tiempo: 'Segundo tiempo',
          empezo: '2026-12-10 14:19',
          lista: '2026-12-10 14:31',
          duracion: '12 min',
        },
      ],
    })
  })

  it('la descripción explica cada estado como la pantalla, y dice que no se resten las horas y que el típico es la mediana', () => {
    expect(descripcion).toContain('SIN_MARCAR = it is from an earlier day and is not marked ready, so its time is unknown')
    expect(descripcion).toContain(
      'EN_PAPEL = the kitchen display did not answer, so the POS printed it on paper; nobody finished marking it on the display, so its ready time is unknown',
    )
    expect(descripcion).toContain('CANCELADA = everything in it, or its whole order, was cancelled')
    expect(descripcion).toContain('so those times do not tell how long the kitchen took and do not count for the typical time')
    expect(descripcion).toContain('could not be measured, usually because something was held and released later; do not subtract')
    expect(descripcion).toContain("An item's empezo is when it was released or reopened after being cancelled")
    expect(descripcion).toContain('median')
    expect(descripcion).toContain('Covers tickets that came in while at least one kitchen screen of the venue was on.')
    expect(descripcion).toContain(
      '"sePidioEn" is the table this ticket was ordered at, when the check is now at another one (null = it was not moved, or it is not known)',
    )
    expect(descripcion).toContain('"search" finds it by either table')
  })

  it('sin pantalla de cocina lo dice, en vez de una lista vacía', async () => {
    mockLeer.mockResolvedValueOnce(lectura({ conPantalla: false }))
    expect(await call({ venueId: 'v1' })).toEqual({
      ok: true,
      conPantalla: false,
      mensaje: 'Este negocio todavía no usa la pantalla de cocina, así que no hay historial que contar.',
    })
  })

  it('el error de la lectura sale con su propio texto', async () => {
    mockLeer.mockRejectedValueOnce(new BadRequestError('El rango termina antes de empezar'))
    expect(await call({ venueId: 'v1', to: '2026-01-01' })).toEqual({ ok: false, error: 'El rango termina antes de empezar' })
  })
})
