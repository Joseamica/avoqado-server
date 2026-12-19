// Planes libres E4 contra Postgres de verdad: la tarjeta para el día que vence el plan con una prueba local de Pro. Los candados del plan
// son los reales (confirmar y el webhook a la vez dejan un solo apunte), la lista del otro intervalo sale de la MISMA versión (filtro
// JSON de `hybridPublicationIds`) y el índice de «un apunte vivo por negocio» se respeta al reemplazar. Stripe se simula.
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import { planDePagoDe, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { aplicarTarjeta, cambiarIntervalo, prepararTarjeta, quitarTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return true
  },
}))
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
}))
const mockCrearSetupIntent = jest.fn()
const mockSetupIntent = jest.fn()
const mockDetach = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  createPlanSetupIntent: (...a: unknown[]) => mockCrearSetupIntent(...a),
  stripe: {
    setupIntents: { retrieve: (...a: unknown[]) => mockSetupIntent(...a) },
    paymentMethods: {
      retrieve: async (id: string) => ({ id, customer: 'cus_e4', card: { fingerprint: `fp_${id}`, brand: 'visa', last4: '4242' } }),
      list: async () => ({
        data: [1, 2, 3].map(i => ({ id: `pm_${i}`, card: { fingerprint: `fp_pm_${i}`, brand: 'visa', last4: '4242' } })),
      }),
      detach: (...a: unknown[]) => mockDetach(...a),
    },
    subscriptions: { list: async () => ({ data: [], has_more: false }), retrieve: jest.fn() },
    customers: { retrieve: async () => ({ id: 'cus_e4', invoice_settings: { default_payment_method: null } }) },
  },
}))

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 700_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-e4${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: '', oferta: '' }
const DEF: PlanOfferDefinitionV2 = definicionV2DePrueba()
const PRO = planDePagoDe(DEF, 'PRO')

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: {
      status: 'SUPERSEDED',
      number: OFERTA,
      definition: DEF as object,
      hybridPublicationIds: { PRO: unico('pub-m'), 'PRO:YEARLY': unico('pub-y') },
      createdById: 'e4-test',
    },
  })
  ids.oferta = v.id
  const s = await prisma.staff.create({ data: { email: `${unico('d')}@test.mx`, firstName: 'Due', lastName: 'Ña' } })
  ids.staff = s.id
})

beforeEach(() => {
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId: ids.oferta, definition: DEF, respaldo: false })
  mockCrearSetupIntent.mockReset().mockResolvedValue('seti_secret')
  mockDetach.mockReset().mockResolvedValue({})
})

afterAll(async () => {
  await prisma.$transaction(async tx => {
    await tx.cobroAlVencer.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: ids.staff } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

/** Un negocio con una prueba de Pro que termina en 15 días. */
async function negocioConPrueba() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  await prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId: venue.id,
      tipo: 'PRUEBA',
      planId: 'PRO',
      ofertaNumero: OFERTA,
      featureCodes: DEF.planes.find(p => p.id === 'PRO')!.features,
      seatCap: null,
      startsAt: new Date(Date.now() - DIA),
      endsAt: new Date(Date.now() + 15 * DIA),
    }),
  )
  return venue.id
}

/** Prepara la ventana y devuelve el SetupIntent «del banco» con sus metadatos (como Stripe los guarda). */
async function ventana(venueId: string, intervalo: 'MONTHLY' | 'YEARLY', setupIntentId: string, pm: string) {
  await prepararTarjeta(venueId, ids.staff, { planId: 'PRO', intervalo })
  const metadata = { ...mockCrearSetupIntent.mock.calls.at(-1)![1], venueId }
  return { id: setupIntentId, status: 'succeeded', customer: 'cus_e4', payment_method: pm, metadata }
}

it('guardar, confirmar y webhook a la vez, cambiar a anual, reemplazar, una ventana vieja y quitar', async () => {
  const venueId = await negocioConPrueba()
  const lista = (await prisma.planOfferVersion.findUnique({ where: { id: ids.oferta } }))!.hybridPublicationIds as Record<string, string>

  // 1. Guardar: la ruta y el webhook a la vez, con los candados de verdad → un solo apunte.
  const si1 = await ventana(venueId, 'MONTHLY', unico('seti'), 'pm_1')
  mockSetupIntent.mockResolvedValue(si1)
  const [ruta, webhook] = await Promise.all([aplicarTarjeta(si1.id, venueId), aplicarTarjeta(si1.id)])
  expect(ruta.apunte!.id).toBe(webhook.apunte!.id)
  const vivos1 = await prisma.cobroAlVencer.findMany({ where: { venueId }, take: 10 })
  expect(vivos1).toEqual([
    expect.objectContaining({
      estado: 'PENDIENTE',
      planId: 'PRO',
      publicationId: lista.PRO,
      intervalo: 'MONTHLY',
      importeCents: PRO.monthly.grossCents,
      stripePaymentMethodId: 'pm_1',
      revisionDeTarjeta: 1,
    }),
  ])

  // 2. «Paga 12 meses»: la misma fila, con la lista anual de la MISMA versión.
  await cambiarIntervalo(venueId, ids.staff, { intervalo: 'YEARLY', apunteId: ruta.apunte!.id, revision: 1 })
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: ruta.apunte!.id } })).toEqual(
    expect.objectContaining({
      estado: 'PENDIENTE',
      intervalo: 'YEARLY',
      publicationId: lista['PRO:YEARLY'],
      importeCents: PRO.annual.grossCents,
      revision: 2,
      setupIntentId: si1.id,
    }),
  )

  // 3. Otra tarjeta (la ventana que abrió después) reemplaza la viva sin chocar con «un apunte vivo por negocio». Ola E r4 (b1e r2 #4):
  // «Cambiar tarjeta» conserva sus 12 meses; pedirla mensual ya no la regresa a mensual en silencio, se rechaza.
  await expect(ventana(venueId, 'MONTHLY', unico('seti'), 'pm_x')).rejects.toMatchObject({ code: 'CAMBIAR_TARJETA_CONSERVA_EL_PLAN' })
  const vieja = await ventana(venueId, 'YEARLY', unico('seti'), 'pm_2')
  const nueva = await ventana(venueId, 'YEARLY', unico('seti'), 'pm_3')
  mockSetupIntent.mockResolvedValue(nueva)
  expect((await aplicarTarjeta(nueva.id, venueId)).aplicada).toBe(true)
  expect(await prisma.cobroAlVencer.findFirstOrThrow({ where: { venueId, estado: 'PENDIENTE' } })).toEqual(
    expect.objectContaining({
      stripePaymentMethodId: 'pm_3',
      intervalo: 'YEARLY',
      publicationId: lista['PRO:YEARLY'],
      importeCents: PRO.annual.grossCents,
    }),
  )
  // La reemplazada (pm_1) ya no la usa nadie: se desliga y no se queda en «Métodos de pago».
  expect(mockDetach).toHaveBeenCalledWith('pm_1', {}, expect.anything())
  // La ventana anterior (revisión vieja) confirmada después no crea nada y desliga su tarjeta.
  mockSetupIntent.mockResolvedValue(vieja)
  expect((await aplicarTarjeta(vieja.id, venueId)).aplicada).toBe(false)
  expect(mockDetach).toHaveBeenCalledWith('pm_2', {}, expect.anything())
  const porEstado = (await prisma.cobroAlVencer.findMany({ where: { venueId }, orderBy: { createdAt: 'asc' }, take: 10 })).map(a => [
    a.stripePaymentMethodId,
    a.estado,
  ])
  expect(porEstado).toEqual([
    ['pm_1', 'REEMPLAZADO'],
    ['pm_3', 'PENDIENTE'],
  ])

  // 4. Quitar: el apunte queda QUITADO, la revisión sube y su tarjeta se desliga.
  const antes = (await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { revisionDeTarjeta: true } })).revisionDeTarjeta
  const { mensaje } = await quitarTarjeta(venueId, ids.staff)
  expect(mensaje).toMatch(/^Listo\. Ya no se cobrará el \d{1,2}-[a-z]{3}\. Tu plan sigue hasta el \d{1,2}-[a-z]{3}$/)
  expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { revisionDeTarjeta: true } })).revisionDeTarjeta).toBe(
    antes + 1,
  )
  expect(await prisma.cobroAlVencer.count({ where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'REVISAR'] } } })).toBe(0)
  expect(mockDetach).toHaveBeenCalledWith('pm_3', {}, expect.anything())

  // Cada cambio dejó su bitácora.
  const acciones = await prisma.activityLog.groupBy({
    by: ['action'],
    where: { venueId, action: { startsWith: 'TARJETA_DEL_PLAN' } },
    _count: true,
  })
  expect(Object.fromEntries(acciones.map(a => [a.action, a._count]))).toEqual({
    TARJETA_DEL_PLAN_ABIERTA: 3,
    TARJETA_DEL_PLAN_GUARDADA: 2,
    TARJETA_DEL_PLAN_INTERVALO_CAMBIADO: 1,
    TARJETA_DEL_PLAN_QUITADA: 1,
  })
})
