/**
 * Planes libres C6: «Confirmar», «No llegó» y «Devolver» un aviso de pago contra Postgres, y acortar un PREPAGO pagado (C6-2). Lo que la prueba unit no puede ver: el CAS del aviso y el del
 * depósito con dos conexiones de verdad, el PREPAGO con sus fechas (RENOVAR seguidos, CAMBIO, 29-feb), el abono que queda SIN_APLICAR
 * con su caso cuando algo falla, los comprobantes que pasan a un aviso nuevo (y los depósitos que no, fallo C), y el sobrante de un
 * plan con sus salidas (las pruebas PLAN que C2 dejó para aquí).
 *
 * Stripe no se toca: lo que todavía cobra se simula SÓLO donde la prueba lo pone (`inventarioDeObligaciones`, o el SDK en su frontera
 * con un cliente de Stripe en el negocio); si no, el inventario de verdad, que en estos negocios no tiene nada ligado a Stripe. La
 * vigente y el interruptor se simulan; la versión existe con su número.
 */
jest.mock('@/services/privateStorage.service', () => ({
  PRIVATE_PREFIX: 'private',
  signPrivateFileUrl: jest.fn(),
  buildPrivateFilePath: (scope: string, name: string) => `private/test/${scope}/${name}`,
  savePrivateFileAtPath: jest.fn(),
}))
// Nunca sale un correo: cada envío es un jest.fn (los que la prueba no nombra contestan «salió»).
const mockCorreo: Record<string, jest.Mock> = {
  sendPagoConfirmadoEmail: jest.fn(),
  sendAvisoDePagoEmail: jest.fn(),
  sendPagoNoLlegoEmail: jest.fn(),
  sendTransferenciaDevueltaEmail: jest.fn(),
}
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy(mockCorreo, { get: (t, k: string) => (t[k] ??= jest.fn().mockResolvedValue(true)) }),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getDestinatariosDelAlta: jest.fn().mockResolvedValue([]) }))
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return true
  },
}))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => {
  const real = jest.requireActual('@/services/access/inventarioDeObligaciones')
  return { ...real, inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }
})
// Stripe en su frontera (el SDK): la revisión de C1 y el inventario corren de verdad y sólo contestan estas llamadas. Sin cliente de
// Stripe en el negocio, nadie las hace.
const mockStripe = {
  subscriptions: { retrieve: jest.fn(), list: jest.fn() },
  subscriptionSchedules: { retrieve: jest.fn() },
  invoices: { list: jest.fn() },
  checkout: { sessions: { list: jest.fn(), expire: jest.fn() } },
}
jest.mock('@/services/stripe.service', () => ({ ...jest.requireActual('@/services/stripe.service'), stripe: mockStripe }))
// El aviso de «Ya te pagué» (C4) pregunta si Stripe cobra; aquí no importa. La revisión de `cambiarElPlan` (C1) sí es la de verdad.
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({
  ...jest.requireActual('@/services/planesLibres/sinPlanQueStripeCobre'),
  stripeCobraUnPlan: jest.fn().mockResolvedValue(false),
}))

import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import {
  corregirAbono,
  devolverDeposito,
  explicarSobrante,
  fechaCorta,
  registrarSalida,
  tomarDevolucion,
  type DepositoNormalizado,
} from '@/services/depositos/depositos.service'
import { abrirCasosDeAbonosSinAplicar } from '@/services/moneyCases/abonosSinAplicar'
import {
  crearContratoLocal,
  moverFinDelContratoLocal,
  terminarContratoLocal,
  type NuevoContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'
import { corregirFin, darCortesia } from '@/services/planesLibres/cortesia.service'
import * as avisosDelPlanMod from '@/services/planesLibres/avisosDelPlan.service'
import { diaLocal, mandarAviso, registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { elegirOferta, ligarAviso } from '@/services/planesLibres/pagoManual/avisosDePago.service'
import {
  confirmarIntento,
  devolverAviso,
  marcarNoLlego,
  MENSAJE_CONFIRMAR_CON_SUELTA,
  MENSAJE_CONFIRMAR_CON_TARJETA,
  registrarElAbonoDelAviso,
  type Confirmacion,
  type Devolucion,
} from '@/services/planesLibres/pagoManual/confirmar.service'
import { coberturaDe, cotizar, type Cotizacion } from '@/services/planesLibres/pagoManual/cotizacion'
import { avisarPago, misIntentos } from '@/services/planesLibres/pagoManual/intentos.service'
import { llaveDeCancelarElPlan, planQueManda, tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { MENSAJE_FACTURA_SIN_PAGAR } from '@/services/planesLibres/sinPlanQueStripeCobre'
import { MENSAJE_COMPRA_CON_TARJETA_ABIERTA } from '@/services/access/autorizarObligacionNueva'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import {
  BANCO_DE_AVOQADO,
  bancoDeAvoqadoConfigurado,
  casosDe,
  crearFixtureDeDepositos,
  cuerpo,
  estreno,
  habiaEstreno,
  type FixtureDeDepositos,
} from '../depositos/depositos.fixture'

jest.setTimeout(180_000)

const MIN = 60_000
const DIA = 86_400_000
const ZONA = 'America/Mexico_City'
const OFERTA = 700_000 + (Date.now() % 90_000)
let f: FixtureDeDepositos
let estrenoAntes = false
let versionId = ''
let folios = 0
const hibridos = { campaigns: [] as string[], publications: [] as string[] }
const sinNada = { data: [], has_more: false }
const noExiste = () => Object.assign(new Error('No such subscription'), { code: 'resource_missing' })

beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  f = await crearFixtureDeDepositos('CNF')
  versionId = (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'c6-test' },
    })
  ).id
})
beforeEach(async () => {
  jest.clearAllMocks()
  await estreno(true)
  bancoDeAvoqadoConfigurado(BANCO_DE_AVOQADO)
  mockCorreo.sendPagoConfirmadoEmail.mockResolvedValue(true)
  mockCorreo.sendAvisoDePagoEmail.mockResolvedValue(true)
  mockCorreo.sendPagoNoLlegoEmail.mockResolvedValue(true)
  mockCorreo.sendTransferenciaDevueltaEmail.mockResolvedValue(true)
  mockInventario.mockReset().mockImplementation(jest.requireActual('@/services/access/inventarioDeObligaciones').inventarioDeObligaciones)
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId, definition: definicionV2DePrueba(), respaldo: false })
  mockStripe.subscriptions.retrieve.mockReset().mockRejectedValue(noExiste())
  suscripcionesDelCliente({})
  mockStripe.subscriptionSchedules.retrieve.mockReset()
  mockStripe.invoices.list.mockReset().mockResolvedValue(sinNada)
  mockStripe.checkout.sessions.list.mockReset().mockResolvedValue(sinNada)
  mockStripe.checkout.sessions.expire.mockReset()
})
afterEach(async () => {
  const venueId = { in: [f.venueA, f.venueB] }
  await prisma.venue.updateMany({ where: { id: venueId }, data: { stripeCustomerId: null } })
  // La compra y la publicación híbridas son inmutables por trigger: se borran con los triggers apagados SÓLO por lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.hybridContract.deleteMany({ where: { venueId } })
    await tx.hybridPurchase.deleteMany({ where: { venueId } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: hibridos.publications.splice(0) } } })
    await tx.hybridCampaign.deleteMany({ where: { id: { in: hibridos.campaigns.splice(0) } } })
  })
  await f.limpiar()
  await prisma.comprobanteDePago.deleteMany({ where: { venueId } })
  await prisma.intentoDePago.deleteMany({ where: { venueId } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId } })
  await prisma.contratoLocal.deleteMany({ where: { venueId } })
  await prisma.venueFeature.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.avisoDelPlan.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId, staffId: { notIn: [f.ana, f.beto, f.duena] } } })
})
afterAll(async () => {
  await f.destruir()
  await prisma.staff.deleteMany({ where: { email: { startsWith: `equipo-${f.sufijo.toLowerCase()}` } } })
  await prisma.planOfferVersion.delete({ where: { id: versionId } })
  await estreno(estrenoAntes)
  bancoDeAvoqadoConfigurado(undefined)
  await prisma.$disconnect()
})

// ── Ayudantes ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const folio = () => `AVQ-${f.sufijo.slice(-4)}${String(++folios).padStart(3, '0')}`.slice(0, 20)
const cot = (o: Partial<Cotizacion> = {}): Cotizacion => ({
  motivo: 'NUEVO',
  planId: 'BASICO_2',
  planName: 'Básico',
  ofertaNumero: OFERTA,
  fuente: 'OFERTA_VIGENTE',
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  opcion: 'MES',
  cambio: null,
  importeCents: 49900,
  cotizadaEn: new Date().toISOString(),
  ...o,
})
const cambio = (origen: { id: string; revision: number }, o: Partial<NonNullable<Cotizacion['cambio']>> = {}) =>
  cot({
    motivo: 'CAMBIO',
    opcion: null,
    cambio: {
      origenContratoId: origen.id,
      origenRevision: origen.revision,
      dias: 42,
      referencia: 'MES',
      destinoCents: 70000,
      origenPagadoCents: 0,
      diasDelOrigen: 30,
      creditoCents: 0,
      ...o,
    },
  })

type Aviso = Awaited<ReturnType<typeof aviso>>
/** Un aviso AVISADO con su cotización (o SIN_INSTRUCCION con `null`) y un comprobante por cada monto. */
async function aviso(o: { cotizacion?: Cotizacion | null; venueId?: string; comprobantes?: number[]; keep?: string[] } = {}) {
  const venueId = o.venueId ?? f.venueA
  const c = o.cotizacion === undefined ? cot() : o.cotizacion
  const intento = await prisma.intentoDePago.create({
    data: {
      venueId,
      folio: folio(),
      motivo: c ? c.motivo : 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      ...(c ? { cotizacion: c as unknown as Prisma.InputJsonValue, importeCents: c.importeCents } : {}),
      origenContratoId: c?.cambio?.origenContratoId ?? null,
      keepStaffVenueIds: o.keep ?? [],
      creadoPorId: f.duena,
    },
  })
  const comprobantes: string[] = []
  for (const montoCents of o.comprobantes ?? [c?.importeCents ?? 49900])
    comprobantes.push(
      (
        await prisma.comprobanteDePago.create({
          data: {
            venueId,
            intentoId: intento.id,
            clientKey: `k-${folio()}`,
            archivoPath: 'private/test/comprobante.pdf',
            mimeType: 'application/pdf',
            montoCents,
            banco: 'Banco de la dueña',
            cuentaOrigen: '1234',
            fechaOperacion: new Date('2026-12-14'),
            creadoPorId: f.duena,
          },
        })
      ).id,
    )
  return { ...intento, comprobantes }
}
const confirmar = (
  a: Pick<Aviso, 'id' | 'revision' | 'comprobantes'>,
  d: DepositoNormalizado,
  o: Partial<Confirmacion> = {},
  quien = f.ana,
) => confirmarIntento(a.id, quien, { revision: a.revision, deposito: cuerpo(d), mismoAbono: a.comprobantes.slice(0, 1), ...o })
const noLlego = (a: { id: string; revision: number }, quien = f.ana) => marcarNoLlego(a.id, quien, { revision: a.revision })
const devolver = (a: Pick<Aviso, 'id' | 'revision' | 'comprobantes'>, d: DepositoNormalizado, o: Partial<Devolucion> = {}, quien = f.ana) =>
  devolverAviso(a.id, quien, {
    revision: a.revision,
    deposito: cuerpo(d),
    mismoAbono: a.comprobantes.slice(0, 1),
    motivo: 'No acepta el importe',
    ...o,
  })
/** El 409 de «No llegó» con un abono sin aplicar en el negocio (ruling C): nombra fecha, monto y clave. */
const conDeposito = (d: DepositoNormalizado, depositoId: string) => ({
  statusCode: 409,
  code: 'AVISO_CON_DEPOSITO',
  message: `Ya registraste un depósito de este negocio sin aplicar (14-dic, $${(d.montoCents / 100).toFixed(2)}, clave ${d.clave}): confírmalo o devuélvelo`,
  details: { depositoId },
})
const mensajeDe = async (id: string, venueId = f.venueA) => (await misIntentos(venueId)).intentos.find(i => i.id === id)?.mensaje
const salidaDe = (montoCents: number) => ({
  deposito: { bancoEmisor: BANCO_DE_AVOQADO, fechaOperacion: '2026-12-15', clave: f.clave(), montoCents },
})
const leerIntento = (id: string) => prisma.intentoDePago.findUniqueOrThrow({ where: { id } })
const abonoDe = (d: DepositoNormalizado) => prisma.depositoRecibido.findFirstOrThrow({ where: { clave: d.clave } })
const prepagos = (venueId = f.venueA) =>
  prisma.contratoLocal.findMany({ where: { venueId, tipo: 'PREPAGO' }, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }], take: 100 })
const contrato = (c: Partial<NuevoContratoLocal> = {}) =>
  prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId: f.venueA,
      tipo: 'PREPAGO',
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      startsAt: new Date(Date.now() - MIN),
      endsAt: new Date(Date.now() + 30 * DIA),
      ...c,
    }),
  )
const terminar = (id: string) => prisma.$transaction(tx => terminarContratoLocal(tx, id, new Date(), f.ana))
const logs = (action: string, venueId = f.venueA) => prisma.activityLog.findMany({ where: { venueId, action }, take: 20 })
/** Un abono sin aplicar de hace 25 h: lo que el detector busca (la base no deja cambiarlo: replica sólo para preparar). */
async function deHace25Horas(id: string) {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.$executeRaw`UPDATE "DepositoRecibido" SET "createdAt" = (now() AT TIME ZONE 'utc') - interval '25 hours' WHERE "id" = ${id}`
  })
}
/** Retiene «Terminar/Reactivar mi Pro» en OTRA conexión mientras corre `fn` (como el de la cortesía, B6). */
async function conCandadoDeCancelarRetenido(venueId: string, fn: () => Promise<void>) {
  let tomado!: () => void
  let soltar!: () => void
  const yaTomado = new Promise<void>(r => (tomado = r))
  const suelto = new Promise<void>(r => (soltar = r))
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeCancelarElPlan(venueId)}, 0))::text`
      tomado()
      await suelto
    },
    { timeout: 30_000 },
  )
  await yaTomado
  try {
    await fn()
  } finally {
    soltar()
    await retenedor
  }
}
/** Nada se escribió: el aviso sigue AVISADO en su revisión, el abono SIN_APLICAR y no hay PREPAGO nuevo. */
async function nadaEscrito(a: Aviso, d: DepositoNormalizado, prepagosAntes = 0) {
  expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, contratoId: null })
  expect(await abonoDe(d)).toMatchObject({ destino: 'SIN_APLICAR', intentoId: null, registradoEnIntentoId: a.id })
  expect(await prepagos()).toHaveLength(prepagosAntes)
  expect(mockCorreo.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
}
/**
 * Retiene el candado `stripe-obligaciones` del negocio en OTRA conexión mientras corre `fn`; `enFila(n)` espera a que `n`
 * transacciones estén formadas detrás (Postgres las deja pasar en ese orden).
 */
async function conObligacionesRetenidas(venueId: string, fn: (enFila: (n: number) => Promise<void>) => Promise<void>) {
  const llave = `stripe-obligaciones:${venueId}`
  const enFila = async (n: number) => {
    for (let i = 0; i < 300; i++) {
      const [{ esperan }] = await prisma.$queryRaw<{ esperan: number }[]>`
        SELECT count(*)::int AS esperan FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
          AND objid::bigint = (hashtext(${llave})::bigint & 4294967295)`
      if (esperan >= n) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error(`no se formaron ${n} detrás de ${llave}`)
  }
  let tomado!: () => void
  let soltar!: () => void
  const yaTomado = new Promise<void>(r => (tomado = r))
  const suelto = new Promise<void>(r => (soltar = r))
  const retenedor = prisma.$transaction(
    async tx => {
      await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
      tomado()
      await suelto
    },
    { timeout: 30_000 },
  )
  await yaTomado
  try {
    await fn(enFila)
  } finally {
    soltar()
    await retenedor
  }
}

// ── Stripe en su frontera ─────────────────────────────────────────────────────────────────────────────────────────────
type Suscripcion = ReturnType<typeof suscripcion>
/** Lo que `subscriptions.list` contesta por cliente (con `autoPagingEach`, como el SDK). */
function suscripcionesDelCliente(porCliente: Record<string, Suscripcion[]>) {
  mockStripe.subscriptions.list.mockReset().mockImplementation(({ customer }: { customer: string }) => ({
    autoPagingEach: async (cada: (s: Suscripcion) => unknown) => {
      for (const s of porCliente[customer] ?? []) if ((await cada(s)) === false) return
    },
  }))
}
const suscripcion = (o: {
  id: string
  customer: string
  status?: string
  cancelAtPeriodEnd?: boolean
  items: { id: string; price: string; lookupKey?: string }[]
}) => ({
  id: o.id,
  object: 'subscription',
  status: o.status ?? 'active',
  customer: o.customer,
  cancel_at: null,
  cancel_at_period_end: o.cancelAtPeriodEnd ?? false,
  schedule: null,
  pending_update: null,
  pause_collection: null,
  collection_method: 'charge_automatically',
  metadata: {},
  items: {
    has_more: false,
    data: o.items.map(it => ({
      id: it.id,
      quantity: 1,
      current_period_end: Math.floor((Date.now() + 20 * DIA) / 1000),
      price: { id: it.price, product: `prod_${it.price}`, lookup_key: it.lookupKey ?? null },
    })),
  },
})
/** El negocio con su cliente de Stripe de hoy (sin nada vivo, salvo lo que la prueba ponga). */
async function conCliente(): Promise<string> {
  const cliente = `cus_${f.sufijo.toLowerCase()}${++folios}`
  await prisma.venue.update({ where: { id: f.venueA }, data: { stripeCustomerId: cliente } })
  return cliente
}
/**
 * Una titular híbrida con su tarjeta viva en Stripe: la compra, la publicación y el contrato en la base, y la suscripción que los
 * reconoce (mismo cliente, renglón y precio). `planTier` = plan de la campaña; `planId` = plan v2; `basico` = el paquete del Básico.
 */
async function conTarjetaHibrida(o: { planTier?: 'PRO'; planId?: string; basico?: boolean }) {
  const cliente = await conCliente()
  const key = `${f.sufijo.toLowerCase()}h${++folios}`
  const definition = {
    schemaVersion: 1,
    kind: 'PLAN',
    terms: { currency: 'MXN', interval: 'MONTHLY', price: 499, taxIncluded: true },
    ...(o.basico ? { basicPlan: true } : {}),
  }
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
      createdById: 'c6-test',
    },
  })
  hibridos.campaigns.push(campaign.id)
  const publicacion = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'c'.repeat(64),
      includedFeatureCodes: ['LOYALTY_PROGRAM'],
      stripePriceId: `price_${key}`,
      createdById: 'c6-test',
    },
  })
  hibridos.publications.push(publicacion.id)
  const sub = `sub_${key}`
  const compra = await prisma.hybridPurchase.create({
    data: {
      venueId: f.venueA,
      quotedById: 'c6-test',
      quote: { schemaVersion: 1, featureCodes: [] },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + DIA),
      status: 'COMPLETED',
      stripeSubscriptionId: sub,
      stripeCustomerId: cliente,
    },
  })
  await prisma.hybridContract.create({
    data: {
      venueId: f.venueA,
      purchaseId: compra.id,
      publicationId: publicacion.id,
      stripeSubscriptionId: sub,
      stripeItemId: `si_${key}`,
      featureCodes: ['LOYALTY_PROGRAM'],
      planTier: o.planTier ?? null,
      planId: o.planId ?? null,
      startsAt: new Date(Date.now() - 10 * DIA),
      paidThrough: new Date(Date.now() + 20 * DIA),
    },
  })
  const s = suscripcion({ id: sub, customer: cliente, items: [{ id: `si_${key}`, price: `price_${key}` }] })
  mockStripe.subscriptions.retrieve.mockImplementation(async (id: string) => {
    if (id === sub) return s
    throw noExiste()
  })
  suscripcionesDelCliente({ [cliente]: [s] })
}

// ── Confirmar ──────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('confirmar: el camino normal y la respuesta perdida', () => {
  it('NUEVO: el aviso queda CONFIRMADO con su PREPAGO, el depósito PLAN, la bitácora, y el correo con «pagado hasta» después del commit', async () => {
    const a = await aviso({ keep: ['csv00000000000000000keep1'] })
    const d = f.spei(49900)
    const antes = Date.now()
    const r = await confirmar(a, d)

    expect(r.yaEstaba).toBe(false)
    const [p] = await prepagos()
    expect(p).toMatchObject({
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      seatCap: 3,
      clientKey: `transferencia:${a.id}`,
      creadoPorId: f.ana,
      keepStaffVenueIds: ['csv00000000000000000keep1'],
    })
    expect(p.startsAt.getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(p.endsAt).toEqual(coberturaDe(cot(), p.startsAt).endsAt)
    expect(await leerIntento(a.id)).toMatchObject({
      estado: 'CONFIRMADO',
      revision: a.revision + 1,
      contratoId: p.id,
      cerradoPorId: f.ana,
      cerradoEn: expect.any(Date),
    })
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', intentoId: a.id, aplicadoCents: 49900, registradoEnIntentoId: a.id })
    expect((await planQueManda(f.venueA, new Date(), prisma)).contratoId).toBe(p.id)
    const [log] = await logs('PLAN_PAGO_MANUAL_CONFIRMADO')
    expect(log).toMatchObject({ staffId: f.ana, entity: 'IntentoDePago', entityId: a.id })
    expect(log.data).toMatchObject({
      folio: a.folio,
      deposito: { clave: d.clave, montoCents: 49900, aplicadoCents: 49900 },
      contrato: { id: p.id },
      tope: { despues: 3 },
    })
    expect(mockCorreo.sendPagoConfirmadoEmail).toHaveBeenCalledTimes(1)
    expect(mockCorreo.sendPagoConfirmadoEmail).toHaveBeenCalledWith(expect.stringContaining('duena-'), {
      venueName: f.nombreA,
      planName: 'Básico',
      pagadoHasta: fechaCorta(p.endsAt, 'America/Mexico_City'),
      billingUrl: expect.stringContaining('/settings/billing/subscriptions'),
      idempotencyKey: `confirmado-${a.id}`,
    })
  })

  it('respuesta perdida: reenviar con la revisión vieja y el mismo depósito devuelve el mismo intento con yaEstaba, sin otro PREPAGO ni correo; con otro importe, DEPOSITO_IMPORTE_DISTINTO', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    await confirmar(a, d)
    const otraVez = await confirmar(a, d)
    expect(otraVez).toMatchObject({ yaEstaba: true, intento: { id: a.id, estado: 'CONFIRMADO' } })
    expect(await prepagos()).toHaveLength(1)
    expect(mockCorreo.sendPagoConfirmadoEmail).toHaveBeenCalledTimes(1)
    await expect(confirmar(a, { ...d, montoCents: 50000 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_IMPORTE_DISTINTO',
      message: expect.stringContaining('Quedó un caso en «Casos de dinero» para revisarlo'),
    })
    // Codex C r1 #2: el ramo del aviso ya resuelto también deja su caso, del negocio del abono.
    expect(await casosDe('SPEI_IMPORTE_DISTINTO', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: `spei-importe-distinto:abono:${(await abonoDe(d)).id}:50000`, resolvedAt: null }),
    ])
  })

  it('(dos conexiones) doble clic: un solo PREPAGO; el segundo responde yaEstaba (o «Hay un cobro en curso», y reenviarlo da yaEstaba)', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const r = await Promise.allSettled([confirmar(a, d), confirmar(a, d, {}, f.beto)])
    expect(await prepagos()).toHaveLength(1)
    const bien = r.filter(x => x.status === 'fulfilled').map(x => (x as PromiseFulfilledResult<{ yaEstaba: boolean }>).value.yaEstaba)
    expect(bien.filter(y => !y)).toHaveLength(1)
    for (const x of r.filter(x => x.status === 'rejected'))
      expect((x as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect((await confirmar(a, d)).yaEstaba).toBe(true)
    expect(mockCorreo.sendPagoConfirmadoEmail).toHaveBeenCalledTimes(1)
  })

  it('una cotización emitida hacia un plan que después se retira se confirma igual (confirmar no relee la oferta)', async () => {
    const sinBasico = definicionV2DePrueba()
    sinBasico.planes = sinBasico.planes.filter(p => p.id !== 'BASICO_2')
    ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA + 1, versionId, definition: sinBasico, respaldo: false })
    const a = await aviso()
    await confirmar(a, f.spei(49900))
    expect(await prepagos()).toEqual([expect.objectContaining({ planId: 'BASICO_2', ofertaNumero: OFERTA })])
  })

  it('«Reactivar mi Pro» en curso: 409 COBRO_EN_CURSO sin escribir; suelto, confirma', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    await conCandadoDeCancelarRetenido(f.venueA, async () => {
      await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    })
    await nadaEscrito(a, d)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
  })
})

describe('confirmar: RENOVAR, prepagos seguidos y las fechas (r9 #5, C3 #9)', () => {
  it('52 RENOVAR seguidos: cada prepago empieza donde termina el anterior, sin días encimados', async () => {
    for (let i = 0; i < 52; i++) {
      const a = await aviso({ cotizacion: cot({ motivo: i ? 'RENOVAR' : 'NUEVO' }) })
      await confirmar(a, f.spei(49900))
    }
    const todos = await prepagos()
    expect(todos).toHaveLength(52)
    for (let i = 1; i < todos.length; i++) {
      expect(todos[i].startsAt).toEqual(todos[i - 1].endsAt)
      expect(todos[i].endsAt).toEqual(coberturaDe(cot(), todos[i].startsAt).endsAt)
    }
  }, 600_000)

  it('(dos conexiones) dos RENOVAR a la vez: dos PREPAGO seguidos, el segundo empieza donde termina el primero', async () => {
    await contrato({ endsAt: new Date(Date.now() + 10 * DIA) })
    const [a, b] = [await aviso({ cotizacion: cot({ motivo: 'RENOVAR' }) }), await aviso({ cotizacion: cot({ motivo: 'RENOVAR' }) })]
    const [dA, dB] = [f.spei(49900), f.spei(49900)]
    const r = await Promise.allSettled([confirmar(a, dA), confirmar(b, dB, {}, f.beto)])
    // Con la espera del candado agotada, el segundo recibe «Hay un cobro en curso…» y se reenvía.
    for (const [i, x] of r.entries())
      if (x.status === 'rejected') {
        expect(x.reason).toMatchObject({ code: 'COBRO_EN_CURSO' })
        await (i ? confirmar(b, dB) : confirmar(a, dA))
      }
    const [origen, uno, dos] = await prepagos()
    expect(uno.startsAt).toEqual(origen.endsAt)
    expect(dos.startsAt).toEqual(uno.endsAt)
  })

  it('RENOVAR antes de vencer empieza en «pagado hasta»; del 31-ene un mes da el 29-feb (bisiesto) y de ahí el 29-mar; del 30-ene sin bisiesto, el 28-feb', async () => {
    const fin = new Date('2028-01-31T18:00:00.000Z')
    await contrato({ endsAt: fin })
    const r1 = await aviso({ cotizacion: cot({ motivo: 'RENOVAR' }) })
    await confirmar(r1, f.spei(49900))
    const r2 = await aviso({ cotizacion: cot({ motivo: 'RENOVAR' }) })
    await confirmar(r2, f.spei(49900))
    const [, uno, dos] = await prepagos()
    expect([uno.startsAt, uno.endsAt, dos.endsAt]).toEqual([
      fin,
      new Date('2028-02-29T18:00:00.000Z'),
      new Date('2028-03-29T18:00:00.000Z'),
    ])

    await contrato({ venueId: f.venueB, endsAt: new Date('2027-01-30T18:00:00.000Z') })
    const r3 = await aviso({ venueId: f.venueB, cotizacion: cot({ motivo: 'RENOVAR' }) })
    await confirmar(r3, f.spei(49900))
    expect((await prepagos(f.venueB))[1].endsAt).toEqual(new Date('2027-02-28T18:00:00.000Z'))
  })

  it('(C3 #9) después de una cortesía sin límite el prepago empieza donde ella termina (finPagado la cuenta), guarda la selección y hoy no recorta a nadie', async () => {
    const fin = new Date(Date.now() + 10 * DIA)
    await contrato({ tipo: 'CORTESIA', planId: 'BASICO_2', seatCap: null, endsAt: fin })
    const equipo = []
    for (let i = 0; i < 5; i++) {
      const s = await prisma.staff.create({
        data: { email: `equipo-${f.sufijo.toLowerCase()}-${i}@test.mx`, firstName: `E${i}`, lastName: 'X' },
      })
      equipo.push(await prisma.staffVenue.create({ data: { staffId: s.id, venueId: f.venueA, role: StaffRole.WAITER, active: true } }))
    }
    const keep = equipo.slice(0, 2).map(e => e.id)
    const a = await aviso({ keep })
    await confirmar(a, f.spei(49900))
    const [p] = await prepagos()
    expect(p).toMatchObject({ startsAt: fin, keepStaffVenueIds: keep })
    expect(await prisma.staffVenue.count({ where: { id: { in: equipo.map(e => e.id) }, active: true } })).toBe(5)
  })
})

describe('confirmar: CAMBIO de plan (R11, R15, r9 #4, r12 #3, C3 #9)', () => {
  it('CAMBIO de 42 días: termina el origen y el PREPAGO va desde la confirmación por los 42 días', async () => {
    const origen = await contrato()
    const a = await aviso({ cotizacion: cambio(origen) })
    const antes = Date.now()
    await confirmar(a, f.spei(49900))
    expect((await prisma.contratoLocal.findUniqueOrThrow({ where: { id: origen.id } })).endedAt).not.toBeNull()
    const nuevo = (await prepagos()).find(p => p.id !== origen.id)!
    expect(nuevo.startsAt.getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(nuevo.endsAt.getTime() - nuevo.startsAt.getTime()).toBe(42 * DIA)
  })

  it('(C3 #9) un PREPAGO confirmado ya trae su pago: cotizar un CAMBIO desde él lee su depósito (sin CAMBIO_SIN_PAGO_DEL_ORIGEN)', async () => {
    const a = await aviso()
    await confirmar(a, f.spei(49900))
    const [p] = await prepagos()
    const c = await cotizar(prisma, f.venueA, { motivo: 'CAMBIO', planId: 'PRO' }, new Date())
    expect(c.cambio).toMatchObject({ origenContratoId: p.id, origenRevision: p.revision, origenPagadoCents: 49900 })
  })

  it('(R15) CAMBIO cuyo origen ya fue reemplazado: 409 CAMBIO_ORIGEN_CAMBIO «Ya se le aplicó…» antes de Stripe; que pasen días no lo apaga; el abono queda SIN_APLICAR', async () => {
    const origen = await contrato()
    await terminar(origen.id)
    await contrato({ planId: 'BASICO_2', endsAt: new Date(Date.now() + 20 * DIA) })
    const vieja = cambio(origen)
    const a = await aviso({ cotizacion: { ...vieja, cotizadaEn: new Date(Date.now() - 10 * DIA).toISOString() } })
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_ORIGEN_CAMBIO',
      message: expect.stringMatching(/^Ya se le aplicó .+ el \d{1,2}-[a-z]{3}$/),
    })
    expect(mockInventario).not.toHaveBeenCalled()
    await nadaEscrito(a, d, 2)
  })

  it('(r12 #3) CAMBIO cotizado y luego «Corregir fin» del origen: 409 CAMBIO_FECHAS_CAMBIARON, nada aplicado y el abono SIN_APLICAR', async () => {
    const origen = await contrato()
    const a = await aviso({ cotizacion: cambio(origen, { dias: 20, origenPagadoCents: 60000, creditoCents: 40000 }) })
    await corregirFin(origen.id, f.ana, { hasta: new Date(Date.now() + 20 * DIA), revision: origen.revision, motivo: 'Quitar 10 días' })
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      code: 'CAMBIO_FECHAS_CAMBIARON',
      message: 'Cambiaron las fechas de tu plan: vuelve a cotizar',
    })
    await nadaEscrito(a, d, 1)
  })

  it('(r9 #4) CAMBIO con otro prepago pagado por delante: 409 CAMBIO_CON_PAGO_FUTURO y nada aplicado; terminado ese otro, confirma', async () => {
    const origen = await contrato()
    const futuro = await contrato({ startsAt: origen.endsAt, endsAt: new Date(origen.endsAt.getTime() + 30 * DIA) })
    const a = await aviso({ cotizacion: cambio(origen) })
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      code: 'CAMBIO_CON_PAGO_FUTURO',
      message: expect.stringMatching(/^Ya tienes pagado otro periodo, del /),
    })
    await nadaEscrito(a, d, 2)
    await terminar(futuro.id)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
  })

  it('(dos conexiones) dos CAMBIO del mismo origen a la vez: uno crea el PREPAGO, el otro 409 CAMBIO_ORIGEN_CAMBIO (o «cobro en curso»)', async () => {
    const origen = await contrato()
    const [a, b] = [await aviso({ cotizacion: cambio(origen) }), await aviso({ cotizacion: cambio(origen) })]
    const r = await Promise.allSettled([confirmar(a, f.spei(49900)), confirmar(b, f.spei(49900), {}, f.beto)])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(['CAMBIO_ORIGEN_CAMBIO', 'COBRO_EN_CURSO']).toContain(
      (r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason.code,
    )
    expect((await prepagos()).filter(p => p.id !== origen.id)).toHaveLength(1)
  })

  // r8 #8: la cortesía y Confirmar se forman detrás del candado `stripe-obligaciones` en un orden conocido; cada orden tiene UN resultado.
  const cortesiaDePro = () => darCortesia(f.venueA, f.beto, { planId: 'PRO', hasta: new Date(Date.now() + 60 * DIA) })

  it('(dos conexiones, r8 #8) Confirmar de un CAMBIO formado ANTES que una cortesía de Pro: confirma (termina el origen y un PREPAGO) y luego entra la cortesía', async () => {
    const origen = await contrato()
    const a = await aviso({ cotizacion: cambio(origen) })
    const d = f.spei(49900)
    let conf!: Promise<unknown>
    let cort!: Promise<unknown>
    await conObligacionesRetenidas(f.venueA, async enFila => {
      conf = confirmar(a, d).catch(e => e)
      await enFila(1)
      cort = cortesiaDePro().catch(e => e)
      await enFila(2)
    })
    expect(await conf).toMatchObject({ yaEstaba: false, intento: { estado: 'CONFIRMADO' } })
    expect(await cort).toMatchObject({ tipo: 'CORTESIA', planId: 'PRO' })
    expect((await prepagos()).filter(p => p.id !== origen.id)).toHaveLength(1)
    expect((await prisma.contratoLocal.findUniqueOrThrow({ where: { id: origen.id } })).endedAt).not.toBeNull()
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', intentoId: a.id })
  })

  it('(dos conexiones, r8 #8) Confirmar de un CAMBIO formado DESPUÉS de una cortesía de Pro: la cortesía ya manda y Confirmar da 409 CAMBIO_ORIGEN_CAMBIO sin nada escrito', async () => {
    const origen = await contrato()
    const a = await aviso({ cotizacion: cambio(origen) })
    const d = f.spei(49900)
    let conf!: Promise<unknown>
    let cort!: Promise<unknown>
    await conObligacionesRetenidas(f.venueA, async enFila => {
      cort = cortesiaDePro().catch(e => e)
      await enFila(1)
      conf = confirmar(a, d).catch(e => e)
      await enFila(2)
    })
    expect(await cort).toMatchObject({ tipo: 'CORTESIA', planId: 'PRO' })
    expect(await conf).toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_ORIGEN_CAMBIO',
      message: expect.stringMatching(/^Ya se le aplicó Pro el /),
    })
    await nadaEscrito(a, d, 1)
    expect((await prisma.contratoLocal.findUniqueOrThrow({ where: { id: origen.id } })).endedAt).toBeNull()
  })
})

describe('confirmar: elección, importe y diferencias (familia S, r9 #2)', () => {
  it('SIN_INSTRUCCION sin elegir: 409 FALTA_ELECCION; con la elección de C5 confirma el importe que vio el founder', async () => {
    const a = await aviso({ cotizacion: null, comprobantes: [49900] })
    const d0 = f.spei(49900)
    await expect(confirmar(a, d0)).rejects.toMatchObject({ code: 'FALTA_ELECCION', message: 'Elige qué aplicar antes de confirmar' })
    const elegido = await elegirOferta(a.id, f.ana, { revision: a.revision, motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' })
    // El abono que ya se registró no cuadra con lo elegido: lo confirma un SPEI por el importe que vio el founder. La dueña avisó
    // $499, así que el founder dice qué trae el estado de cuenta (Codex C r1 #2).
    const d = f.spei(elegido.importeCents!)
    await expect(confirmar({ ...a, revision: elegido.revision }, d)).rejects.toMatchObject({ code: 'IMPORTE_DISTINTO_AL_AVISO' })
    await confirmar({ ...a, revision: elegido.revision }, d, { importeDelBanco: { recibidoCents: elegido.importeCents! } })
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', aplicadoCents: elegido.importeCents })
  })

  it('importe distinto: IMPORTE_NO_CUADRA y el abono SIN_APLICAR; a las 24 h un solo SPEI_SIN_APLICAR aunque el detector corra dos veces; otros montos tampoco; con los exactos y su motivo confirma y cierra el caso', async () => {
    const a = await aviso({ comprobantes: [59900] })
    const d = f.spei(59900)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      code: 'IMPORTE_NO_CUADRA',
      message: 'El depósito es de $599.00 y se cotizaron $499.00: acepta la diferencia o devuélvelo',
      details: { cotizadoCents: 49900, recibidoCents: 59900 },
    })
    await nadaEscrito(a, d)
    await deHace25Horas((await abonoDe(d)).id)
    await abrirCasosDeAbonosSinAplicar()
    await abrirCasosDeAbonosSinAplicar()
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: null })])
    await expect(
      confirmar(a, d, { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 60000, motivo: 'Pagó de más' } }),
    ).rejects.toMatchObject({ code: 'IMPORTE_NO_CUADRA' })

    await confirmar(a, d, { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 59900, motivo: 'Pagó de más' } })
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', aplicadoCents: 49900, motivoDiferencia: 'Pagó de más' })
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: expect.any(Date) })])
    expect((await casosDe('SPEI_SOBRANTE', f.venueA)).map(c => [c.resolvedAt, c.amount?.toFixed(2)])).toEqual([[null, '100.00']])
  })

  it('diferencia aceptada con faltante: aplica lo recibido con su motivo y no abre caso; sin motivo, 400 FALTA_MOTIVO con el abono registrado SIN_APLICAR (Codex C r7 #2: el motivo se exige después de revisar el destino)', async () => {
    const a = await aviso({ comprobantes: [40000] })
    const d = f.spei(40000)
    await expect(
      confirmar(a, d, { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 40000, motivo: '  ' } }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'FALTA_MOTIVO' })
    expect(await abonoDe(d)).toMatchObject({ destino: 'SIN_APLICAR', registradoEnIntentoId: a.id })
    await confirmar(a, d, { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 40000, motivo: 'Descuento acordado' } })
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', aplicadoCents: 40000, motivoDiferencia: 'Descuento acordado' })
    expect(await prisma.moneyAnomaly.count({ where: { venueId: f.venueA } })).toBe(0)
  })

  it('(Codex C r1 #2) la dueña avisó $499 y se capturó $500: 409 IMPORTE_DISTINTO_AL_AVISO sin aplicar nada, aunque se acepte la diferencia; con importeDelBanco de $500 confirma y la bitácora lo guarda', async () => {
    const a = await aviso()
    const d = f.spei(50000)
    const diferencia = { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: 50000, motivo: 'Pagó de más' } }
    for (const o of [{}, diferencia, { ...diferencia, importeDelBanco: { recibidoCents: 49900 } }])
      await expect(confirmar(a, d, o)).rejects.toMatchObject({
        statusCode: 409,
        code: 'IMPORTE_DISTINTO_AL_AVISO',
        message: 'La dueña avisó $499.00 y capturaste $500.00: revisa el estado de cuenta. Si el banco dice $500.00, confírmalo',
      })
    await nadaEscrito(a, d)

    await confirmar(a, d, { ...diferencia, importeDelBanco: { recibidoCents: 50000 } })
    expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', intentoId: a.id, aplicadoCents: 49900 })
    const [log] = await logs('PLAN_PAGO_MANUAL_CONFIRMADO')
    expect(log.data).toMatchObject({ importeDelBanco: { recibidoCents: 50000 } })
  })

  it('(Codex C r1 #2) «Devolver» con lo capturado distinto de lo avisado: 409 IMPORTE_DISTINTO_AL_AVISO y el aviso sigue AVISADO; con importeDelBanco, EN_DEVOLUCION', async () => {
    const a = await aviso()
    const d = f.spei(50000)
    await expect(devolver(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'IMPORTE_DISTINTO_AL_AVISO' })
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision })
    expect(await abonoDe(d)).toMatchObject({ destino: 'SIN_APLICAR' })
    await devolver(a, d, { importeDelBanco: { recibidoCents: 50000 } })
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'EN_DEVOLUCION' })
    expect(await abonoDe(d)).toMatchObject({ destino: 'DEVOLUCION', intentoId: a.id })
    const [log] = await logs('PLAN_PAGO_MANUAL_EN_DEVOLUCION')
    expect(log.data).toMatchObject({ importeDelBanco: { recibidoCents: 50000 } })
  })

  it('(dos conexiones, r10 #1) Confirmar ya registró el abono y espera el candado; otro SUPERADMIN corrige SÓLO su clave: Confirmar da ABONO_CAMBIO y el abono queda SIN_APLICAR en su revisión nueva', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const corregida = { ...d, clave: f.clave() }
    let conf!: Promise<unknown>
    let abono!: Awaited<ReturnType<typeof abonoDe>>
    await conObligacionesRetenidas(f.venueA, async enFila => {
      conf = confirmar(a, d).catch(e => e)
      await enFila(1) // ya registró el abono (su propia transacción) y espera el candado de `cambiarElPlan`
      abono = await abonoDe(d)
      await corregirAbono(abono.id, f.beto, abono.revision, corregida, 'Se capturó mal la clave')
    })
    expect(await conf).toMatchObject({ statusCode: 409, code: 'ABONO_CAMBIO', message: 'Corrigieron este abono: vuelve a cotejarlo' })
    expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).toMatchObject({
      destino: 'SIN_APLICAR',
      revision: abono.revision + 1,
      clave: corregida.clave,
      montoCents: 49900,
      intentoId: null,
      registradoEnIntentoId: a.id,
    })
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, contratoId: null })
    expect(await prepagos()).toHaveLength(0)
    expect(mockCorreo.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
  })

  it('(r14 #3) abono registrado desde el aviso de A y confirmado desde un aviso de B: 409 DEPOSITO_EN_OTRO_NEGOCIO, nada aplicado y «No llegó» de A da AVISO_CON_DEPOSITO; corregido a B, Confirmar en B pasa y el aviso de A acepta «No llegó»', async () => {
    const enA = await aviso()
    const d = f.spei(49900)
    const { abono } = await registrarElAbonoDelAviso(enA.id, f.ana, d)
    const enB = await aviso({ venueId: f.venueB })
    await expect(confirmar(enB, d)).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_EN_OTRO_NEGOCIO',
      message: `Este depósito se registró en ${f.nombreA}. Si era para este negocio, corrígelo antes de aplicarlo`,
    })
    expect(await abonoDe(d)).toMatchObject({
      venueId: f.venueA,
      destino: 'SIN_APLICAR',
      revision: abono.revision,
      registradoEnIntentoId: enA.id,
      intentoId: null,
    })
    expect(await leerIntento(enB.id)).toMatchObject({ estado: 'AVISADO', revision: enB.revision, contratoId: null })
    expect(await prepagos(f.venueB)).toHaveLength(0)
    expect(mockCorreo.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
    await expect(noLlego(enA)).rejects.toMatchObject(conDeposito(d, abono.id))

    await corregirAbono(abono.id, f.beto, abono.revision, d, 'Era de la sucursal B', f.venueB)
    expect((await confirmar(enB, d)).yaEstaba).toBe(false)
    expect(await abonoDe(d)).toMatchObject({ venueId: f.venueB, destino: 'PLAN', intentoId: enB.id, aplicadoCents: 49900 })
    expect(await prepagos(f.venueB)).toHaveLength(1)
    expect(await leerIntento(enA.id)).toMatchObject({ estado: 'AVISADO', revision: enA.revision })
    expect((await noLlego(enA)).intento).toMatchObject({ estado: 'NO_LLEGO', revision: enA.revision + 1 })
  })
})

describe('confirmar: comprobantes y avisos (r8 #5, r9 #3, C5)', () => {
  it('dos comprobantes de abonos distintos: el que no se marca pasa a un aviso SIN_INSTRUCCION nuevo en AVISADO; sin ninguno marcado, 400', async () => {
    const a = await aviso({ comprobantes: [49900, 30000] })
    const d = f.spei(49900)
    await expect(confirmar(a, d, { mismoAbono: [] })).rejects.toMatchObject({ statusCode: 400, code: 'FALTA_MARCAR_EL_ABONO' })
    await confirmar(a, d, { mismoAbono: [a.comprobantes[0]] })
    const otro = await prisma.comprobanteDePago.findUniqueOrThrow({ where: { id: a.comprobantes[1] } })
    expect(otro.intentoId).not.toBe(a.id)
    expect(await leerIntento(otro.intentoId)).toMatchObject({
      motivo: 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      cotizacion: null,
      creadoPorId: f.duena,
      venueId: f.venueA,
    })
    expect((await prisma.comprobanteDePago.findUniqueOrThrow({ where: { id: a.comprobantes[0] } })).intentoId).toBe(a.id)
    expect(await logs('PLAN_AVISO_SEPARADO')).toEqual([expect.objectContaining({ entityId: otro.intentoId })])
  })

  it('(r9 #3, fallo C) dos abonos en un aviso: A no cuadra y queda SIN_APLICAR; se confirma B; el comprobante de A pasa al aviso nuevo y el abono de A NO se mueve, con su caso; «No llegó» del aviso nuevo da AVISO_CON_DEPOSITO; Confirmar del aviso nuevo con los datos de A reusa el abono de A', async () => {
    const a = await aviso({ comprobantes: [49900, 60000] })
    const [compB, compA] = a.comprobantes
    const dA = f.spei(60000)
    await expect(confirmar(a, dA, { mismoAbono: [compA] })).rejects.toMatchObject({ code: 'IMPORTE_NO_CUADRA' })
    const abonoA = await abonoDe(dA)
    await deHace25Horas(abonoA.id)
    await abrirCasosDeAbonosSinAplicar()

    await confirmar(a, f.spei(49900), { mismoAbono: [compB] })
    const nuevoId = (await prisma.comprobanteDePago.findUniqueOrThrow({ where: { id: compA } })).intentoId
    expect(nuevoId).not.toBe(a.id)
    expect(await abonoDe(dA)).toMatchObject({ id: abonoA.id, destino: 'SIN_APLICAR', registradoEnIntentoId: a.id, venueId: f.venueA })
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: expect.stringContaining(abonoA.id), resolvedAt: null }),
    ])

    // Ruling C: el abono de A sigue sin aplicar en el negocio, y «No llegó» del aviso nuevo lo nombra; nada cambia.
    const nuevo = await leerIntento(nuevoId)
    await expect(noLlego(nuevo)).rejects.toMatchObject(conDeposito(dA, abonoA.id))
    expect(await leerIntento(nuevoId)).toMatchObject({ estado: 'AVISADO', revision: nuevo.revision })

    // El founder le elige al aviso nuevo y lo confirma con los datos de A: la misma llave encuentra el abono de A.
    const elegido = await elegirOferta(nuevoId, f.ana, { revision: nuevo.revision, motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' })
    await confirmar({ id: nuevoId, revision: elegido.revision, comprobantes: [compA] }, dA, {
      ...(elegido.importeCents !== 60000
        ? { aceptarDiferencia: { cotizadoCents: elegido.importeCents!, recibidoCents: 60000, motivo: 'El abono de A' } }
        : {}),
    })
    expect(await prisma.depositoRecibido.count({ where: { clave: dA.clave } })).toBe(1)
    expect(await abonoDe(dA)).toMatchObject({ id: abonoA.id, destino: 'PLAN', intentoId: nuevoId, registradoEnIntentoId: a.id })
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: expect.any(Date) })])
  })

  it('(C5) tras ligar A→B→C, Confirmar en C acepta el comprobante de A', async () => {
    const c = await aviso()
    const b = await aviso({ cotizacion: null })
    const a = await aviso({ cotizacion: null })
    await ligarAviso(a.id, b.id, f.ana, { aviso: a.revision, intento: b.revision })
    await ligarAviso(b.id, c.id, f.ana, { aviso: b.revision + 1, intento: c.revision })
    const cAhora = await leerIntento(c.id)
    await confirmar({ id: c.id, revision: cAhora.revision, comprobantes: [a.comprobantes[0]] }, f.spei(49900))
    expect(await leerIntento(c.id)).toMatchObject({ estado: 'CONFIRMADO' })
    // Los otros comprobantes del conjunto (el de B y el de C) pasan juntos a un aviso nuevo.
    const resto = await prisma.comprobanteDePago.findMany({ where: { id: { in: [b.comprobantes[0], c.comprobantes[0]] } }, take: 2 })
    expect(new Set(resto.map(x => x.intentoId)).size).toBe(1)
    expect(resto[0].intentoId).not.toBe(c.id)
  })

  it('(C5) un abono registrado desde A sin aplicar; tras ligar A→B→C, «No llegó» del destino C da AVISO_CON_DEPOSITO; Confirmar en C lo aplica y entonces un aviso del negocio acepta «No llegó»', async () => {
    const c = await aviso()
    const b = await aviso({ cotizacion: null })
    const a = await aviso({ cotizacion: null })
    const d = f.spei(49900)
    const { abono } = await registrarElAbonoDelAviso(a.id, f.ana, d)
    await ligarAviso(a.id, b.id, f.ana, { aviso: a.revision, intento: b.revision })
    await ligarAviso(b.id, c.id, f.ana, { aviso: b.revision + 1, intento: c.revision })
    const cAhora = await leerIntento(c.id)
    await expect(noLlego(cAhora)).rejects.toMatchObject(conDeposito(d, abono.id))
    expect(await leerIntento(c.id)).toMatchObject({ estado: 'AVISADO', revision: cAhora.revision })

    await confirmar({ id: c.id, revision: cAhora.revision, comprobantes: [a.comprobantes[0]] }, d)
    expect(await abonoDe(d)).toMatchObject({ id: abono.id, destino: 'PLAN', intentoId: c.id })
    const otro = await aviso({ cotizacion: null })
    expect((await noLlego(otro)).intento.estado).toBe('NO_LLEGO')
  })

  it('«Ya te pagué» antes del CAS sube la revisión → AVISO_CAMBIO; después, crea otro aviso SIN_INSTRUCCION y el confirmado no cambia', async () => {
    const intento = await prisma.intentoDePago.create({
      data: {
        venueId: f.venueA,
        folio: folio(),
        motivo: 'NUEVO',
        estado: 'INSTRUIDO',
        cotizacion: cot() as unknown as Prisma.InputJsonValue,
        importeCents: 49900,
        creadoPorId: f.duena,
      },
    })
    const ya = (clientKey: string) =>
      avisarPago(f.venueA, f.duena, {
        clientKey,
        intentoId: intento.id,
        montoCents: 49900,
        banco: 'Banco de la dueña',
        cuentaOrigen: '1234',
        fechaOperacion: '2026-12-14',
        archivo: { buffer: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' },
      })
    await ya(`clave-${f.sufijo.toLowerCase()}-1`)
    const visto = await leerIntento(intento.id)
    await ya(`clave-${f.sufijo.toLowerCase()}-2`)
    const comprobantes = (await prisma.comprobanteDePago.findMany({ where: { intentoId: intento.id }, take: 5 })).map(c => c.id)
    const d = f.spei(49900)
    await expect(confirmar({ id: intento.id, revision: visto.revision, comprobantes }, d)).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })

    const ahora = await leerIntento(intento.id)
    await confirmar({ id: intento.id, revision: ahora.revision, comprobantes }, d, { mismoAbono: comprobantes })
    const despues = await ya(`clave-${f.sufijo.toLowerCase()}-3`)
    expect(despues.intento).toMatchObject({ motivo: 'SIN_INSTRUCCION', estado: 'AVISADO' })
    expect(await leerIntento(intento.id)).toMatchObject({ estado: 'CONFIRMADO', revision: ahora.revision + 1 })
  })
})

describe('confirmar: lo que Stripe todavía cobra (C1)', () => {
  const conPlanQueStripeCobra = () => ({
    vivas: [{ subscriptionId: 'sub_suspendido', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }],
    detalle: {},
    conCambiosProgramados: [],
    clientes: [],
  })

  it('tarjeta clásica viva, al pagar uno nuevo o al renovar: 409 PLAN_CLASICO_CON_TARJETA con el texto del founder; nada escrito', async () => {
    for (const motivo of ['NUEVO', 'RENOVAR'] as const) {
      mockInventario.mockReset().mockResolvedValue(conPlanQueStripeCobra())
      const a = await aviso({ cotizacion: cot({ motivo }) })
      const d = f.spei(49900)
      await expect(confirmar(a, d)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_CLASICO_CON_TARJETA',
        message: MENSAJE_CONFIRMAR_CON_TARJETA,
      })
      await nadaEscrito(a, d)
    }
  })

  const conTarjeta = (o: { message?: string } = {}) => ({
    statusCode: 409,
    code: 'PLAN_CLASICO_CON_TARJETA',
    message: o.message ?? MENSAJE_CONFIRMAR_CON_TARJETA,
  })

  it.each([
    ['suspendida (past_due)', { status: 'past_due' }],
    ['programada para terminar (cancel_at_period_end)', { cancelAtPeriodEnd: true }],
  ])('tarjeta clásica %s, leída de Stripe por el inventario de verdad: 409 PLAN_CLASICO_CON_TARJETA; nada escrito', async (_, o) => {
    const cliente = await conCliente()
    suscripcionesDelCliente({
      [cliente]: [
        suscripcion({
          id: `sub_${cliente}`,
          customer: cliente,
          ...o,
          items: [{ id: `si_${cliente}`, price: `price_${cliente}`, lookupKey: 'plan_pro_monthly' }],
        }),
      ],
    })
    const a = await aviso()
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject(conTarjeta())
    expect(mockStripe.subscriptions.list).toHaveBeenCalledWith(expect.objectContaining({ customer: cliente }), expect.anything())
    await nadaEscrito(a, d)
  })

  it.each([
    ['plan v2 (por su id, sin tier)', { planId: 'PRO' }],
    ['Básico (paquete de la publicación del Básico)', { basico: true }],
  ])('%s con tarjeta viva: el mismo 409 PLAN_CLASICO_CON_TARJETA (C1); nada escrito', async (_, o) => {
    await conTarjetaHibrida(o)
    const a = await aviso()
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject(conTarjeta())
    await nadaEscrito(a, d)
  })

  it('RENOVAR de una titular híbrida cuya tarjeta sigue cobrando: 409 PLAN_CLASICO_CON_TARJETA al confirmar; nada escrito', async () => {
    await conTarjetaHibrida({ planTier: 'PRO' })
    const a = await aviso({ cotizacion: cot({ motivo: 'RENOVAR' }) })
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject(conTarjeta())
    await nadaEscrito(a, d)
  })

  it('liga de pago de un plan abierta: 409 COMPRA_CON_TARJETA_ABIERTA, expire nunca se llama y nada escrito; vencida la liga, Confirmar pasa', async () => {
    const cliente = await conCliente()
    mockStripe.checkout.sessions.list.mockResolvedValue({ data: [{ id: 'cs_plan', metadata: { kind: 'PLAN_CHECKOUT' } }], has_more: false })
    const a = await aviso()
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      statusCode: 409,
      code: 'COMPRA_CON_TARJETA_ABIERTA',
      message: MENSAJE_COMPRA_CON_TARJETA_ABIERTA,
    })
    expect(mockStripe.checkout.sessions.list).toHaveBeenCalledWith(
      expect.objectContaining({ customer: cliente, status: 'open' }),
      expect.anything(),
    )
    expect(mockStripe.checkout.sessions.expire).not.toHaveBeenCalled()
    await nadaEscrito(a, d)

    mockStripe.checkout.sessions.list.mockResolvedValue(sinNada)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
    expect(mockStripe.checkout.sessions.expire).not.toHaveBeenCalled()
  })

  it('factura en borrador con saldo de un perfil anterior: 409 FACTURA_SIN_PAGAR y nada escrito', async () => {
    await conCliente()
    // El perfil anterior: una compra ligada cuya suscripción (ya cancelada) vive bajo otro cliente de Stripe.
    const viejo = `cus_viejo_${f.sufijo.toLowerCase()}`
    const subVieja = `sub_viejo_${f.sufijo.toLowerCase()}`
    await prisma.hybridPurchase.create({
      data: {
        venueId: f.venueA,
        quotedById: 'c6-test',
        quote: { schemaVersion: 1, featureCodes: [] },
        quoteHash: subVieja,
        quoteExpiresAt: new Date(Date.now() + DIA),
        status: 'COMPLETED',
        stripeSubscriptionId: subVieja,
        stripeCustomerId: viejo,
      },
    })
    mockStripe.subscriptions.retrieve.mockImplementation(async (id: string) => {
      if (id === subVieja) return suscripcion({ id: subVieja, customer: viejo, status: 'canceled', items: [] })
      throw noExiste()
    })
    mockStripe.invoices.list.mockImplementation(async ({ customer, status }: { customer: string; status: string }) =>
      customer === viejo && status === 'draft'
        ? { data: [{ id: 'in_borrador', subscription: subVieja, amount_remaining: 49900 }], has_more: false }
        : sinNada,
    )
    const a = await aviso()
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'FACTURA_SIN_PAGAR', message: MENSAJE_FACTURA_SIN_PAGAR })
    await nadaEscrito(a, d)
  })

  it('(r13 #1) una suelta con tarjeta que el plan incluye: 409 PLAN_ABSORBE_SUELTA con MENSAJE_CONFIRMAR_CON_SUELTA; quitada, confirma', async () => {
    const suelta = {
      vivas: [{ subscriptionId: 'sub_inv', proyecciones: [{ tipo: 'FUNCION', featureCode: 'RESERVATIONS' }] }],
      detalle: {},
      conCambiosProgramados: [],
      clientes: [],
    }
    mockInventario.mockReset().mockResolvedValue(suelta)
    const a = await aviso()
    const d = f.spei(49900)
    const e = await confirmar(a, d).catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'PLAN_ABSORBE_SUELTA' })
    const [antes, despues] = MENSAJE_CONFIRMAR_CON_SUELTA.split('<función>')
    expect(e.message.startsWith(antes) && e.message.endsWith(despues)).toBe(true)
    await nadaEscrito(a, d)

    mockInventario.mockReset().mockImplementation(jest.requireActual('@/services/access/inventarioDeObligaciones').inventarioDeObligaciones)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
  })

  it('(r15 NB) corregido a B, Confirmar del aviso de B frena por la tarjeta: el abono queda ligado a ese aviso y su «No llegó» da 409 AVISO_CON_DEPOSITO; A ya acepta «No llegó»; «Devolver» de B pasa sin los candados del plan', async () => {
    const enA = await aviso()
    const d = f.spei(49900)
    const { abono } = await registrarElAbonoDelAviso(enA.id, f.ana, d)
    await corregirAbono(abono.id, f.beto, abono.revision, d, 'Era de la sucursal B', f.venueB)
    const enB = await aviso({ venueId: f.venueB })
    mockInventario.mockReset().mockResolvedValue(conPlanQueStripeCobra())
    await expect(confirmar(enB, d)).rejects.toMatchObject(conTarjeta())
    const ligado = await abonoDe(d)
    expect(ligado).toMatchObject({
      id: abono.id,
      venueId: f.venueB,
      destino: 'SIN_APLICAR',
      registradoEnIntentoId: enB.id,
      intentoId: null,
    })
    // (Codex C r1 #6) Quién lo ligó queda en la bitácora, aunque «Confirmar» se haya frenado después.
    expect(await logs('DEPOSITO_SPEI_LIGADO', f.venueB)).toEqual([
      expect.objectContaining({
        staffId: f.ana,
        entity: 'DepositoRecibido',
        entityId: abono.id,
        data: expect.objectContaining({ registradoEnIntentoId: enB.id, registradoEnPedidoId: null, revision: ligado.revision }),
      }),
    ])
    await expect(noLlego(enB)).rejects.toMatchObject(conDeposito(d, abono.id))
    expect(await leerIntento(enB.id)).toMatchObject({ estado: 'AVISADO', revision: enB.revision })
    expect((await noLlego(enA)).intento.estado).toBe('NO_LLEGO')

    const llamadas = mockInventario.mock.calls.length
    const r = await devolver(enB, d, { motivo: 'Paga su plan con tarjeta' })
    expect(r).toMatchObject({
      yaEstaba: false,
      intento: { estado: 'EN_DEVOLUCION' },
      deposito: { id: abono.id, destino: 'DEVOLUCION', intentoId: enB.id },
    })
    expect(mockInventario.mock.calls.length).toBe(llamadas)
    expect(await prepagos(f.venueB)).toHaveLength(0)
  })
})

// ── El sobrante de un plan (C2, parte PLAN de l.396, 397, 398, 401 y 402) ─────────────────────────────────────────────────
describe('el sobrante de un plan confirmado', () => {
  const salida = (montoCents: number) => ({
    deposito: { bancoEmisor: BANCO_DE_AVOQADO, fechaOperacion: '2026-12-15', clave: f.clave(), montoCents },
  })
  /** Un plan confirmado con un depósito de `montoCents` contra $499: el resto queda de sobrante. */
  async function planConSobrante(montoCents: number) {
    const a = await aviso({ comprobantes: [montoCents] })
    const d = f.spei(montoCents)
    await confirmar(a, d, { aceptarDiferencia: { cotizadoCents: 49900, recibidoCents: montoCents, motivo: 'Pagó de más' } })
    return abonoDe(d)
  }
  const sobrante = async (id: string) => prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `spei-sobrante:${id}` } })

  it('(l.397, r11 #2) abre SPEI_SOBRANTE; la salida lo cierra y el destino sigue PLAN; explicarlo lo cierra con su motivo y aplicado no cambia', async () => {
    const uno = await planConSobrante(54900)
    expect(await sobrante(uno.id)).toMatchObject({ category: 'SPEI_SOBRANTE', resolvedAt: null })
    await registrarSalida(uno.id, f.ana, salida(5000))
    expect(await sobrante(uno.id)).toMatchObject({ resolvedAt: expect.any(Date) })
    expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: uno.id } })).toMatchObject({
      destino: 'PLAN',
      aplicadoCents: 49900,
      devueltoCents: 5000,
    })

    const dos = await planConSobrante(52900)
    await explicarSobrante(dos.id, f.ana, dos.revision, 'Propina de la dueña')
    expect(await sobrante(dos.id)).toMatchObject({ resolvedAt: expect.any(Date) })
    expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: dos.id } })).toMatchObject({
      destino: 'PLAN',
      aplicadoCents: 49900,
      explicadoCents: 3000,
    })
  })

  it('(l.396, r12 #2) sobrante de $50: salida de $40 → $10 pendientes con el caso abierto; salida de $10 → cerrado; otro de $50 con una de $60 → $10 en SPEI_SALIDA_DE_MAS', async () => {
    const uno = await planConSobrante(54900)
    await registrarSalida(uno.id, f.ana, salida(4000))
    expect((await sobrante(uno.id)).resolvedAt).toBeNull()
    expect((await sobrante(uno.id)).amount?.toFixed(2)).toBe('10.00')
    await registrarSalida(uno.id, f.ana, salida(1000))
    expect((await sobrante(uno.id)).resolvedAt).not.toBeNull()
    const sumas = await prisma.salidaBancaria.aggregate({ where: { depositoId: uno.id }, _sum: { devueltoCents: true } })
    expect((await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: uno.id } })).devueltoCents).toBe(sumas._sum.devueltoCents)

    const dos = await planConSobrante(54900)
    const deMas = await registrarSalida(dos.id, f.ana, salida(6000))
    expect(deMas).toMatchObject({ deMasCents: 1000, salida: { montoCents: 6000, devueltoCents: 5000 } })
    expect((await casosDe('SPEI_SALIDA_DE_MAS', f.venueA)).map(c => c.amount?.toFixed(2))).toEqual(['10.00'])
  })

  it('(l.398, Astra) dos sobrantes y una devolución completa intentan usar la misma salida: sólo una cierra, las otras SALIDA_YA_USADA con su caso abierto; repetir la que cerró da yaEstaba', async () => {
    const [a, b] = [await planConSobrante(52900), await planConSobrante(52900)]
    const devuelto = await devolverDeposito({ deposito: f.spei(3000), venueId: f.venueA, motivo: 'No era para nosotros' }, f.beto)
    const s = salida(3000)
    const r = await Promise.allSettled([
      registrarSalida(a.id, f.ana, s),
      registrarSalida(b.id, f.beto, s),
      registrarSalida(devuelto.id, f.beto, s),
    ])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    for (const x of r.filter(x => x.status === 'rejected'))
      expect((x as PromiseRejectedResult).reason).toMatchObject({ code: 'SALIDA_YA_USADA' })
    const [gano] = [a, b, devuelto].filter((_, i) => r[i].status === 'fulfilled')
    const llave = (id: string) => (id === devuelto.id ? `spei-devolucion:${id}` : `spei-sobrante:${id}`)
    for (const perdio of [a, b, devuelto].filter(x => x !== gano))
      expect((await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: llave(perdio.id) } })).resolvedAt).toBeNull()
    expect((await registrarSalida(gano.id, f.ana, s)).yaEstaba).toBe(true)
  })

  it('(l.401, r11 #4) dos SUPERADMIN toman «Devolver» el mismo sobrante: uno lo toma y el otro ve «La está devolviendo…»; dos salidas a la vez: una lo cubre y la otra va a SPEI_SALIDA_DE_MAS', async () => {
    const abono = await planConSobrante(54400)
    const r = await Promise.allSettled([
      tomarDevolucion(abono.id, f.ana, abono.revision),
      tomarDevolucion(abono.id, f.beto, abono.revision),
    ])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const quien = r[0].status === 'fulfilled' ? 'Ana' : 'Beto'
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      code: 'DEVOLUCION_TOMADA',
      message: `La está devolviendo ${quien} Súper`,
    })
    const s = await Promise.all([registrarSalida(abono.id, f.ana, salida(4500)), registrarSalida(abono.id, f.beto, salida(4500))])
    expect(s.map(x => x.deMasCents).sort((x, y) => x - y)).toEqual([0, 4500])
    expect((await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).devueltoCents).toBe(4500)
  })

  it('(l.402, r11 #4) una salida para un sobrante ya devuelto va a SPEI_SALIDA_DE_MAS; repetirla da yaEstaba', async () => {
    const abono = await planConSobrante(50900)
    await registrarSalida(abono.id, f.ana, salida(1000))
    const s = salida(700)
    expect(await registrarSalida(abono.id, f.ana, s)).toMatchObject({ deMasCents: 700, yaEstaba: false })
    expect((await registrarSalida(abono.id, f.ana, s)).yaEstaba).toBe(true)
    expect((await casosDe('SPEI_SALIDA_DE_MAS', f.venueA)).map(c => c.amount?.toFixed(2))).toEqual(['7.00'])
  })
})

// ── «No llegó», «Devolver» y acortar un PREPAGO pagado (C6-2) ─────────────────────────────────────────────────────────────
describe('«No llegó» (C6-2, ruling C)', () => {
  it('sin abonos por aplicar en el negocio: NO_LLEGO con quién y cuándo, su bitácora y el correo después del commit; «Tu plan» lo dice; reenviarlo da yaEstaba sin otro correo; ya no se confirma', async () => {
    const a = await aviso()
    const antes = Date.now()
    const r = await noLlego(a)
    expect(r).toMatchObject({ yaEstaba: false, intento: { estado: 'NO_LLEGO', revision: a.revision + 1, cerradoPorId: f.ana } })
    expect(r.intento.cerradoEn!.getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(await logs('PLAN_AVISO_NO_LLEGO')).toEqual([expect.objectContaining({ entityId: a.id, staffId: f.ana })])
    expect(mockCorreo.sendPagoNoLlegoEmail).toHaveBeenCalledTimes(1)
    expect(mockCorreo.sendPagoNoLlegoEmail).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ idempotencyKey: `no-llego-${a.id}` }),
    )
    expect(await mensajeDe(a.id)).toBe('No encontramos tu depósito. Si ya transferiste, escríbenos')

    expect(await noLlego(a)).toMatchObject({ yaEstaba: true, intento: { estado: 'NO_LLEGO', revision: a.revision + 1 } })
    expect(mockCorreo.sendPagoNoLlegoEmail).toHaveBeenCalledTimes(1)
    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(0)
  })

  it('con un abono registrado sin aplicar, tenga o no su caso todavía: 409 AVISO_CON_DEPOSITO que lo nombra, también desde otro aviso del negocio; otro negocio no se mezcla; ya con otro destino no cuenta', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const { abono } = await registrarElAbonoDelAviso(a.id, f.ana, d)
    await expect(noLlego(a)).rejects.toMatchObject(conDeposito(d, abono.id))
    await deHace25Horas(abono.id)
    await abrirCasosDeAbonosSinAplicar()
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toHaveLength(1)
    await expect(noLlego(a)).rejects.toMatchObject(conDeposito(d, abono.id))
    const otro = await aviso()
    await expect(noLlego(otro)).rejects.toMatchObject(conDeposito(d, abono.id))
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision })
    expect(await leerIntento(otro.id)).toMatchObject({ estado: 'AVISADO', revision: otro.revision })
    expect(await abonoDe(d)).toMatchObject({ destino: 'SIN_APLICAR', registradoEnIntentoId: a.id })
    expect(await logs('PLAN_AVISO_NO_LLEGO')).toHaveLength(0)
    expect(mockCorreo.sendPagoNoLlegoEmail).not.toHaveBeenCalled()

    expect((await noLlego(await aviso({ venueId: f.venueB }))).intento.estado).toBe('NO_LLEGO')
    await confirmar(a, d)
    expect((await noLlego(otro)).intento.estado).toBe('NO_LLEGO')
  })

  it('(r9 #2) contra «Registrar el abono» del mismo aviso, los dos órdenes; (dos conexiones) a la vez queda uno de ellos: nunca NO_LLEGO con un abono sin aplicar registrado en él', async () => {
    const uno = await aviso()
    const d1 = f.spei(49900)
    await registrarElAbonoDelAviso(uno.id, f.ana, d1)
    await expect(noLlego(uno)).rejects.toMatchObject({ code: 'AVISO_CON_DEPOSITO' })
    // «No llegó» y luego registrar (en B, sin abonos por aplicar): AVISO_RESUELTO y nada escrito.
    const dos = await aviso({ venueId: f.venueB })
    const d2 = f.spei(49900)
    await noLlego(dos)
    await expect(registrarElAbonoDelAviso(dos.id, f.ana, d2)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    expect(await prisma.depositoRecibido.count({ where: { clave: d2.clave } })).toBe(0)

    // A la vez (en B, que sigue sin abonos por aplicar).
    const tres = await aviso({ venueId: f.venueB })
    const d3 = f.spei(49900)
    const [n, r] = await Promise.allSettled([noLlego(tres, f.beto), registrarElAbonoDelAviso(tres.id, f.ana, d3)])
    expect([n, r].filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const final = await leerIntento(tres.id)
    if (n.status === 'fulfilled') {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'AVISO_RESUELTO' })
      expect(final.estado).toBe('NO_LLEGO')
      expect(await prisma.depositoRecibido.count({ where: { clave: d3.clave } })).toBe(0)
    } else {
      expect(n.reason).toMatchObject({ code: 'AVISO_CON_DEPOSITO' })
      expect(final).toMatchObject({ estado: 'AVISADO', revision: tres.revision })
      expect(await abonoDe(d3)).toMatchObject({ destino: 'SIN_APLICAR', registradoEnIntentoId: tres.id })
    }
  })

  it('(dos conexiones) «No llegó» y Confirmar a la vez: gana uno; el otro recibe AVISO_CAMBIO, AVISO_RESUELTO o AVISO_CON_DEPOSITO (Confirmar ya registró el abono)', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const [c, n] = await Promise.allSettled([confirmar(a, d), noLlego(a, f.beto)])
    expect([c, n].filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const perdio = (c.status === 'rejected' ? c : n) as PromiseRejectedResult
    expect(['AVISO_CAMBIO', 'AVISO_RESUELTO', 'AVISO_CON_DEPOSITO']).toContain(perdio.reason.code)
    const final = await leerIntento(a.id)
    if (c.status === 'fulfilled') {
      expect(final.estado).toBe('CONFIRMADO')
      expect(await abonoDe(d)).toMatchObject({ destino: 'PLAN', intentoId: a.id })
      expect(mockCorreo.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
    } else {
      expect(final.estado).toBe('NO_LLEGO')
      expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(0)
      expect(await prepagos()).toHaveLength(0)
      expect(mockCorreo.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
    }
  })

  it('(Codex b1d r5 #2, r6 #3) con el plan que vence hoy: «No llegó» deja el VENCE_HOY PENDIENTE aunque sea fuera de la pasada (p. ej. a las 21:00); repetirlo no lo duplica', async () => {
    const fin = new Date(Date.now() + 2 * MIN)
    await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: fin })
    // A dos minutos de la medianoche de la zona, el fin cae mañana: entonces el que toca es el de 1 día.
    const tipo = diaLocal(fin, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'
    const pendiente = [expect.objectContaining({ tipo, paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' })]
    const avisosDelPlan = () => prisma.avisoDelPlan.findMany({ where: { venueId: f.venueA }, take: 10 })
    // Ola 6: el escritor del plan lo registró al crearlo, en su transacción.
    expect(await avisosDelPlan()).toEqual(pendiente)
    const a = await aviso()

    // Mientras el aviso de pago está AVISADO no se le pide que pague: el reintento lo descarta sin mandar, y registrar no lo revive.
    expect(await mandarAviso(f.venueA, tipo, diaLocal(fin, ZONA))).toBe(false)
    await registrarAvisoDelDia(f.venueA, new Date())
    expect(await avisosDelPlan()).toEqual([expect.objectContaining({ tipo, estado: 'DESCARTADO' })])

    await noLlego(a)
    expect(await avisosDelPlan()).toEqual(pendiente)

    await registrarAvisoDelDia(f.venueA, new Date())
    expect(await noLlego(a)).toMatchObject({ yaEstaba: true })
    expect(await avisosDelPlan()).toEqual(pendiente)
  })

  it('(ola 6b) «No llegó» al mismo tiempo que un escritor del plan (aquí, el que mueve el fin a hoy): espera su commit y registra el aviso del día del fin nuevo', async () => {
    const c = await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: new Date(Date.now() + 30 * DIA) })
    const a = await aviso()
    const fin = new Date(Date.now() + 2 * MIN)
    let movido!: () => void
    const yaMovido = new Promise<void>(r => (movido = r))
    // El otro escritor: con el candado de obligaciones (el de todo escritor del plan) mueve el fin a hoy y tarda en confirmar. Él no
    // registra el aviso (el de pago sigue AVISADO para él); «No llegó» tiene que verlo ya confirmado.
    const escritor = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${f.venueA}`}))::text`
        await moverFinDelContratoLocal(tx, c.id, fin, c.revision, f.ana)
        movido()
        await new Promise(r => setTimeout(r, 1500))
      },
      { timeout: 30_000 },
    )
    await yaMovido
    await Promise.all([noLlego(a), escritor])

    const tipo = diaLocal(fin, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'
    expect(await prisma.avisoDelPlan.findMany({ where: { venueId: f.venueA }, take: 10 })).toEqual([
      expect.objectContaining({ tipo, paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' }),
    ])
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'NO_LLEGO' })
  })

  it('(Codex b1d r6 #3) «No llegó» registra el aviso del día en SU transacción: si el registro falla, el aviso de pago sigue AVISADO y nada cambia', async () => {
    await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: new Date(Date.now() + 2 * MIN) })
    const a = await aviso()
    const falla = jest.spyOn(avisosDelPlanMod, 'registrarAvisoDelDia').mockRejectedValueOnce(new Error('se cayó la conexión'))
    try {
      await expect(noLlego(a)).rejects.toThrow('se cayó la conexión')

      expect(falla).toHaveBeenCalledWith(f.venueA, expect.any(Date), expect.anything())
      expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, cerradoPorId: null })
      expect(await logs('PLAN_AVISO_NO_LLEGO')).toHaveLength(0)
      expect(mockCorreo.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
    } finally {
      falla.mockRestore()
    }
  })
})

describe('«Devolver» (C6-2, r7 #7)', () => {
  // Ola 6c: sin el aviso de pago AVISADO, el «tu plan vence» vuelve a aplicar, como con «No llegó».
  it('(ola 6c) con el plan que vence hoy: «Devolver» deja el VENCE_HOY PENDIENTE en su misma transacción (el reintento lo había descartado mientras estaba AVISADO)', async () => {
    const fin = new Date(Date.now() + 2 * MIN)
    await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: fin })
    // A dos minutos de la medianoche de la zona, el fin cae mañana: entonces el que toca es el de 1 día.
    const tipo = diaLocal(fin, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'
    const avisosDelPlan = () => prisma.avisoDelPlan.findMany({ where: { venueId: f.venueA }, take: 10 })
    const a = await aviso()
    expect(await mandarAviso(f.venueA, tipo, diaLocal(fin, ZONA))).toBe(false)
    expect(await avisosDelPlan()).toEqual([expect.objectContaining({ tipo, estado: 'DESCARTADO' })])

    await devolver(a, f.spei(49900))

    expect(await leerIntento(a.id)).toMatchObject({ estado: 'EN_DEVOLUCION' })
    expect(await avisosDelPlan()).toEqual([expect.objectContaining({ tipo, paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' })])
  })

  it('(ola 6c) si registrar el aviso del día falla, «Devolver» no se confirma: el aviso de pago sigue AVISADO y el abono, registrado y SIN_APLICAR', async () => {
    await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: new Date(Date.now() + 2 * MIN) })
    const a = await aviso()
    const d = f.spei(49900)
    const falla = jest.spyOn(avisosDelPlanMod, 'registrarAvisoDelDia').mockRejectedValueOnce(new Error('se cayó la conexión'))
    try {
      await expect(devolver(a, d)).rejects.toThrow('se cayó la conexión')
      expect(falla).toHaveBeenCalledWith(f.venueA, expect.any(Date), expect.anything())
    } finally {
      falla.mockRestore() // sin esto, un rechazo sin usar le tocaría a la prueba siguiente
    }

    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, cerradoPorId: null })
    expect(await abonoDe(d)).toMatchObject({ destino: 'SIN_APLICAR', intentoId: null, devolucionTomadaPor: null })
    expect(await logs('PLAN_PAGO_MANUAL_EN_DEVOLUCION')).toHaveLength(0)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toHaveLength(0)
  })

  it('(ola 6c) «Devolver» al mismo tiempo que un escritor del plan (el que mueve el fin a hoy): espera su commit y registra el aviso del día del fin nuevo', async () => {
    const c = await contrato({ startsAt: new Date(Date.now() - 20 * DIA), endsAt: new Date(Date.now() + 30 * DIA) })
    const a = await aviso()
    const fin = new Date(Date.now() + 2 * MIN)
    let movido!: () => void
    const yaMovido = new Promise<void>(r => (movido = r))
    const escritor = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${f.venueA}`}))::text`
        await moverFinDelContratoLocal(tx, c.id, fin, c.revision, f.ana)
        movido()
        await new Promise(r => setTimeout(r, 1500))
      },
      { timeout: 30_000 },
    )
    await yaMovido
    await Promise.all([devolver(a, f.spei(49900)), escritor])

    const tipo = diaLocal(fin, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'
    expect(await prisma.avisoDelPlan.findMany({ where: { venueId: f.venueA }, take: 10 })).toEqual([
      expect.objectContaining({ tipo, paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' }),
    ])
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'EN_DEVOLUCION' })
  })

  it('(r13 #3) sin la cuenta de Avoqado: el abono SÍ se registra (familia A) y da 503 FALTA_BANCO_DE_AVOQADO; nada más se escribe: el aviso sigue AVISADO, el abono SIN_APLICAR con su caso a las 24 h, y «No llegó» da AVISO_CON_DEPOSITO', async () => {
    bancoDeAvoqadoConfigurado(undefined)
    const a = await aviso({ comprobantes: [49900, 30000] })
    const d = f.spei(49900)
    await expect(devolver(a, d)).rejects.toMatchObject({ statusCode: 503, code: 'FALTA_BANCO_DE_AVOQADO' })
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, cerradoPorId: null, cerradoEn: null })
    const abono = await abonoDe(d)
    expect(abono).toMatchObject({
      destino: 'SIN_APLICAR',
      registradoEnIntentoId: a.id,
      intentoId: null,
      aplicadoCents: 0,
      devolucionTomadaPor: null,
    })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(1)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toHaveLength(0)
    expect(await logs('PLAN_PAGO_MANUAL_EN_DEVOLUCION')).toHaveLength(0)
    expect(await logs('PLAN_AVISO_SEPARADO')).toHaveLength(0)
    expect(
      (await prisma.comprobanteDePago.findMany({ where: { id: { in: a.comprobantes } }, select: { intentoId: true }, take: 2 })).map(
        c => c.intentoId,
      ),
    ).toEqual([a.id, a.id])

    // Reintentarlo no duplica nada: el mismo abono, otra vez 503.
    await expect(devolver(a, d)).rejects.toMatchObject({ statusCode: 503, code: 'FALTA_BANCO_DE_AVOQADO' })
    expect(await abonoDe(d)).toMatchObject({ id: abono.id, destino: 'SIN_APLICAR', revision: abono.revision })
    await expect(noLlego(a)).rejects.toMatchObject(conDeposito(d, abono.id))

    await deHace25Horas(abono.id)
    await abrirCasosDeAbonosSinAplicar()
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: expect.stringContaining(abono.id), resolvedAt: null }),
    ])
  })

  it('reserva el depósito: EN_DEVOLUCION con quién y cuándo, DEVOLUCION tomada por quien devuelve con su caso y la bitácora; la dueña ve «Importe en revisión»; reenviarlo da yaEstaba; ya no se confirma ni se marca «No llegó», y otro aviso no lo usa', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const r = await devolver(a, d)
    expect(r).toMatchObject({
      yaEstaba: false,
      intento: { estado: 'EN_DEVOLUCION', revision: a.revision + 1, cerradoPorId: f.ana, cerradoEn: expect.any(Date) },
      deposito: { destino: 'DEVOLUCION', intentoId: a.id, aplicadoCents: 0, devolucionTomadaPor: f.ana },
    })
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: null })])
    expect(await logs('PLAN_PAGO_MANUAL_EN_DEVOLUCION')).toEqual([expect.objectContaining({ entityId: a.id, staffId: f.ana })])
    expect(await mensajeDe(a.id)).toBe('Importe en revisión')
    expect(mockCorreo.sendTransferenciaDevueltaEmail).not.toHaveBeenCalled()
    expect(mockCorreo.sendPagoConfirmadoEmail).not.toHaveBeenCalled()

    expect(await devolver(a, d)).toMatchObject({ yaEstaba: true, deposito: { id: r.deposito.id } })
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    await expect(noLlego(r.intento)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    const otro = await aviso()
    await expect(confirmar(otro, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_EN_DEVOLUCION' })
    expect(await prepagos()).toHaveLength(0)
  })

  it('(ajuste de r7) el MISMO aviso con dos decisiones: Devolver y luego Confirmar, o Confirmar y luego Devolver, da AVISO_RESUELTO y 0 casos SPEI_DESTINO_EN_CONFLICTO', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    await devolver(a, d)
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    expect(await abonoDe(d)).toMatchObject({ destino: 'DEVOLUCION', intentoId: a.id })

    const b = await aviso()
    const e = f.spei(49900)
    await confirmar(b, e)
    await expect(devolver(b, e)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    expect(await abonoDe(e)).toMatchObject({ destino: 'PLAN', intentoId: b.id })
    expect(await casosDe('SPEI_DESTINO_EN_CONFLICTO', f.venueA)).toHaveLength(0)
  })

  it('con la evidencia: una salida parcial no lo cierra; la que cubre todo pasa el aviso a DEVUELTO (conserva quién decidió), cierra el caso, la dueña ve «Te devolvimos…» y el correo sale una vez', async () => {
    const a = await aviso()
    const d = f.spei(49900)
    const { deposito, intento } = await devolver(a, d)
    await registrarSalida(deposito.id, f.ana, salidaDe(20000))
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'EN_DEVOLUCION', revision: a.revision + 1 })
    expect(mockCorreo.sendTransferenciaDevueltaEmail).not.toHaveBeenCalled()

    const s = salidaDe(29900)
    await registrarSalida(deposito.id, f.beto, s)
    expect(await leerIntento(a.id)).toMatchObject({
      estado: 'DEVUELTO',
      revision: a.revision + 2,
      cerradoPorId: f.ana,
      cerradoEn: intento.cerradoEn,
    })
    expect(await logs('PLAN_AVISO_DEVUELTO')).toEqual([expect.objectContaining({ entityId: a.id, staffId: f.beto })])
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: expect.any(Date) })])
    expect(await mensajeDe(a.id)).toBe('Te devolvimos tu transferencia. Si tienes dudas, escríbenos')
    expect(mockCorreo.sendTransferenciaDevueltaEmail).toHaveBeenCalledTimes(1)
    expect(mockCorreo.sendTransferenciaDevueltaEmail).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ idempotencyKey: `devuelto-${a.id}` }),
    )

    expect((await registrarSalida(deposito.id, f.beto, s)).yaEstaba).toBe(true)
    expect(mockCorreo.sendTransferenciaDevueltaEmail).toHaveBeenCalledTimes(1)
    expect(await devolver(a, d)).toMatchObject({ yaEstaba: true })
  })

  it('con dos comprobantes de abonos distintos: el que no se marca pasa a un aviso SIN_INSTRUCCION nuevo en AVISADO', async () => {
    const a = await aviso({ comprobantes: [49900, 30000] })
    await devolver(a, f.spei(49900), { mismoAbono: [a.comprobantes[0]] })
    const otro = await prisma.comprobanteDePago.findUniqueOrThrow({ where: { id: a.comprobantes[1] } })
    expect(otro.intentoId).not.toBe(a.id)
    expect(await leerIntento(otro.intentoId)).toMatchObject({ motivo: 'SIN_INSTRUCCION', estado: 'AVISADO', venueId: f.venueA })
    expect((await prisma.comprobanteDePago.findUniqueOrThrow({ where: { id: a.comprobantes[0] } })).intentoId).toBe(a.id)
    expect(await logs('PLAN_AVISO_SEPARADO')).toEqual([expect.objectContaining({ entityId: otro.intentoId })])
  })
})

describe('acortar un PREPAGO pagado (C6-2: r11 #5, r12 #3, r12 #4; Fallo #3)', () => {
  /** Un PREPAGO de `dias` exactos pagado con `montoCents` (un CAMBIO desde un contrato sin pago, para fijar los días). */
  async function prepagoPagado(montoCents: number, dias: number, c: Partial<NonNullable<Cotizacion['cambio']>> = {}) {
    const origen = await contrato()
    const a = await aviso({ cotizacion: { ...cambio(origen, { dias, ...c }), importeCents: montoCents } })
    const d = f.spei(montoCents)
    await confirmar(a, d)
    const p = await prisma.contratoLocal.findUniqueOrThrow({ where: { id: (await leerIntento(a.id)).contratoId! } })
    return { p, deposito: await abonoDe(d) }
  }
  const sobrantes = (depositoId: string) =>
    prisma.moneyAnomaly.findMany({
      where: { stripeEventId: { startsWith: `sobrante:${depositoId}:` } },
      orderBy: { stripeEventId: 'asc' }, // la llave lleva el instante ISO: ordena por fecha
      take: 10,
    })
  const corregir = (p: { id: string; revision: number }, hasta: Date) =>
    corregirFin(p.id, f.ana, { hasta, revision: p.revision, motivo: 'Se cobró de más' })
  const depositoDe = (id: string) => prisma.depositoRecibido.findUniqueOrThrow({ where: { id } })

  it('(r11 #5) mayo ($500, 31 días) acortado al día 15: baja 27,419 centavos y abre SPEI_SOBRANTE por $274.19; acortarlo otra vez abre OTRO caso por lo nuevo (Fallo #3); la salida de todo cierra los dos', async () => {
    const { p, deposito } = await prepagoPagado(50000, 31)
    expect(p.endsAt.getTime() - p.startsAt.getTime()).toBe(31 * DIA)
    const p1 = await corregir(p, new Date(p.startsAt.getTime() + 14 * DIA))
    expect(await depositoDe(deposito.id)).toMatchObject({ destino: 'PLAN', aplicadoCents: 22581, revision: deposito.revision + 1 })
    expect((await sobrantes(deposito.id)).map(c => [c.category, c.amount?.toFixed(2), c.resolvedAt])).toEqual([
      ['SPEI_SOBRANTE', '274.19', null],
    ])
    expect(await logs('DEPOSITO_SPEI_APLICADO_BAJO')).toEqual([expect.objectContaining({ staffId: f.ana })])

    // 14 → 7 días: 22,581 × 7 / 14 = 11,290 (hacia abajo).
    await corregir(p1, new Date(p.startsAt.getTime() + 7 * DIA))
    expect((await depositoDe(deposito.id)).aplicadoCents).toBe(22581 - 11290)
    expect((await sobrantes(deposito.id)).map(c => [c.amount?.toFixed(2), c.resolvedAt])).toEqual([
      ['274.19', null],
      ['112.90', null],
    ])

    await registrarSalida(deposito.id, f.ana, salidaDe(27419 + 11290))
    expect((await sobrantes(deposito.id)).every(c => c.resolvedAt !== null)).toBe(true)
    expect(await depositoDe(deposito.id)).toMatchObject({ destino: 'PLAN', aplicadoCents: 11291, devueltoCents: 38709 })
  })

  it('una cortesía se acorta como hoy (sin depósito); con el sobrante tomado para devolverlo, 409 PAGO_CON_SOBRANTE_EN_CURSO y ni el contrato ni el depósito cambian', async () => {
    const cortesia = await contrato({ tipo: 'CORTESIA', endsAt: new Date(Date.now() + 40 * DIA) })
    await corregir(cortesia, new Date(Date.now() + 10 * DIA))
    expect(await logs('DEPOSITO_SPEI_APLICADO_BAJO')).toHaveLength(0)

    const { p, deposito } = await prepagoPagado(50000, 31)
    const p1 = await corregir(p, new Date(p.startsAt.getTime() + 14 * DIA))
    await tomarDevolucion(deposito.id, f.beto, (await depositoDe(deposito.id)).revision)
    const tomado = await depositoDe(deposito.id)
    await expect(corregir(p1, new Date(p.startsAt.getTime() + 7 * DIA))).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAGO_CON_SOBRANTE_EN_CURSO',
    })
    expect(await prisma.contratoLocal.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({
      endsAt: p1.endsAt,
      revision: p1.revision,
    })
    expect(await depositoDe(deposito.id)).toMatchObject({ aplicadoCents: 22581, revision: tomado.revision })
    expect(await sobrantes(deposito.id)).toHaveLength(1)
  })

  it('(r12 #4) un PREPAGO nacido de un CAMBIO con crédito: 409 PREPAGO_CON_CREDITO y ni el contrato ni su depósito cambian', async () => {
    const { p, deposito } = await prepagoPagado(49900, 42, { origenPagadoCents: 60000, creditoCents: 40000 })
    await expect(corregir(p, new Date(p.startsAt.getTime() + 10 * DIA))).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_CON_CREDITO',
      message: 'Este periodo se pagó en parte con el crédito de otro plan: no se puede acortar',
    })
    expect(await prisma.contratoLocal.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ endsAt: p.endsAt, revision: p.revision })
    expect(await depositoDe(deposito.id)).toMatchObject({ aplicadoCents: 49900, revision: deposito.revision })
    expect(await sobrantes(deposito.id)).toHaveLength(0)
  })

  it('(r12 #3, secuencia completa) CAMBIO cotizado con 20 de 30 días de un prepago de $600 (crédito $400); «Corregir fin» quita 10 días ($200 pendientes, su caso); la dueña transfiere lo cotizado; Confirmar → 409 CAMBIO_FECHAS_CAMBIARON, nada aplicado y el abono SIN_APLICAR (a las 24 h, su caso)', async () => {
    const { p, deposito } = await prepagoPagado(60000, 30)
    const a = await aviso({ cotizacion: cambio(p, { dias: 20, origenPagadoCents: 60000, creditoCents: 40000 }) })
    await corregir(p, new Date(p.endsAt.getTime() - 10 * DIA))
    expect((await depositoDe(deposito.id)).aplicadoCents).toBe(40000)
    expect((await sobrantes(deposito.id)).map(c => c.amount?.toFixed(2))).toEqual(['200.00'])

    const d = f.spei(49900)
    await expect(confirmar(a, d)).rejects.toMatchObject({ code: 'CAMBIO_FECHAS_CAMBIARON' })
    expect(await leerIntento(a.id)).toMatchObject({ estado: 'AVISADO', revision: a.revision, contratoId: null })
    const abono = await abonoDe(d)
    expect(abono).toMatchObject({ destino: 'SIN_APLICAR', intentoId: null, registradoEnIntentoId: a.id })
    await deHace25Horas(abono.id)
    await abrirCasosDeAbonosSinAplicar()
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: expect.stringContaining(abono.id), resolvedAt: null }),
    ])
  })
})
