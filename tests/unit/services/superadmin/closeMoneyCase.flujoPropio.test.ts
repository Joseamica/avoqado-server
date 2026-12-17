/**
 * Planes libres C2 (r8 #4): los casos de un abono SPEI los cierra su propio flujo; el cierre genérico de «Casos de dinero» los rechaza
 * con 409 CASO_SE_CIERRA_EN_SU_FLUJO sin escribir. Las demás categorías cierran como hoy (regresión).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'

const abierto = (category: string) => ({
  id: 'caso-1',
  category,
  stripeEventId: 'k',
  venueId: 'venue',
  venue: { name: 'Sucursal' },
  amount: { toFixed: () => '100.00' },
  expectedState: {},
  observedState: {},
  detectedAt: new Date('2026-12-14T00:00:00Z'),
  dueAt: new Date('2026-12-17T00:00:00Z'),
  owner: 'Avoqado',
  resolvedAt: null,
  resolvedBy: null,
  resolution: null,
  resolutionKind: null,
})

const cerrar = () => closeMoneyCase({ id: 'caso-1', tipo: 'EXPLICADO', texto: 'Ya se revisó', montoVisto: '100.00', staffId: 'staff' })

describe('closeMoneyCase: los casos SPEI que cierra su propio flujo', () => {
  beforeEach(() => {
    prismaMock.moneyAnomaly.updateMany.mockReset()
    prismaMock.moneyAnomaly.findUnique.mockReset()
    prismaMock.moneyAnomaly.findUniqueOrThrow.mockReset()
  })

  it.each([
    ['SPEI_SIN_APLICAR', 'Este caso se cierra cuando el abono se aplica o se devuelve'],
    ['SPEI_DEVOLUCION', 'Este caso se cierra al guardar la evidencia de la devolución'],
    ['SPEI_SOBRANTE', 'Este caso se cierra al guardar la devolución del sobrante o su explicación'],
    // Codex C r3 #2 (Astra): los de captura equivocada se cierran al corregir la captura (B2), nunca con «Explicado»/«Devuelto».
    ['SPEI_IMPORTE_DISTINTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    ['SPEI_SALIDA_EN_OTRA_DEVOLUCION', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    ['SPEI_SENTIDO_EN_CONFLICTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    // Codex C r4 #1: el mismo depósito usado para dos destinos.
    ['SPEI_DESTINO_EN_CONFLICTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
  ])('%s: 409 CASO_SE_CIERRA_EN_SU_FLUJO con su texto, y el UPDATE excluye esas categorías', async (category, texto) => {
    prismaMock.moneyAnomaly.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.moneyAnomaly.findUnique.mockResolvedValue(abierto(category))

    await expect(cerrar()).rejects.toMatchObject({ statusCode: 409, code: 'CASO_SE_CIERRA_EN_SU_FLUJO', message: texto })
    expect(prismaMock.moneyAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'caso-1',
          resolvedAt: null,
          category: {
            notIn: expect.arrayContaining([
              'SPEI_SIN_APLICAR',
              'SPEI_DEVOLUCION',
              'SPEI_SOBRANTE',
              'SPEI_IMPORTE_DISTINTO',
              'SPEI_SALIDA_EN_OTRA_DEVOLUCION',
              'SPEI_SENTIDO_EN_CONFLICTO',
              'SPEI_DESTINO_EN_CONFLICTO',
            ]),
          },
        }),
      }),
    )
  })

  it.each(['SPEI_SALIDA_DE_MAS', 'SPEI_SALIDA_SIN_REVISAR', 'CARD_LATE', 'CASH_WITH_CARD_IN_DOUBT'])(
    '%s (regresión): con el monto que vio, cierra como hoy',
    async category => {
      prismaMock.moneyAnomaly.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.moneyAnomaly.findUniqueOrThrow.mockResolvedValue({ ...abierto(category), resolvedAt: new Date(), resolvedBy: 'staff' })
      prismaMock.staff.findMany.mockResolvedValue([])
      await expect(cerrar()).resolves.toMatchObject({ id: 'caso-1', category })
    },
  )

  it('(regresión) un caso SPEI de flujo propio ya cerrado sigue diciendo quién lo cerró, no CASO_SE_CIERRA_EN_SU_FLUJO', async () => {
    prismaMock.moneyAnomaly.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.moneyAnomaly.findUnique.mockResolvedValue({ ...abierto('SPEI_DEVOLUCION'), resolvedAt: new Date(), resolvedBy: 'SYSTEM' })
    prismaMock.staff.findMany.mockResolvedValue([])
    await expect(cerrar()).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Este caso ya lo cerró') })
  })
})
