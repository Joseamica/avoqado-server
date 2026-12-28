/**
 * El aviso de Blumon de una venta del MOTOR contra Postgres real (hz:4583764e:D3): lo liga con su cobro UN solo escritor, la vuelta
 * de 30 s (`conciliarAvisosDelMotor`), y sólo por su folio exacto. El receptor lo guarda y el barrido del SDK ni lo lee.
 *
 * Qué acredita un cobro y qué no (estado, reembolso, llave, dos cobros, la operación, un `10`); la ventana de 30 días y los avisos
 * que ya quedaron en error; el importe en centavos exactos, con propina (el que no cuadra se liga igual, con su error); la afiliación
 * virtual y la compartida; dos vueltas a la vez y una que truena; el aviso que llega mientras `/fast` registra; y que lo del SDK, un
 * reverso y AngelPay siguen como estaban. Al final, `/fast` con un folio del motor como llave: un solo cobro.
 *
 * A los 30 min, el que no tiene reverso ni un pago por lo mismo que cobró Blumon abre UN caso en «Casos de dinero»: cuándo sí y cuándo
 * no, de qué sucursal, el segundo aviso del mismo folio, y que el detector de 24 h ya no toma los del motor.
 *
 * Ese caso se cierra solo cuando llega ese pago o consta el reverso, aunque pasen días: nunca con un pago por otro importe (el caso
 * dice los dos), nunca el del segundo aviso de un folio, nunca sobre lo que ya cerró una persona (tampoco si lo cierra en ese instante)
 * y una sola vez con dos vueltas. Un paso que truena no detiene a los otros dos.
 *
 * La base la comparten otras suites: cada prueba afirma por su folio o su llave; sólo «dos vueltas a la vez: un solo enlace», «dos
 * vueltas a la vez: un cierre» y «una persona cierra al mismo tiempo» miran los totales.
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern conciliarAvisosDelMotor.integration --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { primeVenueNames } from '@/observability/venueNames'
import * as blumon from '@/services/tpv/blumon-webhook.service'
import { conciliarAvisosDelMotor } from '@/services/tpv/avisoDelMotor'
import {
  abrirCasosDeAvisosBlumonHuerfanos,
  CATEGORIA_BLUMON_HUERFANO,
  llaveDeBlumonHuerfano,
} from '@/services/moneyCases/casosDelVigilante'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'
import { BlumonWebhookReconciliationJob } from '@/jobs/blumon-webhook-reconciliation.job'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { exigir, exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { avisoAprobado, crearNegocioDelMotor, serialAlAzar, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

const MIN = 60_000
const HORA = 60 * MIN
const DIA = 24 * HORA

let f: NegocioDelMotor
let otro: NegocioDelMotor
/** UNA afiliación virtual: la tiene la terminal de `f` y ninguna configuración, salvo donde la prueba la pone. */
let v: { merchantId: string; serial: string }
let server: Server

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearNegocioDelMotor('ligar')
  otro = await crearNegocioDelMotor('ligar-otro')
  v = await f.afiliacionVirtual()
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
beforeEach(async () => {
  jest.clearAllMocks()
  await prisma.venuePaymentConfig.updateMany({
    where: { venueId: { in: [f.venueId, otro.venueId] } },
    data: { secondaryAccountId: null, tertiaryAccountId: null },
  })
})
afterEach(async () => {
  await f.limpiarEventos()
  await otro.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await otro.destruir()
  await f.destruir()
})

/** Un método del job en una instancia NUEVA: la de producción se salta el tick si el anterior sigue corriendo. */
const delJob = (metodo: 'run' | 'reconcilePending') => {
  const job = new BlumonWebhookReconciliationJob()
  return (Reflect.get(job, metodo) as () => Promise<unknown>).call(job)
}
const vuelta = () => delJob('run')

const fila = (id: string) => prisma.providerEventLog.findUniqueOrThrow({ where: { id } })
const porLlave = (eventId: string) =>
  prisma.providerEventLog.findUniqueOrThrow({ where: { provider_eventId: { provider: 'PAYMENT_PROCESSOR', eventId } } })
const enlace = (id: string) =>
  prisma.providerEventLog.findUniqueOrThrow({ where: { id }, select: { status: true, paymentId: true, errorReason: true } })
const ligadoA = (paymentId: string) => ({ status: 'PROCESSED', paymentId, errorReason: null })
const SIN_LIGAR = { status: 'PENDING', paymentId: null, errorReason: null }
/** Ligado con el pago de su folio, que es por otro importe. */
const ligadoConError = (paymentId: string) => ({ status: 'ERROR', paymentId, errorReason: 'AMOUNT_MISMATCH' })
/** Lo que dice el caso de un pago por otro importe: igual si nace con él que si ya estaba abierto cuando se ligó. */
const porOtroImporte = (deBlumon: string, enAvoqado: string) => ({
  motivo:
    `Blumon cobró $${deBlumon} y en Avoqado quedó registrado por $${enAvoqado}; ` +
    'confirma en el portal de Blumon y revisa que siga abierto antes de hablar con el negocio.',
})
const mover = (id: string, haceMs: number) =>
  prisma.providerEventLog.update({ where: { id }, data: { createdAt: new Date(Date.now() - haceMs) } })
/** Deja el aviso como lo dejaba el código de antes: en error, con su razón. */
const enError = (id: string, errorReason: string) =>
  prisma.providerEventLog.update({ where: { id }, data: { status: 'ERROR', errorReason, processedAt: new Date() } })
/** Los casos de dinero de esos avisos. */
const casos = (...ids: string[]) => prisma.moneyAnomaly.count({ where: { stripeEventId: { in: ids.map(llaveDeBlumonHuerfano) } } })
/** El caso de dinero de un aviso, por su llave única. */
const caso = (id: string) =>
  prisma.moneyAnomaly.findUnique({
    where: { stripeEventId_category: { stripeEventId: llaveDeBlumonHuerfano(id), category: CATEGORIA_BLUMON_HUERFANO } },
  })
/** Las líneas `🚨 [Motor]` de un aviso: la alarma de que nació su caso. */
const alarmas = (id: string) =>
  (logger.error as unknown as jest.Mock).mock.calls.filter(
    ([m, datosDelLog]) => String(m).startsWith('🚨 [Motor]') && datosDelLog?.eventLogId === id,
  )
/** Cómo salen las sucursales posibles en el detalle: «Nombre (id)», cada una una vez y en el orden de la base. */
const pista = async (...ids: string[]) => {
  const sucursales = await prisma.venue.findMany({
    where: { id: { in: ids } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true },
    take: ids.length,
  })
  return `Sucursales posibles: ${sucursales.map(s => `${s.name} (${s.id})`).join(', ')}`
}
const datos = async (pagoId: string) =>
  ((await prisma.payment.findUniqueOrThrow({ where: { id: pagoId }, select: { processorData: true } })).processorData ?? {}) as Record<
    string,
    unknown
  >
async function sinSello(...pagos: { id: string }[]) {
  for (const { id } of pagos) {
    const d = await datos(id)
    expect(d).not.toHaveProperty('blumonWebhookReceived')
    expect(d).not.toHaveProperty('blumonDiscrepancy')
  }
}
/** La alerta de Better Stack de un cobro sin pago: lleva la referencia completa. */
const huerfanos = (folio: string) =>
  (logger.error as unknown as jest.Mock).mock.calls.filter(
    ([m, datosDelLog]) => String(m).startsWith('🚨 [Blumon recon] ORPHANED') && datosDelLog?.reference === folio,
  )
/** Lo que otra suite haya dejado por ligar no debe contar en los totales de una vuelta. */
const vaciar = async () => {
  for (let i = 0; i < 5; i++) if ((await conciliarAvisosDelMotor()).ligados === 0) return
}
async function hasta(condicion: () => boolean, ms = 5000) {
  const fin = Date.now() + ms
  while (!condicion()) {
    if (Date.now() > fin) throw new Error('la condición no llegó a tiempo')
    await new Promise(listo => setTimeout(listo, 50))
  }
}

describe('el aviso de una venta del motor se liga sólo por su folio', () => {
  it('r3-3: el aviso de un cobro no se lleva el pago de otro folio', async () => {
    // B: mismo importe, misma marca y misma autorización que el aviso de A. Su cobro ya está; el de A todavía no.
    const [folioA, folioB] = [f.folio(), f.folio()]
    const b = await f.pago(folioB, { autorizacion: '123456' })

    const aviso = await f.webhook({ reference: folioA })

    expect(await enlace(aviso.id)).toEqual(SIN_LIGAR)
    await sinSello(b)

    const a = await f.pago(folioA)
    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(a.id))
    await sinSello(b)
  })

  it('caja puesta sólo en la terminal: se liga aunque ninguna sucursal tenga esa afiliación en su configuración', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN, serial: v.serial })
    const pago = await f.pago(folio, { cuenta: v.merchantId })

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it('dos sucursales con la misma afiliación: cada aviso, con el pago de su folio', async () => {
    await f.enLaConfiguracion(v.merchantId, 'secondaryAccountId')
    await otro.enLaConfiguracion(v.merchantId, 'secondaryAccountId')
    const [folioA, folioB] = [f.folio(), otro.folio()]
    const avisoA = await f.avisoDeVenta({ reference: folioA, haceMs: MIN, serial: v.serial })
    const avisoB = await otro.avisoDeVenta({ reference: folioB, haceMs: MIN, serial: v.serial })
    const a = await f.pago(folioA, { cuenta: v.merchantId })
    const b = await otro.pago(folioB, { cuenta: v.merchantId })

    await vuelta()

    expect(await enlace(avisoA.id)).toEqual(ligadoA(a.id))
    expect(await enlace(avisoB.id)).toEqual(ligadoA(b.id))
  })

  it.each(['ORPHANED', 'UNKNOWN_TERMINAL'])('un aviso de hace 3 días que ya estaba en %s se liga cuando llega su pago', async razon => {
    const folio = f.folio()
    // Con UNKNOWN_TERMINAL, el serial no era de nadie: ni terminal ni afiliación.
    const serial = razon === 'UNKNOWN_TERMINAL' ? serialAlAzar() : undefined
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 3 * DIA, serial })
    await enError(aviso.id, razon)
    const pago = await f.pago(folio)

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it('ventana de 30 días: el de 29 se liga y el de 31 queda como estaba', async () => {
    const [reciente, viejo] = [f.folio(), f.folio()]
    const de29 = await f.avisoDeVenta({ reference: reciente, haceMs: 29 * DIA })
    const de31 = await f.avisoDeVenta({ reference: viejo, haceMs: 31 * DIA })
    await enError(de29.id, 'ORPHANED')
    const antes = await enError(de31.id, 'ORPHANED')
    const pago = await f.pago(reciente)
    const pagoViejo = await f.pago(viejo)

    await vuelta()

    expect(await enlace(de29.id)).toEqual(ligadoA(pago.id))
    expect(await fila(de31.id)).toEqual(antes)
    await sinSello(pagoViejo)
  })

  it.each([
    ['20.00', '15.00', { blumonAmount: 20, recordedAmount: 15, difference: 5 }],
    ['10.01', '10.00', { blumonAmount: 10.01, recordedAmount: 10 }],
    ['10.00', '10.01', { blumonAmount: 10, recordedAmount: 10.01 }],
    ['1,234.50', '1234.50', { blumonAmount: 1, recordedAmount: 1234.5 }],
  ])('importe distinto: Blumon dice %s y el cobro es de %s: se liga y abre su caso', async (amount, delCobro, blumonDiscrepancy) => {
    const folio = f.folio()
    const aviso = await f.webhook({ reference: folio, amount }, 32 * MIN)
    const pago = await f.pago(folio, { amount: Number(delCobro) })
    const normal = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoConError(pago.id))
    expect(await datos(pago.id)).toMatchObject({ blumonDiscrepancy })
    const abierto = await caso(aviso.id)
    expect(abierto).toMatchObject({ resolvedAt: null, expectedState: porOtroImporte(amount, delCobro) })
    expect(await caso(normal.id)).not.toBeNull()

    await vuelta()

    expect(await caso(aviso.id)).toEqual(abierto)
  })

  it('la propina cuenta: 18 + 2 de propina es el 20 que cobró Blumon', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN })
    const pago = await f.pago(folio, { amount: 18, propina: 2 })

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it.each([
    ['otra', 7002, false],
    ['ninguna: queda con la del aviso', undefined, true],
    ['la misma, guardada como texto', '7001', true],
  ])('la operación decide: el aviso trae la 7001 y el cobro, %s', async (_, operacion, seLiga) => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN, operationNumber: 7001 })
    const pago = await f.pago(folio, { operacion })

    await vuelta()

    if (seLiga) {
      expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
      expect(await datos(pago.id)).toMatchObject({ blumonOperationNumber: 7001 })
    } else {
      expect(await enlace(aviso.id)).toEqual(SIN_LIGAR)
      await sinSello(pago)
    }
  })

  it.each([
    ['10', 'el banco aprobó sólo una parte'],
    ['05', 'el banco la rechazó'],
  ])('un %s nunca se liga: %s', async codeResponse => {
    const folio = f.folio()
    const aviso = await f.webhook({ reference: folio, codeResponse })
    const pago = await f.pago(folio)

    await vuelta()

    expect(await enlace(aviso.id)).toEqual({ status: 'ERROR', paymentId: null, errorReason: 'NOT_APPROVED' })
    await sinSello(pago)
  })

  it('un aviso sin código cuenta como aprobado: se liga', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN, codeResponse: null })
    const pago = await f.pago(folio)

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it.each<[string, (folio: string) => Promise<{ id: string }[]>]>([
    ['un cobro PENDIENTE', async folio => [await f.pago(folio, { status: 'PENDING' })]],
    ['sólo un reembolso', async folio => [await f.pago(folio, { type: 'REFUND', amount: -20 })]],
    ['el folio sólo en la llave', async folio => [await f.pago(folio, { por: 'llave' })]],
    ['dos cobros con el mismo folio', async folio => [await f.pago(folio), await f.pago(folio)]],
  ])('lo que no acredita: %s', async (_, crear) => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN })
    const pagos = await crear(folio)

    await vuelta()

    expect((await enlace(aviso.id)).paymentId).toBeNull()
    await sinSello(...pagos)
  })

  it('r2-3: una corrida atrasada no despinta el enlace', async () => {
    // La afiliación sólo está en la configuración de la OTRA sucursal: el emparejador del SDK busca ahí y no halla el cobro.
    await otro.enLaConfiguracion(v.merchantId, 'secondaryAccountId')
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN, serial: v.serial })
    const pago = await f.pago(folio, { cuenta: v.merchantId })
    await vuelta()
    const antes = await fila(aviso.id)
    expect(antes).toMatchObject(ligadoA(pago.id))

    await blumon.reconcileBlumonEvent(aviso.id, aviso.payload as unknown as blumon.BlumonWebhookPayload)

    expect(await fila(aviso.id)).toEqual(antes)
  })

  it('dos vueltas a la vez: un solo enlace', async () => {
    await vaciar()
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN })
    const pago = await f.pago(folio)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const primera = enEspera(conciliarAvisosDelMotor())
      const pid = await aTiempo(aparcada.pid, 10_000, 'la primera vuelta no llegó a su transacción')
      const segunda = enEspera(conciliarAvisosDelMotor())

      // La segunda ya eligió el mismo aviso y espera la fila del cobro que tiene la primera (aún sin commit): el cruce se COMPRUEBA.
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Payment"/ })).not.toBeNull()
      aparcada.soltar()
      const totales = await Promise.all([primera, segunda])

      expect(totales.map(t => t.ligados).sort()).toEqual([0, 1])
      expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })

  it('un aviso que truena no tapa al siguiente, y la vuelta que sigue lo liga', async () => {
    await vaciar()
    const [folioA, folioB] = [f.folio(), f.folio()]
    const primero = await f.avisoDeVenta({ reference: folioA, haceMs: 2 * MIN })
    const segundo = await f.avisoDeVenta({ reference: folioB, haceMs: MIN })
    const a = await f.pago(folioA)
    const b = await f.pago(folioB)
    const espia = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('se cayó la base'))
    try {
      await conciliarAvisosDelMotor()

      expect(await enlace(primero.id)).toEqual(SIN_LIGAR)
      expect(await enlace(segundo.id)).toEqual(ligadoA(b.id))
      expect(logger.error).toHaveBeenCalledWith(
        '❌ [Motor] no se pudo ligar un aviso',
        expect.objectContaining({ eventLogId: primero.id, reference: `…${folioA.slice(-4)}` }),
      )

      await conciliarAvisosDelMotor()

      expect(await enlace(primero.id)).toEqual(ligadoA(a.id))
    } finally {
      espia.mockRestore()
    }
  })

  it('el cobro toma otra operación justo antes de ligarlo: ni se liga ni se sella', async () => {
    await vaciar()
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: MIN, operationNumber: 7001 })
    const pago = await f.pago(folio)
    // La vuelta ya eligió ese cobro (sin operación) cuando la terminal le guarda la 7002.
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      await prisma.payment.update({ where: { id: pago.id }, data: { processorData: { blumonOperationNumber: 7002 } } })
      return real(...a)
    }) as never)
    try {
      await conciliarAvisosDelMotor()
    } finally {
      espia.mockRestore()
    }

    expect(await datos(pago.id)).toEqual({ blumonOperationNumber: 7002 })
    expect(await enlace(aviso.id)).toEqual(SIN_LIGAR)
  })

  it('«aviso del motor» es lo mismo en TS y en SQL', async () => {
    const avisos: [caso: string, cambios: Partial<blumon.BlumonWebhookPayload>][] = [
      ['una venta', { reference: f.folio() }],
      ['sin operationType', { reference: f.folio(), operationType: undefined }],
      ['con código 05', { reference: f.folio(), codeResponse: '05' }],
      ['un REVERSO', { reference: f.folio(), operationType: 'REVERSO' }],
      ['en mayúsculas', { reference: `a${f.folio().slice(1)}`.toUpperCase() }],
      ['un UUID con guiones', { reference: randomUUID() }],
      ['de 31', { reference: f.folio().slice(1) }],
      ['de 33', { reference: `${f.folio()}0` }],
      ['con un espacio al final', { reference: `${f.folio()} ` }],
      ['sin folio', { reference: undefined }],
    ]
    const filas: { id: string; caso: string; payload: blumon.BlumonWebhookPayload }[] = []
    for (const [caso, cambios] of avisos) {
      // Como llega por JSON: lo que no viene, no existe.
      const payload: blumon.BlumonWebhookPayload = JSON.parse(JSON.stringify({ ...avisoAprobado(f.crudo, ''), ...cambios }))
      const { id } = await prisma.providerEventLog.create({
        data: {
          provider: 'PAYMENT_PROCESSOR',
          eventId: blumon.buildBlumonEventId(payload),
          type: payload.operationType ?? 'UNKNOWN',
          payload: payload as unknown as Prisma.InputJsonValue,
          venueId: f.venueId,
        },
      })
      filas.push({ id, caso, payload })
    }

    const enSql = await prisma.$queryRaw<{ id: string }[]>`
      SELECT e."id" FROM "ProviderEventLog" e
      WHERE e."id" IN (${Prisma.join(filas.map(x => x.id))}) AND ${Prisma.raw(blumon.AVISO_DEL_MOTOR_SQL)}`

    const delMotor = ['una venta', 'sin operationType', 'con código 05']
    expect(filas.filter(x => blumon.esVentaDelMotor(x.payload)).map(x => x.caso)).toEqual(delMotor)
    expect(filas.filter(x => enSql.some(s => s.id === x.id)).map(x => x.caso)).toEqual(delMotor)
  })
})

describe('a los 30 min, el aprobado que nada explica abre UN caso de dinero', () => {
  it('a los 29 min no; a los 31, UN caso, y nadie del negocio recibe aviso', async () => {
    const joven = await f.avisoDeVenta({ reference: f.folio(), haceMs: 29 * MIN })
    const folio = f.folio()
    const vencido = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7001 })

    await vuelta()
    await vuelta()

    expect(await caso(joven.id)).toBeNull()
    const abierto = await caso(vencido.id)
    expect(abierto).toMatchObject({
      venueId: null,
      owner: 'Avoqado',
      resolvedAt: null,
      expectedState: { motivo: expect.stringContaining('Blumon aprobó este cobro y no está en Avoqado ni consta su reverso') },
      // La estampa, la configuración y la terminal dan la misma sucursal: sale una vez.
      observedState: { detalle: await pista(f.venueId) },
    })
    expect(Number(abierto!.amount)).toBe(20)
    // Una sola alarma, y del folio sólo sus 4 últimos.
    expect(alarmas(vencido.id)).toEqual([
      [
        '🚨 [Motor] caso abierto en «Casos de dinero»: confirmar en el portal de Blumon',
        {
          eventLogId: vencido.id,
          reference: `…${folio.slice(-4)}`,
          operationNumber: '7001',
          codeResponse: '00',
          amount: '20.00',
          venueId: null,
          repetido: false,
        },
      ],
    ])
    expect(await prisma.notification.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  it.each(['PENDING', 'ORPHANED', 'UNKNOWN_TERMINAL', 'sin código'])('en cualquier estado: %s', async estado => {
    const aviso = await f.avisoDeVenta({
      reference: f.folio(),
      haceMs: 31 * MIN,
      serial: estado === 'UNKNOWN_TERMINAL' ? serialAlAzar() : undefined,
      codeResponse: estado === 'sin código' ? null : undefined,
    })
    if (estado === 'ORPHANED' || estado === 'UNKNOWN_TERMINAL') await enError(aviso.id, estado)

    await vuelta()

    expect(await caso(aviso.id)).not.toBeNull()
  })

  it.each<[string, (folio: string) => Promise<unknown>]>([
    ['el pago', folio => f.pago(folio)],
    ['el pago con su propina: 18 + 2 son los 20 que cobró Blumon', folio => f.pago(folio, { amount: 18, propina: 2 })],
    ['el reverso que reportó la terminal', folio => f.reporte(folio, { descripcion: 'REVERSADA' })],
    // Como llega de producción: con el folio de la venta y un número de operación propio.
    ['el REVERSO de Blumon', folio => f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7009 })],
  ])('no abre si consta %s', async (_, llega) => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7001 })
    await llega(folio)

    await vuelta()

    expect(await caso(aviso.id)).toBeNull()
  })

  it('una tarjeta rechazada (05) no abre caso: no hay dinero que buscar', async () => {
    const aviso = await f.webhook({ reference: f.folio(), codeResponse: '05' }, 31 * MIN)

    await vuelta()

    expect(await caso(aviso.id)).toBeNull()
  })

  it.each<[string, (folio: string) => Promise<unknown>]>([
    ['un pago PENDIENTE', folio => f.pago(folio, { status: 'PENDING' })],
    ['sólo un reembolso', folio => f.pago(folio, { type: 'REFUND', amount: -20 })],
    ['el folio sólo en la llave del pago', folio => f.pago(folio, { por: 'llave' })],
    ['un pago con su folio y otra operación', folio => f.pago(folio, { operacion: 7002 })],
    [
      'un REVERSO de Blumon rechazado',
      folio => f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7009, codeResponse: 'TX_009' }),
    ],
    ['el REVERSO de otro folio', () => f.webhook({ reference: f.folio(), operationType: 'REVERSO', operationNumber: 7001 })],
    ['un REVERSO de Blumon sin folio', () => f.webhook({ reference: undefined as never, operationType: 'REVERSO', operationNumber: 7001 })],
    [
      'una devolución hecha a mano en Blumon, que puede ser de una parte',
      folio => f.webhook({ reference: folio, operationType: 'DEVOLUCION', operationNumber: 7001, amount: '4.00' }),
    ],
    ['un reverso que la terminal reportó sin respuesta', folio => f.reporte(folio, { codigo: 'SIN_RESPUESTA' })],
    ['un reverso que la terminal reportó fallido', folio => f.reporte(folio, { codigo: 'TX_013' })],
  ])('sí abre con lo que no acredita: %s', async (_, llega) => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7001 })
    await llega(folio)

    await vuelta()

    expect(await caso(aviso.id)).toMatchObject({
      resolvedAt: null,
      expectedState: { motivo: expect.stringContaining('Blumon aprobó este cobro y no está en Avoqado ni consta su reverso') },
    })
  })

  it('la sucursal sale sólo del reporte de la terminal; sin él, las que tienen la afiliación son una pista', async () => {
    await primeVenueNames()
    // `v` la configuran dos sucursales, cada una en otra ranura, y además la tiene la terminal de `f`.
    await f.enLaConfiguracion(v.merchantId, 'secondaryAccountId')
    await otro.enLaConfiguracion(v.merchantId, 'tertiaryAccountId')
    const folio = f.folio()
    const conReporte = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, serial: v.serial })
    await f.reporte(folio, { codigo: 'TX_013' })
    const sinReporte = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN, serial: v.serial })
    const deNadie = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN, serial: serialAlAzar() })

    await vuelta()

    // Con reporte, en vez de la pista va lo que la terminal dijo de su reverso.
    expect(await caso(conReporte.id)).toMatchObject({
      venueId: f.venueId,
      observedState: { detalle: 'Reverso de la terminal: TX_013' },
    })
    const { name: venueName } = await prisma.venue.findUniqueOrThrow({ where: { id: f.venueId }, select: { name: true } })
    expect(alarmas(conReporte.id)).toEqual([[expect.any(String), expect.objectContaining({ venueId: f.venueId, venueName })]])
    expect(await caso(sinReporte.id)).toMatchObject({
      venueId: null,
      observedState: { detalle: await pista(f.venueId, otro.venueId) },
    })
    expect(await caso(deNadie.id)).toMatchObject({
      venueId: null,
      observedState: { detalle: 'Sucursales posibles: ninguna conocida' },
    })
  })

  it('la afiliación puesta sólo en la terminal: la pista es la sucursal de esa terminal', async () => {
    // El serial, con el prefijo y los espacios que el receptor también quita (el BOM lo quita `trim()` y no el `\s` de Postgres).
    const aviso = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN, serial: `\ufeff\tAVQD-${v.serial} ` })

    await vuelta()

    expect(await caso(aviso.id)).toMatchObject({ venueId: null, observedState: { detalle: await pista(f.venueId) } })
  })

  it('aprobado parcial: caso sin monto, con lo que dijo Blumon', async () => {
    const aviso = await f.webhook({ reference: f.folio(), codeResponse: '10' }, 31 * MIN)

    await vuelta()

    expect(await caso(aviso.id)).toMatchObject({
      amount: null,
      expectedState: { motivo: expect.stringContaining('Blumon dijo $20.00') },
    })
  })

  it.each([
    ['los dos dentro de los 30 días', 40 * MIN, 31 * MIN],
    ['el primero ya salió de los 30 días', 30 * DIA + 10 * MIN, 29 * DIA + 23 * HORA],
  ])('r1-1: el segundo aviso del mismo folio siempre abre, y nombra a los dos: %s', async (_, delPrimero, delSegundo) => {
    const folio = f.folio()
    const primero = await f.avisoDeVenta({ reference: folio, haceMs: delPrimero, operationNumber: 7001 })
    await f.pago(folio, { operacion: 7001 })
    const segundo = await f.avisoDeVenta({ reference: folio, haceMs: delSegundo, operationNumber: 7002 })

    await vuelta()

    expect(await caso(primero.id)).toBeNull()
    expect(await caso(segundo.id)).toMatchObject({
      expectedState: {
        motivo: expect.stringContaining('Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones 7001 y 7002)'),
      },
      observedState: { repetido: true },
    })
  })

  it('un 10 reversado y luego un 00 del mismo folio, ya con su pago: sólo el segundo abre', async () => {
    const folio = f.folio()
    const parcial = await f.webhook({ reference: folio, codeResponse: '10', operationNumber: 7001 }, 40 * MIN)
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    const completo = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7002 })
    await f.pago(folio, { operacion: 7002 })

    await vuelta()

    expect(await caso(parcial.id)).toBeNull()
    // Un reverso confirmado llega sin código: el caso dice su descripción.
    expect(await caso(completo.id)).toMatchObject({
      venueId: f.venueId,
      observedState: { repetido: true, detalle: 'Reverso de la terminal: REVERSADA' },
    })
  })

  it('dos pagos con el mismo folio: ninguno se liga y el caso lo dice', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
    await f.pago(folio)
    await f.pago(folio)

    await vuelta()
    await vuelta()

    expect((await enlace(aviso.id)).paymentId).toBeNull()
    expect(await caso(aviso.id)).toMatchObject({
      resolvedAt: null,
      expectedState: { motivo: expect.stringContaining('Hay 2 pagos registrados con este folio;') },
    })
  })

  it('un importe que no es un número limpio: caso sin monto, y el que sigue también abre', async () => {
    const raro = await f.webhook({ reference: f.folio(), amount: '1,234.50' }, 32 * MIN)
    const normal = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })

    await vuelta()

    expect(await caso(raro.id)).toMatchObject({ amount: null, observedState: { amount: '1,234.50' } })
    expect(Number((await caso(normal.id))!.amount)).toBe(20)
  })

  it('de 50 en 50: 51 avisos son 50 casos en una vuelta y los 51 en la siguiente', async () => {
    const avisos = await Promise.all(Array.from({ length: 51 }, () => f.avisoDeVenta({ reference: f.folio(), haceMs: 29 * DIA })))
    const ids = avisos.map(a => a.id)

    await vuelta()
    expect(await casos(...ids)).toBe(50)

    await vuelta()
    expect(await casos(...ids)).toBe(51)
  })

  it('50 más viejos con su pago y 50 con su reverso no tapan al que sí vence ni al que falta ligar', async () => {
    for (let i = 0; i < 100; i++) {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 29 * DIA, operationNumber: 7001 })
      if (i < 50) await f.pago(folio)
      else if (i < 75) await f.reporte(folio, { descripcion: 'REVERSADA' })
      else await f.webhook({ reference: folio, operationType: 'REVERSO' })
    }
    const siguiente = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })

    await vuelta()

    expect(await caso(siguiente.id)).not.toBeNull()

    // Los 50 con su pago ya quedaron ligados; los 50 con su reverso no se ligan nunca.
    const folio = f.folio()
    const porLigar = await f.avisoDeVenta({ reference: folio, haceMs: MIN })
    const pago = await f.pago(folio)

    await vuelta()

    expect(await enlace(porLigar.id)).toEqual(ligadoA(pago.id))
  })

  it('un aviso que truena al abrir no tapa al siguiente, y la vuelta que sigue abre el suyo', async () => {
    const folio = f.folio()
    const primero = await f.avisoDeVenta({ reference: folio, haceMs: 32 * MIN })
    const segundo = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })
    const real = prisma.moneyAnomaly.createMany.bind(prisma.moneyAnomaly) as (a: unknown) => Promise<unknown>
    const espia = jest.spyOn(prisma.moneyAnomaly, 'createMany').mockImplementation((async (a: { data: { stripeEventId: string }[] }) => {
      if (a.data[0].stripeEventId === llaveDeBlumonHuerfano(primero.id)) throw new Error('se cayó la base')
      return real(a)
    }) as never)
    try {
      await vuelta()
    } finally {
      espia.mockRestore()
    }

    expect(await caso(primero.id)).toBeNull()
    expect(await caso(segundo.id)).not.toBeNull()
    expect(logger.error).toHaveBeenCalledWith(
      '❌ [Motor] no se pudo abrir un caso',
      expect.objectContaining({ eventLogId: primero.id, reference: `…${folio.slice(-4)}` }),
    )

    await vuelta()

    expect(await caso(primero.id)).not.toBeNull()
  })

  it('dos vueltas a la vez: un caso y una sola alarma', async () => {
    const aviso = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })
    // Las dos ya eligieron el mismo aviso cuando la primera escribe: a la otra la detiene la llave única, no su lectura.
    const real = prisma.moneyAnomaly.createMany.bind(prisma.moneyAnomaly) as (a: unknown) => Promise<unknown>
    let llegaron = 0
    let abrirPaso: () => void = () => undefined
    const lasDos = new Promise<void>(listo => (abrirPaso = listo))
    const espia = jest.spyOn(prisma.moneyAnomaly, 'createMany').mockImplementation((async (a: { data: { stripeEventId: string }[] }) => {
      if (a.data[0].stripeEventId === llaveDeBlumonHuerfano(aviso.id)) {
        if (++llegaron === 2) abrirPaso()
        await lasDos
      }
      return real(a)
    }) as never)
    try {
      await aTiempo(Promise.all([vuelta(), vuelta()]), 30_000, 'las dos vueltas no llegaron a abrir el mismo caso')
    } finally {
      abrirPaso()
      espia.mockRestore()
    }

    expect(await casos(aviso.id)).toBe(1)
    expect(alarmas(aviso.id)).toHaveLength(1)
  })

  it('el detector de 24 h ya no toma los del motor, y sigue tomando los del SDK', async () => {
    const delMotor = await f.avisoDeVenta({ reference: f.folio(), haceMs: 30 * HORA })
    const delSdk = await f.avisoDeVenta({ reference: randomUUID(), haceMs: 30 * HORA })
    for (const { id } of [delMotor, delSdk]) await enError(id, 'ORPHANED')

    await abrirCasosDeAvisosBlumonHuerfanos()

    expect(await caso(delMotor.id)).toBeNull()
    expect(await caso(delSdk.id)).not.toBeNull()
  })
})

describe('el caso se cierra solo cuando llega el pago o consta el reverso, sin pisar a una persona', () => {
  const ABIERTO = { resolvedAt: null, resolvedBy: null }
  const CON_PAGO = {
    resolvedAt: expect.any(Date),
    resolvedBy: 'SYSTEM',
    resolutionKind: 'EXPLICADO',
    resolution: 'El pago ya quedó registrado en Avoqado.',
  }
  /** Lo que las dos devoluciones (panel y terminal) dejan: su renglón, ligado al cobro. */
  const devuelto = async (pagoId: string, centavos: number) => {
    const { orderId, method } = await exigir(prisma.payment.findUnique({ where: { id: pagoId } }))
    const amount = -centavos / 100
    await prisma.payment.create({
      data: {
        ...{ venueId: f.venueId, orderId, method, status: 'COMPLETED', type: 'REFUND' },
        ...{ amount, tipAmount: 0, feePercentage: 0, feeAmount: 0, netAmount: amount },
        processorData: { originalPaymentId: pagoId },
      },
    })
  }
  const CON_REVERSO = {
    resolvedAt: expect.any(Date),
    resolvedBy: 'SYSTEM',
    resolutionKind: 'DEVUELTO',
    resolution: 'Consta el reverso: el cargo se le devolvió al cliente.',
  }
  /** La sentencia que cierra, en `pg_stat_activity`: de las tres consultas de la vuelta sólo ella espera una fila. No se busca por
   *  «MoneyAnomaly» porque sale después de los 1,024 caracteres que Postgres guarda de cada consulta. */
  const LA_QUE_CIERRA = /WITH avisos AS/
  /** Un aviso de hace 31 min (operación 7001) con su caso ya abierto. */
  const conCaso = async () => {
    const folio = f.folio()
    const { id } = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7001 })
    await vuelta()
    expect(await caso(id)).toMatchObject(ABIERTO)
    return { folio, id }
  }
  /** Una persona cierra ese caso en «Casos de dinero». */
  const cierraLaPersona = async (avisoId: string) =>
    closeMoneyCase({
      id: (await caso(avisoId))!.id,
      tipo: 'DEVUELTO',
      texto: 'Se devolvió desde el portal de Blumon',
      montoVisto: '20.00',
      staffId: f.duenoId,
    })

  it('el pago llega 3 días después', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 3 * DIA })
    await enError(aviso.id, 'ORPHANED')
    await vuelta()
    expect(await caso(aviso.id)).toMatchObject(ABIERTO)
    const pago = await f.pago(folio)
    const ahora = new Date()

    await conciliarAvisosDelMotor(ahora)

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
    const cerrado = await caso(aviso.id)
    expect(cerrado).toMatchObject({ ...CON_PAGO, resolvedAt: ahora })

    await vuelta()

    expect(await caso(aviso.id)).toEqual(cerrado)
  })

  it('el pago de otra operación no lo cierra', async () => {
    const { folio, id } = await conCaso()
    const ajeno = await f.pago(folio, { operacion: 7002 })

    await vuelta()
    await vuelta()

    expect(await caso(id)).toMatchObject(ABIERTO)
    expect((await enlace(id)).paymentId).toBeNull()

    await prisma.payment.delete({ where: { id: ajeno.id } })
    const suyo = await f.pago(folio, { operacion: 7001 })
    await vuelta()

    expect(await enlace(id)).toEqual(ligadoA(suyo.id))
    expect(await caso(id)).toMatchObject(CON_PAGO)
  })

  it('llega un pago por otro importe: se liga, pero el caso sigue abierto y dice los dos; con su reverso, lo cierra la devolución', async () => {
    const { folio, id } = await conCaso()
    const pago = await f.pago(folio, { amount: 15 })

    await vuelta()
    await vuelta()

    expect(await enlace(id)).toEqual(ligadoConError(pago.id))
    expect(await caso(id)).toMatchObject({ ...ABIERTO, expectedState: porOtroImporte('20.00', '15.00') })

    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await vuelta()

    // hz:4583764e:D4: Avoqado sigue contando los $15 que el cliente no pagó.
    expect(await caso(id)).toMatchObject(ABIERTO)

    await devuelto(pago.id, 1500)
    await vuelta()

    expect(await caso(id)).toMatchObject(CON_REVERSO)
  })

  it('el segundo aviso de un folio conserva su motivo aunque su pago sea por otro importe', async () => {
    const folio = f.folio()
    await f.avisoDeVenta({ reference: folio, haceMs: 40 * MIN, operationNumber: 7001 })
    const segundo = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7002 })
    await vuelta()
    const abierto = await caso(segundo.id)
    expect(abierto).toMatchObject({
      ...ABIERTO,
      expectedState: { motivo: expect.stringContaining('Blumon aprobó dos veces el mismo folio') },
    })
    const pago = await f.pago(folio, { amount: 15, operacion: 7002 })

    await vuelta()

    expect(await enlace(segundo.id)).toEqual(ligadoConError(pago.id))
    expect(await caso(segundo.id)).toEqual(abierto)
  })

  it.each<[string, (folio: string) => Promise<unknown>]>([
    ['el que reporta la terminal', folio => f.reporte(folio, { descripcion: 'REVERSADA' })],
    ['el que avisa Blumon', folio => f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7009 })],
  ])('el reverso llega después: %s', async (_, llega) => {
    const { folio, id } = await conCaso()
    await llega(folio)

    await vuelta()

    expect(await caso(id)).toMatchObject(CON_REVERSO)
  })

  it.each(['DEVOLUCION', 'CANCELACION'])('una %s hecha a mano en Blumon no lo cierra: puede ser de una parte', async operationType => {
    const { folio, id } = await conCaso()
    await f.webhook({ reference: folio, operationType, operationNumber: 7001, amount: '4.00' })

    await vuelta()

    expect(await caso(id)).toMatchObject(ABIERTO)
  })

  it('un 10 sólo lo cierra su reverso', async () => {
    const folio = f.folio()
    const { id } = await f.webhook({ reference: folio, codeResponse: '10', operationNumber: 7001 }, 31 * MIN)
    await vuelta()
    await f.pago(folio)

    await vuelta()

    expect(await caso(id)).toMatchObject(ABIERTO)

    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await vuelta()

    expect(await caso(id)).toMatchObject(CON_REVERSO)
  })

  it('r3-6: dos operaciones y un solo reverso: el primero se cierra y el segundo queda para una persona', async () => {
    const folio = f.folio()
    const primero = await f.avisoDeVenta({ reference: folio, haceMs: 40 * MIN, operationNumber: 7001 })
    await vuelta()
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await vuelta()
    const segundo = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7002 })
    await f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7009 })

    await vuelta()
    await vuelta()

    expect(await caso(primero.id)).toMatchObject(CON_REVERSO)
    expect(await caso(segundo.id)).toMatchObject({
      ...ABIERTO,
      expectedState: {
        motivo: expect.stringContaining('Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones 7001 y 7002)'),
      },
    })
  })

  it('el segundo aviso sigue siendo de una persona cuando el primero ya cumplió 31 días', async () => {
    const normal = await conCaso()
    const folio = f.folio()
    await f.avisoDeVenta({ reference: folio, haceMs: 30 * DIA + 23 * HORA, operationNumber: 7001 })
    const segundo = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 7002 })
    await f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7009 })
    const deUnaPersona = { ...ABIERTO, observedState: { repetido: true } }

    await conciliarAvisosDelMotor()
    expect(await caso(segundo.id)).toMatchObject(deUnaPersona)

    // Dos horas después la vuelta ya no lee el primero: que éste era el segundo sólo lo recuerda su caso.
    await f.reporte(normal.folio, { descripcion: 'REVERSADA' })
    await conciliarAvisosDelMotor(new Date(Date.now() + 2 * HORA))

    expect(await caso(segundo.id)).toMatchObject(deUnaPersona)
    expect(await caso(normal.id)).toMatchObject(CON_REVERSO) // esa misma vuelta sí cerró el que le tocaba
  })

  it.each([
    ['', 20, ligadoA],
    [' por otro importe', 15, ligadoConError],
  ])('r1-5: cerrado a mano y el pago llega después%s: se liga, y el caso queda como lo dejó la persona', async (_, amount, ligado) => {
    const { folio, id } = await conCaso()
    await cierraLaPersona(id)
    const comoLoDejo = await caso(id)
    expect(comoLoDejo).toMatchObject({ resolvedAt: expect.any(Date), resolvedBy: f.duenoId, resolutionKind: 'DEVUELTO' })
    const pago = await f.pago(folio, { amount })

    await vuelta()

    expect(await enlace(id)).toEqual(ligado(pago.id))
    expect(await caso(id)).toEqual(comoLoDejo)
  })

  it('una persona cierra al mismo tiempo: la vuelta espera su fila y queda lo de la persona', async () => {
    await vaciar()
    const { folio, id } = await conCaso()
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    const abierto = (await caso(id))!
    const deLaPersona = {
      resolvedAt: new Date(),
      resolvedBy: f.duenoId,
      resolutionKind: 'EXPLICADO',
      resolution: 'Lo revisé en el portal de Blumon',
    }
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const cerrando = enEspera(prisma.$transaction(tx => tx.moneyAnomaly.update({ where: { id: abierto.id }, data: deLaPersona })))
      const pid = await aTiempo(aparcada.pid, 10_000, 'la persona no llegó a escribir su cierre')
      const laVuelta = enEspera(conciliarAvisosDelMotor())

      // La vuelta ya eligió el caso (lo ve abierto) y espera la fila que tiene la persona, aún sin commit: el cruce se COMPRUEBA.
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: LA_QUE_CIERRA })).not.toBeNull()
      aparcada.soltar()
      await cerrando

      expect(await laVuelta).toMatchObject({ cerrados: 0 })
      expect(await caso(id)).toEqual({ ...abierto, ...deLaPersona })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })

  it('una persona cierra al mismo tiempo: si el sistema llegó primero, a ella se le dice', async () => {
    const { folio, id } = await conCaso()
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await vuelta()

    await expect(cierraLaPersona(id)).rejects.toThrow(/Este caso ya lo cerró El sistema/)

    expect(await caso(id)).toMatchObject(CON_REVERSO)
  })

  it('dos vueltas a la vez: un cierre', async () => {
    await vaciar()
    const { folio, id } = await conCaso()
    await f.pago(folio)
    const { id: casoId } = (await caso(id))!
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      // Alguien tiene la fila del caso hasta que las DOS vueltas la eligieron: a la segunda la detiene `resolvedAt IS NULL`, no la suerte.
      const ajena = enEspera(prisma.$transaction(tx => tx.$queryRaw`SELECT "id" FROM "MoneyAnomaly" WHERE "id" = ${casoId} FOR UPDATE`))
      const pid = await aTiempo(aparcada.pid, 10_000, 'nadie tomó la fila del caso')
      const vueltas = enEspera(Promise.all([conciliarAvisosDelMotor(), conciliarAvisosDelMotor()]))
      const primera = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: LA_QUE_CIERRA })
      expect(primera).not.toBeNull()
      const segunda = { bloqueadoPor: [pid, primera!.pid], excepto: [primera!.pid], consulta: LA_QUE_CIERRA }
      expect(await esperarBloqueado(prisma, segunda)).not.toBeNull()
      aparcada.soltar()
      await ajena
      const totales = await vueltas

      expect(totales.map(t => t.cerrados).sort()).toEqual([0, 1])
      expect(totales.map(t => t.ligados).sort()).toEqual([0, 1])
      expect(await caso(id)).toMatchObject(CON_PAGO)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })

  it('el pago entra mientras se abre el caso: nace y se cierra en la misma vuelta, y la siguiente lo liga', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
    let pago: { id: string } | undefined
    const real = prisma.moneyAnomaly.createMany.bind(prisma.moneyAnomaly) as (a: unknown) => Promise<unknown>
    const espia = jest.spyOn(prisma.moneyAnomaly, 'createMany').mockImplementation((async (a: { data: { stripeEventId: string }[] }) => {
      if (!pago && a.data[0].stripeEventId === llaveDeBlumonHuerfano(aviso.id)) pago = await f.pago(folio)
      return real(a)
    }) as never)
    try {
      await vuelta()
    } finally {
      espia.mockRestore()
    }

    expect(await casos(aviso.id)).toBe(1)
    expect(await caso(aviso.id)).toMatchObject(CON_PAGO)
    expect(await enlace(aviso.id)).toEqual(SIN_LIGAR)

    await vuelta()

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago!.id))
  })

  it.each([
    ['ligar', 'abrir y cerrar', /a\."pagoId" FROM avisos a/],
    ['abrir', 'ligar y cerrar', /vencidos AS \(/],
    ['cerrar', 'ligar y abrir', /UPDATE "MoneyAnomaly"/],
  ])('si %s truena, %s siguen', async (paso, _, suConsulta) => {
    const conPago = await conCaso()
    const pago = await f.pago(conPago.folio)
    const sinPago = await f.avisoDeVenta({ reference: f.folio(), haceMs: 31 * MIN })
    // Truena la consulta con que el paso elige a sus candidatos: lo que falla en un solo aviso ya lo atrapa su propio `try`. El cliente
    // de una transacción pasa por este mismo espía: con su `this`, el sello del pago sigue dentro de la suya.
    const real = prisma.$queryRaw as unknown as (...a: unknown[]) => Promise<unknown>
    const espia = jest.spyOn(prisma, '$queryRaw').mockImplementation(function (this: unknown, ...a: unknown[]) {
      return suConsulta.test((a[0] as string[]).join('?')) ? Promise.reject(new Error('caída a propósito')) : real.apply(this, a)
    } as never)
    try {
      await conciliarAvisosDelMotor()
    } finally {
      espia.mockRestore()
    }

    expect(logger.error).toHaveBeenCalledWith(`❌ [Motor] falló el paso de ${paso}`, { error: 'caída a propósito' })
    expect(await enlace(conPago.id)).toEqual(paso === 'ligar' ? SIN_LIGAR : ligadoA(pago.id))
    expect(await casos(sinPago.id)).toBe(paso === 'abrir' ? 0 : 1)
    expect(await caso(conPago.id)).toMatchObject(paso === 'cerrar' ? ABIERTO : CON_PAGO)

    await vuelta()

    expect(await enlace(conPago.id)).toEqual(ligadoA(pago.id))
    expect(await caso(sinPago.id)).toMatchObject(ABIERTO)
    expect(await caso(conPago.id)).toMatchObject(CON_PAGO)
  })

  // hz:4583764e:D4: el SERVIDOR ya registra sin la terminal, así que un reverso puede llegar con el pago puesto. Antes «ganaba el pago».
  it.each([
    ['una parte', 1999, 1],
    ['todo', 2000, 0],
  ])('pago y reverso a la vez, antes de los 30 min, devuelto %s', async (_, centavos, quedan) => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 29 * MIN })
    const pago = await f.pago(folio)
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await devuelto(pago.id, centavos)
    await vuelta()
    await mover(aviso.id, 31 * MIN)

    await vuelta()

    expect(await casos(aviso.id)).toBe(quedan)
  })

  it('pago y reverso a la vez, con el caso ya abierto: sigue abierto hasta que el pago se devuelve, y se cierra una sola vez', async () => {
    const { folio, id } = await conCaso()
    const pago = await f.pago(folio)
    await f.reporte(folio, { descripcion: 'REVERSADA' })
    await vuelta()
    expect(await caso(id)).toMatchObject(ABIERTO)

    await devuelto(pago.id, 2000)
    await vuelta()
    const cerrado = await caso(id)
    expect(cerrado).toMatchObject(CON_REVERSO)

    await vuelta()

    expect(await caso(id)).toEqual(cerrado)
  })
})

describe('lo que no es del motor sigue como estaba', () => {
  it('convivencia por el job real: una venta del SDK, un reverso de Blumon y un aviso de AngelPay quedan iguales y sin caso', async () => {
    const venta = await f.avisoDeVenta({ reference: randomUUID(), haceMs: 31 * MIN })
    const reverso = await f.webhook({ operationType: 'REVERSO', reference: f.folio() }, 31 * MIN)
    const angel = await prisma.providerEventLog.create({
      data: {
        provider: 'PAYMENT_PROCESSOR',
        eventId: `angelpay-${randomUUID()}`,
        type: 'send_transaction',
        status: 'PENDING',
        venueId: f.venueId,
        payload: { reference: f.folio(), codeResponse: '00', amount: '20.00' },
        createdAt: new Date(Date.now() - 31 * MIN),
      },
    })
    const ids = [venta.id, reverso.id, angel.id]
    const estados = () => prisma.providerEventLog.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, take: 3 })
    const antes = await estados()

    await vuelta()

    expect(await estados()).toEqual(antes)
    expect(antes.find(e => e.id === venta.id)).toMatchObject(SIN_LIGAR)
    expect(await casos(...ids)).toBe(0)
  })

  it('una venta del SDK se sigue ligando en el receptor, sin esperar la vuelta', async () => {
    const reference = randomUUID()
    const pago = await f.pago(reference)

    const aviso = await f.webhook({ reference })

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it('una venta del SDK sin folio se sigue barriendo: la liga su operación', async () => {
    const aviso = await f.avisoDeVenta({ reference: randomUUID(), haceMs: MIN, operationNumber: 7001 })
    // Sin folio, la condición SQL del motor da NULL y no falso: con `NOT (…)` este aviso saldría del barrido en silencio.
    await prisma.$executeRaw`UPDATE "ProviderEventLog" SET "payload" = "payload" - 'reference' WHERE "id" = ${aviso.id}`
    const pago = await f.pago(randomUUID(), { operacion: 7001 })

    await delJob('reconcilePending')

    expect(await enlace(aviso.id)).toEqual(ligadoA(pago.id))
  })

  it('un aviso sin folio ni operación no se liga después con el cobro de otra tarjeta: sale como cobro sin venta (hz:f90179f7:D1)', async () => {
    await blumon.processBlumonPaymentWebhook({
      ...avisoAprobado(f.crudo, ''),
      reference: undefined,
      operationNumber: undefined,
      lastFour: '1111',
    })
    const { id } = await prisma.providerEventLog.findFirstOrThrow({
      where: { venueId: f.venueId, eventId: { startsWith: 'blumon-tpv-sin-folio-' } },
    })
    // Otra venta, minutos después: mismo importe, marca y afiliación, y la misma autorización por casualidad.
    const pago = await f.pago(randomUUID(), { autorizacion: '123456' })

    await delJob('reconcilePending')

    expect(await enlace(id)).toEqual(SIN_LIGAR)
    const { processorData } = await prisma.payment.findUniqueOrThrow({ where: { id: pago.id } })
    expect(processorData ?? {}).not.toHaveProperty('blumonWebhookReceived')

    await mover(id, 25 * HORA)
    await vuelta()

    expect(await enlace(id)).toEqual({ status: 'ERROR', paymentId: null, errorReason: 'ORPHANED' })
  })

  it('los avisos del motor no le quitan lugar al barrido del SDK', async () => {
    // 100 = el tope de una pasada; los del motor son más viejos y siguen sin cobro.
    const delMotor = await Promise.all(Array.from({ length: 100 }, () => f.avisoDeVenta({ reference: f.folio(), haceMs: 2 * HORA })))
    const reference = randomUUID()
    const delSdk = await f.avisoDeVenta({ reference, haceMs: HORA })
    const pago = await f.pago(reference)
    const los100 = () =>
      prisma.providerEventLog.findMany({ where: { id: { in: delMotor.map(a => a.id) } }, orderBy: { id: 'asc' }, take: 100 })
    const antes = await los100()
    expect(antes).toHaveLength(100)

    await delJob('reconcilePending')

    expect(await enlace(delSdk.id)).toEqual(ligadoA(pago.id))
    expect(await los100()).toEqual(antes)
  })
})

describe('la venta del motor por `/fast` y su aviso por el webhook', () => {
  const IP_DE_BLUMON = '3.132.184.158'
  /**
   * El cuerpo que manda la TPV a `/fast` por una venta del motor (Pago rápido, sin propina, registro en vivo), campo por campo
   * como su `buildFastPaymentRequest`; Gson omite los nulos (turno, cola, edad del intento, solicitud del POS). La operación sólo
   * viaja si cabe en Int (D5).
   */
  const cuerpoDeLaTpv = (folio: string, operacion: number | null) => ({
    venueId: f.venueId,
    amount: 2000,
    tip: 0,
    status: 'COMPLETED',
    method: 'CREDIT_CARD',
    source: 'AVOQADO_TPV',
    splitType: 'FULLPAYMENT',
    staffId: f.cajeroId,
    authorizationNumber: '123456',
    referenceNumber: folio,
    merchantAccountId: f.merchantId,
    blumonSerialNumber: f.crudo,
    maskedPan: '411111******1234',
    cardBrand: 'VISA',
    entryMode: 'CONTACTLESS',
    currency: 'MXN',
    isInternational: false,
    ...(operacion === null ? {} : { blumonOperationNumber: operacion }),
    deviceSerialNumber: `AVQD-${f.crudo}`,
    idempotencyKey: folio,
  })
  const cobrar = (folio: string, operacion: number | null) =>
    request(server)
      .post(`/api/v1/tpv/venues/${f.venueId}/fast`)
      .set('Authorization', `Bearer ${f.token()}`)
      .send(cuerpoDeLaTpv(folio, operacion))
      .then(r => r)
  const avisar = (aviso: blumon.BlumonWebhookPayload) =>
    request(server).post('/api/v1/webhooks/blumon/tpv').set('CF-Connecting-IP', IP_DE_BLUMON).send(aviso)
  /** Las búsquedas del emparejador del SDK en este negocio: para un aviso del motor, ninguna. */
  let tiras: unknown[]
  let espia: jest.SpyInstance
  beforeEach(() => {
    tiras = []
    const real = prisma.payment.findMany.bind(prisma.payment)
    espia = jest.spyOn(prisma.payment, 'findMany').mockImplementation(((args: { where?: any }) => {
      const w = args?.where
      if (w?.type?.not === 'REFUND' && w?.order?.venueId?.in?.includes(f.venueId)) tiras.push(w)
      return real(args as never)
    }) as never)
  })
  // Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
  afterEach(async () => {
    espia.mockRestore()
    await new Promise(listo => setTimeout(listo, 1500))
  })

  it.each([
    ['el /fast llega antes del aviso', false, true],
    ['el aviso llega antes del /fast', true, true],
    ['el /fast antes del aviso, con una operación que no cabe en Int', false, false],
    ['el aviso antes del /fast, con una operación que no cabe en Int', true, false],
  ])('%s: el receptor sólo lo guarda y la vuelta lo liga', async (_, avisoPrimero, cabeEnInt) => {
    const folio = f.folio()
    // El aviso de esa venta: el folio en `reference`, su operación y el serial de la afiliación con la que cobró el motor.
    const aviso = avisoAprobado(f.crudo, folio)
    if (!cabeEnInt) aviso.operationNumber = 2 ** 31 + Math.floor(Math.random() * 1_000_000)
    const registrar = async () => {
      const c = await cobrar(folio, cabeEnInt ? aviso.operationNumber! : null)
      expect(c.status).toBe(201)
      return c.body.data.id as string
    }
    const recibir = async () => {
      const a = await avisar(aviso)
      expect([a.status, a.body.action, a.body.paymentId]).toEqual([200, 'PENDING', undefined])
    }

    let pagoId: string
    if (avisoPrimero) {
      await recibir()
      pagoId = await registrar()
    } else {
      pagoId = await registrar()
      await recibir()
    }
    const { id } = await porLlave(blumon.buildBlumonEventId(aviso)!)
    await vuelta()

    expect(await enlace(id)).toEqual(ligadoA(pagoId))
    // A los 31 min y a las 25 h (sin el cobro, ahí sale la alerta de huérfano), la vuelta no hace nada.
    for (const edad of [31 * MIN, 25 * HORA]) {
      await mover(id, edad)
      await vuelta()
      expect(await enlace(id)).toEqual(ligadoA(pagoId))
    }
    expect(await casos(id)).toBe(0)
    expect(huerfanos(folio)).toEqual([])
    expect(tiras).toEqual([])
  })

  // De aquí sale el expediente de un contracargo: el criptograma (`arqc`) y la verificación sólo viven en el aviso de Blumon.
  it.each([
    ['por chip', { authentication: 'pin', arqc: '0123456789ABCDEF', aid: 'A0000000031010', cardType: 'DEBITO' }],
    ['sin contacto, sin `aid`', { authentication: 'signature', arqc: 'FEDCBA9876543210' }],
  ])('de una venta del motor se llega al aviso completo de Blumon: %s', async (_, evidencia) => {
    const folio = f.folio()
    const aviso = { ...avisoAprobado(f.crudo, folio), ...evidencia }
    const cobro = await cobrar(folio, aviso.operationNumber!)
    await avisar(aviso)
    await vuelta()

    const deLaVenta = await prisma.providerEventLog.findMany({ where: { paymentId: cobro.body.data.id }, select: { payload: true } })
    expect(deLaVenta).toEqual([{ payload: aviso }])
  })

  it('testigo: el mismo aviso SIN su cobro sí queda huérfano a las 24 h, y la prueba ve la alarma', async () => {
    const folio = f.folio()
    const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 25 * HORA })

    await vuelta()

    expect(await enlace(aviso.id)).toEqual({ status: 'ERROR', errorReason: 'ORPHANED', paymentId: null })
    expect(huerfanos(folio)).toHaveLength(1)
  })

  it.each([
    ['la terminal reportó el reverso', (folio: string) => f.reporte(folio, { descripcion: 'REVERSADA' })],
    ['Blumon avisó el reverso', (folio: string) => f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 7_654_321 })],
  ])('a las 24 h no suena por una venta que ya se reversó: %s', async (_, reversar) => {
    const folio = f.folio()
    await f.avisoDeVenta({ reference: folio, haceMs: 25 * HORA })
    await reversar(folio)

    await vuelta()

    expect(huerfanos(folio)).toEqual([])
  })

  it.each([
    ['con operación', true],
    ['sin operación, que sí alcanza el relleno de /fast', false],
  ])('el aviso llega MIENTRAS se registra (%s): espera su vuelta y queda UN enlace', async (_, conOperacion) => {
    const folio = f.folio()
    const aviso = avisoAprobado(f.crudo, folio)
    if (!conOperacion) delete aviso.operationNumber
    const relleno = jest.spyOn(blumon, 'reconcileWebhooksForPayment')
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    const cobro = enEspera(cobrar(folio, aviso.operationNumber ?? null))
    try {
      const pid = await aTiempo(aparcada.pid, 15_000, 'el /fast no llegó a su transacción')
      // La detenida es la que registra: ya escribió en "Payment" y nadie más ve ese cobro.
      const [{ escribio }] = await prisma.$queryRaw<{ escribio: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_locks l
          WHERE l.pid = ${pid} AND l.relation = '"Payment"'::regclass AND l.mode = 'RowExclusiveLock') AS escribio`
      expect(escribio).toBe(true)

      const a = await avisar(aviso)
      expect([a.status, a.body.action]).toEqual([200, 'PENDING'])
      const { id } = await porLlave(blumon.buildBlumonEventId(aviso)!)
      await vuelta()
      expect(await enlace(id)).toEqual(SIN_LIGAR)

      aparcada.soltar()
      const c = await cobro
      expect(c.status).toBe(201)
      const pagoId = c.body.data.id as string
      // El relleno que `/fast` lanza después de contestar ya terminó, y no lo ligó.
      await hasta(() => relleno.mock.results.length > 0)
      await relleno.mock.results[0].value
      expect(await enlace(id)).toEqual(SIN_LIGAR)

      await vuelta()
      expect(await enlace(id)).toEqual(ligadoA(pagoId))
      await mover(id, 31 * MIN)
      await vuelta()
      expect(await enlace(id)).toEqual(ligadoA(pagoId))
      expect(await prisma.providerEventLog.count({ where: { paymentId: pagoId } })).toBe(1)
      expect(await casos(id)).toBe(0)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
      await cobro.catch(() => undefined)
      relleno.mockRestore()
    }
  })
})

describe('`/fast` con el folio del motor como llave', () => {
  const cobrar = (folio: string) =>
    request(server).post(`/api/v1/tpv/venues/${f.venueId}/fast`).set('Authorization', `Bearer ${f.token()}`).send({
      venueId: f.venueId,
      amount: 2000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CREDIT_CARD',
      source: 'TPV',
      splitType: 'FULLPAYMENT',
      staffId: f.cajeroId,
      paidProductsId: [],
      currency: 'MXN',
      isInternational: false,
      authorizationNumber: '123456',
      referenceNumber: folio,
      idempotencyKey: folio,
      merchantAccountId: f.merchantId,
      blumonSerialNumber: f.crudo,
    })
  const cobros = (folio: string) =>
    prisma.payment.findMany({
      where: { venueId: f.venueId, referenceNumber: folio },
      select: { id: true, status: true, type: true },
      take: 5,
    })
  const es2xx = (status: number) => status >= 200 && status < 300
  // Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
  afterEach(() => new Promise(listo => setTimeout(listo, 1500)))

  it('el mismo folio dos veces ⇒ UN solo cobro, y las dos respuestas 2xx con ese cobro', async () => {
    const folio = f.folio()

    const a = await cobrar(folio)
    const b = await cobrar(folio)

    expect(a.status).toBe(201)
    expect(es2xx(b.status)).toBe(true)
    expect(b.body.data.id).toBe(a.body.data.id)
    expect(await cobros(folio)).toHaveLength(1)
  })

  it('los dos a la vez ⇒ UN solo cobro y dos 2xx con ese cobro', async () => {
    const folio = f.folio()

    const [a, b] = await Promise.all([cobrar(folio), cobrar(folio)])

    expect([es2xx(a.status), es2xx(b.status)]).toEqual([true, true])
    const [unico, ...mas] = await cobros(folio)
    expect(mas).toHaveLength(0)
    expect([a.body.data.id, b.body.data.id]).toEqual([unico.id, unico.id])
  })
})
