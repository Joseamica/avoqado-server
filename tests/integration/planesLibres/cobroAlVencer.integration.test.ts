/**
 * Planes libres E5 (E12, R36) contra Postgres: cobrar la tarjeta guardada cuando termina la cobertura, con la cotización y la aceptación
 * híbridas REALES (candado de obligaciones, llave única por negocio, `alAceptar` en la misma transacción), la cobertura y el plazo
 * reales (`loQueVence`, `sigueEnSuPlan`) y el conciliador de hoy (`reconcileHybridBatch`). Se simulan Stripe, el inventario de
 * suscripciones, el envío del correo y el aprovisionador (el cobro sin la dueña es de E6): aquí se cuenta cuántas veces se llama.
 */
import type { VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
/**
 * En producción la versión 1 es una fila sembrada (`sembrarVersionUno`), la v1 de código. Aquí no hay ninguna (una sin puntero dejaría
 * la venta estricta en PLAN_NOT_CONFIGURED): la versión 1 que nombran los contratos se lee como la v1 de código. Sin esto, la lectura
 * estricta del plan (ola 12 de D) no reconoce el contrato y cada escritura del plan respondería 503.
 */
jest.mock('@/services/billing/planOffer', () => {
  const real = jest.requireActual('@/services/billing/planOffer')
  return {
    ...real,
    ofertasPorNumeros: async (numeros: number[], db?: unknown) => {
      const leidas = await real.ofertasPorNumeros(numeros, db)
      if (numeros.includes(1) && !leidas.has(1)) leidas.set(1, real.ofertaDeRespaldo())
      return leidas
    },
  }
})
jest.mock('@/services/access/inventarioDeObligaciones', () => ({
  inventarioDeObligaciones: jest.fn(async () => ({ vivas: [], detalle: {}, conCambiosProgramados: [] })),
}))
/** Las tarjetas ligadas de cada cliente de Stripe (cliente → [id, huella]). */
const ligadas = new Map<string, Array<[string, string]>>()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    customers: { retrieve: jest.fn(async (id: string) => ({ id, balance: 0 })) },
    checkout: { sessions: { list: jest.fn(async () => ({ data: [], has_more: false })) } },
    paymentMethods: {
      retrieve: jest.fn(async (id: string) => ({ id, type: 'card', card: { fingerprint: `fp_${id}`, brand: 'visa', last4: '4242' } })),
      list: jest.fn(async ({ customer }: { customer: string }) => ({
        data: (ligadas.get(customer) ?? []).map(([id, fp]) => ({
          id,
          type: 'card',
          card: { fingerprint: fp, brand: 'visa', last4: '4242' },
        })),
      })),
    },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
  stripeAfirmaQueNoExiste: (e: { code?: string } | null) => e?.code === 'resource_missing',
}))
const mockProvision = jest.fn()
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridProvision.service'),
  provisionHybridPurchase: (...a: unknown[]) => mockProvision(...a),
}))
const mockMandar = jest.fn()
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  ...jest.requireActual('@/services/planesLibres/avisosDelPlan.service'),
  mandarAviso: (...a: unknown[]) => mockMandar(...a),
}))

import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { reconcileHybridBatch } from '@/services/launchCampaigns/hybridLifecycle.service'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const MIN = 60_000
/**
 * Sin versión de la oferta en la base: la venta lee la v1 de código (una versión sin puntero dejaría la lectura estricta en
 * PLAN_NOT_CONFIGURED) y los contratos, la v1 de código como su versión 1 (arriba). El cobro del apunte no depende de ella: compra SU
 * publicación.
 */
const OFERTA = 1
/** Un plan por su id que sólo existe en esta prueba: su lista no choca con la de otro producto. */
const PLAN = `E5P${Date.now() % 1_000_000_000}`
let n = 0
const unico = (p: string) => `${p}-e5${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], campaign: '', pubs: [] as string[] }
let quien: string
/** La publicación que vio la dueña al guardar la tarjeta; la lista ya apunta a otra (el precio cambió o el plan se retiró). */
let congelada: string
const IMPORTE = 58000

beforeAll(async () => {
  quien = (await prisma.staff.create({ data: { email: `${unico('d')}@example.test`, firstName: 'Dueña', lastName: 'E5' } })).id
  ids.staff.push(quien)
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: IMPORTE / 100,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planId: PLAN, usuarios: null, terms }
  const key = unico('l').replace(/-/g, '')
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(Date.now() - 90 * DIA),
      endsAt: null,
      capacity: null,
      purpose: 'LIST',
      listProductKey: `PLAN:${PLAN}`,
      audience: 'ALL',
      status: 'ACTIVE',
      createdById: quien,
    },
  })
  ids.campaign = campaign.id
  for (const version of [1, 2]) {
    const pub = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: campaign.id,
        version,
        name: `${key}-${version}`,
        definition: { ...definition, terms: { ...terms, price: (IMPORTE + (version - 1) * 10000) / 100 } },
        definitionHash: String(version).repeat(64),
        includedFeatureCodes: [...REPARTO_V1.PRO],
        createdById: quien,
        stripePriceId: `price_${key}_${version}`,
        stripeProductId: `prod_${key}_${version}`,
      },
    })
    ids.pubs.push(pub.id)
  }
  congelada = ids.pubs[0]
  await prisma.hybridCampaign.update({ where: { id: campaign.id }, data: { currentPublicationId: ids.pubs[1] } })
})

beforeEach(() => {
  mockProvision.mockReset().mockResolvedValue({ status: 'PAYMENT_PENDING' })
  mockMandar.mockReset().mockResolvedValue(true)
})

// Cada pasada recorre TODOS los apuntes pendientes: los de una prueba no se quedan para la siguiente.
afterEach(async () => {
  await prisma.cobroAlVencer.updateMany({ where: { venueId: { in: ids.venues }, estado: 'PENDIENTE' }, data: { estado: 'QUITADO' } })
})

afterAll(async () => {
  // La compra, la publicación y la campaña son inmutables por trigger: se borran con los triggers apagados SÓLO aquí y SÓLO lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.cobroAlVencer.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPurchase.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: ids.pubs } } })
    await tx.hybridCampaign.deleteMany({ where: { id: ids.campaign } })
  })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.avisoDelPlan.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.$disconnect()
})

const local = (venueId: string, o: Partial<NuevoContratoLocal>): NuevoContratoLocal => ({
  venueId,
  tipo: 'PRUEBA',
  planId: 'PRO',
  ofertaNumero: OFERTA,
  featureCodes: [...REPARTO_V1.PRO],
  seatCap: null,
  startsAt: new Date(Date.now() - 30 * DIA),
  endsAt: new Date(Date.now() - 4 * MIN),
  ...o,
})

/** Un negocio con su prueba de Pro que terminó hace 4 min, su tarjeta guardada (ligada en Stripe) y su apunte PENDIENTE. */
async function negocio(o: { guardadaPorId?: string; ligada?: boolean } = {}) {
  const id = unico('neg')
  const customer = `cus_${id.replace(/-/g, '')}`
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, stripeCustomerId: customer } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  const fin = new Date(Date.now() - 4 * MIN)
  await prisma.$transaction(tx => crearContratoLocal(tx, local(venue.id, { endsAt: fin })))
  const pm = `pm_${id.replace(/-/g, '')}`
  ligadas.set(customer, o.ligada === false ? [] : [[pm, `fp_${pm}`]])
  const apunte = await prisma.cobroAlVencer.create({
    data: {
      venueId: venue.id,
      estado: 'PENDIENTE',
      // El plan que termina la cobertura (la prueba de Pro), como exige `prepararTarjeta`; si no, el cobro lo cierra REEMPLAZADO
      // (Codex b1e r1 #1). La publicación es la de la lista de esta prueba, congelada.
      planId: 'PRO',
      publicationId: congelada,
      intervalo: 'MONTHLY',
      importeCents: IMPORTE,
      stripePaymentMethodId: pm,
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '4242',
      setupIntentId: unico('seti'),
      revisionDeTarjeta: 1,
      guardadaPorId: o.guardadaPorId ?? quien,
    },
  })
  return { venueId: venue.id, apunteId: apunte.id, fin, pm }
}

/** Por qué se pospuso el apunte de este negocio (el logger está simulado en la integración); vacío si no se pospuso. */
const pospuestoPor = (venueId: string) =>
  (jest.requireMock('@/config/logger').default.warn as jest.Mock).mock.calls
    .filter(([msg, d]) => String(msg).startsWith('Cobro al vencer: el apunte se queda') && d?.venueId === venueId)
    .map(([, d]) => `${d.code}: ${d.error}`)

const comprasDe = (venueId: string) =>
  prisma.hybridPurchase.findMany({ where: { venueId, status: { not: 'QUOTED' } }, orderBy: { id: 'asc' }, take: 10 })

it('prueba que terminó hace 4 min: COBRANDO y una compra con la publicación congelada aunque el plan esté retirado', async () => {
  const { venueId, apunteId, pm } = await negocio()
  const r = await cobrarApuntesVencidos(new Date())
  expect(pospuestoPor(venueId)).toEqual([])
  expect(r.cobrando).toBeGreaterThanOrEqual(1)
  const [compra] = await comprasDe(venueId)
  expect(compra).toEqual(
    expect.objectContaining({
      status: 'ACCEPTED',
      clientKey: `cobro-${apunteId}-1`,
      cobroAlVencerId: apunteId,
      cobroSinLaDuena: true,
      importeMaximoCents: IMPORTE,
      quotedById: quien,
    }),
  )
  // La publicación que vio la dueña, no la que la lista vende hoy; y su tarjeta, congelada en la cotización.
  const quote = compra.quote as { lines: { publicationId: string }[]; paymentMethodId: string }
  expect(quote.lines.map(l => l.publicationId)).toEqual([congelada])
  expect(quote.paymentMethodId).toBe(pm)
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'COBRANDO', purchaseId: compra.id, revision: 2 }),
  )
  expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'COBRO_AL_VENCER_COBRANDO' } })).toEqual(
    expect.objectContaining({ staffId: quien, entityId: apunteId }),
  )
  expect(mockProvision).toHaveBeenCalledWith(venueId, compra.id)
})

// Ola r6 (D, coherencia b1 r4 #9, R36): apagar el interruptor no detiene una tarjeta que la dueña ya autorizó.
it('(ola r6, D) con el interruptor apagado: el apunte vencido hoy se cobra igual (COBRANDO y su compra)', async () => {
  mockListos = false
  try {
    const { venueId, apunteId } = await negocio()
    await cobrarApuntesVencidos(new Date())
    expect(pospuestoPor(venueId)).toEqual([])
    const [compra] = await comprasDe(venueId)
    expect(compra).toEqual(expect.objectContaining({ status: 'ACCEPTED', cobroAlVencerId: apunteId, cobroSinLaDuena: true }))
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
      expect.objectContaining({ estado: 'COBRANDO', purchaseId: compra.id }),
    )
    expect(mockProvision).toHaveBeenCalledWith(venueId, compra.id)
  } finally {
    mockListos = true
  }
})

it('con un prepago confirmado después del apunte: no cobra', async () => {
  const { venueId, apunteId, fin } = await negocio()
  await prisma.$transaction(tx =>
    crearContratoLocal(tx, local(venueId, { tipo: 'PREPAGO', startsAt: fin, endsAt: new Date(Date.now() + 30 * DIA) })),
  )
  await cobrarApuntesVencidos(new Date())
  expect(await comprasDe(venueId)).toEqual([])
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'PENDIENTE', revision: 1 }),
  )
  expect(mockProvision).not.toHaveBeenCalledWith(venueId, expect.anything())
})

it('pasado el corte: VENCIDO sin compra', async () => {
  const { venueId, apunteId, fin } = await negocio()
  await cobrarApuntesVencidos(new Date(fin.getTime() + 3 * DIA + MIN))
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'VENCIDO', revision: 2, purchaseId: null }),
  )
  expect(await prisma.hybridPurchase.count({ where: { venueId } })).toBe(0)
  expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'COBRO_AL_VENCER_VENCIDO' } })).toEqual(
    expect.objectContaining({ staffId: quien, entityId: apunteId }),
  )
})

it('otra compra pendiente: se queda PENDIENTE', async () => {
  const { venueId, apunteId } = await negocio()
  await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: quien,
      quote: {},
      quoteHash: unico('h'),
      quoteExpiresAt: new Date(Date.now() + DIA),
      status: 'ACCEPTED',
      acceptedAt: new Date(),
      nextAttemptAt: new Date(Date.now() + DIA),
    },
  })
  await cobrarApuntesVencidos(new Date())
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'PENDIENTE', revision: 1, purchaseId: null }),
  )
  expect(await prisma.hybridPurchase.count({ where: { venueId, cobroAlVencerId: apunteId } })).toBe(0)
})

it('dos procesos a la vez: una sola compra (llave cobro-<id>-<revisión>) y un solo cargo', async () => {
  const { venueId, apunteId } = await negocio()
  await Promise.all([cobrarApuntesVencidos(new Date()), cobrarApuntesVencidos(new Date())])
  const compras = await comprasDe(venueId)
  expect(compras).toEqual([expect.objectContaining({ status: 'ACCEPTED', clientKey: `cobro-${apunteId}-1`, cobroSinLaDuena: true })])
  expect(mockProvision.mock.calls.filter(([v]) => v === venueId)).toEqual([[venueId, compras[0].id]])
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'COBRANDO', purchaseId: compras[0].id, revision: 2 }),
  )
  expect(await prisma.activityLog.count({ where: { venueId, action: 'COBRO_AL_VENCER_COBRANDO' } })).toBe(1)
})

it('la tarjeta del apunte ya no está ligada y no hay otra con su huella: FALLO, correo y sin compra', async () => {
  const { venueId, apunteId } = await negocio({ ligada: false })
  await cobrarApuntesVencidos(new Date())
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'FALLO', revision: 2, purchaseId: null }),
  )
  expect(await prisma.hybridPurchase.count({ where: { venueId } })).toBe(0)
  // El correo quedó registrado en la misma transacción (el reintento de 5 min lo manda) y se pidió después de confirmar.
  const avisos = await prisma.avisoDelPlan.findMany({ where: { venueId, tipo: 'COBRO_FALLIDO' }, take: 5 })
  expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', estado: 'PENDIENTE' })])
  expect(mockMandar).toHaveBeenCalledWith(venueId, 'COBRO_FALLIDO', avisos[0].paraFecha)
  expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'COBRO_AL_VENCER_FALLO' } })).toEqual(
    expect.objectContaining({ staffId: quien, entityId: apunteId }),
  )
})

it('el empleado que guardó la tarjeta ya no existe: cobra y el ActivityLog va con staffId null', async () => {
  const { venueId, apunteId } = await negocio({ guardadaPorId: 'cnoexiste0000000000000001' })
  await cobrarApuntesVencidos(new Date())
  expect(pospuestoPor(venueId)).toEqual([])
  const [compra] = await comprasDe(venueId)
  expect(compra).toEqual(expect.objectContaining({ status: 'ACCEPTED', quotedById: 'SYSTEM', clientKey: `cobro-${apunteId}-1` }))
  expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'COBRO_AL_VENCER_COBRANDO' } })).toEqual(
    expect.objectContaining({ staffId: null, entityId: apunteId }),
  )
  expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'HYBRID_PURCHASE_ACCEPTED' } })).toEqual(
    expect.objectContaining({ staffId: null, entityId: compra.id }),
  )
})

it('reinicio entre aceptar y aprovisionar: el conciliador termina la compra', async () => {
  const { venueId, apunteId } = await negocio()
  // El proceso muere al aprovisionar: la compra ya quedó ACCEPTED y el apunte en COBRANDO con ella.
  mockProvision.mockRejectedValueOnce(new Error('se cayó el proceso'))
  await cobrarApuntesVencidos(new Date())
  const [compra] = await comprasDe(venueId)
  expect(compra.status).toBe('ACCEPTED')
  expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteId } })).toEqual(
    expect.objectContaining({ estado: 'COBRANDO', purchaseId: compra.id }),
  )
  // El conciliador de hoy la toma (la primera en la fila) y la aprovisiona; el código del error de E6 queda en `lastIssue`.
  await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { nextAttemptAt: new Date('2000-01-01T00:00:00Z') } })
  mockProvision.mockReset().mockRejectedValue(Object.assign(new Error('E6 pendiente'), { code: 'E6_PENDIENTE' }))
  await reconcileHybridBatch()
  expect(mockProvision).toHaveBeenCalledWith(venueId, compra.id)
  expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: compra.id } })).toEqual(
    expect.objectContaining({ status: 'ACCEPTED', lastIssue: 'E6_PENDIENTE', attemptCount: 1 }),
  )
  // La siguiente pasada del cobro no cotiza ni acepta otra.
  await cobrarApuntesVencidos(new Date())
  expect(await prisma.hybridPurchase.count({ where: { venueId } })).toBe(1)
})

// B4 P6 (founder, 22-dic): suspender la sucursal detiene el cobro de su plan, y se le dice que si se reactiva tendrá que contratarlo otra
// vez: lo que vence suspendida se cierra VENCIDO. Los planes de hoy y los contratos los detiene otra pieza.
describe('la sucursal suspendida no cobra la tarjeta guardada', () => {
  const estado = (venueId: string, status: VenueStatus) => prisma.venue.update({ where: { id: venueId }, data: { status } })
  const apunteDe = (id: string) => prisma.cobroAlVencer.findUniqueOrThrow({ where: { id } })
  const vencidoSinCobro = async ({ venueId, apunteId }: { venueId: string; apunteId: string }) => {
    expect(await apunteDe(apunteId)).toEqual(
      expect.objectContaining({ estado: 'VENCIDO', revision: 2, purchaseId: null, primerErrorEn: null }),
    )
    expect(await prisma.hybridPurchase.count({ where: { venueId } })).toBe(0)
    // La siembra registra su «vence hoy»: aquí sólo cuenta el correo del cobro.
    expect(await prisma.avisoDelPlan.count({ where: { venueId, tipo: 'COBRO_FALLIDO' } })).toBe(0)
    expect(mockMandar).not.toHaveBeenCalled()
    expect(await prisma.activityLog.findFirst({ where: { venueId, action: 'COBRO_AL_VENCER_VENCIDO' } })).toEqual(
      expect.objectContaining({ entityId: apunteId, data: expect.objectContaining({ motivo: 'SUCURSAL_SUSPENDIDA' }) }),
    )
  }

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'] as const)(
    '%s al terminar su plan: VENCIDO sin cotización, cobro ni correo; reactivada al día siguiente, tampoco se cobra',
    async status => {
      const n = await negocio()
      await estado(n.venueId, status)
      const r = await cobrarApuntesVencidos(new Date())
      expect(r).toEqual({ cobrando: 0, vencidos: 1, fallidos: 0, pospuestos: 0 })
      await vencidoSinCobro(n)

      await estado(n.venueId, 'ACTIVE')
      const manana = new Date(n.fin.getTime() + DIA)
      await cobrarApuntesVencidos(manana)
      await cobrarApuntesVencidos(manana)
      expect(await prisma.hybridPurchase.count({ where: { venueId: n.venueId } })).toBe(0)
      expect(mockProvision.mock.calls.filter(([v]) => v === n.venueId)).toEqual([])
    },
  )

  it('suspendida y reactivada ANTES de que venza: UN cobro, como siempre', async () => {
    const n = await negocio()
    const antes = new Date(n.fin.getTime() - DIA)
    await estado(n.venueId, 'SUSPENDED')
    await cobrarApuntesVencidos(antes)
    await estado(n.venueId, 'ACTIVE')
    await cobrarApuntesVencidos(new Date())
    await cobrarApuntesVencidos(new Date())
    const compras = await comprasDe(n.venueId)
    expect(compras).toEqual([expect.objectContaining({ status: 'ACCEPTED', clientKey: `cobro-${n.apunteId}-1` })])
    expect(await apunteDe(n.apunteId)).toEqual(expect.objectContaining({ estado: 'COBRANDO', purchaseId: compras[0].id }))
    expect(mockProvision.mock.calls.filter(([v]) => v === n.venueId)).toHaveLength(1)
  })

  it('suspendida y con la tarjeta ya desligada: VENCIDO, sin FALLO ni «No pudimos cobrar»', async () => {
    const n = await negocio({ ligada: false })
    await estado(n.venueId, 'SUSPENDED')
    await cobrarApuntesVencidos(new Date())
    await vencidoSinCobro(n)
  })

  it('nunca reactivada: a los 3 días el corte la deja en Gratis, sin prórroga y sin cobro', async () => {
    const n = await negocio()
    await estado(n.venueId, 'SUSPENDED')
    const antes = new Date(n.fin.getTime() + 3 * DIA - MIN)
    await cobrarApuntesVencidos(antes)
    await vencidoSinCobro(n)
    expect(await barrerNegocio(n.venueId, antes)).toBe('SIGUE')

    expect(await barrerNegocio(n.venueId, new Date(n.fin.getTime() + 3 * DIA + MIN))).toBe('A_GRATIS')
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId } })).toMatchObject({ planTier: 'GRATIS' })
    expect(await prisma.contratoLocal.count({ where: { venueId: n.venueId, tipo: 'PRORROGA' } })).toBe(0)
    expect(await prisma.hybridPurchase.count({ where: { venueId: n.venueId } })).toBe(0)
  })
})
