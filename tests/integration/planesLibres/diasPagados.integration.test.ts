/**
 * Planes libres C3, contra Postgres: una sola definición de los días pagados (`finPagado`) y quién es titular para RENOVAR por SPEI
 * cuando su suscripción híbrida ya se cerró (`titularHibridaEnGracia`).
 *
 * Lo híbrido se siembra como lo deja la entrega de una factura (un `HybridPaymentPeriod` que nombra a su contrato en `composition`) y
 * se cierra con el `endLapsedHybridContracts` real, el que el conciliador llama después de `reconcileHybridInvoice`. No se corre
 * `reconcileHybridInvoice`: hoy no hay escritor v2 del contrato híbrido y la factura de Stripe sólo crea esa misma fila.
 */
import prisma from '@/utils/prismaClient'
import { endLapsedHybridContracts } from '@/services/launchCampaigns/hybridSeats'
import { cotizar, finPagado, planesConGraciaHibrida, titularHibridaEnGracia } from '@/services/planesLibres/pagoManual/cotizacion'
import { planQueManda, tierDeLasAppsViejas } from '@/services/planesLibres/planQueManda'
import { getVenueSeatCap } from '@/services/access/seatCap.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 800_000 + ((Date.now() + 61_000) % 90_000)
const PRO_MES = 115884 // neto 99,900 × 1.16 (el fixture)
let n = 0
const unico = (p: string) => `${p}-dp${stamp}-${++n}`
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  oferta: '',
  campaigns: [] as string[],
  publications: [] as string[],
  purchases: [] as string[],
}

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'c3-test' },
  })
  ids.oferta = v.id
})

afterAll(async () => {
  // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO aquí y SÓLO por lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPaymentPeriod.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridContract.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPurchase.deleteMany({ where: { id: { in: ids.purchases } } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: ids.publications } } })
    await tx.hybridCampaign.deleteMany({ where: { id: { in: ids.campaigns } } })
  })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

async function negocio(o: { conContratosNuevos?: boolean } = {}) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, ...(o.conContratosNuevos ? { conContratosNuevos: true } : {}) },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

const local = (venueId: string, tipo: string, startsAt: Date, endsAt: Date, extra: { endedAt?: Date; prorrogaDe?: string } = {}) => ({
  venueId,
  tipo,
  planId: 'PRO',
  ofertaNumero: OFERTA,
  featureCodes: [],
  startsAt,
  endsAt,
  ...extra,
})

/**
 * Una suscripción híbrida v2 con el contrato del plan (`planId` PRO de la oferta de prueba) y, si se pide, una función suelta en la
 * MISMA suscripción. El plan quitó su cobro automático: `cancelAt` = el fin de su último periodo.
 */
async function suscripcion(venueId: string, o: { finDelPlan: Date; conFuncion?: boolean }) {
  const key = unico('hy')
  const definition = { schemaVersion: 1, kind: 'PLAN', terms: { currency: 'MXN', interval: 'MONTHLY', price: 999, taxIncluded: true } }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(Date.now() - 90 * DIA),
      endsAt: new Date(Date.now() + 90 * DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: 'qa',
    },
  })
  ids.campaigns.push(campaign.id)
  const publicacion = async (version: number, codigos: string[]) => {
    const p = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: campaign.id,
        version,
        name: `${key}-${version}`,
        definition,
        definitionHash: 'c'.repeat(64),
        includedFeatureCodes: codigos,
        createdById: 'qa',
      },
    })
    ids.publications.push(p.id)
    return p.id
  }
  const sub = `sub_${key}`
  const compra = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'qa',
      quote: { schemaVersion: 1, featureCodes: [] },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + DIA),
      status: 'COMPLETED',
      stripeSubscriptionId: sub,
    },
  })
  ids.purchases.push(compra.id)
  const inicio = new Date(o.finDelPlan.getTime() - 30 * DIA)
  const plan = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: compra.id,
      publicationId: await publicacion(1, ['LOYALTY_PROGRAM']),
      stripeSubscriptionId: sub,
      stripeItemId: `si_${key}_plan`,
      featureCodes: ['LOYALTY_PROGRAM'],
      planId: 'PRO',
      ofertaNumero: OFERTA,
      startsAt: inicio,
      paidThrough: o.finDelPlan,
      cancelAt: o.finDelPlan,
    },
  })
  const funcion = o.conFuncion
    ? await prisma.hybridContract.create({
        data: {
          venueId,
          purchaseId: compra.id,
          publicationId: await publicacion(2, ['RESERVATIONS']),
          stripeSubscriptionId: sub,
          stripeItemId: `si_${key}_fun`,
          featureCodes: ['RESERVATIONS'],
          startsAt: inicio,
          paidThrough: new Date(o.finDelPlan.getTime() + 30 * DIA),
        },
      })
    : null
  const periodo = (factura: string, startsAt: Date, endsAt: Date, contratos: string[]) =>
    prisma.hybridPaymentPeriod.create({
      data: {
        venueId,
        stripeSubscriptionId: sub,
        stripeInvoiceId: `in_${key}_${factura}`,
        startsAt,
        endsAt,
        fundedAmount: '999.00',
        composition: contratos.map(contractId => ({ contractId, itemId: `si_${key}`, featureCodes: [], amount: '499.50' })),
      },
    })
  // La factura del último mes del plan (con la función, si la hay) y, si hay función, su renovación sola: ya sin el plan.
  await periodo('1', inicio, o.finDelPlan, funcion ? [plan.id, funcion.id] : [plan.id])
  if (funcion) await periodo('2', o.finDelPlan, new Date(o.finDelPlan.getTime() + 30 * DIA), [funcion.id])
  return { compraId: compra.id, planId: plan.id, funcionId: funcion?.id ?? null }
}

const renovar = (venueId: string, ahora: Date) => cotizar(prisma, venueId, { motivo: 'RENOVAR', planId: 'PRO', opcion: 'MES' }, ahora)
const sinDerecho = { statusCode: 409, code: 'SIN_DERECHO_DE_TITULAR' }

describe('finPagado', () => {
  it('(integración) finPagado con 52 prepagos seguidos da el fin del último; con una prueba vigente y sin prepagos, el fin de la prueba', async () => {
    const a = await negocio()
    const otro = await negocio()
    const inicio = Date.UTC(2027, 0, 1, 6)
    const prepagos = Array.from({ length: 52 }, (_, i) =>
      local(a, 'PREPAGO', new Date(inicio + i * 30 * DIA), new Date(inicio + (i + 1) * 30 * DIA)),
    )
    await prisma.contratoLocal.createMany({ data: prepagos })
    const ultimo = new Date(inicio + 52 * 30 * DIA)
    // No cuentan: uno terminado, una prórroga y el de otro negocio, todos más lejos.
    const lejos = new Date(ultimo.getTime() + 400 * DIA)
    await prisma.contratoLocal.createMany({
      data: [
        local(a, 'PREPAGO', ultimo, lejos, { endedAt: new Date() }),
        local(a, 'PRORROGA', ultimo, lejos, { prorrogaDe: 'cprorrogadeprueba0000000c' }),
        local(otro, 'PREPAGO', ultimo, lejos),
      ],
    })
    expect(await finPagado(prisma, a)).toEqual(ultimo)

    // Una prueba vigente y nada más: su fin. Sin nada: null.
    const conPrueba = await negocio()
    const finDeLaPrueba = new Date(Date.now() + 10 * DIA)
    await prisma.contratoLocal.create({ data: local(conPrueba, 'PRUEBA', new Date(Date.now() - 4 * DIA), finDeLaPrueba) })
    expect(await finPagado(prisma, conPrueba)).toEqual(finDeLaPrueba)
    expect(await finPagado(prisma, await negocio())).toBeNull()
  })
})

describe('titular híbrida', () => {
  it('(integración) titular híbrida que quitó su cobro automático: con su último periodo ya entregado (sembrado, sin correr reconcileHybridInvoice), vence y en sus 3 días su contrato sigue abierto (coherencia #3); RENOVAR cotiza con su ofertaNumero; con el contrato ya cerrado (otro escritor), titularHibridaEnGracia la reconoce; al cuarto día, SIN_DERECHO_DE_TITULAR', async () => {
    const v = await negocio()
    const fin = new Date(Date.now() - DIA) // su último periodo terminó ayer
    const { compraId, planId } = await suscripcion(v, { finDelPlan: fin })
    const ahora = new Date()

    // Con el contrato todavía abierto, B la ve mandando en su gracia.
    expect(await finPagado(prisma, v)).toEqual(fin)
    expect(await renovar(v, ahora)).toMatchObject({ ofertaNumero: OFERTA, fuente: 'DERECHO_DE_TITULAR', importeCents: PRO_MES })

    // Coherencia B1 r1 #3: el conciliador NO lo cierra en sus 3 días (sus funciones siguen; el plan también).
    expect(await endLapsedHybridContracts(v, compraId)).toBe(0)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: planId } })).endedAt).toBeNull()
    expect(await finPagado(prisma, v)).toEqual(fin)
    // Un contrato v2 que otro escritor cerró en su gracia (p. ej. lo reemplazó otra compra): B ya no lo ve, y finPagado tampoco.
    await prisma.hybridContract.update({ where: { id: planId }, data: { endedAt: new Date() } })
    expect(await finPagado(prisma, v)).toBeNull()

    // En sus 3 días sigue siendo la titular: cotiza con SU versión.
    expect(await titularHibridaEnGracia(prisma, v, 'PRO', ahora)).toEqual({ contratoId: planId, ofertaNumero: OFERTA })
    // B2 P1 (Codex r2): la cuadrícula encuentra ese plan con la misma regla, filtrada en la base.
    expect(await planesConGraciaHibrida(prisma, v, ahora)).toEqual(['PRO'])
    expect(await planesConGraciaHibrida(prisma, v, new Date(fin.getTime() + 3 * DIA + 60_000))).toEqual([])
    expect(await renovar(v, ahora)).toMatchObject({ ofertaNumero: OFERTA, fuente: 'DERECHO_DE_TITULAR', importeCents: PRO_MES })
    expect(await renovar(v, new Date(fin.getTime() + 3 * DIA - 60_000))).toMatchObject({ ofertaNumero: OFERTA })
    // Otro plan no le da derecho.
    expect(await titularHibridaEnGracia(prisma, v, 'PREMIUM', ahora)).toBeNull()
    // Al cuarto día, ya no.
    await expect(renovar(v, new Date(fin.getTime() + 3 * DIA + 60_000))).rejects.toMatchObject(sinDerecho)
  })

  it('(integración, r10 #5) quitar el plan de una suscripción que también cobra una función suelta: la función se sigue renovando; el plan conserva su precio sólo en SUS 3 días de gracia, y finPagado no cuenta los periodos de la función', async () => {
    const v = await negocio()
    const fin = new Date(Date.now() - DIA)
    const { compraId, planId, funcionId } = await suscripcion(v, { finDelPlan: fin, conFuncion: true })
    const ahora = new Date()

    // El periodo de la función (hasta dentro de 29 días) no es «pagado hasta» del plan.
    expect(await finPagado(prisma, v)).toEqual(fin)

    // Coherencia #3: en sus 3 días el conciliador no cierra el plan; la función sigue.
    expect(await endLapsedHybridContracts(v, compraId)).toBe(0)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: funcionId! } })).endedAt).toBeNull()
    // Cerrado por otro escritor en su gracia: finPagado ya no lo cuenta.
    await prisma.hybridContract.update({ where: { id: planId }, data: { endedAt: new Date() } })
    expect(await finPagado(prisma, v)).toBeNull()

    // La gracia del plan es la de SU último periodo, no la del periodo de la función de la misma suscripción.
    expect(await titularHibridaEnGracia(prisma, v, 'PRO', ahora)).toEqual({ contratoId: planId, ofertaNumero: OFERTA })
    expect(await titularHibridaEnGracia(prisma, v, 'PRO', new Date(fin.getTime() + 3 * DIA + 60_000))).toBeNull()
    // B2 P1: el periodo de la función (que nombra a SU contrato, sin plan) no alarga la gracia del plan en la cuadrícula.
    expect(await planesConGraciaHibrida(prisma, v, ahora)).toEqual(['PRO'])
    expect(await planesConGraciaHibrida(prisma, v, new Date(fin.getTime() + 3 * DIA + 60_000))).toEqual([])
    await expect(renovar(v, new Date(fin.getTime() + 3 * DIA + 60_000))).rejects.toMatchObject(sinDerecho)
  })
})

/**
 * Ola r9 (D, Codex coherencia r7 #3): la DUEÑA prepagó su Básico hasta dentro de 20 días y el FOUNDER le regaló una cortesía Premium
 * hasta dentro de 10. Hoy manda la cortesía, pero el Básico es suyo: renovarlo por transferencia cotiza con la versión de SU contrato,
 * como la tarjeta (`alFin`, el plan que termina su cobertura), aunque la vigente ya no lo venda. Sin la cortesía, igual que antes.
 */
describe('titular con una cortesía de otro plan encima', () => {
  const renovarBasico = (venueId: string, ahora: Date) =>
    cotizar(prisma, venueId, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, ahora)
  const prepagoBasico = (v: string) =>
    prisma.contratoLocal.create({
      data: { ...local(v, 'PREPAGO', new Date(Date.now() - 5 * DIA), new Date(Date.now() + 20 * DIA)), planId: 'BASICO_2' },
    })

  it('(integración, ola r9 D) con la cortesía Premium mandando, renovar su Básico por transferencia cotiza con la versión de su contrato', async () => {
    const v = await negocio({ conContratosNuevos: true })
    await prepagoBasico(v)
    await prisma.contratoLocal.create({
      data: { ...local(v, 'CORTESIA', new Date(Date.now() - 5 * DIA), new Date(Date.now() + 10 * DIA)), planId: 'PREMIUM' },
    })
    const ahora = new Date()
    expect(await planQueManda(v, ahora)).toMatchObject({ fuente: 'LOCAL', planId: 'PREMIUM' })
    expect(await renovarBasico(v, ahora)).toMatchObject({ planId: 'BASICO_2', ofertaNumero: OFERTA, fuente: 'DERECHO_DE_TITULAR' })
    // Otro plan que ni manda ni termina su cobertura no le da derecho.
    await expect(cotizar(prisma, v, { motivo: 'RENOVAR', planId: 'PRO', opcion: 'MES' }, ahora)).rejects.toMatchObject(sinDerecho)
  })

  it('(integración, ola r9 D) REGRESIÓN: sin la cortesía, su Básico se cotiza igual que antes', async () => {
    const v = await negocio({ conContratosNuevos: true })
    await prepagoBasico(v)
    expect(await renovarBasico(v, new Date())).toMatchObject({ planId: 'BASICO_2', ofertaNumero: OFERTA, fuente: 'DERECHO_DE_TITULAR' })
  })
})

/**
 * Coherencia B1 r1 #3: una sola fecha para todo. Quien quitó la tarjeta de su plan v2 conserva el plan (sus funciones, «Tu plan», el
 * tope de usuarios y `Venue.planTier`, que el conciliador del tier escribe con `tierDeLasAppsViejas` de este mismo lector) hasta el fin de
 * su periodo + 3 días, como sus concesiones; después, Gratis.
 */
describe('coherencia #3: quitar la tarjeta de un plan v2', () => {
  const tope = { usuarios: (v: string, ahora: Date) => getVenueSeatCap(v, prisma, ahora) }

  it('(integración) al día siguiente del fin: el contrato sigue abierto y el plan manda en todo', async () => {
    const v = await negocio({ conContratosNuevos: true })
    const fin = new Date(Date.now() - DIA)
    const { compraId, planId } = await suscripcion(v, { finDelPlan: fin })
    const ahora = new Date()

    expect(await endLapsedHybridContracts(v, compraId)).toBe(0)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: planId } })).endedAt).toBeNull()
    const manda = await planQueManda(v, ahora)
    expect(manda).toMatchObject({ fuente: 'HIBRIDO', planId: 'PRO', contratoId: planId })
    // `Venue.planTier` (el conciliador escribe `tierDeLasAppsViejas` de este lector) y el tope: los mismos que en su periodo pagado.
    const pagado = new Date(fin.getTime() - DIA)
    expect(tierDeLasAppsViejas(manda)).toBe(tierDeLasAppsViejas(await planQueManda(v, pagado)))
    expect(await tope.usuarios(v, ahora)).toBe(await tope.usuarios(v, pagado))
  })

  // Ola r3 #5: pasada la gracia, el conciliador ya no lo cierra (lo cierra el barrido, con su aviso: barrido.integration, «ola r3 #5»);
  // todo dice Gratis igual, porque el lector ya no lo ve.
  it('(integración) al fin + 3 días + 1 minuto: todo dice Gratis aunque el conciliador no lo cierre', async () => {
    const v = await negocio({ conContratosNuevos: true })
    const fin = new Date(Date.now() - 3 * DIA - 60_000)
    const { compraId, planId } = await suscripcion(v, { finDelPlan: fin })
    const ahora = new Date()

    // El lector ya no lo ve, aunque nadie lo haya cerrado todavía.
    const antes = await planQueManda(v, ahora)
    expect(antes.fuente).toBe('NINGUNO')
    expect(tierDeLasAppsViejas(antes)).toBe('GRATIS')
    expect(await endLapsedHybridContracts(v, compraId)).toBe(0)
    expect((await prisma.hybridContract.findUniqueOrThrow({ where: { id: planId } })).endedAt).toBeNull()
    expect((await planQueManda(v, ahora)).fuente).toBe('NINGUNO')
    expect(await tope.usuarios(v, ahora)).not.toBeNull()
  })
})
