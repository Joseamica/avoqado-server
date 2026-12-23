/**
 * Planes libres C6b contra Postgres: la conciliación de un PREPAGO creado con el escritor de verdad (`crearContratoLocal`) con lo que
 * Stripe ya cobró, y el perfil de Stripe borrado que no se pierde (r19 #4, r20 #4). Lo que la prueba unit no puede ver: la llave única
 * de la bandeja con el responsable y el plazo que pone la base, el turno guardado en `ContratoLocal`, el `serverOnlyOmit` del archivo
 * de perfiles y el retiro del perfil con dos conexiones de verdad.
 *
 * Stripe se simula en su frontera (el SDK `stripe`): nunca sale una llamada. La conciliación corre con el inventario de B y el catálogo
 * de cobro de verdad; la función del catálogo es una propia de la prueba (código y producto que nadie más usa).
 */
const mockSdk = {
  invoices: { list: jest.fn(), listLineItems: jest.fn() },
  subscriptions: { list: jest.fn(), retrieve: jest.fn() },
  customers: { retrieve: jest.fn(), create: jest.fn(), update: jest.fn() },
}
jest.mock('stripe', () => jest.fn().mockImplementation(() => mockSdk))

import prisma from '@/utils/prismaClient'
import { retirarPerfilDeStripe } from '@/services/stripe.service'
import { handleCustomerDeleted } from '@/services/stripe.webhook.service'
import { crearContratoLocal, moverFinDelContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import {
  anotarIntento,
  CATEGORIA_PREPAGO_ENCIME,
  conciliarPrepago,
  contratosPorConciliar,
  LOTE_DE_CONCILIACION,
} from '@/services/planesLibres/conciliarPrepagos.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.setTimeout(120_000)

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 600_000 + (Date.now() % 90_000)
const CODIGO = `C6B_${stamp}`
const PRODUCTO = `prod_c6b_${stamp}`
let n = 0
const unico = (p: string) => `${p}-c6b${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', feature: '' }
const noExiste = () => Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 })
const seg = (d: Date) => Math.floor(d.getTime() / 1000)

beforeAll(async () => {
  ids.oferta = (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'c6b-test' },
    })
  ).id
  ids.feature = (
    await prisma.feature.create({
      data: { code: CODIGO, name: 'Conciliación C6b', category: 'OPERATIONS', monthlyPrice: 349, stripeProductId: PRODUCTO },
    })
  ).id
})
beforeEach(() => {
  for (const grupo of Object.values(mockSdk)) for (const f of Object.values(grupo)) (f as jest.Mock).mockReset()
  mockSdk.invoices.list.mockResolvedValue({ data: [], has_more: false })
  mockSdk.subscriptions.retrieve.mockRejectedValue(noExiste())
  // `list` sin await: el inventario llama `.autoPagingEach` sobre lo que devuelve; el aviso de borrado lo espera y lee `data`.
  mockSdk.subscriptions.list.mockReturnValue({ data: [], has_more: false, autoPagingEach: async () => undefined })
})
afterAll(async () => {
  const venueId = { in: ids.venues }
  await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId } })
  await prisma.contratoLocal.deleteMany({ where: { venueId } })
  await prisma.venueFeature.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.feature.delete({ where: { id: ids.feature } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

async function negocio(stripeCustomerId: string | null) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, stripeCustomerId } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}
/** Un PREPAGO de verdad (contrato + concesiones + bitácora), del 10 al 40 días atrás… o lo que pida la prueba. */
const prepago = (venueId: string, startsAt: Date, endsAt: Date) =>
  prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo: 'PREPAGO',
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      featureCodes: [CODIGO],
      seatCap: 3,
      startsAt,
      endsAt,
    }),
  )
/** Una factura pagada con un renglón de la función de la prueba, en el periodo dado. */
const factura = (id: string, desde: Date, hasta: Date) => ({
  id,
  status: 'paid',
  parent: { subscription_details: { subscription: `sub_${id}` } },
  lines: {
    data: [
      {
        id: `il_${id}`,
        amount: 34900,
        period: { start: seg(desde), end: seg(hasta) },
        pricing: { type: 'price_details', price_details: { price: `price_${id}`, product: PRODUCTO } },
        parent: null,
      },
    ],
    has_more: false,
  },
})
const anteriores = async (venueId: string) =>
  await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { stripeCustomerId: true, stripeCustomerIdsAnteriores: true } })

describe('conciliarPrepago contra Postgres', () => {
  it('(Astra 3 · 1, contra Postgres) el caso nace con la llave prepago-encime:<factura>:1, responsable Avoqado y plazo de 3 días que pone la base; la segunda pasada no lo repite; el turno queda guardado en el contrato', async () => {
    const ahora = new Date()
    const cliente = unico('cus')
    const venueId = await negocio(cliente)
    const c = await prepago(venueId, new Date(ahora.getTime() - 10 * DIA), new Date(ahora.getTime() + 20 * DIA))
    const facturaId = unico('in')
    mockSdk.invoices.list.mockImplementation(async (p: { customer: string }) =>
      p.customer === cliente
        ? { data: [factura(facturaId, new Date(ahora.getTime() - 15 * DIA), new Date(ahora.getTime() + 15 * DIA))], has_more: false }
        : { data: [], has_more: false },
    )

    expect(await conciliarPrepago(c.id, ahora)).toEqual({ casos: [`prepago-encime:${facturaId}:1`], completo: true, inicio: ahora })
    expect(await conciliarPrepago(c.id, ahora)).toEqual({ casos: [], completo: true, inicio: ahora })
    const casos = await prisma.moneyAnomaly.findMany({ where: { venueId, category: CATEGORIA_PREPAGO_ENCIME }, take: 5 })
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({ stripeEventId: `prepago-encime:${facturaId}:1`, owner: 'Avoqado', amount: null, resolvedAt: null })
    const plazo = casos[0].dueAt!.getTime() - casos[0].detectedAt.getTime()
    expect(Math.abs(plazo - 3 * DIA)).toBeLessThan(60_000)
    // Pedidas sólo las pagadas, desde 400 días antes del prepago, de 99 + 1.
    expect(mockSdk.invoices.list).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: cliente,
        status: 'paid',
        limit: 100,
        created: { gte: seg(new Date(c.startsAt.getTime() - 400 * DIA)) },
      }),
    )

    // El turno: cada intento guarda su hora; el completo, conciliadoEn y el cursor en blanco.
    await prisma.contratoLocal.update({ where: { id: c.id }, data: { conciliacionCursor: `${cliente}/in_x` } })
    await anotarIntento({ id: c.id, venueId, createdAt: c.createdAt, conciliadoEn: null, revision: c.revision }, ahora, {
      completo: true,
      inicio: ahora,
    })
    expect(await prisma.contratoLocal.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      conciliacionIntentadaEn: ahora,
      conciliadoEn: ahora,
      conciliacionCursor: null,
    })
  })

  it('contratosPorConciliar corre contra Postgres: hasta 20 PREPAGO sin revisión completa después de su corte, los nunca intentados primero y luego por id', async () => {
    const filas = await contratosPorConciliar()
    expect(filas.length).toBeLessThanOrEqual(LOTE_DE_CONCILIACION)
    const leidos = await prisma.contratoLocal.findMany({
      where: { id: { in: filas.map(f => f.id) } },
      select: { id: true, tipo: true, endsAt: true, conciliadoEn: true, conciliacionIntentadaEn: true },
      take: LOTE_DE_CONCILIACION,
    })
    for (const f of leidos) {
      expect(f.tipo).toBe('PREPAGO')
      if (f.conciliadoEn) expect(f.conciliadoEn.getTime()).toBeLessThan(f.endsAt.getTime() + 120 * DIA)
    }
    const porId = new Map(leidos.map(f => [f.id, f]))
    const orden = filas.map(f => porId.get(f.id)!)
    for (let i = 1; i < orden.length; i++) {
      const [a, b] = [
        orden[i - 1].conciliacionIntentadaEn?.getTime() ?? -Infinity,
        orden[i].conciliacionIntentadaEn?.getTime() ?? -Infinity,
      ]
      expect(a < b || (a === b && orden[i - 1].id < orden[i].id)).toBe(true)
    }
  })

  it('(Codex C r1 #4, r3 #5) contra Postgres: un PREPAGO sigue en turno, sin tope de días, hasta una revisión completa después de su corte (120 días tras el fin)', async () => {
    // La cola es de TODA la base y los de esta prueba son los nunca intentados más nuevos (van al final de ésos): si otros archivos
    // dejaran más de 16 pendientes, los 4 suyos que siguen no cabrían en las 20 y la prueba no diría nada del turno.
    expect((await contratosPorConciliar()).length).toBeLessThanOrEqual(LOTE_DE_CONCILIACION - 4)
    const ahora = new Date()
    const hace = (dias: number) => new Date(ahora.getTime() - dias * DIA)
    const termino = async (dias: number, conciliadoEn: Date | null) => {
      const fin = hace(dias)
      const c = await prepago(await negocio(null), new Date(fin.getTime() - 30 * DIA), fin)
      if (conciliadoEn) await prisma.contratoLocal.update({ where: { id: c.id }, data: { conciliadoEn } })
      return c.id
    }
    const antesDelCorte = await termino(130, new Date(hace(130).getTime() + 119 * DIA))
    const despuesDelCorte = await termino(130, new Date(hace(130).getTime() + 121 * DIA))
    const nunca = await termino(125, null)
    // r3 #5: hace 200 días y sin revisión después del corte sigue en turno; con una, sale.
    const viejo = await termino(200, null)
    const viejoRevisado = await termino(200, new Date(hace(200).getTime() + 121 * DIA))
    const reciente = await termino(10, hace(1))

    const turno = (await contratosPorConciliar()).map(f => f.id)
    expect(turno).toEqual(expect.arrayContaining([antesDelCorte, nunca, viejo, reciente]))
    expect(turno).not.toContain(despuesDelCorte)
    expect(turno).not.toContain(viejoRevisado)
  })

  it('(Codex C r5, r6) contra Postgres: alargar un PREPAGO ya conciliado da 409 PREPAGO_NO_SE_ALARGA y no cambia nada; acortarlo lo regresa a la conciliación (conciliadoEn y cursor en blanco) y deja la hora del último intento', async () => {
    const ahora = new Date()
    const fin = new Date(ahora.getTime() - 170 * DIA)
    const c = await prepago(await negocio(null), new Date(fin.getTime() - 30 * DIA), fin)
    await prisma.contratoLocal.update({
      where: { id: c.id },
      data: { conciliadoEn: ahora, conciliacionIntentadaEn: ahora, conciliacionCursor: `${ahora.toISOString()}|cus_x/in_x` },
    })
    const foto = async () => ({
      contrato: await prisma.contratoLocal.findUniqueOrThrow({
        where: { id: c.id },
        select: {
          endsAt: true,
          endedAt: true,
          revision: true,
          conciliadoEn: true,
          conciliacionCursor: true,
          conciliacionIntentadaEn: true,
        },
      }),
      concesiones: await prisma.capabilityGrant.findMany({
        where: { localContractId: c.id },
        select: { featureCode: true, startsAt: true, endsAt: true, revokedAt: true },
        orderBy: { featureCode: 'asc' },
        take: 10,
      }),
    })
    const antes = await foto()

    await expect(
      prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, new Date(fin.getTime() + 15 * DIA), 1)),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_NO_SE_ALARGA',
      message: 'Un plan pagado no se alarga: para dar días de más, da una cortesía.',
    })
    expect(await foto()).toEqual(antes)

    const corto = new Date(fin.getTime() - 10 * DIA)
    await expect(prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, corto, 1))).resolves.toMatchObject({
      endsAt: corto,
      revision: 2,
    })
    expect((await foto()).contrato).toMatchObject({
      endsAt: corto,
      conciliadoEn: null,
      conciliacionCursor: null,
      conciliacionIntentadaEn: ahora,
    })
  })

  /** La fila como la lee el turno (`contratosPorConciliar`). */
  const comoElTurno = (id: string) =>
    prisma.contratoLocal.findUniqueOrThrow({
      where: { id },
      select: { id: true, venueId: true, createdAt: true, conciliadoEn: true, revision: true },
    })

  it('(Codex C r6) contra Postgres: un PREPAGO de 12 meses conciliado; después se paga en Stripe una factura atrasada del 2.º mes; el FOUNDER lo acorta al 3.er mes (el corte nuevo queda antes del sello): regresa al turno y la vuelta siguiente abre un solo caso de esa factura', async () => {
    const ahora = new Date()
    const cliente = unico('cus')
    const venueId = await negocio(cliente)
    const inicio = new Date(ahora.getTime() - 300 * DIA)
    const c = await prepago(venueId, inicio, new Date(inicio.getTime() + 365 * DIA))

    // 12:00: una vuelta completa, sin facturas pagadas, lo sella; sigue en turno (su corte es fin + 120 días).
    const sello = new Date(ahora.getTime() - 20 * 60_000)
    await anotarIntento(await comoElTurno(c.id), sello, await conciliarPrepago(c.id, sello))
    expect(await comoElTurno(c.id)).toMatchObject({ conciliadoEn: sello, revision: 1 })

    // 12:10: Stripe cobra una factura atrasada por el 2.º mes.
    const facturaId = unico('in')
    mockSdk.invoices.list.mockImplementation(async (p: { customer: string }) =>
      p.customer === cliente
        ? { data: [factura(facturaId, new Date(inicio.getTime() + 30 * DIA), new Date(inicio.getTime() + 60 * DIA))], has_more: false }
        : { data: [], has_more: false },
    )

    // El FOUNDER corrige el fin al 3.er mes: el 2.º sigue pagado, y el corte nuevo queda antes del sello de las 12:00.
    const corto = new Date(inicio.getTime() + 90 * DIA)
    expect(corto.getTime() + 120 * DIA).toBeLessThan(sello.getTime())
    await prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, corto, 1))
    const regresado = await comoElTurno(c.id)
    expect(regresado).toMatchObject({ conciliadoEn: null, revision: 2 })
    expect(await prisma.contratoLocal.findUniqueOrThrow({ where: { id: c.id }, select: { conciliacionCursor: true } })).toEqual({
      conciliacionCursor: null,
    })

    // La vuelta siguiente lee la factura de las 12:10 y abre su caso; repetida, no abre otro.
    const r = await conciliarPrepago(c.id, ahora)
    expect(r).toEqual({ casos: [`prepago-encime:${facturaId}:1`], completo: true, inicio: ahora })
    await anotarIntento(regresado, ahora, r)
    expect(await comoElTurno(c.id)).toMatchObject({ conciliadoEn: ahora, revision: 2 })
    expect(await conciliarPrepago(c.id, ahora)).toEqual({ casos: [], completo: true, inicio: ahora })
    const casos = await prisma.moneyAnomaly.findMany({ where: { venueId, category: CATEGORIA_PREPAGO_ENCIME }, take: 5 })
    expect(casos.map(x => x.stripeEventId)).toEqual([`prepago-encime:${facturaId}:1`])
  })

  it('(Codex C r6) contra Postgres: «Corregir fin» mientras la vuelta lee Stripe; la vuelta termina completa pero no sella (CAS por revisión); la hora del intento avanza y el contrato queda en turno', async () => {
    const ahora = new Date()
    const cliente = unico('cus')
    const venueId = await negocio(cliente)
    const inicio = new Date(ahora.getTime() - 300 * DIA)
    const c = await prepago(venueId, inicio, new Date(inicio.getTime() + 365 * DIA))
    const ayer = new Date(ahora.getTime() - DIA)
    await prisma.contratoLocal.update({ where: { id: c.id }, data: { conciliadoEn: ayer } })
    const leida = await comoElTurno(c.id)

    const corto = new Date(inicio.getTime() + 90 * DIA)
    mockSdk.invoices.list.mockImplementationOnce(async () => {
      await prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, corto, 1))
      return { data: [], has_more: false }
    })
    const r = await conciliarPrepago(c.id, ahora)
    expect(r).toEqual({ casos: [], completo: true, inicio: ahora })
    await anotarIntento(leida, ahora, r)
    expect(
      await prisma.contratoLocal.findUniqueOrThrow({
        where: { id: c.id },
        select: { endsAt: true, revision: true, conciliadoEn: true, conciliacionCursor: true, conciliacionIntentadaEn: true },
      }),
    ).toEqual({ endsAt: corto, revision: 2, conciliadoEn: null, conciliacionCursor: null, conciliacionIntentadaEn: ahora })
  })

  it('(Codex C r7 #3) contra Postgres: con «Falta evidencia» abierto, guardar el MISMO fin no cambia nada (ni revisión, ni sello, ni concesiones, ni bitácora) y la falla siguiente no abre otro caso; acortarlo sí sube la revisión y lo regresa a la conciliación', async () => {
    const ahora = new Date()
    const venueId = await negocio(unico('cus'))
    const inicio = new Date(ahora.getTime() - 300 * DIA)
    const c = await prepago(venueId, inicio, new Date(inicio.getTime() + 365 * DIA))
    const sello = new Date(ahora.getTime() - 5 * DIA)
    await prisma.contratoLocal.update({ where: { id: c.id }, data: { conciliadoEn: sello } })
    const error = new Error('Stripe no contesta')

    const llave = await anotarIntento(await comoElTurno(c.id), ahora, { error })
    expect(llave).toBe(`prepago-encime:sin-revisar:${c.id}:r1:${sello.toISOString()}`)
    const concesiones = () =>
      prisma.capabilityGrant.findMany({
        where: { localContractId: c.id },
        select: { id: true, endsAt: true },
        orderBy: { id: 'asc' },
        take: 20,
      })
    const antes = await concesiones()
    const bitacora = () => prisma.activityLog.count({ where: { entityId: c.id, action: 'PLAN_LOCAL_FIN_MOVIDO' } })

    const igual = await prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, new Date(c.endsAt.getTime()), 1))
    expect(igual).toMatchObject({ id: c.id, revision: 1, endsAt: c.endsAt, conciliadoEn: sello })
    expect(await comoElTurno(c.id)).toMatchObject({ revision: 1, conciliadoEn: sello })
    expect(await concesiones()).toEqual(antes)
    expect(await bitacora()).toBe(0)

    const despues = new Date(ahora.getTime() + 60_000)
    expect(await anotarIntento(await comoElTurno(c.id), despues, { error })).toBeNull()
    const abiertos = () =>
      prisma.moneyAnomaly.findMany({
        where: { venueId, category: CATEGORIA_PREPAGO_ENCIME, resolvedAt: null },
        select: { stripeEventId: true },
        take: 5,
      })
    expect(await abiertos()).toEqual([{ stripeEventId: llave }])

    // Regresión: acortarlo sí sube la revisión y lo regresa a la conciliación.
    await prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, new Date(inicio.getTime() + 200 * DIA), 1))
    expect(await comoElTurno(c.id)).toMatchObject({ revision: 2, conciliadoEn: null })
  })
})

describe('los perfiles de Stripe borrados no se pierden', () => {
  it('(r19 #4) customer.deleted guarda el id en stripeCustomerIdsAnteriores en la misma updateMany (mismas consultas, misma respuesta y mismas funciones apagadas, con todo apagado); la conciliación lee también ese perfil y abre el caso de su factura encimada', async () => {
    const ahora = new Date()
    const cliente = unico('cus')
    const venueId = await negocio(cliente)
    const sub = unico('sub')
    const suelta = await prisma.venueFeature.create({
      data: { venueId, featureId: ids.feature, monthlyPrice: 349, active: true, stripeSubscriptionId: sub },
    })
    const c = await prepago(venueId, new Date(ahora.getTime() - 10 * DIA), new Date(ahora.getTime() + 20 * DIA))
    mockSdk.subscriptions.list.mockReturnValue({ data: [{ id: sub }], has_more: false, autoPagingEach: async () => undefined })

    // Como B: no devuelve nada, apaga la suelta que ese cliente respaldaba y suelta el perfil, que queda archivado.
    expect(await handleCustomerDeleted({ id: cliente, object: 'customer' } as never)).toBeUndefined()
    expect(await anteriores(venueId)).toEqual({ stripeCustomerId: null, stripeCustomerIdsAnteriores: [cliente] })
    expect(await prisma.venueFeature.findUniqueOrThrow({ where: { id: suelta.id } })).toMatchObject({ active: false })
    expect(mockSdk.subscriptions.list).toHaveBeenCalledTimes(1)
    for (const f of [mockSdk.customers.retrieve, mockSdk.invoices.list]) expect(f).not.toHaveBeenCalled()

    // La conciliación lee el perfil archivado: su factura encimada abre el caso.
    const facturaId = unico('in')
    mockSdk.invoices.list.mockImplementation(async (p: { customer: string }) =>
      p.customer === cliente
        ? { data: [factura(facturaId, new Date(ahora.getTime() - 5 * DIA), new Date(ahora.getTime() + 25 * DIA))], has_more: false }
        : { data: [], has_more: false },
    )
    expect(await conciliarPrepago(c.id, ahora)).toEqual({ casos: [`prepago-encime:${facturaId}:1`], completo: true, inicio: ahora })
    expect(mockSdk.invoices.list.mock.calls.map(([p]) => p.customer)).toEqual([cliente])
  })

  it('(r20 #4; parte de Astra 4 §5) el perfil borrado lo retiran el alta y el aviso, en los dos órdenes y a la vez (dos conexiones): queda archivado una sola vez; el aviso que llega después responde sin pedirle suscripciones a Stripe y el alta que llega después devuelve false; la lectura por default del negocio no trae stripeCustomerIdsAnteriores', async () => {
    // El alta (`soltarClienteBorrado`) retira con `retirarPerfilDeStripe(prisma, …)`; el aviso, `handleCustomerDeleted`.
    const alta = (venueId: string, cliente: string) => retirarPerfilDeStripe(prisma, venueId, cliente)

    // 1. El alta primero: el aviso que llega después no encuentra el negocio y responde como B (sin preguntar a Stripe).
    let cliente = unico('cus')
    let venueId = await negocio(cliente)
    expect(await alta(venueId, cliente)).toBe(true)
    expect(await handleCustomerDeleted({ id: cliente, object: 'customer' } as never)).toBeUndefined()
    expect(await anteriores(venueId)).toEqual({ stripeCustomerId: null, stripeCustomerIdsAnteriores: [cliente] })
    expect(mockSdk.subscriptions.list).not.toHaveBeenCalled()

    // 2. El aviso primero: el alta ya no lo encuentra, no lo archiva otra vez y no escribe su bitácora (devuelve false).
    cliente = unico('cus')
    venueId = await negocio(cliente)
    await handleCustomerDeleted({ id: cliente, object: 'customer' } as never)
    expect(await alta(venueId, cliente)).toBe(false)
    expect(await anteriores(venueId)).toEqual({ stripeCustomerId: null, stripeCustomerIdsAnteriores: [cliente] })

    // 3. A la vez, con dos conexiones: la fila del negocio retenida en una tercera hasta que los dos esperan en ella.
    cliente = unico('cus')
    venueId = await negocio(cliente)
    let soltar!: () => void
    let tomada!: () => void
    const yaTomada = new Promise<void>(r => (tomada = r))
    const suelta = new Promise<void>(r => (soltar = r))
    const retenedor = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "Venue" WHERE "id" = ${venueId} FOR UPDATE`
        tomada()
        await suelta
      },
      { timeout: 60_000 },
    )
    await yaTomada
    const porAlta = alta(venueId, cliente)
    const porAviso = handleCustomerDeleted({ id: cliente, object: 'customer' } as never)
    let esperaron = 0
    for (let i = 0; i < 100 && esperaron < 2; i++) {
      const [{ esperan }] = await prisma.$queryRaw<{ esperan: number }[]>`
        SELECT count(*)::int AS esperan FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%UPDATE "public"."Venue"%'`
      esperaron = esperan
      if (esperaron < 2) await new Promise(r => setTimeout(r, 50))
    }
    soltar()
    await retenedor
    await Promise.all([porAlta, porAviso])
    // Los dos llegaron a la escritura a la vez (si no, la prueba no probaría la carrera); uno archivó y el otro ya no encontró el perfil.
    expect(esperaron).toBe(2)
    expect(await anteriores(venueId)).toEqual({ stripeCustomerId: null, stripeCustomerIdsAnteriores: [cliente] })

    // Fuera de toda respuesta: la lectura por default no lo trae; sólo quien lo pide con `select`.
    const leido = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
    expect(leido).not.toHaveProperty('stripeCustomerIdsAnteriores')
    expect(Object.keys(await prisma.venue.findFirstOrThrow({ where: { id: venueId }, include: { organization: true } }))).not.toContain(
      'stripeCustomerIdsAnteriores',
    )
  })
})
