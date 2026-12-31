import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { ventasDeHoy } from '@/services/dashboard/ventasDeHoy.service'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({ getSalesSummary: jest.fn() }))
const resumen = getSalesSummary as jest.Mock

/** `devuelto`: lo que salió. El resumen manda lo cobrado aparte (`chargedAmount`) y el neto en `amount`. */
const cajon = (bucket: string, amount: number, chargedCount: number, devuelto = 0, extra = {}) => ({
  ...{ bucket, amount, chargedCount, chargedAmount: amount + devuelto, refunds: 12345, count: 99 },
  ...extra,
})
const responde = (byPaymentMethodDetailed: unknown[], extra = {}) =>
  resumen.mockResolvedValue({ summary: { totalCollected: 1, refunds: 7, transactionCount: 8 }, byPaymentMethodDetailed, ...extra })
const enZona = (timezone: string | null) => prismaMock.venue.findUnique.mockResolvedValue({ timezone } as never)

describe('ventasDeHoy (hz:e255fb63:D1, fase 6)', () => {
  beforeEach(() => {
    resumen.mockReset()
    enZona('America/Mexico_City')
    responde([])
  })

  it('las cifras cuadran entre sí: cobrado es la suma de las formas de pago y no el neto sin comisiones', async () => {
    responde([cajon('CARD', 500.1, 2, 1100), cajon('CASH', 200.2, 1)])
    const r = await ventasDeHoy('v', new Date('2026-12-30T18:00:00Z'))
    expect(r).toMatchObject({ cobrado: 700.3, cobros: 3, devoluciones: 1100 })
    expect(r.formasDePago).toEqual([
      { clave: 'CARD', importe: 500.1 },
      { clave: 'CASH', importe: 200.2 },
    ])
  })

  it('no enseña comisiones, propinas ni nada que el plan no diga', async () => {
    responde([cajon('CARD', 100, 1, 0, { platformFees: 3, tips: 10, tenderCommissions: 5 })])
    expect(Object.keys(await ventasDeHoy('v')).sort()).toEqual([
      'cobrado',
      'cobros',
      'desde',
      'devoluciones',
      'dia',
      'formasDePago',
      'hasta',
    ])
  })

  it('devolver hoy lo de ayer deja lo cobrado en negativo, con cero cobros', async () => {
    responde([cajon('CASH', -300, 0, 300)])
    expect(await ventasDeHoy('v')).toMatchObject({ cobrado: -300, cobros: 0, devoluciones: 300 })
  })

  it('un cobro en otra moneda no se suma como pesos', async () => {
    responde([cajon('CARD', 580, 1, 0, { chargedAmount: 500, foreignAmount: 80, foreignCount: 1 })])
    expect(await ventasDeHoy('v')).toMatchObject({ cobrado: 500, devoluciones: 0, formasDePago: [{ clave: 'CARD', importe: 500 }] })
  })

  it.each([
    ['a las 3:59 todavía es ayer', '2026-12-30T09:59:00Z', '2026-12-29', '2026-12-29T10:00:00.000Z'],
    ['a las 4:00 empieza hoy', '2026-12-30T10:00:00Z', '2026-12-30', '2026-12-30T10:00:00.000Z'],
  ])('%s', async (_n, ahora, dia, desde) => {
    const r = await ventasDeHoy('v', new Date(ahora))
    expect(r).toMatchObject({ dia, desde })
    expect(new Date(r.hasta).getTime() - new Date(desde).getTime()).toBe(86_400_000 - 1)
    expect(resumen).toHaveBeenCalledWith('v', expect.objectContaining({ startDate: desde, endDate: r.hasta, groupBy: 'paymentMethod' }))
  })

  it('usa la zona del negocio, y una zona que no existe se calcula en Ciudad de México', async () => {
    enZona('America/Tijuana')
    expect((await ventasDeHoy('v', new Date('2026-12-30T11:00:00Z'))).dia).toBe('2026-12-29')
    enZona('GMT-6')
    expect((await ventasDeHoy('v', new Date('2026-12-30T11:00:00Z'))).dia).toBe('2026-12-30')
  })

  it('avisa si faltan los cobros del QR anterior', async () => {
    responde([], { legacyUnavailable: true })
    expect((await ventasDeHoy('v')).legacyUnavailable).toBe(true)
  })

  it('sin el desglose truena, en vez de decir que se cobraron $0', async () => {
    resumen.mockResolvedValue({ summary: {} })
    await expect(ventasDeHoy('v')).rejects.toThrow()
  })
})
