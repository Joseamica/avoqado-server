/**
 * hz:5c5a6715:D10 · Cerrar un mes contable que ya está cerrado no cambia nada (founder, 29-dic-2026: «A»).
 * Antes, el segundo cierre borraba el motivo, la fecha y quién lo cerró.
 */
import { closePeriod, listPeriodLocks, reopenPeriod } from '@/services/fiscal/accountingPeriodLock.service'
import prisma from '@/utils/prismaClient'
import { assertDisposableCatalogPublicationDatabase } from '../master-catalog/catalogPublicationIntegrationHarness'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

const MES = '2026-06'
const nadie = { staffId: null }
const candado = (x: Negocio) =>
  prisma.accountingPeriodLock.findUniqueOrThrow({
    where: { organizationId_rfc_period: { organizationId: x.organizationId, rfc: x.rfc, period: MES } },
  })

beforeAll(() => assertDisposableCatalogPublicationDatabase())
afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

describe('cerrar un mes ya cerrado', () => {
  it.each([[undefined], ['otro motivo']])('conserva motivo, fecha y quién (segundo motivo: %s)', async segundo => {
    const x = await nuevoNegocio({ contabilidad: false })
    expect(await closePeriod(x.venueId, MES, nadie, 'Declarado')).not.toHaveProperty('sinCambios')
    const antes = await candado(x)

    expect(await closePeriod(x.venueId, MES, nadie, segundo)).toEqual({
      needsFiscalSetup: false,
      period: MES,
      status: 'CLOSED',
      sinCambios: true,
    })
    expect(await candado(x)).toEqual(antes)
    expect(antes.reason).toBe('Declarado')
  })

  it('dos personas lo cierran a la vez: queda un cierre entero, no una mezcla, y sólo una lo cerró', async () => {
    const x = await nuevoNegocio({ contabilidad: false })
    const r = await Promise.all(['Ana', 'Beto'].map(m => closePeriod(x.venueId, MES, nadie, m)))

    const ganador = r.findIndex(c => !c.sinCambios)
    expect(r.filter(c => c.sinCambios)).toHaveLength(1)
    expect((await candado(x)).reason).toBe(['Ana', 'Beto'][ganador])
  })

  it('reabierto se vuelve a cerrar con su motivo nuevo y sin datos de la reapertura', async () => {
    const x = await nuevoNegocio({ contabilidad: false })
    await closePeriod(x.venueId, MES, nadie, 'Declarado')
    await reopenPeriod(x.venueId, MES, nadie, 'corrección')

    expect(await closePeriod(x.venueId, MES, nadie, 'Complementaria')).not.toHaveProperty('sinCambios')
    expect((await listPeriodLocks(x.venueId)).locks).toEqual([
      { period: MES, status: 'CLOSED', closedAt: expect.any(Date), reopenedAt: null, reason: 'Complementaria' },
    ])
  })
})
