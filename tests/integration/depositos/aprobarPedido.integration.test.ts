/**
 * Planes libres C2: un pedido de terminal pagado por SPEI se aprueba con los datos de su depósito, contra Postgres de verdad (triggers
 * de la forma de aprobación, el candado del estreno y dos conexiones). Familia A: sin la marca del estreno, todo es como B (develop).
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'depositos/aprobarPedido' --runInBand --ci
 */
process.env.TERMINAL_ORDER_TOKEN_SECRET = process.env.TERMINAL_ORDER_TOKEN_SECRET || 'secreto-de-prueba-de-pedidos-de-terminal'

const mockSubir = jest.fn(async (_buffer: Buffer, path: string) => `https://almacen.test/${path}`)
jest.mock('@/services/storage.service', () => ({
  buildStoragePath: (p: string) => `test/${p}`,
  uploadFileToStorage: (buffer: Buffer, path: string) => mockSubir(buffer, path),
}))
const mockCorreos = {
  sendTerminalOrderSpeiProofForSales: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderPaymentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderSerialAssignmentRequest: jest.fn().mockResolvedValue(undefined),
  sendTerminalOrderSpeiRejected: jest.fn().mockResolvedValue(undefined),
}
jest.mock('@/services/email.service', () => ({ __esModule: true, default: mockCorreos }))
// Codex C r3 #2 y #3 (Astra): el estreno espera la corrección de capturas; aquí se prueba el estreno en sí, con ella prendida.
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  CORREGIR_CAPTURAS_SPEI_LISTO: true,
}))

import prisma from '@/utils/prismaClient'
import { devolverDeposito, estrenarRegistroDeDepositos, registrarAbono } from '@/services/depositos/depositos.service'
import { aprobarSpeiConDeposito, approveSpei, rejectSpei, uploadSpeiProof } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import {
  BANCO_DE_AVOQADO,
  bancoDeAvoqadoConfigurado,
  casosDe,
  crearFixtureDeDepositos,
  estreno,
  habiaEstreno,
  type FixtureDeDepositos,
} from './depositos.fixture'

jest.setTimeout(120_000)

let f: FixtureDeDepositos
let estrenoAntes = false
beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  f = await crearFixtureDeDepositos('APR')
})
beforeEach(async () => {
  jest.clearAllMocks()
  await estreno(true)
  bancoDeAvoqadoConfigurado(BANCO_DE_AVOQADO)
})
afterEach(async () => {
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
  await estreno(estrenoAntes)
  bancoDeAvoqadoConfigurado(undefined)
})

const PDF = { buffer: Buffer.from('%PDF-1.4 prueba'), mimetype: 'application/pdf', originalname: 'comprobante.pdf', size: 15 }
const subir = (orderId: string) => uploadSpeiProof({ orderId, venueId: f.venueA, file: PDF })
const forma = async (id: string) =>
  (await prisma.terminalOrder.findUniqueOrThrow({ where: { id }, select: { aprobacionSpei: true } })).aprobacionSpei
const leerPedido = (id: string) => prisma.terminalOrder.findUniqueOrThrow({ where: { id } })
const ana = () => ({ id: f.ana, email: 'ana@avoqado.test' })
/** Un pedido CON_DEPOSITO de `totalCents` con su comprobante ya subido. */
const conComprobante = async (totalCents: number) => {
  const p = await f.pedido(totalCents)
  const subido = await subir(p.id)
  return { ...p, speiProofUploadedAt: subido.speiProofUploadedAt! }
}
const abonoDe = (clave: string) => prisma.depositoRecibido.findFirstOrThrow({ where: { clave } })
/** Cuántos pedidos SPEI hay fuera de esta prueba (el estreno los cuenta en TODA la base). */
const pedidosSpeiAjenos = () => prisma.terminalOrder.count({ where: { paymentMethod: 'SPEI', venueId: { notIn: [f.venueA, f.venueB] } } })

describe('familia A: sin la marca del estreno, el pedido SPEI es como hoy (B)', () => {
  it('(Astra 4) nace LIGA; la subida guarda su comprobante y la liga del correo lo aprueba; ninguna respuesta trae aprobacionSpei', async () => {
    await estreno(false)
    const p = await f.pedido(116000)
    expect(await forma(p.id)).toBe('LIGA')

    const subido = await subir(p.id)
    expect(subido).not.toHaveProperty('aprobacionSpei')
    expect(mockSubir).toHaveBeenCalledTimes(1)
    expect(mockSubir.mock.calls[0][1]).toMatch(new RegExp(`^test/venues/${f.venueA}/tpv-orders/${p.id}/proof-c[a-z0-9]{24}\\.pdf$`))
    expect(mockCorreos.sendTerminalOrderSpeiProofForSales).toHaveBeenCalledTimes(1)

    const aprobado = await approveSpei({ orderId: p.id, approvedBy: 'magic-link', token: subido.speiApprovalToken! })
    expect(aprobado).toMatchObject({ paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' })
    expect(aprobado).not.toHaveProperty('aprobacionSpei')
    expect(await prisma.depositoRecibido.count({ where: { venueId: f.venueA } })).toBe(0)
  })

  it('(hz:7ec64f51:D13) LIGA: rechazar el primer comprobante y subir otro deja cada uno en su archivo; (r19 #1) dos subidas casi a la vez responden las dos y gana la última', async () => {
    await estreno(false)
    const p = await f.pedido(5000)
    const primera = await subir(p.id)
    await rejectSpei({ orderId: p.id, reason: 'Ilegible', rejectedBy: 'magic-link', token: primera.speiApprovalToken! })
    await subir(p.id)
    const rutas = mockSubir.mock.calls.map(c => c[1])
    expect(new Set(rutas).size).toBe(2)
    expect((await leerPedido(p.id)).speiProofUrl).toBe(`https://almacen.test/${rutas[1]}`)

    const otro = await f.pedido(5000)
    const r = await Promise.allSettled([subir(otro.id), subir(otro.id)])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(await leerPedido(otro.id)).toMatchObject({
      paymentStatus: 'PROOF_UPLOADED',
      speiProofUrl: expect.stringMatching(/\/proof-c[a-z0-9]{24}\.pdf$/),
    })
  })

  it('un pedido con tarjeta nace LIGA aunque haya marca', async () => {
    const p = await f.pedido(5000, { paymentMethod: 'CARD_STRIPE', paymentStatus: 'AWAITING_PAYMENT' })
    expect(await forma(p.id)).toBe('LIGA')
  })
})

describe('con la marca: CON_DEPOSITO se paga sólo con su depósito', () => {
  it('(Astra 4) nace CON_DEPOSITO; la liga del correo no lo puede pagar (SPEI_SIN_DEPOSITO) y sigue PROOF_UPLOADED; cambiar su forma falla con FORMA_DE_APROBACION_FIJA; uno LIGA se paga como hoy', async () => {
    const p = await conComprobante(5000)
    expect(await forma(p.id)).toBe('CON_DEPOSITO')
    const { speiApprovalToken } = await leerPedido(p.id)
    await expect(approveSpei({ orderId: p.id, approvedBy: 'magic-link', token: speiApprovalToken! })).rejects.toThrow(/SPEI_SIN_DEPOSITO/)
    expect(await leerPedido(p.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
    await expect(prisma.terminalOrder.update({ where: { id: p.id }, data: { paymentStatus: 'PAID' } })).rejects.toThrow(/SPEI_SIN_DEPOSITO/)
    await expect(prisma.terminalOrder.update({ where: { id: p.id }, data: { aprobacionSpei: 'LIGA' } })).rejects.toThrow(
      /FORMA_DE_APROBACION_FIJA/,
    )

    await estreno(false)
    const liga = await f.pedido(5000)
    await estreno(true)
    expect(await forma(liga.id)).toBe('LIGA')
    await expect(prisma.terminalOrder.update({ where: { id: liga.id }, data: { paymentStatus: 'PAID' } })).resolves.toMatchObject({
      paymentStatus: 'PAID',
    })
  })

  it('(CON_DEPOSITO) cada subida guarda su propio proof-<cuid>.pdf; dos a la vez: queda una y la otra «Este pedido ya no acepta comprobantes» sin pisar el archivo', async () => {
    const p = await f.pedido(5000)
    const r = await Promise.allSettled([subir(p.id), subir(p.id)])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      code: 'PEDIDO_NO_ACEPTA_COMPROBANTES',
      message: 'Este pedido ya no acepta comprobantes',
    })
    const rutas = mockSubir.mock.calls.map(c => c[1])
    expect(rutas).toHaveLength(2)
    expect(new Set(rutas).size).toBe(2)
    rutas.forEach(ruta => expect(ruta).toMatch(new RegExp(`/tpv-orders/${p.id}/proof-c[a-z0-9]{24}\\.pdf$`)))
    const ganadora = (r.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<{ speiProofUrl: string | null }>).value
    expect((await leerPedido(p.id)).speiProofUrl).toBe(ganadora.speiProofUrl)
  })

  it('(CON_DEPOSITO) una subida que termina después de aprobar: 409 y el pedido sigue PAID / AWAITING_SERIALS', async () => {
    const p = await conComprobante(5000)
    // La subida lee el pedido «en espera» y se detiene en el almacenamiento mientras lo aprueban con su depósito.
    await prisma.terminalOrder.update({ where: { id: p.id }, data: { paymentStatus: 'REJECTED', speiApprovalToken: null } })
    let soltar!: () => void
    mockSubir.mockImplementationOnce(async (_b, path) => {
      await new Promise<void>(resolve => (soltar = resolve))
      return `https://almacen.test/${path}`
    })
    const enCurso = subir(p.id)
    await new Promise(resolve => setTimeout(resolve, 200))
    await prisma.terminalOrder.update({ where: { id: p.id }, data: { paymentStatus: 'PROOF_UPLOADED' } })
    await aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: f.spei(5000) })
    soltar()
    await expect(enCurso).rejects.toMatchObject({ code: 'PEDIDO_NO_ACEPTA_COMPROBANTES' })
    expect(await leerPedido(p.id)).toMatchObject({ paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' })
  })
})

describe('aprobar con los datos del depósito', () => {
  it('paga el pedido, liga el depósito, deja bitácora y manda los dos correos; repetirlo (respuesta perdida) da yaEstaba y un solo depósito', async () => {
    const p = await conComprobante(116000)
    const d = f.spei(116000)
    const r = await aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: d })
    expect(r).toMatchObject({ yaEstaba: false, pedido: { id: p.id, paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' } })
    expect(await leerPedido(p.id)).toMatchObject({ speiApprovedBy: 'ana@avoqado.test', speiApprovalToken: null })
    expect(await abonoDe(d.clave)).toMatchObject({
      destino: 'PEDIDO_TERMINAL',
      terminalOrderId: p.id,
      registradoEnPedidoId: p.id,
      aplicadoCents: 116000,
    })
    const abono = await abonoDe(d.clave)
    const rastro = async () =>
      prisma.activityLog.findMany({
        where: { staffId: f.ana, action: { in: ['DEPOSITO_SPEI_REGISTRADO', 'DEPOSITO_SPEI_APLICADO', 'PEDIDO_TERMINAL_SPEI_APROBADO'] } },
        select: { action: true, entityId: true, venueId: true, data: true },
        take: 10,
      })
    // Revisión C2: el abono queda registrado, su destino nombra el pedido y el PAID lleva a quien aprobó (dos van en la misma
    // transacción: su hora es la misma, así que no se compara el orden).
    const filas = await rastro()
    expect(filas).toHaveLength(3)
    expect(filas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'DEPOSITO_SPEI_REGISTRADO', entityId: abono.id, venueId: f.venueA }),
        expect.objectContaining({
          action: 'DEPOSITO_SPEI_APLICADO',
          entityId: abono.id,
          data: expect.objectContaining({ terminalOrderId: p.id }),
        }),
        expect.objectContaining({
          action: 'PEDIDO_TERMINAL_SPEI_APROBADO',
          entityId: p.id,
          venueId: f.venueA,
          data: expect.objectContaining({ depositoId: abono.id, aprobadoPor: 'ana@avoqado.test' }),
        }),
      ]),
    )
    expect(mockCorreos.sendTerminalOrderPaymentConfirmed).toHaveBeenCalledTimes(1)
    expect(mockCorreos.sendTerminalOrderSerialAssignmentRequest).toHaveBeenCalledTimes(1)

    const otraVez = await aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: d })
    expect(otraVez.yaEstaba).toBe(true)
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(1)
    expect(await rastro()).toHaveLength(3)
    expect(mockCorreos.sendTerminalOrderPaymentConfirmed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['menor', 115000, '$1,150.00'],
    ['mayor', 117000, '$1,170.00'],
  ])(
    '(r9 #9) un depósito %s que totalCents: IMPORTE_NO_CUADRA, el pedido sigue PROOF_UPLOADED y el abono queda SIN_APLICAR; con el destino libre no abre caso (Codex C r5 #1)',
    async (_c, monto, texto) => {
      const p = await conComprobante(116000)
      const d = f.spei(monto)
      await expect(aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: d })).rejects.toMatchObject({
        statusCode: 409,
        code: 'IMPORTE_NO_CUADRA',
        message: `El depósito es de ${texto} y el pedido de $1,160.00. Si falta o sobra, devuélvelo y pide una transferencia por el total`,
      })
      expect(await leerPedido(p.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
      expect(await abonoDe(d.clave)).toMatchObject({ destino: 'SIN_APLICAR', registradoEnPedidoId: p.id })
      expect(await prisma.moneyAnomaly.count({ where: { venueId: { in: [f.venueA, f.venueB] } } })).toBe(0)
    },
  )

  it('(Codex C r1 #1) aprobar con una llave ya registrada con otro importe: 409 DEPOSITO_IMPORTE_DISTINTO, el pedido sigue PROOF_UPLOADED y queda UN caso SPEI_IMPORTE_DISTINTO', async () => {
    const p = await conComprobante(116000)
    const d = f.spei(116000)
    const previo = await prisma.$transaction(tx => registrarAbono(tx, { ...d, montoCents: 115000 }, { venueId: f.venueA, staffId: f.ana }))
    const aprobar = () => aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: d })
    await expect(aprobar()).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_IMPORTE_DISTINTO',
      message: expect.stringContaining('Quedó un caso en «Casos de dinero» para revisarlo'),
    })
    await expect(aprobar()).rejects.toMatchObject({ code: 'DEPOSITO_IMPORTE_DISTINTO' })
    expect(await leerPedido(p.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
    expect(await casosDe('SPEI_IMPORTE_DISTINTO', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: `spei-importe-distinto:abono:${previo.id}:116000`, resolvedAt: null }),
    ])
  })

  it('aprobar con un comprobante que cambió: COMPROBANTE_CAMBIO; el pedido no cambia y el abono queda SIN_APLICAR', async () => {
    const p = await conComprobante(5000)
    const d = f.spei(5000)
    await expect(
      aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: new Date(p.speiProofUploadedAt.getTime() - 60_000), deposito: d }),
    ).rejects.toMatchObject({ code: 'COMPROBANTE_CAMBIO', message: 'Subieron otro comprobante: revísalo' })
    expect(await leerPedido(p.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
    expect(await abonoDe(d.clave)).toMatchObject({ destino: 'SIN_APLICAR', terminalOrderId: null })
  })

  it('(Astra 4 §5) el mismo depósito en dos pedidos, uno tras otro y los dos a la vez: un solo destino; el otro, DEPOSITO_YA_APLICADO «Este depósito ya se aplicó a <sucursal> el <fecha>» con su caso SPEI_DESTINO_EN_CONFLICTO (Codex C r4 #1)', async () => {
    const [p1, p2] = [await conComprobante(5000), await conComprobante(5000)]
    const d = f.spei(5000)
    await aprobarSpeiConDeposito(p1.id, ana(), { comprobanteSubidoEn: p1.speiProofUploadedAt, deposito: d })
    await expect(aprobarSpeiConDeposito(p2.id, ana(), { comprobanteSubidoEn: p2.speiProofUploadedAt, deposito: d })).rejects.toMatchObject({
      code: 'DEPOSITO_YA_APLICADO',
      message: expect.stringMatching(
        new RegExp(`^Este depósito ya se aplicó a ${f.nombreA} el \\d{1,2}-[a-z]{3}\\. Quedó un caso en «Casos de dinero» para revisarlo$`),
      ),
    })
    expect(await leerPedido(p2.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
    expect((await casosDe('SPEI_DESTINO_EN_CONFLICTO', f.venueA)).map(c => c.stripeEventId)).toEqual([
      `spei-destino-en-conflicto:${(await abonoDe(d.clave)).id}:${p2.id}`,
    ])

    const [q1, q2] = [await conComprobante(6000), await conComprobante(6000)]
    const e = f.spei(6000)
    const r = await Promise.allSettled(
      [q1, q2].map(q => aprobarSpeiConDeposito(q.id, ana(), { comprobanteSubidoEn: q.speiProofUploadedAt, deposito: e })),
    )
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    expect(await prisma.terminalOrder.count({ where: { id: { in: [q1.id, q2.id] }, paymentStatus: 'PAID' } })).toBe(1)
  })

  it('(ajuste de r7) el MISMO pedido con dos decisiones (aprobar y luego «Devolver» por ese pedido, o al revés): el 409 del depósito, sin caso SPEI_DESTINO_EN_CONFLICTO', async () => {
    const p = await conComprobante(7000)
    const d = f.spei(7000)
    await aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: p.speiProofUploadedAt, deposito: d })
    await expect(
      devolverDeposito({ deposito: d, venueId: f.venueA, motivo: 'Se canceló', pedidoDeLaDevolucionId: p.id }, f.ana),
    ).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
    expect(await abonoDe(d.clave)).toMatchObject({ destino: 'PEDIDO_TERMINAL', terminalOrderId: p.id })

    const q = await conComprobante(8000)
    const e = f.spei(8000)
    await devolverDeposito({ deposito: e, venueId: f.venueA, motivo: 'Se canceló', pedidoDeLaDevolucionId: q.id }, f.ana)
    await expect(aprobarSpeiConDeposito(q.id, ana(), { comprobanteSubidoEn: q.speiProofUploadedAt, deposito: e })).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_EN_DEVOLUCION',
    })
    expect(await leerPedido(q.id)).toMatchObject({ paymentStatus: 'PROOF_UPLOADED' })
    expect(await casosDe('SPEI_DESTINO_EN_CONFLICTO', f.venueA)).toHaveLength(0)
  })

  it('(r10 #3) sin estreno, aprobar con depósito da REGISTRO_SIN_ESTRENO sin escribir', async () => {
    await estreno(false)
    const p = await f.pedido(5000)
    await subir(p.id)
    const d = f.spei(5000)
    await expect(
      aprobarSpeiConDeposito(p.id, ana(), { comprobanteSubidoEn: (await leerPedido(p.id)).speiProofUploadedAt!, deposito: d }),
    ).rejects.toMatchObject({ code: 'REGISTRO_SIN_ESTRENO' })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(0)
  })
})

describe('el estreno', () => {
  it('(Astra 4) con un pedido SPEI en espera, rechazado, vencido o pagado da 409 PEDIDOS_SPEI_ANTES_DEL_ESTRENO con el número y no deja marca; con sólo pedidos con tarjeta, estrena; estrenar dos veces no duplica la marca', async () => {
    expect(await pedidosSpeiAjenos()).toBe(0)
    await estreno(false)
    for (const paymentStatus of ['AWAITING_PROOF', 'REJECTED', 'EXPIRED', 'PAID'] as const) {
      const p = await f.pedido(5000, { paymentStatus })
      await expect(prisma.$transaction(tx => estrenarRegistroDeDepositos(tx, f.ana))).rejects.toMatchObject({
        statusCode: 409,
        code: 'PEDIDOS_SPEI_ANTES_DEL_ESTRENO',
        message: 'Hay 1 pedido de terminal por transferencia: el estreno espera su migración',
      })
      expect(await habiaEstreno()).toBe(false)
      await prisma.terminalOrder.delete({ where: { id: p.id } })
    }
    await f.pedido(5000, { paymentMethod: 'CARD_STRIPE', paymentStatus: 'AWAITING_PAYMENT' })
    await prisma.$transaction(tx => estrenarRegistroDeDepositos(tx, f.ana))
    await prisma.$transaction(tx => estrenarRegistroDeDepositos(tx, f.beto))
    expect(await prisma.estrenoDelRegistroSpei.findMany({ take: 5 })).toEqual([expect.objectContaining({ id: 1, estrenadoPorId: f.ana })])
  })

  it('(Astra 4 §5, dos conexiones) el estreno contra la creación de un pedido SPEI: el pedido espera al candado y nace CON_DEPOSITO; nunca un LIGA después de la marca', async () => {
    expect(await pedidosSpeiAjenos()).toBe(0)
    await estreno(false)
    let pedido: Promise<{ id: string }> | undefined
    await prisma.$transaction(
      async tx => {
        await estrenarRegistroDeDepositos(tx, f.ana)
        pedido = f.pedido(5000) // otra conexión: espera al candado de la tabla
        await new Promise(resolve => setTimeout(resolve, 500))
      },
      { timeout: 20_000 },
    )
    expect(await forma((await pedido!).id)).toBe('CON_DEPOSITO')
  })

  it('(Astra 4 §5) el estreno contra una subida en curso: su pedido existe, el estreno da 409 y la subida termina como B', async () => {
    expect(await pedidosSpeiAjenos()).toBe(0)
    await estreno(false)
    const p = await f.pedido(5000)
    let soltar!: () => void
    mockSubir.mockImplementationOnce(async (_b, path) => {
      await new Promise<void>(resolve => (soltar = resolve))
      return `https://almacen.test/${path}`
    })
    const enCurso = subir(p.id)
    await new Promise(resolve => setTimeout(resolve, 200))
    await expect(prisma.$transaction(tx => estrenarRegistroDeDepositos(tx, f.ana))).rejects.toMatchObject({
      code: 'PEDIDOS_SPEI_ANTES_DEL_ESTRENO',
    })
    soltar()
    await expect(enCurso).resolves.toMatchObject({
      paymentStatus: 'PROOF_UPLOADED',
      speiProofUrl: expect.stringMatching(/\/proof-c[a-z0-9]{24}\.pdf$/),
    })
  })
})
