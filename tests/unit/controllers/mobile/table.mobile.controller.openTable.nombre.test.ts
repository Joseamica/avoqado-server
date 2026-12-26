/**
 * POST /tables/:tableId/open acepta `customerName?` (recortado, 1–30; otra cosa ⇒ 400) y la cuenta nueva lo lleva. Sin él, la
 * llamada de hoy byte a byte. Una ficha ocupada sigue adoptando por esta ruta (POS viejos y TPV): eso lo decide assignTable.
 */
export {} // módulo propio: sus funciones no chocan con las de otras pruebas sin imports

function respuesta() {
  const json = jest.fn()
  const res: any = { status: jest.fn().mockReturnValue({ json }) }
  return { res, json }
}

const assignTable = jest.fn()
function montar() {
  jest.doMock('@/services/tpv/table.tpv.service', () => ({ assignTable }))
  jest.doMock('@/services/mobile/service-charge.mobile.service', () => ({ syncAutomaticServiceCharges: jest.fn() }))
  jest.doMock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
}
const req = (body: Record<string, unknown>) =>
  ({ params: { venueId: 'venue-1', tableId: 'ficha-1' }, body, authContext: { userId: 's1', venueId: 'venue-1' } }) as any

beforeEach(() => {
  jest.resetModules()
  jest.clearAllMocks()
  assignTable.mockResolvedValue({ order: { id: 'cuenta-1' }, isNewOrder: true })
  montar()
})

describe('openTable — nombre de la cuenta', () => {
  it('con nombre, assignTable lo recibe recortado (11.º)', async () => {
    const { openTable } = await import('@/controllers/mobile/table.mobile.controller')
    const { res } = respuesta()
    await openTable(req({ covers: 2, customerName: '  Juan ' }), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(assignTable).toHaveBeenCalledWith(
      'venue-1',
      'ficha-1',
      's1',
      2,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Juan',
    )
  })

  it('sin nombre, la llamada de hoy', async () => {
    const { openTable } = await import('@/controllers/mobile/table.mobile.controller')
    const { res } = respuesta()
    await openTable(req({ covers: 2 }), res)
    expect(assignTable.mock.calls[0]).toEqual(['venue-1', 'ficha-1', 's1', 2, null])
  })

  // hz:0dc01bdd:D11: «Sin comensales» manda 0 y la cuenta decía «1 persona».
  it.each([
    [{ covers: 0 }, null],
    [{}, 1],
    [{ covers: null }, 1],
    [{ covers: 'x' }, 1],
    [{ covers: -2 }, 1],
    [{ covers: 4 }, 4],
  ])('comensales %j ⇒ %p', async (body, esperado) => {
    const { openTable } = await import('@/controllers/mobile/table.mobile.controller')
    await openTable(req(body), respuesta().res)
    expect(assignTable.mock.calls[0][3]).toBe(esperado)
  })

  it.each([['   '], ['x'.repeat(31)], [7]])('nombre inválido (%p) ⇒ 400 sin abrir', async customerName => {
    const { openTable } = await import('@/controllers/mobile/table.mobile.controller')
    const { res, json } = respuesta()
    await openTable(req({ customerName }), res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
    expect(assignTable).not.toHaveBeenCalled()
  })
})
