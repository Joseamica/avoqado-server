import { prismaMock } from '../../../__helpers__/setup'
import { crearNegocioNuevo, resolverAtribucionDelAlta, type AtribucionDelAlta } from '@/services/onboarding/nuevoNegocio'
import { signupUser } from '@/services/onboarding/signup.service'
jest.mock('@/services/launchCampaigns/launchCampaign.service', () => ({ findClaimableByCodeOrSlug: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmailVerification: jest.fn() } }))
jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hash') }))
it('persists a recommendation with the new organization for email and Google without reserving a price or place', async () => {
  const attribution = await resolverAtribucionDelAlta({ hybridOfferSlug: 'septiembre-flex' })
  prismaMock.organization.create.mockResolvedValue({ id: 'org' } as any)
  prismaMock.staff.create.mockResolvedValue({ id: 'staff' } as any)
  await crearNegocioNuevo(prismaMock as any, {
    email: 'a@b.test',
    hashedPassword: null,
    firstName: '',
    lastName: '',
    organizationName: '',
    emailVerified: true,
    wizardVersion: 2,
    acquisitionSource: 'dashboard_signup_google',
    atribucion: attribution,
  })
  expect(prismaMock.onboardingProgress.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ v2SetupData: { hybrid: { hybridOfferSlug: 'septiembre-flex' } } }) }),
  )
  expect(prismaMock.hybridRedemption.create).not.toHaveBeenCalled()
  expect((await resolverAtribucionDelAlta({ hybridOfferSlug: 'https://evil.test' })).hybridOfferSlug).toBeUndefined()
})

describe('la liga de un plan oculto se guarda con la cuenta, para terminar el alta en otro aparato', () => {
  const LIGA = 'Zx_9-aQ4bT7kLm2NpR5sWd'
  const progresoGuardado = () => prismaMock.onboardingProgress.create.mock.calls.at(-1)![0].data
  beforeEach(() => {
    prismaMock.organization.create.mockResolvedValue({ id: 'org' } as any)
    prismaMock.staff.create.mockResolvedValue({ id: 'staff' } as any)
  })
  async function crear(pedida: AtribucionDelAlta) {
    await crearNegocioNuevo(prismaMock as any, {
      email: 'a@b.test',
      hashedPassword: null,
      firstName: '',
      lastName: '',
      organizationName: '',
      emailVerified: true,
      acquisitionSource: 'dashboard_signup_google',
      atribucion: await resolverAtribucionDelAlta(pedida),
    })
    return progresoGuardado()
  }

  it('🔴 sola, o junto a la oferta: ninguna pisa a la otra', async () => {
    expect((await crear({ ligaDelPlan: LIGA })).v2SetupData).toStrictEqual({ hybrid: { ligaDelPlan: LIGA } })
    expect((await crear({ hybridOfferSlug: 'septiembre-flex', ligaDelPlan: LIGA })).v2SetupData).toStrictEqual({
      hybrid: { hybridOfferSlug: 'septiembre-flex', ligaDelPlan: LIGA },
    })
    expect((await crear({ hybridOfferSlug: 'septiembre-flex' })).v2SetupData).toStrictEqual({
      hybrid: { hybridOfferSlug: 'septiembre-flex' },
    })
  })

  it('🔴 sin ninguna, o con una clave que no lo es, la cuenta nace y `v2SetupData` no se escribe', async () => {
    expect(await crear({})).not.toHaveProperty('v2SetupData')
    expect(await crear({ ligaDelPlan: 'a\u0000b' })).not.toHaveProperty('v2SetupData')
  })

  it('🔴 la puerta del correo la pasa hasta el progreso', async () => {
    prismaMock.staff.findUnique.mockResolvedValue(null)
    await signupUser({ email: 'a@b.test', password: 'Cl4ve-segura-2026', ligaDelPlan: LIGA })
    expect(progresoGuardado().v2SetupData).toStrictEqual({ hybrid: { ligaDelPlan: LIGA } })
  })
})
