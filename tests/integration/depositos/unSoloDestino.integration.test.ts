/**
 * Planes libres C6-1, la prueba decisiva: el MISMO depósito contra un plan (Confirmar de C6) y un pedido de terminal (aprobar de C2),
 * en dos negocios de organizaciones distintas, contra Postgres de verdad y con dos conexiones. Un depósito tiene un solo destino:
 * gane quien gane, el otro recibe su 409 y no cambia, y repetir cualquiera de los dos no lo mueve.
 *
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'depositos/unSoloDestino' --runInBand --ci
 */
process.env.TERMINAL_ORDER_TOKEN_SECRET = process.env.TERMINAL_ORDER_TOKEN_SECRET || 'secreto-de-prueba-de-pedidos-de-terminal'
jest.mock('@/services/storage.service', () => ({
  buildStoragePath: (p: string) => `test/${p}`,
  uploadFileToStorage: async (_b: Buffer, path: string) => `https://almacen.test/${path}`,
}))
jest.mock('@/services/privateStorage.service', () => ({
  PRIVATE_PREFIX: 'private',
  signPrivateFileUrl: jest.fn(),
  buildPrivateFilePath: (scope: string, name: string) => `private/test/${scope}/${name}`,
  savePrivateFileAtPath: jest.fn(),
}))
// Nunca sale un correo: cada envío es un jest.fn que contesta «salió».
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({} as Record<string, jest.Mock>, { get: (t, k: string) => (t[k] ??= jest.fn().mockResolvedValue(true)) }),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getDestinatariosDelAlta: jest.fn().mockResolvedValue([]) }))
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return true
  },
}))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({
  ...jest.requireActual('@/services/planesLibres/sinPlanQueStripeCobre'),
  stripeCobraUnPlan: jest.fn().mockResolvedValue(false),
}))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import { aprobarSpeiConDeposito, uploadSpeiProof } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { devolverDeposito, registrarSalida, type DepositoNormalizado } from '@/services/depositos/depositos.service'
import { confirmarIntento, devolverAviso } from '@/services/planesLibres/pagoManual/confirmar.service'
import { avisarPago } from '@/services/planesLibres/pagoManual/intentos.service'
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
} from './depositos.fixture'

jest.setTimeout(180_000)

const IMPORTE = 49900
const OFERTA = 600_000 + (Date.now() % 90_000)
let plan: FixtureDeDepositos // el negocio que paga su plan
let tienda: FixtureDeDepositos // otro negocio, de otra organización, que paga un pedido de terminal
let estrenoAntes = false
let versionId = ''
let folios = 0

beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  plan = await crearFixtureDeDepositos('U1')
  tienda = await crearFixtureDeDepositos('U2')
  versionId = (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'c6-test' },
    })
  ).id
})
beforeEach(async () => {
  await estreno(true)
  bancoDeAvoqadoConfigurado(BANCO_DE_AVOQADO)
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId, definition: definicionV2DePrueba(), respaldo: false })
})
afterEach(async () => {
  const venueId = { in: [plan.venueA, plan.venueB, tienda.venueA, tienda.venueB] }
  await plan.limpiar()
  await tienda.limpiar()
  await prisma.comprobanteDePago.deleteMany({ where: { venueId } })
  await prisma.intentoDePago.deleteMany({ where: { venueId } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId } })
  await prisma.contratoLocal.deleteMany({ where: { venueId } })
  await prisma.venueFeature.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  await plan.destruir()
  await tienda.destruir()
  await prisma.planOfferVersion.delete({ where: { id: versionId } })
  await estreno(estrenoAntes)
  bancoDeAvoqadoConfigurado(undefined)
  await prisma.$disconnect()
})

/** El aviso del plan (AVISADO, con su cotización y un comprobante) en el primer negocio. */
async function avisoDelPlan() {
  const intento = await prisma.intentoDePago.create({
    data: {
      venueId: plan.venueA,
      folio: `AVQ-${plan.sufijo.slice(-4)}${String(++folios).padStart(2, '0')}`.slice(0, 20),
      motivo: 'NUEVO',
      estado: 'AVISADO',
      cotizacion: {
        motivo: 'NUEVO',
        planId: 'BASICO_2',
        planName: 'Básico',
        ofertaNumero: OFERTA,
        fuente: 'OFERTA_VIGENTE',
        featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
        seatCap: 3,
        opcion: 'MES',
        cambio: null,
        importeCents: IMPORTE,
        cotizadaEn: new Date().toISOString(),
      } as Prisma.InputJsonValue,
      importeCents: IMPORTE,
      creadoPorId: plan.duena,
    },
  })
  const comprobante = await prisma.comprobanteDePago.create({
    data: {
      venueId: plan.venueA,
      intentoId: intento.id,
      clientKey: `k-${intento.folio}`,
      archivoPath: 'private/test/comprobante.pdf',
      mimeType: 'application/pdf',
      montoCents: IMPORTE,
      banco: 'Banco de la dueña',
      cuentaOrigen: '1234',
      fechaOperacion: new Date('2026-12-14'),
    },
  })
  return { intento, comprobante: comprobante.id }
}
const PDF = { buffer: Buffer.from('%PDF-1.4 prueba'), mimetype: 'application/pdf', originalname: 'comprobante.pdf', size: 15 }
/** El pedido de terminal del otro negocio, con su comprobante ya subido. */
async function pedidoConComprobante(de = tienda, totalCents = IMPORTE) {
  const p = await de.pedido(totalCents)
  const subido = await uploadSpeiProof({ orderId: p.id, venueId: de.venueA, file: PDF })
  return { id: p.id, comprobanteSubidoEn: subido.speiProofUploadedAt! }
}

type Aviso = Awaited<ReturnType<typeof avisoDelPlan>>
type Pedido = Awaited<ReturnType<typeof pedidoConComprobante>>
const confirmar = (a: Aviso, d: DepositoNormalizado) =>
  confirmarIntento(a.intento.id, plan.ana, { revision: a.intento.revision, deposito: cuerpo(d), mismoAbono: [a.comprobante] })
const aprobar = (p: Pedido, d: DepositoNormalizado, quien = tienda.ana) =>
  aprobarSpeiConDeposito(p.id, { id: quien, email: 'ana@avoqado.test' }, { comprobanteSubidoEn: p.comprobanteSubidoEn, deposito: d })
const abonoDe = (d: DepositoNormalizado) => prisma.depositoRecibido.findFirstOrThrow({ where: { clave: d.clave } })
const estadoDelAviso = async (a: Aviso) => (await prisma.intentoDePago.findUniqueOrThrow({ where: { id: a.intento.id } })).estado
const estadoDelPedido = async (p: Pedido) => (await prisma.terminalOrder.findUniqueOrThrow({ where: { id: p.id } })).paymentStatus
/** «Este depósito ya se aplicó a <sucursal> el <fecha>»; con OTRO destino intentado, con la frase de su caso (Codex C r4 #1). */
const yaConCaso = (sucursal: string) =>
  expect.stringMatching(
    new RegExp(`^Este depósito ya se aplicó a ${sucursal} el \\d{1,2}-[a-z]{3}\\. Quedó un caso en «Casos de dinero» para revisarlo$`),
  )
const conflictosDe = (venueId: string) => casosDe('SPEI_DESTINO_EN_CONFLICTO', venueId)

describe('un depósito, un solo destino (plan contra pedido de terminal, dos organizaciones)', () => {
  it('primero el plan y luego el pedido: el pedido recibe «Este depósito ya se aplicó a <sucursal> el <fecha>» con su caso SPEI_DESTINO_EN_CONFLICTO (Codex C r4 #1) y sigue PROOF_UPLOADED; repetir los dos deja un solo caso; repetir el plan da yaEstaba', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const d = plan.spei(IMPORTE)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
    await expect(aprobar(p, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO', message: yaConCaso(plan.nombreA) })
    expect(await estadoDelPedido(p)).toBe('PROOF_UPLOADED')
    expect((await confirmar(a, d)).yaEstaba).toBe(true)
    await expect(aprobar(p, d)).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    const abono = await abonoDe(d)
    expect(abono).toMatchObject({ destino: 'PLAN', venueId: plan.venueA, intentoId: a.intento.id, terminalOrderId: null })
    expect(await estadoDelPedido(p)).toBe('PROOF_UPLOADED')

    // Un solo caso, en el negocio donde quedó aplicado, con las dos versiones; nada en el del pedido.
    const casos = await conflictosDe(plan.venueA)
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({
      stripeEventId: `spei-destino-en-conflicto:${abono.id}:${p.id}`,
      resolvedAt: null,
      expectedState: {
        abono: {
          id: abono.id,
          destino: 'PLAN',
          ligadoA: a.intento.id,
          venueId: plan.venueA,
          importe: '499.00',
          aplicadoCents: IMPORTE,
        },
        venueId: plan.venueA,
      },
      observedState: { intentado: { tipo: 'PEDIDO_TERMINAL', id: p.id, venueId: tienda.venueA }, clave: d.clave },
    })
    expect(Number(casos[0].amount)).toBe(IMPORTE / 100)
    expect(await conflictosDe(tienda.venueA)).toEqual([])
  })

  it('(Codex C r5 #1) primero el plan y luego un pedido de OTRO total: el destino se revisa antes que el importe; DEPOSITO_YA_APLICADO con su caso (no IMPORTE_NO_CUADRA), uno solo aunque se reintente, y nada escrito', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante(tienda, IMPORTE + 10000)]
    const d = plan.spei(IMPORTE)
    expect((await confirmar(a, d)).yaEstaba).toBe(false)
    const foto = async () => ({
      abono: await abonoDe(d),
      abonos: await prisma.depositoRecibido.count({ where: { clave: d.clave } }),
      pedido: await prisma.terminalOrder.findUniqueOrThrow({ where: { id: p.id } }),
      bitacora: await prisma.activityLog.count({ where: { entityId: p.id, action: 'PEDIDO_TERMINAL_SPEI_APROBADO' } }),
    })
    const antes = await foto()

    for (let vez = 0; vez < 2; vez++)
      await expect(aprobar(p, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO', message: yaConCaso(plan.nombreA) })
    expect(await foto()).toEqual(antes)
    expect(antes).toMatchObject({
      abono: { destino: 'PLAN', intentoId: a.intento.id },
      abonos: 1,
      pedido: { paymentStatus: 'PROOF_UPLOADED' },
    })
    expect((await conflictosDe(plan.venueA)).map(c => c.stripeEventId)).toEqual([`spei-destino-en-conflicto:${antes.abono.id}:${p.id}`])
    expect(await conflictosDe(tienda.venueA)).toEqual([])
  })

  it('primero el pedido y luego el plan: el plan recibe el mismo 409 con su caso (Codex C r4 #1) y el aviso sigue AVISADO, sin PREPAGO; repetir los dos deja un solo caso; repetir el pedido da yaEstaba', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const d = plan.spei(IMPORTE)
    expect((await aprobar(p, d)).yaEstaba).toBe(false)
    await expect(confirmar(a, d)).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_YA_APLICADO',
      message: yaConCaso(tienda.nombreA),
    })
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
    expect(await estadoDelAviso(a)).toBe('AVISADO')
    expect(await prisma.contratoLocal.count({ where: { venueId: plan.venueA } })).toBe(0)
    expect((await aprobar(p, d)).yaEstaba).toBe(true)
    const abono = await abonoDe(d)
    expect(abono).toMatchObject({ destino: 'PEDIDO_TERMINAL', venueId: tienda.venueA, terminalOrderId: p.id, intentoId: null })

    const casos = await conflictosDe(tienda.venueA)
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({
      stripeEventId: `spei-destino-en-conflicto:${abono.id}:${a.intento.id}`,
      resolvedAt: null,
      expectedState: { abono: { destino: 'PEDIDO_TERMINAL', ligadoA: p.id, venueId: tienda.venueA, aplicadoCents: IMPORTE } },
      observedState: { intentado: { tipo: 'PLAN', id: a.intento.id, venueId: plan.venueA } },
    })
    expect(await conflictosDe(plan.venueA)).toEqual([])
  })

  it('(Codex C r4 #1, dos conexiones) el doble clic del MISMO destino, del aviso y del pedido: un solo destino y ningún caso', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const dA = plan.spei(IMPORTE)
    const dP = tienda.spei(IMPORTE)
    const avisos = await Promise.allSettled([confirmar(a, dA), confirmar(a, dA)])
    const pedidos = await Promise.allSettled([aprobar(p, dP), aprobar(p, dP)])
    const unoGanaYNingunCaso = (r: PromiseSettledResult<{ yaEstaba: boolean }>[]) => {
      expect(r.filter(x => x.status === 'fulfilled' && !x.value.yaEstaba)).toHaveLength(1)
      for (const x of r) if (x.status === 'rejected') expect(x.reason).not.toHaveProperty('caso')
    }
    unoGanaYNingunCaso(avisos)
    unoGanaYNingunCaso(pedidos)
    expect(await abonoDe(dA)).toMatchObject({ destino: 'PLAN', intentoId: a.intento.id })
    expect(await abonoDe(dP)).toMatchObject({ destino: 'PEDIDO_TERMINAL', terminalOrderId: p.id })
    expect([...(await conflictosDe(plan.venueA)), ...(await conflictosDe(tienda.venueA))]).toEqual([])
  })

  it('(dos conexiones) los dos a la vez: exactamente un destino; con la respuesta perdida, el reintento de cada lado no lo mueve', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const d = plan.spei(IMPORTE)
    const [deLaDuena, delPedido] = await Promise.allSettled([confirmar(a, d), aprobar(p, d)])
    expect([deLaDuena, delPedido].filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const perdio = (deLaDuena.status === 'rejected' ? deLaDuena : delPedido) as PromiseRejectedResult
    expect(perdio.reason).toMatchObject({ statusCode: 409, code: expect.stringMatching(/^DEPOSITO_(YA_APLICADO|EN_OTRO_NEGOCIO)$/) })

    const antes = await abonoDe(d)
    expect(['PLAN', 'PEDIDO_TERMINAL']).toContain(antes.destino)
    const ganoElPlan = antes.destino === 'PLAN'
    expect(await estadoDelAviso(a)).toBe(ganoElPlan ? 'CONFIRMADO' : 'AVISADO')
    expect(await estadoDelPedido(p)).toBe(ganoElPlan ? 'PROOF_UPLOADED' : 'PAID')

    // Respuesta perdida: los dos reintentan.
    const otraVez = await Promise.allSettled([confirmar(a, d), aprobar(p, d)])
    const delGanador = otraVez[ganoElPlan ? 0 : 1]
    const delPerdedor = otraVez[ganoElPlan ? 1 : 0]
    expect(delGanador).toMatchObject({ status: 'fulfilled', value: { yaEstaba: true } })
    expect(delPerdedor).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } })
    const despues = await abonoDe(d)
    expect(despues).toMatchObject({
      destino: antes.destino,
      revision: antes.revision,
      intentoId: antes.intentoId,
      terminalOrderId: antes.terminalOrderId,
    })
    expect(await prisma.contratoLocal.count({ where: { venueId: plan.venueA } })).toBe(ganoElPlan ? 1 : 0)
  })

  it('(C2 l.388, dos conexiones) en el MISMO negocio, a la vez hacia el plan y hacia un pedido: exactamente uno; el otro DEPOSITO_YA_APLICADO, nunca ABONO_CAMBIO', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante(plan)]
    const d = plan.spei(IMPORTE)
    const r = await Promise.allSettled([confirmar(a, d), aprobar(p, d, plan.beto)])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_YA_APLICADO',
      message: yaConCaso(plan.nombreA),
    })
    expect(await abonoDe(d)).toMatchObject({ destino: r[0].status === 'fulfilled' ? 'PLAN' : 'PEDIDO_TERMINAL', venueId: plan.venueA })
  })

  it('con el depósito devuelto: ninguno de los dos lo usa', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const d = plan.spei(IMPORTE)
    await devolverDeposito({ deposito: d, venueId: plan.venueB, motivo: 'No era para nosotros' }, plan.beto)
    await expect(confirmar(a, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_EN_DEVOLUCION' })
    await expect(aprobar(p, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_EN_DEVOLUCION' })
    expect(await abonoDe(d)).toMatchObject({ destino: 'DEVOLUCION', intentoId: null, terminalOrderId: null })
    expect([await estadoDelAviso(a), await estadoDelPedido(p)]).toEqual(['AVISADO', 'PROOF_UPLOADED'])
  })

  it('(C6-2) «Devolver» desde el aviso: el depósito queda reservado y ni otro plan ni un pedido lo usan; con la evidencia, DEVUELTO y su caso cerrado, y sigue sin poderse usar', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    const d = plan.spei(IMPORTE)
    const { deposito } = await devolverAviso(a.intento.id, plan.ana, {
      revision: a.intento.revision,
      deposito: cuerpo(d),
      mismoAbono: [a.comprobante],
      motivo: 'Juntó el plan y la terminal',
    })
    expect(deposito).toMatchObject({ destino: 'DEVOLUCION', intentoId: a.intento.id, terminalOrderId: null })
    const otro = await avisoDelPlan()
    await expect(confirmar(otro, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_EN_DEVOLUCION' })
    await expect(aprobar(p, d)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_EN_DEVOLUCION' })
    expect([await estadoDelAviso(a), await estadoDelAviso(otro), await estadoDelPedido(p)]).toEqual([
      'EN_DEVOLUCION',
      'AVISADO',
      'PROOF_UPLOADED',
    ])

    const salida = { bancoEmisor: BANCO_DE_AVOQADO, fechaOperacion: '2026-12-15', clave: plan.clave(), montoCents: IMPORTE }
    await registrarSalida(deposito.id, plan.beto, { deposito: salida })
    expect(await estadoDelAviso(a)).toBe('DEVUELTO')
    expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `spei-devolucion:${deposito.id}` } })).toMatchObject({
      resolvedAt: expect.any(Date),
    })
    await expect(aprobar(p, d)).rejects.toMatchObject({ statusCode: 409 })
    expect(await abonoDe(d)).toMatchObject({
      destino: 'DEVOLUCION',
      intentoId: a.intento.id,
      terminalOrderId: null,
      devueltoCents: IMPORTE,
    })
    expect(await estadoDelPedido(p)).toBe('PROOF_UPLOADED')
  })

  it('con una subida tardía de cada lado: ni el pedido pagado vuelve a PROOF_UPLOADED, ni el aviso confirmado vuelve a AVISADO', async () => {
    const [a, p] = [await avisoDelPlan(), await pedidoConComprobante()]
    await confirmar(a, plan.spei(IMPORTE))
    await aprobar(p, tienda.spei(IMPORTE))

    await expect(uploadSpeiProof({ orderId: p.id, venueId: tienda.venueA, file: PDF })).rejects.toThrow('El pedido ya está pagado')
    expect(await estadoDelPedido(p)).toBe('PAID')

    const tarde = await avisarPago(plan.venueA, plan.duena, {
      clientKey: `tarde-${plan.sufijo.toLowerCase()}`,
      intentoId: a.intento.id,
      montoCents: IMPORTE,
      banco: 'Banco de la dueña',
      cuentaOrigen: '1234',
      fechaOperacion: '2026-12-14',
      archivo: { buffer: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' },
    })
    expect(tarde.intento).toMatchObject({ motivo: 'SIN_INSTRUCCION', estado: 'AVISADO' })
    expect(tarde.intento.id).not.toBe(a.intento.id)
    expect(await estadoDelAviso(a)).toBe('CONFIRMADO')
  })
})
