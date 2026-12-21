/**
 * hz:b315a89d:D2 — un cobro puede generar VARIAS comisiones (un esquema por categoría, o una liga de pago con varias
 * personas). Lo que el panel enseña de ese cobro es la suma, nunca la última fila que devolvió la base.
 */
import { Prisma } from '@prisma/client'
import {
  getCommissionByPaymentId,
  getCommissionsByPaymentIds,
} from '../../../../../src/services/dashboard/commission/commission-calculation.service'
import { prismaMock } from '@tests/__helpers__/setup'

const d = (v: string) => new Prisma.Decimal(v)
const ana = { id: 'ana', firstName: 'Ana', lastName: 'Pérez' }
const luis = { id: 'luis', firstName: 'Luis', lastName: 'Ruiz' }

const fila = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  paymentId: 'p1',
  staffId: 'ana',
  staff: ana,
  config: { name: 'Café' },
  netCommission: d('2.00'),
  effectiveRate: d('0.1'),
  baseAmount: d('20.00'),
  status: 'AGGREGATED',
  calculatedAt: new Date('2026-12-15T15:00:00Z'),
  ...over,
})
const postre = fila({ id: 'c2', config: { name: 'Postre' }, netCommission: d('10.00'), baseAmount: d('100.00'), status: 'CALCULATED' })

const conFilas = (...filas: unknown[]) => prismaMock.commissionCalculation.findMany.mockResolvedValue(filas as any)

describe('comisión de un cobro en el panel', () => {
  it('con dos esquemas suma las dos comisiones y trae cada una', async () => {
    conFilas(fila(), postre)

    const { p1 } = await getCommissionsByPaymentIds(['p1'], 'v1')

    expect(p1).toMatchObject({ netCommission: 12, baseAmount: 120, effectiveRate: 0.1, staffName: 'Ana Pérez', configName: 'Café, Postre' })
    // Una parte sigue sin cerrarse: el conjunto no se da por cerrado.
    expect(p1.status).toBe('CALCULATED')
    expect(p1.breakdown.map(b => [b.configName, b.netCommission])).toEqual([
      ['Café', 2],
      ['Postre', 10],
    ])
  })

  it('con varias personas nombra a todas y dice cuánto es de cada una', async () => {
    conFilas(fila(), fila({ id: 'c2', staffId: 'luis', staff: luis, netCommission: d('3.00') }))

    const { p1 } = await getCommissionsByPaymentIds(['p1'], 'v1')

    expect(p1).toMatchObject({ netCommission: 5, staffName: 'Ana Pérez, Luis Ruiz', configName: 'Café' })
    expect(p1.breakdown.map(b => [b.staffName, b.netCommission])).toEqual([
      ['Ana Pérez', 2],
      ['Luis Ruiz', 3],
    ])
  })

  it('suma al centavo, no en binario', async () => {
    conFilas(fila({ netCommission: d('0.10') }), fila({ id: 'c2', netCommission: d('0.20') }))
    expect((await getCommissionsByPaymentIds(['p1'], 'v1')).p1.netCommission).toBe(0.3)
  })

  it('con una sola comisión responde lo mismo que antes, y no revuelve cobros', async () => {
    conFilas(fila({ effectiveRate: d('10'), baseAmount: d('0') }), fila({ id: 'c9', paymentId: 'p2', netCommission: d('7.00') }))

    const r = await getCommissionsByPaymentIds(['p1', 'p2', 'p3'], 'v1')

    expect(r.p1).toMatchObject({ id: 'c1', staffId: 'ana', netCommission: 2, effectiveRate: 10, baseAmount: 0, status: 'AGGREGATED' })
    expect(r.p2.netCommission).toBe(7)
    expect(r.p3).toBeUndefined()
  })

  it('el detalle de un cobro usa la misma suma; sin comisión, null', async () => {
    conFilas(fila(), postre)
    expect((await getCommissionByPaymentId('p1', 'v1'))?.netCommission).toBe(12)
    conFilas()
    expect(await getCommissionByPaymentId('p1', 'v1')).toBeNull()
  })

  it('sólo lee las vigentes de su negocio, siempre en el mismo orden', async () => {
    conFilas()
    await getCommissionByPaymentId('p1', 'v1')
    expect(prismaMock.commissionCalculation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: { in: ['p1'] }, venueId: 'v1', status: { not: 'VOIDED' } },
        orderBy: [{ calculatedAt: 'asc' }, { id: 'asc' }],
      }),
    )
  })
})
