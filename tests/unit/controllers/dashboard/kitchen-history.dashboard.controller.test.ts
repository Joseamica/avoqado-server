/** Lo que llega por la URL del historial de cocina (hz:nube0000:na45839e): controlador y servicio reales, sólo sin base. */
import { kitchenHistoryReport } from '@/controllers/dashboard/kitchen-history.dashboard.controller'
import prisma from '@/utils/prismaClient'

const p = prisma as any

async function pedir(query: Record<string, unknown>, timezone = 'America/Mexico_City') {
  p.venue.findUnique.mockResolvedValue({ timezone })
  p.$queryRaw.mockReset().mockResolvedValue([
    {
      conPantalla: true,
      estaciones: null,
      resumen: { comandas: 230, listas: 0, canceladas: 0, enCocina: 0, enPapel: 0, sinMarcar: 230, deGolpe: 0, medidas: 0, tipico: null },
      filas: null,
    },
  ])
  const json = jest.fn()
  const next = jest.fn()
  await kitchenHistoryReport(
    { params: { venueId: 'venue-1' }, headers: {}, query, authContext: { userId: 'staff-1', venueId: 'otro' } } as any,
    { json } as any,
    next,
  )
  return { cuerpo: json.mock.calls[0]?.[0], error: next.mock.calls[0]?.[0] }
}

describe('página', () => {
  it.each([
    [{}, { page: 1, pageSize: 50, totalPages: 5 }],
    [
      { page: 'abc', pageSize: 'abc' },
      { page: 1, pageSize: 50, totalPages: 5 },
    ],
    [
      { page: '-3', pageSize: '0' },
      { page: 1, pageSize: 50, totalPages: 5 },
    ],
    [
      { page: '2', pageSize: '9999' },
      { page: 2, pageSize: 100, totalPages: 3 },
    ],
    [{ page: '1e300' }, { page: 1_000_000, pageSize: 50, totalPages: 5 }],
  ])('%j', async (query, pagina) => {
    const { cuerpo, error } = await pedir(query)
    expect(error).toBeUndefined()
    expect(cuerpo).toMatchObject({ success: true, data: { pagination: { ...pagina, total: 230 } } })
    expect(p.venue.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'venue-1' } }))
  })
})

describe('periodo', () => {
  it.each([{ diaDeNegocio: '1' }, {}])('una fecha que no existe: 400 en español y no se consulta (%j)', async dia => {
    const { cuerpo, error } = await pedir({ from: '2026-13-40', to: '2026-12-10', ...dia })
    expect(error).toMatchObject({ statusCode: 400, message: expect.stringMatching(/fecha.*2026-13-40/i) })
    expect(cuerpo).toBeUndefined()
    expect(p.$queryRaw).not.toHaveBeenCalled()
  })

  // Con cambio de horario en medio, esos 92 días duran una hora más o una menos.
  it.each([
    ['America/Mexico_City', '2026-09-01', '2026-12-01', '2026-12-02'],
    ['America/Tijuana', '2026-09-01', '2026-12-01', '2026-12-02'],
    ['America/Tijuana', '2026-02-01', '2026-05-03', '2026-05-04'],
  ])('92 días pasan y 93 no (%s, desde %s)', async (tz, from, dia92, dia93) => {
    for (const diaDeNegocio of ['1', undefined]) {
      expect((await pedir({ from, to: dia92, diaDeNegocio }, tz)).error).toBeUndefined()
      const { error } = await pedir({ from, to: dia93, diaDeNegocio }, tz)
      expect(error).toMatchObject({ statusCode: 400, message: 'El rango máximo es de 92 días' })
      expect(p.$queryRaw).not.toHaveBeenCalled()
    }
  })

  it('un parámetro repetido cuenta como si no viniera', async () => {
    const dos = ['2026-12-01', '2026-12-02']
    expect((await pedir({ from: dos, to: dos, q: dos, stationId: dos, page: dos })).cuerpo.data.pagination.page).toBe(1)
  })
})

it('un texto larguísimo se busca por sus primeras 100 letras', async () => {
  await pedir({ q: 'x'.repeat(5000) })
  const consulta = JSON.stringify(p.$queryRaw.mock.calls[0])
  expect(consulta).toContain(`"%${'x'.repeat(100)}%"`)
  expect(consulta).not.toContain('x'.repeat(101))
})

it('un negocio que no existe: 404', async () => {
  p.venue.findUnique.mockResolvedValue(null)
  const next = jest.fn()
  await kitchenHistoryReport({ params: { venueId: 'nadie' }, headers: {}, query: {}, authContext: {} } as any, {} as any, next)
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }))
})
