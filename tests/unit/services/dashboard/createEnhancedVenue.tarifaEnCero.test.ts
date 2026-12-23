// hz:b269897f:D9 · alta avanzada con tarifas a la medida (CUSTOM): una tarifa en 0 es un dato. Antes `0 || 799` guardaba la renta de
// $799 (y 2 %, 3 %, 4 %, 4.5 % y $0.75) a un negocio al que el superadmin le puso $0. Lo que no viene sigue tomando el valor estándar.
import { prismaMock } from '@tests/__helpers__/setup'
import { createEnhancedVenue } from '@/services/dashboard/venue.dashboard.service'

jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  getOrCreateStripeCustomer: jest.fn(),
  createTrialSubscriptions: jest.fn(),
  cancelStripeSubscription: jest.fn(),
}))

const DUENO = 'cm00000000000000000000due1'
const NUEVO = 'cm00000000000000000000vnu1'
const quien = { userId: 'cm00000000000000000000sa01', venueDelPermisoId: 'cm00000000000000000000vpe1' }

const alta = (extra: Record<string, unknown> = {}) =>
  ({
    name: 'Cafetería Nueva',
    type: 'RESTAURANT',
    address: 'Calle 1',
    city: 'CDMX',
    state: 'CDMX',
    zipCode: '01000',
    phone: '5500000000',
    email: 'nuevo@example.test',
    currency: 'MXN',
    timezone: 'America/Mexico_City',
    enablePaymentProcessing: false,
    setupPricingStructure: true,
    pricingTier: 'CUSTOM',
    ownerStaffId: DUENO,
    ...extra,
  }) as any

const tarifasGuardadas = () => {
  expect(prismaMock.venuePricingStructure.create).toHaveBeenCalledTimes(1)
  const { debitRate, creditRate, amexRate, internationalRate, fixedFeePerTransaction, monthlyServiceFee } =
    prismaMock.venuePricingStructure.create.mock.calls[0][0].data
  return { debitRate, creditRate, amexRate, internationalRate, fixedFeePerTransaction, monthlyServiceFee }
}

describe('createEnhancedVenue · tarifas a la medida: el 0 se guarda como 0 (hz:b269897f:D9)', () => {
  beforeEach(() => {
    prismaMock.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?')
      return sql.includes('FROM "Venue"')
        ? [{ organizationId: 'cm00000000000000000000org1' }]
        : sql.includes('FROM "StaffOrganization"')
          ? [{ staffId: DUENO }]
          : []
    })
    prismaMock.venue.findFirst.mockResolvedValue(null)
    prismaMock.venue.create.mockResolvedValue({ id: NUEVO, name: 'Cafetería Nueva', slug: 'cafeteria-nueva' })
    prismaMock.staffVenue.create.mockResolvedValue({ id: 'sv-1' })
    prismaMock.venuePricingStructure.create.mockResolvedValue({ id: 'vps-1' })
  })

  it('P1 renta mensual $0, cuota fija $0 y tasas en 0 se guardan en 0, no con el valor estándar', async () => {
    await createEnhancedVenue(
      quien,
      alta({ debitRate: 0, creditRate: 0, amexRate: 0, internationalRate: 0, fixedFeePerTransaction: 0, monthlyServiceFee: 0 }),
    )

    expect(tarifasGuardadas()).toEqual({
      debitRate: 0,
      creditRate: 0,
      amexRate: 0,
      internationalRate: 0,
      fixedFeePerTransaction: 0,
      monthlyServiceFee: 0,
    })
  })

  it('lo que no viene toma el valor estándar, y lo que viene se respeta', async () => {
    await createEnhancedVenue(quien, alta({ debitRate: 0.015, monthlyServiceFee: 0 }))

    expect(tarifasGuardadas()).toEqual({
      debitRate: 0.015,
      creditRate: 0.03,
      amexRate: 0.04,
      internationalRate: 0.045,
      fixedFeePerTransaction: 0.75,
      monthlyServiceFee: 0,
    })
  })
})
