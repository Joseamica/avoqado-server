/**
 * 🔴 «Activa tus cobros» en una organización SIN fila de alta (hz:5c80eb2d:D1, 15-dic).
 *
 * Una organización hecha a mano o vieja no tiene `OnboardingProgress`. «Guardar dirección» hacía `onboardingProgress.update`
 * sin tener nada que escribir ahí: P2025, la transacción revertía también la dirección y el panel recibía un 500. Contra
 * Postgres de verdad, porque la prueba unitaria sólo ve mocks.
 *
 * Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci \
 *   --testPathPattern activacionSinFilaDeAlta
 */
import prisma from '@/utils/prismaClient'
import { updatePaymentActivationProfile } from '@/services/dashboard/paymentActivation.service'

const CLABE_BBVA = '012180012345678909'
const suf = `activacion-sin-alta-${process.pid}-${Date.now()}`
let orgId = ''
let venueId = ''
let duenoId = ''

const direccion = { address: 'Av. Reforma 1', city: 'CDMX', state: 'CDMX', zipCode: '06600' }
const direccionSelect = { address: true, city: true, state: true, zipCode: true } as const

beforeAll(async () => {
  if (!/test/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
  orgId = (await prisma.organization.create({ data: { name: suf, email: `${suf}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: suf, slug: suf } })).id
  duenoId = (
    await prisma.staff.create({ data: { email: `owner-${suf}@staff.test`, firstName: 'Dueña', lastName: 'Activa', active: true } })
  ).id
})

afterAll(async () => {
  if (!orgId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.onboardingProgress.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: duenoId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('activar cobros sin fila de alta', () => {
  it('🔴 guarda la dirección del local y NO crea fila de alta', async () => {
    expect(await prisma.onboardingProgress.findUnique({ where: { organizationId: orgId } })).toBeNull()

    const r = await updatePaymentActivationProfile(venueId, orgId, { venueAddress: direccion }, duenoId)

    expect(r.profile.venueAddressPresent).toBe(true)
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: direccionSelect })).toEqual(direccion)
    expect(await prisma.onboardingProgress.findUnique({ where: { organizationId: orgId } })).toBeNull()
  })

  it('🔴 la CLABE sin fila de alta NO la inventa: 409 y la transacción no deja nada (ni la dirección que venía junto)', async () => {
    await expect(
      updatePaymentActivationProfile(
        venueId,
        orgId,
        { venueAddress: { ...direccion, address: 'Av. Reforma 9' }, bank: { clabe: CLABE_BBVA, accountHolder: 'Dueña Activa' } },
        duenoId,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ONBOARDING_RECORD_MISSING' })

    expect(await prisma.onboardingProgress.findUnique({ where: { organizationId: orgId } })).toBeNull()
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).address).toBe(direccion.address)
  })

  // ── REGRESIÓN: con fila de alta, todo igual que antes ──────────────────────
  it('con fila de alta: la dirección no toca el formulario ni el espejo, y la CLABE se sigue espejando', async () => {
    await prisma.onboardingProgress.create({
      data: {
        organizationId: orgId,
        currentStep: 7,
        completedSteps: [1, 2, 3, 4, 5, 6, 7],
        v2SetupData: { step7: { clabe: '002010077777777771', bankName: 'Banamex' } },
        step8_paymentInfo: { clabe: '002010077777777771', bankName: 'Banamex', accountHolder: 'Dueña', accountType: 'checking' },
      },
    })
    const antes = await prisma.onboardingProgress.findUniqueOrThrow({ where: { organizationId: orgId } })

    await updatePaymentActivationProfile(venueId, orgId, { venueAddress: { ...direccion, address: 'Av. Reforma 2' } }, duenoId)
    const trasDireccion = await prisma.onboardingProgress.findUniqueOrThrow({ where: { organizationId: orgId } })
    expect(trasDireccion.v2SetupData).toEqual(antes.v2SetupData)
    expect(trasDireccion.step8_paymentInfo).toEqual(antes.step8_paymentInfo)
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).address).toBe('Av. Reforma 2')

    await updatePaymentActivationProfile(venueId, orgId, { bank: { clabe: CLABE_BBVA, accountHolder: 'Dueña Activa' } }, duenoId)
    const fila = await prisma.onboardingProgress.findUniqueOrThrow({ where: { organizationId: orgId } })
    expect(fila).toMatchObject({ currentStep: 7, completedSteps: [1, 2, 3, 4, 5, 6, 7] })
    expect((fila.v2SetupData as any).step7).toMatchObject({ clabe: CLABE_BBVA, bankName: 'BBVA México' })
    expect(fila.step8_paymentInfo).toMatchObject({ clabe: CLABE_BBVA, bankName: 'BBVA México', accountType: 'checking' })
  })
})
