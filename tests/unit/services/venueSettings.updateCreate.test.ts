import { updateVenueSettings } from '../../../src/services/dashboard/venueSettings.dashboard.service'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn() /* el servicio lee el 'antes' para la bitácora (Codex P3-1) */, upsert: jest.fn() },
    // El guardado del modo de redondeo corre en una transacción (Codex código r3 #3): el `tx` es este mismo cliente falso.
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    activityLog: { create: jest.fn() },
  },
}))
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../src/services/access/basePlan.service', () => ({
  ...jest.requireActual('../../../src/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
}))

import prisma from '../../../src/utils/prismaClient'
import { logAction } from '../../../src/services/dashboard/activity-log.service'
import { venueHasFeatureAccess } from '../../../src/services/access/basePlan.service'

const mockedPrisma = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  venueSettings: { findUnique: jest.Mock; upsert: jest.Mock }
  $transaction: jest.Mock
  $queryRaw: jest.Mock
  activityLog: { create: jest.Mock }
}

describe('updateVenueSettings — googleReviewLink on the CREATE branch', () => {
  beforeEach(() => jest.clearAllMocks())

  it('includes googleReviewLink in the upsert CREATE payload (so a venue with no settings row still persists it)', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', googleReviewLink: 'ChIJ12345abc' })

    await updateVenueSettings('v1', { googleReviewLink: 'ChIJ12345abc' } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.googleReviewLink).toBe('ChIJ12345abc')
    // update branch still passes the raw updates through
    expect(callArg.update.googleReviewLink).toBe('ChIJ12345abc')
  })

  it('defaults googleReviewLink to null in CREATE when not provided', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1' })

    await updateVenueSettings('v1', { notifyBadReviews: false } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.googleReviewLink ?? null).toBeNull()
  })
})

describe('updateVenueSettings — managerPinOverrideEnabled on the CREATE branch', () => {
  beforeEach(() => jest.clearAllMocks())

  // 🔴 Un venue SIN fila de VenueSettings toma la rama CREATE. Si el campo no
  // viaja ahí, el switch del dashboard se ve encendido y la fila nace en false:
  // el POS nunca ofrecería el PIN y nadie sabría por qué.
  it('lo incluye en el payload CREATE (un venue sin fila de settings también lo persiste)', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', managerPinOverrideEnabled: true })

    await updateVenueSettings('v1', { managerPinOverrideEnabled: true } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.managerPinOverrideEnabled).toBe(true)
    expect(callArg.update.managerPinOverrideEnabled).toBe(true)
  })

  it('nace apagado cuando el update no lo menciona', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1' })

    await updateVenueSettings('v1', { notifyBadReviews: false } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.managerPinOverrideEnabled ?? false).toBe(false)
  })
})

describe('updateVenueSettings — enforceTableOwnership on the CREATE branch', () => {
  beforeEach(() => jest.clearAllMocks())

  // 🔴 Mismo defecto que el PIN de gerente: sin fila de settings el primer «prender» caía en la rama CREATE sin el campo,
  // la fila nacía en false y el dashboard enseñaba encendido algo que el POS nunca aplicaba (auditoría Codex, plano POS).
  it('lo incluye en el payload CREATE (un venue sin fila de settings también lo persiste)', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', enforceTableOwnership: true })

    await updateVenueSettings('v1', { enforceTableOwnership: true } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.enforceTableOwnership).toBe(true)
    expect(callArg.update.enforceTableOwnership).toBe(true)
  })

  it('nace con el default de la base cuando el update no lo menciona', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1' })

    await updateVenueSettings('v1', { notifyBadReviews: false } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create).not.toHaveProperty('enforceTableOwnership')
  })
})

describe('updateVenueSettings — cashRoundingMode (redondeo de efectivo)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockedPrisma))
  })

  // Mismo defecto que los demás switches: sin fila de settings el primer «prender» cae en la rama CREATE.
  it("guarda 'UP' en las dos ramas del upsert y la bitácora dice quién y de qué a qué", async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ cashRoundingMode: 'OFF' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', cashRoundingMode: 'UP' })

    await updateVenueSettings('v1', { cashRoundingMode: 'UP' } as any, 'staff-1')

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.cashRoundingMode).toBe('UP')
    expect(callArg.update).toEqual({ cashRoundingMode: 'UP' })
    expect(mockedPrisma.activityLog.create).toHaveBeenCalledWith({
      data: {
        staffId: 'staff-1',
        venueId: 'v1',
        action: 'SETTINGS_UPDATED',
        entity: 'VenueSettings',
        entityId: 'v1',
        data: { updatedFields: ['cashRoundingMode'], changes: { cashRoundingMode: { from: 'OFF', to: 'UP' } } },
      },
    })
    // Una sola bitácora: la de la transacción, no la «best-effort» de afuera.
    expect(logAction).not.toHaveBeenCalled()
  })

  // Codex código r4 #3: de verdad SIN fila (findUnique → null, no una fila simulada con OFF). El «antes» es el default que ven el
  // DASHBOARD y el POS: 'OFF'.
  it('🔴 sin fila de ajustes, el primer cambio registra el modo de OFF a UP', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.findUnique.mockResolvedValue(null)
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', cashRoundingMode: 'UP' })

    await updateVenueSettings('v1', { cashRoundingMode: 'UP' } as any, 'staff-1')

    expect(mockedPrisma.venueSettings.upsert.mock.calls[0][0].create.cashRoundingMode).toBe('UP')
    expect(mockedPrisma.activityLog.create.mock.calls[0][0].data.data).toEqual({
      updatedFields: ['cashRoundingMode'],
      changes: { cashRoundingMode: { from: 'OFF', to: 'UP' } },
    })
  })

  // Codex código r3 #3: leer el «antes», guardar y la bitácora, en UNA transacción y con el candado del negocio tomado ANTES de leer.
  it('🔴 el candado del negocio va antes de leer el «antes»; lectura, guardado y bitácora dentro de la misma transacción', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ cashRoundingMode: 'OFF' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1', cashRoundingMode: 'DOWN' })
    const orden: string[] = []
    // Plantilla etiquetada: $queryRaw`…${valor}…` llega como (textos, ...valores).
    mockedPrisma.$queryRaw.mockImplementation(async (_textos: unknown, valor: unknown) => {
      orden.push(`candado:${String(valor)}`)
    })
    mockedPrisma.venueSettings.findUnique.mockImplementation(async () => (orden.push('leer'), { cashRoundingMode: 'OFF' }))
    mockedPrisma.venueSettings.upsert.mockImplementation(async () => (orden.push('guardar'), { id: 's1' }))
    mockedPrisma.activityLog.create.mockImplementation(async () => orden.push('bitacora'))
    mockedPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      orden.push('BEGIN')
      const r = await fn(mockedPrisma)
      orden.push('COMMIT')
      return r
    })

    await updateVenueSettings('v1', { cashRoundingMode: 'DOWN' } as any, 'staff-1')

    expect(orden).toEqual(['BEGIN', 'candado:redondeo-de-efectivo:v1', 'leer', 'guardar', 'bitacora', 'COMMIT'])
  })

  it('🔴 si la bitácora falla, el guardado falla con ella (nunca el cambio sin su evento)', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ cashRoundingMode: 'OFF' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1' })
    mockedPrisma.activityLog.create.mockRejectedValue(new Error('activity log down'))

    await expect(updateVenueSettings('v1', { cashRoundingMode: 'UP' } as any, 'staff-1')).rejects.toThrow('activity log down')
  })

  it('un PUT de otro campo no lo toca en ninguna de las dos ramas (nace con el default OFF de la base)', async () => {
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.findUnique.mockResolvedValue(null)
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1' })

    await updateVenueSettings('v1', { notifyBadReviews: false } as any)

    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create).not.toHaveProperty('cashRoundingMode')
    expect(callArg.update).not.toHaveProperty('cashRoundingMode')
  })
})

describe('updateVenueSettings — la pregunta del dueño (Pro)', () => {
  const plan = venueHasFeatureAccess as jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    mockedPrisma.venue.findUnique.mockResolvedValue({ id: 'v1' })
    mockedPrisma.venueSettings.upsert.mockResolvedValue({ id: 's1', venueId: 'v1' })
  })

  it('con Pro se guarda, también en un negocio sin renglón de ajustes', async () => {
    plan.mockResolvedValue(true)
    await updateVenueSettings('v1', { reviewQuestion: '¿Qué tal tu corte?' } as any)
    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.reviewQuestion).toBe('¿Qué tal tu corte?')
    expect(callArg.update.reviewQuestion).toBe('¿Qué tal tu corte?')
  })

  it('en Gratis se rechaza y no guarda nada', async () => {
    plan.mockResolvedValue(false)
    await expect(updateVenueSettings('v1', { reviewQuestion: 'Hola' } as any)).rejects.toMatchObject({
      statusCode: 403,
      code: 'REVIEW_QUESTION_REQUIRES_PRO',
      message: 'Escribir tu propia pregunta es parte del plan Pro.',
    })
    expect(mockedPrisma.venueSettings.upsert).not.toHaveBeenCalled()
  })

  it('las otras preguntas van con el mismo candado: con Pro se guardan, en Gratis no', async () => {
    plan.mockResolvedValue(true)
    await updateVenueSettings('v1', { reviewExtraQuestions: ['¿La comida?'] } as any)
    const callArg = mockedPrisma.venueSettings.upsert.mock.calls[0][0]
    expect(callArg.create.reviewExtraQuestions).toEqual(['¿La comida?'])
    expect(callArg.update.reviewExtraQuestions).toEqual(['¿La comida?'])

    plan.mockResolvedValue(false)
    await expect(updateVenueSettings('v1', { reviewExtraQuestions: ['¿La comida?'] } as any)).rejects.toMatchObject({
      code: 'REVIEW_QUESTION_REQUIRES_PRO',
    })
  })

  it('quitar las otras se puede siempre, aun en Gratis', async () => {
    plan.mockResolvedValue(false)
    await updateVenueSettings('v1', { reviewExtraQuestions: [] } as any)
    expect(mockedPrisma.venueSettings.upsert).toHaveBeenCalled()
    expect(plan).not.toHaveBeenCalled()
  })

  it('quitarla se puede siempre, aun en Gratis', async () => {
    plan.mockResolvedValue(false)
    await updateVenueSettings('v1', { reviewQuestion: null } as any)
    expect(mockedPrisma.venueSettings.upsert).toHaveBeenCalled()
    expect(plan).not.toHaveBeenCalled()
  })
})
