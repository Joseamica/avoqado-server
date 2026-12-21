/**
 * H0 (28-oct-2026), contra Postgres de verdad (Codex r2: las pruebas unitarias simulan la base y no demuestran la carrera
 * ni el todo-o-nada). El alta con el plan confirmado se termina sola desde el cobro, el aviso de Stripe, el barrido o el
 * botón «Entrar», y pueden llegar A LA VEZ: gana uno, los demás ven «ya terminada», y el alta queda con sus tres marcas
 * (progreso, negocio y organización) y UNA sola entrada en la bitácora.
 * Promesa: Avoqado/docs/audit/2026-10-28-alta-pagada-se-termina-sola/promesa.md.
 */
import prisma from '@/utils/prismaClient'
import { terminarAltaCobrada } from '@/services/onboarding/terminarAltaCobrada'
// La integración simula la bitácora para TODAS las suites (tests/__helpers__/integration-setup.ts): se cuentan sus
// llamadas por organización, no filas.
import { logAction } from '@/services/dashboard/activity-log.service'

const SUFIJO = `alta${Date.now().toString(36)}`
const organizaciones: string[] = []
let n = 0

async function crearAlta(
  opciones: {
    plan?: 'ACTIVE' | 'IN_PROGRESS' | 'NONE'
    progresoTerminado?: boolean
    hybridPurchaseId?: string
    suscripcionDelAlta?: string
  } = {},
) {
  n += 1
  const org = await prisma.organization.create({
    data: { name: `Org ${SUFIJO} ${n}`, email: `o${n}-${SUFIJO}@test.local`, phone: '5500000000' },
  })
  organizaciones.push(org.id)
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Tacos ${SUFIJO} ${n}`, slug: `tacos-${SUFIJO}-${n}`, status: 'ONBOARDING' },
  })
  await prisma.onboardingProgress.create({
    data: {
      organizationId: org.id,
      completedSteps: [],
      wizardVersion: 2,
      planActivationStatus: opciones.plan ?? 'ACTIVE',
      ...(opciones.suscripcionDelAlta ? { planStripeSubscriptionId: opciones.suscripcionDelAlta } : {}),
      termsAcceptedAt: new Date(),
      ...(opciones.progresoTerminado ? { completedAt: new Date(), currentStep: 7 } : {}),
      v2SetupData: {
        step2: { businessName: `Tacos ${SUFIJO} ${n}` },
        plan: {
          tier: 'PRO',
          interval: 'monthly',
          payNow: true,
          ...(opciones.hybridPurchaseId ? { hybridPurchaseId: opciones.hybridPurchaseId } : {}),
        },
      },
    },
  })
  return { orgId: org.id, venueId: venue.id }
}

async function marcas(orgId: string, venueId: string) {
  const [p, o, v] = await Promise.all([
    prisma.onboardingProgress.findUnique({ where: { organizationId: orgId }, select: { completedAt: true } }),
    prisma.organization.findUnique({ where: { id: orgId }, select: { onboardingCompletedAt: true } }),
    prisma.venue.findUnique({ where: { id: venueId }, select: { status: true } }),
  ])
  const bitacora = (logAction as jest.Mock).mock.calls.filter(
    ([a]) => a?.organizationId === orgId && a?.action === 'ONBOARDING_COMPLETED',
  ).length
  return { progreso: !!p?.completedAt, organizacion: !!o?.onboardingCompletedAt, negocio: v?.status, bitacora }
}

/** `logAction` va sin esperar: se le da un respiro antes de contar sus llamadas. */
const bitacoraAlDia = () => new Promise(r => setTimeout(r, 50))

afterAll(async () => {
  if (organizaciones.length === 0) return
  await prisma.onboardingProgress.deleteMany({ where: { organizationId: { in: organizaciones } } })
  // La compra es inmutable por trigger: se borra con los triggers apagados SÓLO en esta transacción y SÓLO las de esta suite
  // (mismo patrón que planesPorVersion).
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.hybridPurchase.deleteMany({ where: { venue: { organizationId: { in: organizaciones } } } })
  })
  await prisma.venue.deleteMany({ where: { organizationId: { in: organizaciones } } })
  await prisma.organization.deleteMany({ where: { id: { in: organizaciones } } })
  await prisma.$disconnect()
})

describe('terminarAltaCobrada contra Postgres', () => {
  it('🔴 seis cierres a la vez: gana UNO, el alta queda con sus tres marcas y una sola entrada en la bitácora', async () => {
    const { orgId, venueId } = await crearAlta()

    const resultados = await Promise.all(
      (['cobro', 'aviso-stripe', 'barrido', 'navegador', 'cobro', 'barrido'] as const).map(via =>
        terminarAltaCobrada(orgId, { via, repararParcial: via === 'barrido' }),
      ),
    )
    await bitacoraAlDia()

    expect(resultados.filter(r => r.estado === 'TERMINADA')).toHaveLength(1)
    for (const r of resultados) expect(['TERMINADA', 'YA_TERMINADA', 'NADA']).toContain(r.estado)
    expect(await marcas(orgId, venueId)).toEqual({ progreso: true, organizacion: true, negocio: 'ACTIVE', bitacora: 1 })
  })

  it('después de terminar, un cierre más contesta YA_TERMINADA sin escribir', async () => {
    const { orgId, venueId } = await crearAlta()
    await terminarAltaCobrada(orgId, { via: 'cobro' })
    const r = await terminarAltaCobrada(orgId, { via: 'navegador' })
    await bitacoraAlDia()
    expect(r.estado).toBe('YA_TERMINADA')
    expect((await marcas(orgId, venueId)).bitacora).toBe(1)
  })

  it('🔴 un cierre a medias (progreso marcado, organización y negocio no) sólo lo repara el barrido', async () => {
    const { orgId, venueId } = await crearAlta({ progresoTerminado: true })

    expect(await terminarAltaCobrada(orgId, { via: 'cobro' })).toEqual({ estado: 'NADA', motivo: 'CIERRE_EN_CURSO' })
    expect(await marcas(orgId, venueId)).toMatchObject({ organizacion: false, negocio: 'ONBOARDING' })

    const r = await terminarAltaCobrada(orgId, { via: 'barrido', repararParcial: true })
    expect(r.estado).toBe('TERMINADA')
    expect(await marcas(orgId, venueId)).toMatchObject({ progreso: true, organizacion: true, negocio: 'ACTIVE' })
  })

  it.each(['IN_PROGRESS', 'NONE'] as const)('🔴 con el plan en %s no toca nada', async plan => {
    const { orgId, venueId } = await crearAlta({ plan })
    const r = await terminarAltaCobrada(orgId, { via: 'barrido', repararParcial: true })
    expect(r).toEqual({ estado: 'NADA', motivo: 'PLAN_NO_CONFIRMADO' })
    expect(await marcas(orgId, venueId)).toEqual({ progreso: false, organizacion: false, negocio: 'ONBOARDING', bitacora: 0 })
  })

  it('🔴 si la guardia de compra híbrida rechaza dentro del candado, no queda NADA escrito', async () => {
    const { orgId, venueId } = await crearAlta({ hybridPurchaseId: 'cnoexiste000000000000000000' })
    await expect(terminarAltaCobrada(orgId, { via: 'cobro' })).rejects.toMatchObject({ code: 'HYBRID_ACTIVATION_PENDING' })
    expect(await marcas(orgId, venueId)).toEqual({ progreso: false, organizacion: false, negocio: 'ONBOARDING', bitacora: 0 })
  })
})

/** Una compra de «Tu plan» del negocio (lo mínimo que lee el cierre: negocio y estado). */
async function compraDe(venueId: string, status: string) {
  n += 1
  return prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'staff-prueba',
      quote: {},
      quoteHash: `h-${SUFIJO}-${n}`,
      quoteExpiresAt: new Date(Date.now() + 3_600_000),
      status,
      acceptedAt: new Date(),
    },
    select: { id: true },
  })
}

describe('Planes libres D2 (Codex código r1 #1): la compra del alta ya entregada termina el alta sola', () => {
  it('🔴 con la compra COMPLETED del negocio del alta, el alta queda con sus tres marcas y una sola entrada', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE' })
    const compra = await compraDe(venueId, 'COMPLETED')

    const r = await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id })
    await bitacoraAlDia()

    expect(r).toMatchObject({ estado: 'TERMINADA', reparada: false })
    expect(await marcas(orgId, venueId)).toEqual({ progreso: true, organizacion: true, negocio: 'ACTIVE', bitacora: 1 })
  })

  it.each(['PAYMENT_PENDING', 'PAID', 'DELIVERING'])('🔴 una compra %s (todavía no entregada) no termina nada', async status => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE' })
    const compra = await compraDe(venueId, status)

    expect(await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id })).toEqual({
      estado: 'NADA',
      motivo: 'PLAN_NO_CONFIRMADO',
    })
    expect(await marcas(orgId, venueId)).toEqual({ progreso: false, organizacion: false, negocio: 'ONBOARDING', bitacora: 0 })
  })

  it('🔴 la compra de OTRA organización no termina esta alta', async () => {
    const otra = await crearAlta({ plan: 'NONE' })
    const compraAjena = await compraDe(otra.venueId, 'COMPLETED')
    const { orgId, venueId } = await crearAlta({ plan: 'NONE' })

    expect(await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compraAjena.id })).toEqual({
      estado: 'NADA',
      motivo: 'PLAN_NO_CONFIRMADO',
    })
    expect(await marcas(orgId, venueId)).toMatchObject({ progreso: false, negocio: 'ONBOARDING' })
  })

  it('🔴 un alta que ya cobró su propio plan no la cierra la compra (la cierra su cobro)', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'ACTIVE', suscripcionDelAlta: `sub_${SUFIJO}` })
    const compra = await compraDe(venueId, 'COMPLETED')

    expect(await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id })).toEqual({
      estado: 'NADA',
      motivo: 'PLAN_YA_PAGADO',
    })
    expect((await marcas(orgId, venueId)).progreso).toBe(false)
  })

  it('🔴 con otra compra del alta sin terminar, no se cierra (la guardia de compra híbrida) y no queda nada escrito', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE' })
    const compra = await compraDe(venueId, 'COMPLETED')
    await compraDe(venueId, 'PAID')

    await expect(terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id })).rejects.toMatchObject({
      code: 'HYBRID_ACTIVATION_PENDING',
    })
    expect(await marcas(orgId, venueId)).toEqual({ progreso: false, organizacion: false, negocio: 'ONBOARDING', bitacora: 0 })
  })

  it('🔴 a medias (progreso marcado, negocio no) sólo lo repara el barrido', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE', progresoTerminado: true })
    const compra = await compraDe(venueId, 'COMPLETED')

    expect(await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id })).toEqual({
      estado: 'NADA',
      motivo: 'CIERRE_EN_CURSO',
    })
    const r = await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id, repararParcial: true })
    expect(r).toMatchObject({ estado: 'TERMINADA', reparada: true })
    expect(await marcas(orgId, venueId)).toMatchObject({ progreso: true, organizacion: true, negocio: 'ACTIVE' })
  })

  // Codex D2 código r3 #1: el navegador marcó el progreso y activó la sucursal, y se cayó antes de la organización.
  it('🔴 a medias con la sucursal ya activa: el barrido lo repara', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE', progresoTerminado: true })
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })
    const compra = await compraDe(venueId, 'COMPLETED')

    const r = await terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id, repararParcial: true })
    expect(r.estado).toBe('TERMINADA')
    expect(await marcas(orgId, venueId)).toMatchObject({ progreso: true, organizacion: true, negocio: 'ACTIVE' })
  })

  it('🔴 la entrega y el barrido a la vez: gana UNO', async () => {
    const { orgId, venueId } = await crearAlta({ plan: 'NONE' })
    const compra = await compraDe(venueId, 'COMPLETED')

    const resultados = await Promise.all(
      [false, true, false, true].map(repararParcial =>
        terminarAltaCobrada(orgId, { via: 'compra-del-alta', compraId: compra.id, repararParcial }),
      ),
    )
    await bitacoraAlDia()

    expect(resultados.filter(r => r.estado === 'TERMINADA')).toHaveLength(1)
    expect(await marcas(orgId, venueId)).toEqual({ progreso: true, organizacion: true, negocio: 'ACTIVE', bitacora: 1 })
  })
})
