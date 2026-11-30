/**
 * D6 de Flautas (opción B): el tablero de una pantalla con estación registra su lectura (sin esperarla ni poder tumbar el
 * tablero); lo que lee el vigilante de reparto (sin estación) no cuenta. La caja lee qué pantallas no están conectadas, y esa
 * ruta nunca contesta 5xx (la caja lo tomaría como «servidor caído»).
 */
const mockListar = jest.fn()
const mockContar = jest.fn()
const mockCerradas = jest.fn()
const mockFoliosCerrados = jest.fn()
jest.mock('@/services/mobile/kds.mobile.service', () => ({
  KDS_LIST_MAX: 100,
  KDS_FOLIOS_POR_PREGUNTA_MAX: 100,
  listKdsOrders: (...a: unknown[]) => mockListar(...a),
  countKdsOrders: (...a: unknown[]) => mockContar(...a),
  listCerradasRecientes: (...a: unknown[]) => mockCerradas(...a),
  listFoliosCerrados: (...a: unknown[]) => mockFoliosCerrados(...a),
}))
const mockDesconectadas = jest.fn()
const mockRegistrar = jest.fn()
jest.mock('@/services/kds/kitchenDisplayStations', () => ({
  pantallasDesconectadas: (...a: unknown[]) => mockDesconectadas(...a),
  registrarLecturaDelTablero: (...a: unknown[]) => mockRegistrar(...a),
}))

import { listKdsOrders, listarPantallasDesconectadas } from '@/controllers/mobile/kds.mobile.controller'
import logger from '@/config/logger'

function res() {
  const r: any = {}
  r.status = jest.fn(() => r)
  r.json = jest.fn(() => r)
  r.setHeader = jest.fn()
  return r
}
const req = (query: Record<string, string>) => ({ params: { venueId: 'venue-1' }, query }) as any

beforeEach(() => {
  jest.clearAllMocks()
  mockListar.mockReset().mockResolvedValue([])
  mockContar.mockReset().mockResolvedValue(0)
  mockCerradas.mockReset().mockResolvedValue([])
  mockFoliosCerrados.mockReset().mockResolvedValue([])
})

it('el tablero de una estación registra la lectura de su pantalla', async () => {
  const r = res()

  await listKdsOrders(req({ stationId: 'st_cocina', urgencyVersion: '1' }), r, jest.fn())

  expect(r.status).toHaveBeenCalledWith(200)
  expect(mockRegistrar).toHaveBeenCalledWith('venue-1', 'st_cocina')
})

it('la lectura sin estación (el vigilante de reparto, apps viejas) no registra nada', async () => {
  await listKdsOrders(req({ status: 'NEW,PREPARING,READY' }), res(), jest.fn())

  expect(mockRegistrar).not.toHaveBeenCalled()
})

it('si el tablero no se pudo leer, la pantalla no cuenta como conectada', async () => {
  mockListar.mockRejectedValue(new Error('base caída'))

  await listKdsOrders(req({ stationId: 'st_cocina', urgencyVersion: '1' }), res(), jest.fn())

  expect(mockRegistrar).not.toHaveBeenCalled()
})

it('sólo la pantalla que pide kitchenDoneVersion deja de recibir lo terminado y lo archivado (lista y total iguales)', async () => {
  await listKdsOrders(req({ stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1' }), res(), jest.fn())
  expect(mockListar.mock.calls[0][4]).toBe(true)
  expect(mockContar.mock.calls[0][3]).toBe(true)

  await listKdsOrders(req({ stationId: 'st_cocina', urgencyVersion: '1' }), res(), jest.fn()) // app vieja
  expect(mockListar.mock.calls[1][4]).toBe(false)
  expect(mockContar.mock.calls[1][3]).toBe(false)
})

// hz:6ee38407:D2 regla D: los folios que la cocina cerró van APARTE del arreglo de comandas, sólo a la tablet que anuncia
// `finishVersion=1` (las de la calle ya mandan kitchenDoneVersion=1 desde D17 y no deben pagar la consulta), en CUALQUIER página
// (Codex código r1 #7: una tablet que se queda en la página 2 también retira sus copias; ANDROID lo manda una vez por vuelta).
it('con finishVersion=1, en cualquier página: cerradasRecientes junto a data (que sigue siendo el arreglo)', async () => {
  mockListar.mockResolvedValue([{ id: 'k1' }])
  mockCerradas.mockResolvedValue(['round:a:st_cocina'])
  for (const query of <Array<Record<string, string>>>[
    { stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1', finishVersion: '1' },
    { stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1', finishVersion: '1', offset: '0' },
    { stationId: 'st_cocina', kitchenDoneVersion: '1', finishVersion: '1' }, // tablero sin páginas
    { stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1', finishVersion: '1', offset: '100' }, // página 2
  ]) {
    mockCerradas.mockClear()
    const r = res()
    await listKdsOrders(req(query), r, jest.fn())
    expect(mockCerradas).toHaveBeenCalledWith('venue-1', 'st_cocina')
    expect(r.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: [{ id: 'k1' }], cerradasRecientes: ['round:a:st_cocina'] }),
    )
  }
})

it.each([
  [
    'sin finishVersion (las apps de la calle con kitchenDoneVersion)',
    { stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1' },
  ],
  ['sin finishVersion en una página siguiente', { stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1', offset: '100' }],
])('%s: la respuesta es la de hoy, sin cerradasRecientes ni su consulta', async (_caso, query) => {
  const r = res()
  await listKdsOrders(req(query as Record<string, string>), r, jest.fn())
  expect(mockCerradas).not.toHaveBeenCalled()
  expect(r.json.mock.calls[0][0]).not.toHaveProperty('cerradasRecientes')
})

// hz:6ee38407:D4: la tablet pregunta por SUS copias que el tablero no le devolvió; el SERVIDOR agrega las que ya cerró, sin ventana
// de tiempo (la copia vive 12 h y el barrido de las 4 a. m. puede cerrar cientos a la vez).
it('con finishVersion=1 y folios: agrega a cerradasRecientes los folios que el SERVIDOR ya cerró, sin repetir', async () => {
  mockCerradas.mockResolvedValue(['round:a:st_cocina'])
  mockFoliosCerrados.mockResolvedValue(['round:a:st_cocina', 'round:b:st_cocina'])
  const r = res()
  const query = {
    stationId: 'st_cocina',
    kitchenDoneVersion: '1',
    finishVersion: '1',
    folios: ['round:a:st_cocina', 'round:b:st_cocina', 'round:c:st_cocina'],
  }
  await listKdsOrders(req(query as any), r, jest.fn())
  expect(mockFoliosCerrados).toHaveBeenCalledWith(
    'venue-1',
    'st_cocina',
    ['round:a:st_cocina', 'round:b:st_cocina', 'round:c:st_cocina'],
    undefined,
  )
  expect(r.json.mock.calls[0][0].cerradasRecientes).toEqual(['round:a:st_cocina', 'round:b:st_cocina'])
})

// Codex r1 #6 (D4): si falla la pregunta por folios, los cierres de la última hora siguen llegando.
it('si la pregunta por folios falla, cerradasRecientes conserva los cierres de la última hora y deja un aviso', async () => {
  mockCerradas.mockResolvedValue(['round:a:st_cocina'])
  mockFoliosCerrados.mockRejectedValue(new Error('timeout esperando conexión'))
  ;(logger.warn as jest.Mock).mockClear()
  const r = res()
  await listKdsOrders(req({ stationId: 'st_cocina', finishVersion: '1', folios: ['round:b:st_cocina'] } as any), r, jest.fn())
  expect(r.json.mock.calls[0][0].cerradasRecientes).toEqual(['round:a:st_cocina'])
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('folios'), expect.objectContaining({ venueId: 'venue-1' }))
})

// Codex r2 #1 (D4): con más de 20 repetidos, Express entrega los folios como objeto {"0": …, "1": …}.
it('folios: más de 20 llegan como objeto y también se preguntan', async () => {
  const muchos = Array.from({ length: 30 }, (_, i) => `round:${i}:st_cocina`)
  await listKdsOrders(req({ stationId: 'st_cocina', finishVersion: '1', folios: { ...muchos } } as any), res(), jest.fn())
  expect(mockFoliosCerrados).toHaveBeenLastCalledWith('venue-1', 'st_cocina', muchos, undefined)
})

// Codex r2 #3 (D4): si falla la consulta de la última hora, los cierres por folio sí llegan.
it('si falla la consulta de la última hora, los folios cerrados sí llegan', async () => {
  mockCerradas.mockRejectedValue(new Error('statement timeout'))
  mockFoliosCerrados.mockResolvedValue(['round:b:st_cocina'])
  const r = res()
  await listKdsOrders(req({ stationId: 'st_cocina', finishVersion: '1', folios: ['round:b:st_cocina'] } as any), r, jest.fn())
  expect(r.json.mock.calls[0][0].cerradasRecientes).toEqual(['round:b:st_cocina'])
})

it('folios: uno solo como texto vale; vacíos y de más de 200 caracteres se ignoran; a lo más 100', async () => {
  await listKdsOrders(req({ stationId: 'st_cocina', finishVersion: '1', folios: 'round:x:st_cocina' } as any), res(), jest.fn())
  expect(mockFoliosCerrados).toHaveBeenLastCalledWith('venue-1', 'st_cocina', ['round:x:st_cocina'], undefined)
  const muchos = Array.from({ length: 150 }, (_, i) => `round:${i}:st_cocina`)
  await listKdsOrders(
    req({ stationId: 'st_cocina', finishVersion: '1', folios: ['', 'x'.repeat(201), ...muchos] } as any),
    res(),
    jest.fn(),
  )
  expect(mockFoliosCerrados).toHaveBeenLastCalledWith('venue-1', 'st_cocina', muchos.slice(0, 100), undefined)
})

it('sin folios no se consulta nada extra; sin finishVersion los folios se ignoran', async () => {
  await listKdsOrders(req({ stationId: 'st_cocina', finishVersion: '1' }), res(), jest.fn())
  await listKdsOrders(req({ stationId: 'st_cocina', kitchenDoneVersion: '1', folios: ['round:a:st_cocina'] } as any), res(), jest.fn())
  expect(mockFoliosCerrados).not.toHaveBeenCalled()
})

// Codex código r2 #8: el tablero no puede caerse por los folios cerrados; sin ellos contesta lo de hoy y lo dice en el log.
it('si la consulta de cerradasRecientes falla, el tablero contesta 200 sin ese campo y deja un aviso', async () => {
  mockListar.mockResolvedValue([{ id: 'k1' }])
  mockCerradas.mockRejectedValue(new Error('statement timeout'))
  ;(logger.warn as jest.Mock).mockClear()
  const r = res()
  const next = jest.fn()
  await listKdsOrders(req({ stationId: 'st_cocina', urgencyVersion: '1', kitchenDoneVersion: '1', finishVersion: '1' }), r, next)
  expect(next).not.toHaveBeenCalled()
  expect(r.status).toHaveBeenCalledWith(200)
  expect(r.json.mock.calls[0][0]).toMatchObject({ success: true, data: [{ id: 'k1' }] })
  expect(r.json.mock.calls[0][0]).not.toHaveProperty('cerradasRecientes')
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cerradasRecientes'), expect.objectContaining({ venueId: 'venue-1' }))
})

// Codex código r3 #8: la pantalla cuenta como conectada en cuanto se leyó su tablero, sin esperar a los folios cerrados.
it('mientras cerradasRecientes sigue en curso, la lectura de la pantalla ya quedó registrada', async () => {
  let soltar: (v: string[]) => void = () => undefined
  mockCerradas.mockReturnValue(new Promise<string[]>(r => (soltar = r)))
  const r = res()
  const respuesta = listKdsOrders(req({ stationId: 'st_cocina', kitchenDoneVersion: '1', finishVersion: '1' }), r, jest.fn())
  await new Promise(listo => setImmediate(listo))
  expect(mockRegistrar).toHaveBeenCalledWith('venue-1', 'st_cocina')
  expect(r.json).not.toHaveBeenCalled()
  soltar(['round:a:st_cocina'])
  await respuesta
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ cerradasRecientes: ['round:a:st_cocina'] }))
})

// «Un solo jefe» (founder, 28-nov): sin tope de tiempo; la respuesta espera a los folios cerrados aunque tarden (la pantalla ya
// quedó registrada como conectada antes).
it('una consulta de cerradasRecientes lenta (1.7 s) sí llega en la respuesta: no hay tope de tiempo', async () => {
  mockListar.mockResolvedValue([{ id: 'k1' }])
  mockCerradas.mockReturnValue(new Promise<string[]>(listo => setTimeout(() => listo(['round:a:st_cocina']), 1700)))
  const r = res()
  await listKdsOrders(req({ stationId: 'st_cocina', kitchenDoneVersion: '1', finishVersion: '1' }), r, jest.fn())
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ cerradasRecientes: ['round:a:st_cocina'] }))
}, 10_000)

it('la caja lee las pantallas desconectadas de su negocio', async () => {
  const data = { hayPantallas: true, pantallas: ['st_cocina'], completo: true, desconectadas: [{ id: 'st_cocina', name: 'COCINA 1' }] }
  mockDesconectadas.mockResolvedValue(data)
  const r = res()

  await listarPantallasDesconectadas({ params: { venueId: 'venue-1' } } as any, r)

  expect(mockDesconectadas).toHaveBeenCalledWith('venue-1')
  expect(r.status).toHaveBeenCalledWith(200)
  expect(r.json).toHaveBeenCalledWith({ success: true, data })
})

it('Codex r8 #2: si no se pudo leer la lista contesta 200 «no se sabe», nunca 5xx', async () => {
  mockDesconectadas.mockRejectedValue(new Error('base caída'))
  const r = res()

  await listarPantallasDesconectadas({ params: { venueId: 'venue-1' } } as any, r)

  expect(r.status).toHaveBeenCalledWith(200)
  expect(r.json).toHaveBeenCalledWith({ success: true, data: { hayPantallas: true, completo: false, desconectadas: [] } })
})
