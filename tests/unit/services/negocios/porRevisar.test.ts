/**
 * «Para revisar», ya junto (hz:fefe1a4f:D11): quién lee qué, qué pasa cuando algo no se pudo leer y qué ve cada persona. Los tres lectores
 * y los planes son de mentira; los de verdad se prueban en `tests/integration/negocios/porRevisar*`.
 */
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { juntarPorRevisar, leerPorRevisar, porRevisar, type AvisoPorRevisar } from '@/services/negocios/porRevisar'
import { avisosDeCaja, type AvisoDeCaja } from '@/services/negocios/porRevisar/caja'
import { avisosDeExistencias } from '@/services/negocios/porRevisar/existencias'
import { frasePorRevisar } from '@/services/negocios/porRevisar/frases'
import { avisosDeVentas, type AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'

jest.mock('@/services/access/basePlan.service', () => ({ venuesWithFeatureAccess: jest.fn() }))
jest.mock('@/services/legacy/qrPayments.legacy.service', () => ({ sumsLegacyQrPayments: (id: string) => id === 'qr' }))
jest.mock('@/services/negocios/porRevisar/ventas', () => ({ avisosDeVentas: jest.fn() }))
jest.mock('@/services/negocios/porRevisar/caja', () => ({
  ...jest.requireActual('@/services/negocios/porRevisar/caja'),
  avisosDeCaja: jest.fn(),
}))
jest.mock('@/services/negocios/porRevisar/existencias', () => ({ avisosDeExistencias: jest.fn() }))

const planes = jest.mocked(venuesWithFeatureAccess)
const ventas = jest.mocked(avisosDeVentas)
const caja = jest.mocked(avisosDeCaja)
const existencias = jest.mocked(avisosDeExistencias)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
/** 4:30 a. m. del 13 en la CDMX; en Tijuana son las 3:30 y todavía es el día 12. */
const T = new Date('2025-06-13T10:30:00.000Z')
const AYER_MX = {
  dia: '2025-06-12',
  zona: 'America/Mexico_City',
  desde: new Date('2025-06-12T10:00:00.000Z'),
  hasta: new Date('2025-06-13T09:59:59.999Z'),
}
const AYER_TIJUANA = {
  dia: '2025-06-11',
  zona: TIJUANA,
  desde: new Date('2025-06-11T11:00:00.000Z'),
  hasta: new Date('2025-06-12T10:59:59.999Z'),
}

const sucursal = (id: string, o: Partial<SucursalDelPanel> = {}): SucursalDelPanel => ({
  id,
  name: id,
  slug: id,
  organizationId: 'o1',
  organizationName: 'Negocio',
  timezone: MX,
  currency: 'MXN',
  status: 'ACTIVE',
  ...o,
})
const [A, B] = [sucursal('a'), sucursal('b')]

const cancelaciones = (venueId: string, amount = 600, o: Partial<AvisoDeVentas> = {}): AvisoDeVentas => ({
  type: 'VOIDS',
  venueId,
  day: '2025-06-12',
  staffId: 's1',
  staffName: 'Luis P.',
  count: 5,
  amount,
  kinds: { cancelled: 5, voided: 0, comped: 0, discounted: 0 },
  ...o,
})
const reembolsos = (venueId: string, amount = 900): AvisoDeVentas => ({
  type: 'REFUNDS',
  venueId,
  day: '2025-06-12',
  staffId: 's1',
  staffName: 'Luis P.',
  count: 3,
  amount,
})
const corte = (venueId: string, type: AvisoDeCaja['type'], amount?: number, o: Partial<AvisoDeCaja> = {}): AvisoDeCaja => ({
  type,
  venueId,
  day: '2025-06-12',
  sessionId: `c-${venueId}-${type}-${amount}`,
  registerName: null,
  ...(amount !== undefined && { amount }),
  ...o,
})
const tipos = (items: AvisoPorRevisar[]) => items.map(a => `${a.venueId} ${a.type}`)

beforeEach(() => {
  jest.resetAllMocks()
  planes.mockImplementation(async ids => new Set(ids))
  ventas.mockResolvedValue([])
  caja.mockResolvedValue([])
  existencias.mockResolvedValue([])
})

describe('qué se lee', () => {
  it('cada zona con su propio «ayer»; las existencias, de una vez', async () => {
    const C = sucursal('c', { timezone: TIJUANA })
    await leerPorRevisar([A, C, B], T)
    expect(ventas.mock.calls).toEqual([
      [['a', 'b'], AYER_MX],
      [['c'], AYER_TIJUANA],
    ])
    expect(caja.mock.calls).toEqual([
      [['a', 'b'], AYER_MX, T],
      [['c'], AYER_TIJUANA, T],
    ])
    expect(existencias.mock.calls).toEqual([
      [
        ['a', 'c', 'b'],
        ['a', 'c', 'b'],
      ],
    ])
  })

  it('cada grupo, sólo donde su plan lo trae', async () => {
    const con: Record<string, string[]> = { ADVANCED_REPORTS: ['a'], CASH_RECONCILIATION: ['b'], INVENTORY_TRACKING: ['b'] }
    planes.mockImplementation(async (_ids, codigo) => new Set(con[codigo]))
    const leido = await leerPorRevisar([A, B], T)
    expect(ventas.mock.calls[0][0]).toEqual(['a'])
    expect(caja.mock.calls[0][0]).toEqual(['b'])
    expect(existencias.mock.calls[0]).toEqual([['a'], ['b']])
    expect(leido.sinPlan).toEqual({ sales: ['b'], cash: ['a'] })
  })

  it('las suspendidas y cerradas ni se leen ni cuentan como «sin plan»; la del QR anterior sí entra', async () => {
    planes.mockResolvedValue(new Set())
    const noOperan = (['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'] as const).map(status => sucursal(status, { status }))
    const leido = await leerPorRevisar([...noOperan, sucursal('qr')], T)
    expect(planes.mock.calls.map(([ids]) => ids)).toEqual([['qr'], ['qr'], ['qr']])
    expect(leido.sinPlan).toEqual({ sales: ['qr'], cash: ['qr'] })
  })
})

describe('lo que no se pudo leer', () => {
  const todo = () => {
    ventas.mockResolvedValue([reembolsos('a')])
    caja.mockResolvedValue([corte('a', 'CASH_DIFFERENCE', -180)])
    existencias.mockResolvedValue([{ type: 'PRODUCTS_OUT', venueId: 'a', count: 12 }])
  }

  it.each([
    ['sales', ventas, ['a CASH_DIFFERENCE', 'a PRODUCTS_OUT']],
    ['cash', caja, ['a REFUNDS', 'a PRODUCTS_OUT']],
    ['stock', existencias, ['a REFUNDS', 'a CASH_DIFFERENCE']],
  ] as const)('falla %s: los otros dos salen y `unread` lo nombra', async (grupo, lector, salen) => {
    todo()
    ;(lector as jest.Mock).mockRejectedValue(new Error('conexión perdida'))
    const p = await porRevisar([A], T)
    expect(tipos(p.items)).toEqual(salen)
    expect(p.unread).toEqual([grupo])
  })

  it('falla la caja de UNA zona: los avisos de la otra salen y `unread` lo dice, sólo a quien tiene la que falló', async () => {
    const C = sucursal('c', { timezone: TIJUANA })
    caja.mockImplementation(async ids => {
      if (ids.includes('c')) throw new Error('conexión perdida')
      return [corte('a', 'CASH_DIFFERENCE', -180)]
    })
    const leido = await leerPorRevisar([A, C], T)
    expect(leido.sinLeer).toEqual({ sales: [], cash: ['c'], stock: [] })
    const deLasDos = juntarPorRevisar(leido, [A, C])
    expect(tipos(deLasDos.items)).toEqual(['a CASH_DIFFERENCE'])
    expect(deLasDos.unread).toEqual(['cash'])
    expect(juntarPorRevisar(leido, [A])).toMatchObject({ total: 1, unread: [] })
  })

  it('falla el plan: los tres sin leer, y no dice que a la sucursal le falte plan', async () => {
    planes.mockRejectedValue(new Error('conexión perdida'))
    expect(await porRevisar([A, B], T)).toEqual({
      items: [],
      total: 0,
      unread: ['sales', 'cash', 'stock'],
      withoutPlan: { sales: [], cash: [] },
    })
    expect(ventas).not.toHaveBeenCalled()
  })

  it('donde el plan no trae existencias no hubo nada que leer: no sale como «sin leer»', async () => {
    planes.mockImplementation(async (_ids, codigo) => new Set(codigo === 'INVENTORY_TRACKING' ? ['b'] : []))
    existencias.mockRejectedValue(new Error('conexión perdida'))
    const leido = await leerPorRevisar([A, B], T)
    expect(leido.sinLeer.stock).toEqual(['b'])
  })
})

describe('qué ve cada persona', () => {
  const leer = () => {
    ventas.mockResolvedValue([cancelaciones('a'), reembolsos('a')])
    caja.mockResolvedValue([corte('a', 'CASH_DIFFERENCE', -180)])
    existencias.mockResolvedValue([{ type: 'PRODUCTS_OUT', venueId: 'a', count: 12 }])
    return leerPorRevisar([A, B], T)
  }
  /** Todo, menos esos permisos. */
  const sin =
    (...negados: string[]) =>
    (permiso: string, _venueId: string) =>
      !negados.includes(permiso)

  it('sin `puede` es el dueño: todo, con nombre y con la liga a Actividad', async () => {
    const p = juntarPorRevisar(await leer(), [A, B])
    expect(tipos(p.items)).toEqual(['a VOIDS', 'a REFUNDS', 'a CASH_DIFFERENCE', 'a PRODUCTS_OUT'])
    expect(p.items[0]).toEqual({ ...cancelaciones('a'), activity: true })
    expect(p.items[1]).toEqual({ ...reembolsos('a'), activity: true })
  })

  it.each([
    ['cash-drawer:view-expected', ['a VOIDS', 'a REFUNDS', 'a PRODUCTS_OUT']],
    ['reports:read', ['a CASH_DIFFERENCE', 'a PRODUCTS_OUT']],
    ['inventory:read', ['a VOIDS', 'a REFUNDS', 'a CASH_DIFFERENCE']],
  ])('sin %s no ve ese grupo', async (permiso, ve) => {
    const p = juntarPorRevisar(await leer(), [A, B], sin(permiso))
    expect(tipos(p.items)).toEqual(ve)
    expect(p.total).toBe(ve.length)
  })

  it('quien no puede ver la caja tampoco la ve en `unread` ni en `withoutPlan`; las ventas, sí', async () => {
    planes.mockImplementation(async ids => new Set(ids.filter(id => id === 'a')))
    caja.mockRejectedValue(new Error('conexión perdida'))
    ventas.mockRejectedValue(new Error('conexión perdida'))
    const leido = await leerPorRevisar([A, B], T)
    expect(juntarPorRevisar(leido, [A, B])).toMatchObject({ unread: ['sales', 'cash'], withoutPlan: { sales: ['b'], cash: ['b'] } })
    expect(juntarPorRevisar(leido, [A, B], sin('cash-drawer:view-expected'))).toMatchObject({
      unread: ['sales'],
      withoutPlan: { sales: ['b'], cash: [] },
    })
  })

  it('sin activity:read, las cancelaciones van sin quién y los reembolsos conservan el nombre', async () => {
    const p = juntarPorRevisar(await leer(), [A, B], sin('activity:read'))
    expect(p.items.slice(0, 2)).toEqual([
      { ...cancelaciones('a'), staffId: null, staffName: null, activity: false },
      { ...reembolsos('a'), activity: false },
    ])
  })

  it('el permiso se mira en cada sucursal, y lo de una que no es suya no sale', async () => {
    ventas.mockResolvedValue([reembolsos('a'), reembolsos('b')])
    const leido = await leerPorRevisar([A, B], T)
    expect(tipos(juntarPorRevisar(leido, [A, B], (_permiso, venueId) => venueId === 'b').items)).toEqual(['b REFUNDS'])
    expect(tipos(juntarPorRevisar(leido, [A]).items)).toEqual(['a REFUNDS'])
  })

  it('lo leído se reúsa: lo que se quita para una persona no se le quita a la siguiente', async () => {
    const leido = await leer()
    juntarPorRevisar(leido, [A], sin('activity:read', 'inventory:read'))
    expect(juntarPorRevisar(leido, [A, B]).items[0]).toEqual({ ...cancelaciones('a'), activity: true })
  })
})

describe('orden y tope', () => {
  it('por importancia y, dentro de cada tipo, de mayor a menor importe o cantidad', async () => {
    ventas.mockResolvedValue([reembolsos('a', 600), reembolsos('b', 900), cancelaciones('a', 700), cancelaciones('b', 1240)])
    caja.mockResolvedValue([
      corte('a', 'CASH_NOT_COUNTED'),
      corte('a', 'CASH_DIFFERENCE', 90),
      corte('b', 'CASH_DIFFERENCE', -300),
      corte('a', 'CASH_SHORT_BY_FLOAT', 2000),
      corte('a', 'CASH_SHORT_AGAIN', -60),
      corte('b', 'CASH_SHORT_AGAIN', -180),
    ])
    existencias.mockResolvedValue([
      { type: 'PRODUCTS_OUT', venueId: 'a', count: 3 },
      { type: 'SUPPLIES_OUT', venueId: 'a', count: 12 },
    ])
    expect(tipos((await porRevisar([A, B], T)).items)).toEqual([
      'b CASH_SHORT_AGAIN',
      'a CASH_SHORT_AGAIN',
      'b VOIDS',
      'a VOIDS',
      'b REFUNDS',
      'a REFUNDS',
      'a CASH_SHORT_BY_FLOAT',
      'b CASH_DIFFERENCE',
      'a CASH_DIFFERENCE',
      'a CASH_NOT_COUNTED',
      'a SUPPLIES_OUT',
      'a PRODUCTS_OUT',
    ])
  })

  it('con 130 viajan los 100 más importantes y el total dice 130', async () => {
    caja.mockResolvedValue(Array.from({ length: 129 }, (_, i) => corte('a', 'CASH_DIFFERENCE', -50 - i)))
    ventas.mockResolvedValue([reembolsos('a')])
    const p = await porRevisar([A], T)
    expect([p.items.length, p.total]).toEqual([100, 130])
    expect(p.items[0].type).toBe('REFUNDS')
    expect(p.items[99]).toMatchObject({ amount: -80 })
  })
})

describe('las frases', () => {
  const frase = (a: AvisoDeVentas | AvisoDeCaja | AvisoPorRevisar, currency = 'MXN', nombre?: string) =>
    frasePorRevisar({ activity: true, ...a } as AvisoPorRevisar, currency, nombre)
  /** `count`: ventas distintas. Si no se dice, cada una es de un solo tipo. */
  const tiposDeCancelacion = (
    cancelled: number,
    voided: number,
    comped: number,
    discounted: number,
    count = cancelled + voided + comped + discounted,
  ) => cancelaciones('a', 1240, { count, kinds: { cancelled, voided, comped, discounted } })
  const sinNombre = { staffId: null, staffName: null }

  it.each<[string, AvisoDeVentas | AvisoDeCaja | AvisoPorRevisar]>([
    [
      '3 ventas canceladas, 2 con productos cancelados, 1 con cortesía y 4 con descuento por $1,240 con la sesión de Luis P.',
      tiposDeCancelacion(3, 2, 1, 4),
    ],
    ['1 venta cancelada y 4 con descuento por $1,240 con la sesión de Luis P.', tiposDeCancelacion(1, 0, 0, 4)],
    ['2 ventas con productos cancelados y 1 con cortesía por $1,240 con la sesión de Luis P.', tiposDeCancelacion(0, 2, 1, 0)],
    // Una venta puede ser de varios tipos: 5 canceladas que además llevaban descuento son 5 ventas, no 10.
    ['En 5 ventas: 5 canceladas y 5 con descuento por $1,240 con la sesión de Luis P.', tiposDeCancelacion(5, 0, 0, 5, 5)],
    ['En 6 ventas: 1 cancelada, 4 con cortesía y 2 con descuento por $1,240 con la sesión de Luis P.', tiposDeCancelacion(1, 0, 4, 2, 6)],
    ['En 1 venta: 1 con productos cancelados y 1 con descuento por $1,240 con la sesión de Luis P.', tiposDeCancelacion(0, 1, 0, 1, 1)],
    ['5 ventas canceladas por $600 en una misma sesión.', cancelaciones('a', 600, sinNombre)],
    ['5 ventas canceladas por $600.50 con la sesión de Uno Alfa.', cancelaciones('a', 600.5, { staffName: 'Uno Alfa' })],
    ['3 reembolsos por $900 con la sesión de Luis P.', reembolsos('a')],
    ['1 reembolso por $900.', { ...reembolsos('a'), ...sinNombre, count: 1 }],
    ['La caja salió corta 3 veces en 14 días: $180 ayer.', corte('a', 'CASH_SHORT_AGAIN', -180, { times: 3 })],
    ['La caja Barra salió corta 3 veces en 14 días: $180 ayer.', corte('a', 'CASH_SHORT_AGAIN', -180, { times: 3, registerName: 'Barra' })],
    ['Tu caja sale corta por los $2,000 del fondo. Al cerrar, cuenta también el fondo.', corte('a', 'CASH_SHORT_BY_FLOAT', 2000)],
    [
      'La caja Barra sale corta por los $2,000 del fondo. Al cerrar, cuenta también el fondo.',
      corte('a', 'CASH_SHORT_BY_FLOAT', 2000, { registerName: 'Barra' }),
    ],
    ['La caja cerró con $180 de menos el 30 de diciembre.', corte('a', 'CASH_DIFFERENCE', -180, { day: '2025-12-30' })],
    ['La caja cerró con $180 de más el 1 de enero.', corte('a', 'CASH_DIFFERENCE', 180, { day: '2026-01-01' })],
    ['La caja de anoche se cerró sola, sin conteo.', corte('a', 'CASH_NOT_COUNTED')],
    ['La caja Barra de anoche se cerró sola, sin conteo.', corte('a', 'CASH_NOT_COUNTED', undefined, { registerName: 'Barra' })],
    // La principal ya se llama «Caja principal»: no es «La caja Caja principal».
    [
      'La caja principal de anoche se cerró sola, sin conteo.',
      corte('a', 'CASH_NOT_COUNTED', undefined, { registerName: 'Caja principal' }),
    ],
    ['12 productos agotados.', { type: 'PRODUCTS_OUT', venueId: 'a', count: 12 }],
    ['1 producto agotado.', { type: 'PRODUCTS_OUT', venueId: 'a', count: 1 }],
    ['3 insumos agotados.', { type: 'SUPPLIES_OUT', venueId: 'a', count: 3 }],
    ['1 insumo agotado.', { type: 'SUPPLIES_OUT', venueId: 'a', count: 1 }],
  ])('%s', (texto, aviso) => {
    expect(frase(aviso)).toBe(texto)
  })

  it('con el nombre de la sucursal delante, y en su moneda si no es peso', () => {
    expect(frase(reembolsos('a'), 'USD', 'Centro')).toMatch(/^Centro: 3 reembolsos por USD\s900 con la sesión de Luis P\.$/)
  })
})
