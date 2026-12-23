/**
 * «Separar cuenta» sin red (hz:cf2c4372:D4, Task 8), contra PostgreSQL real: la cola entrega UN desenlace por llave (R6-6, R6-7).
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa es la Mesa 4 de `mesaSeparada` ($247.50): el mesero separó Refresco y Pozole. Su llave es el id local de la cuenta nueva: la
 * mande la llamada directa, la cola o las dos, se separa una vez y todos contestan lo mismo; un rechazo cierra la llave.
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { mergeOrders, splitOrderItems } from '@/services/mobile/order.mobile.service'
import {
  cerrarRechazoCon,
  dejarHuellaCon,
  processIntents,
  ReservaPerdida,
  type MarcaDeReserva,
  type SyncIntentAck,
  type SyncIntentInput,
} from '@/services/mobile/sync.mobile.service'
import { SEPARACION_YA_RECHAZADA } from '@/services/mobile/separarCuenta/desenlaceDeLaLlave'
import { tomarLlaveDeSeparar } from '@/services/mobile/separarCuenta/separarEnLaCola'
import {
  borrarLasMesas,
  dinero,
  directaLenta,
  hastaQueAlguienEspere,
  linea,
  mesa4,
  pausa,
  renglon,
  separarRefrescoYPozole,
} from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.setTimeout(120_000)

const APARATO = 'tableta-1'
const MARCA: MarcaDeReserva = { protocolo: 'huella-v1', retomable: true }
const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'
const QUITA_LOS_CARGOS = 'Quita los cobros por servicio antes de separar la cuenta.'
const RECHAZO_REPETIDO = 'El servidor ya había rechazado esta operación. Revisa la cuenta antes de repetirla.'

afterEach(() => jest.restoreAllMocks())
afterAll(borrarLasMesas)

type Mesa = Awaited<ReturnType<typeof mesa4>>

/** La Mesa 4 en un negocio de prueba (TRIAL: sin candados de plan), con los renglones que la tableta mandó sin red (`externalId`). */
async function mesa(opciones?: Parameters<typeof mesa4>[0]): Promise<Mesa & { llave: string }> {
  const m = await mesa4(opciones)
  await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
  for (const nombre of ['tacos', 'refresco', 'pozole'] as const) {
    await prisma.orderItem.update({ where: { id: m[nombre] }, data: { externalId: `sync:${m.orderId}:${nombre}` } })
  }
  return { ...m, llave: randomUUID() }
}

/** Lo que manda la tableta: por omisión, Refresco y Pozole con la llave de la mesa. */
const separar = (
  m: Mesa & { llave: string },
  {
    id = randomUUID(),
    itemRefs = [{ id: m.refresco }, { id: m.pozole }] as unknown[],
    payload = {},
    ...resto
  }: Partial<SyncIntentInput> & { itemRefs?: unknown[] } = {},
): SyncIntentInput => ({
  id,
  type: 'SPLIT_ORDER',
  payload: { orderId: m.orderId, itemRefs, newLocalOrderId: m.llave, ...payload },
  ...resto,
})

const subir = async (m: Mesa, intents: SyncIntentInput[], extra: Partial<Parameters<typeof processIntents>[0]> = {}) =>
  processIntents({ venueId: m.venueId, staffId: m.staffId, deviceId: APARATO, intents, authorizeIntent: () => true, ...extra })
const subirUno = async (m: Mesa, intent: SyncIntentInput, extra?: Partial<Parameters<typeof processIntents>[0]>): Promise<SyncIntentAck> =>
  (await subir(m, [intent], extra))[0]

const cuentas = (m: Mesa) =>
  prisma.order.findMany({
    where: { venueId: m.venueId, tableId: m.tableId },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
const separaciones = (m: Mesa) => prisma.separacionDeCuenta.findMany({ where: { venueId: m.venueId }, take: 10 })
const reserva = (m: Mesa, id: string) =>
  prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId: m.venueId, idempotencyKey: id } } })
const renglonesDe = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 20 })).map(r => r.id).sort()

/** El proceso murió hace 2 min: la reserva sigue abierta con lo que ya tenía guardado. */
const hace2Min = () => new Date(Date.now() - 120_000)
const reservaAbierta = (m: Mesa & { llave: string }, id: string, extra: Partial<Prisma.PosSyncIntentUncheckedCreateInput> = {}) =>
  prisma.posSyncIntent.create({
    data: {
      venueId: m.venueId,
      deviceId: APARATO,
      staffId: m.staffId,
      type: 'SPLIT_ORDER',
      idempotencyKey: id,
      status: 'PROCESSING',
      origenOrderId: m.orderId,
      localRefCreado: m.llave,
      resultJson: MARCA as unknown as Prisma.InputJsonValue,
      createdAt: hace2Min(),
      ...extra,
    },
  })

/** El POS le mandó los $247.50 a la terminal y todavía no contesta. */
const cobrandoEnLaTerminal = (m: Mesa) =>
  prisma.terminalPaymentRequest.create({
    data: {
      requestId: randomUUID(),
      venueId: m.venueId,
      terminalId: `t-${randomUUID()}`,
      status: 'PENDING',
      amountCents: 24750,
      orderId: m.orderId,
      expiresAt: new Date(Date.now() + 5 * 60_000),
    },
  })

/** Otra persona del negocio (mesero, sin permiso de tocar mesas ajenas). */
async function otraPersona(m: Mesa) {
  const s = await prisma.staff.create({
    data: { email: `${randomUUID()}@staff.test`, firstName: 'Otra', lastName: 'Persona', active: true },
  })
  await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: s.id, role: 'WAITER', active: true } })
  return s.id
}

/** La cuenta abierta de otra mesa del mismo negocio, con un Agua de $20. */
async function otraMesa(m: Mesa) {
  const mesaDos = await prisma.table.create({ data: { venueId: m.venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
  const otra = await prisma.order.create({
    data: {
      venueId: m.venueId,
      tableId: mesaDos.id,
      orderNumber: randomUUID(),
      servedById: m.staffId,
      subtotal: 20,
      taxAmount: 0,
      total: 20,
      remainingBalance: 20,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  await renglon(otra.id, 'Agua', 20, 0, 9)
  return otra.id
}

/** El proceso que ya separó dentro de su transacción y se detiene justo antes de dejar su huella. `error`: con qué terminó (null = bien). */
function separarLento(m: Mesa & { llave: string }, intent: SyncIntentInput, turno: Date) {
  const { espera: adentro, seguir: avisar } = pausa()
  const { espera, seguir } = pausa()
  const error = splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, {
    newLocalOrderId: m.llave,
    cola: { reserva: intent.id, cerrarRechazo: jest.fn() },
    dejarHuella: async (tx, huella) => {
      avisar()
      await espera
      await dejarHuellaCon(m.venueId, intent.id, turno, MARCA)(tx, huella)
    },
  }).then(
    () => null,
    (e: unknown) => e,
  )
  // Si termina antes de llegar ahí, que la prueba lo diga en vez de esperar para siempre.
  return { adentro: Promise.race([adentro, error.then(e => Promise.reject(e ?? new Error('terminó sin dejar huella')))]), seguir, error }
}
/** Como la tableta: un RETRY se vuelve a mandar igual. */
async function hastaElFinal(m: Mesa, intent: SyncIntentInput, primero: Promise<SyncIntentAck>) {
  let ack = await primero
  for (let i = 0; ack.status === 'RETRY' && i < 5; i += 1) ack = await subirUno(m, intent)
  return ack
}

describe('Una llave, un desenlace (R6-6)', () => {
  it('SPLIT_ORDER repetido con la misma llave: una separación y el mismo ack (toEqual)', async () => {
    const m = await mesa()
    const intent = separar(m)
    const primera = await subirUno(m, intent)
    expect(primera).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId, newLocalOrderId: m.llave } })
    expect(await subirUno(m, intent)).toEqual(primera)
    // Y el mismo toque encolado otra vez, con otra operación.
    const otra = separar(m)
    expect(await subirUno(m, otra)).toEqual({ ...primera, id: otra.id })

    expect(await cuentas(m)).toHaveLength(2)
    expect(await separaciones(m)).toHaveLength(1)
    expect(Number((await dinero(m.orderId)).total)).toBe(118.8)
    expect(Number((await dinero(String(primera.result!.createdOrderId))).total)).toBe(128.7)
  })

  it('la llamada directa y la cola con la misma llave: una separación; el ack de la cola trae createdOrderId de la directa', async () => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave })
    const [ack, detalles] = await subir(m, [
      separar(m),
      // Lo que sigue en el lote nombra la cuenta nueva por su id local.
      { id: randomUUID(), type: 'UPDATE_DETAILS', payload: { localOrderId: m.llave, name: 'Los del fondo' } },
    ])
    expect(ack).toMatchObject({ status: 'ACKED' })
    expect(ack.result).toEqual({
      orderId: m.orderId,
      sourceVersion: directa.source.version,
      createdOrderId: directa.created.id,
      createdOrderNumber: directa.created.orderNumber,
      createdVersion: directa.created.version,
      newLocalOrderId: m.llave,
    })
    expect(detalles).toMatchObject({ status: 'ACKED' })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: directa.created.id } })).customerName).toBe('Los del fondo')
    expect(await cuentas(m)).toHaveLength(2)

    // Al revés: la cola primero y la directa después reciben la misma cuenta.
    const n = await mesa()
    const cola = await subirUno(n, separar(n))
    const despues = await splitOrderItems(n.venueId, n.orderId, [n.refresco, n.pozole], n.staffId, { newLocalOrderId: n.llave })
    expect(despues.created.id).toBe(cola.result!.createdOrderId)
    expect(await cuentas(n)).toHaveLength(2)
  })

  it('la repetición con referencias locales (externalId) después de que otro aparato movió un renglón devuelve el ack original', async () => {
    const m = await mesa()
    const itemRefs = [{ externalId: `sync:${m.orderId}:refresco` }, { externalId: `sync:${m.orderId}:pozole` }]
    const primera = await subirUno(m, separar(m, { itemRefs }))
    expect(primera.status).toBe('ACKED')
    const nueva = String(primera.result!.createdOrderId)
    await splitOrderItems(m.venueId, nueva, [m.pozole], m.staffId)
    const otra = await subirUno(m, separar(m, { itemRefs }))
    expect(otra.result).toEqual(primera.result)
    // Un renglón que después se borró no la vuelve otra separación.
    await prisma.orderItem.delete({ where: { id: m.refresco } })
    expect((await subirUno(m, separar(m, { itemRefs }))).result).toEqual(primera.result)
    expect(await separaciones(m)).toHaveLength(2) // la suya y la del otro aparato
  })

  it('la misma llave con otro renglón: REJECTED SEPARAR_LLAVE_CON_OTROS_PRODUCTOS', async () => {
    const m = await mesa()
    await subirUno(m, separar(m))
    for (const itemRefs of [
      [{ id: m.refresco }],
      [{ id: m.refresco }, { id: m.tacos }],
      [{ externalId: `sync:${m.orderId}:tacos` }, { externalId: `sync:${m.orderId}:pozole` }],
    ]) {
      expect(await subirUno(m, separar(m, { itemRefs }))).toMatchObject({
        status: 'REJECTED',
        errorCode: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS',
      })
    }
    expect(await cuentas(m)).toHaveLength(2)
    expect(await renglonesDe(m.orderId)).toEqual([m.tacos])
  })

  it('una referencia que no se puede leer: se rechaza completa, no se separa sólo lo que sí se entiende', async () => {
    const m = await mesa()
    for (const mala of [{}, { id: 7 }, { id: '' }, '', null]) {
      const ack = await subirUno(m, separar(m, { itemRefs: [{ id: m.refresco }, mala] }))
      expect({ mala, ack }).toMatchObject({ mala, ack: { status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' } })
      expect(await cuentas(m)).toHaveLength(1)
      m.llave = randomUUID() // el rechazo cerró la anterior
    }
    // Con la llave de una separación ya hecha, tampoco se contesta que es la misma.
    expect((await subirUno(m, separar(m))).status).toBe('ACKED')
    expect(await subirUno(m, separar(m, { itemRefs: [{ id: m.refresco }, { id: m.pozole }, {}] }))).toMatchObject({
      status: 'REJECTED',
      errorCode: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS',
    })
  })

  it('un externalId que está en dos cuentas: gana la fila de la cuenta que se separa; sin ella, ITEMS_NOT_RESOLVED (8-c)', async () => {
    const m = await mesa()
    const ajenas = await Promise.all(
      [0, 1].map(() =>
        prisma.order.create({ data: { venueId: m.venueId, orderNumber: randomUUID(), subtotal: 0, taxAmount: 0, total: 0 } }),
      ),
    )
    for (const o of ajenas) {
      await renglon(o.id, 'Pozole', 90, 0, 9, { externalId: `sync:${m.orderId}:pozole` })
      await renglon(o.id, 'Agua', 20, 0, 9, { externalId: `sync:${m.orderId}:agua` })
    }
    const dudosa = { ...separar(m, { itemRefs: [{ externalId: `sync:${m.orderId}:agua` }] }) }
    dudosa.payload = { ...dudosa.payload, newLocalOrderId: randomUUID() }
    expect(await subirUno(m, dudosa)).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    const ack = await subirUno(m, separar(m, { itemRefs: [{ externalId: `sync:${m.orderId}:pozole` }] }))
    expect(ack.status).toBe('ACKED')
    expect(await renglonesDe(String(ack.result!.createdOrderId))).toEqual([m.pozole])
  })

  it('otra operación con la misma llave todavía en curso: RETRY SEPARAR_EN_CURSO, sin separar ni cerrar nada (8-b)', async () => {
    const m = await mesa()
    const enCurso = randomUUID()
    await reservaAbierta(m, enCurso, { createdAt: new Date() })
    const otra = separar(m)
    expect(await subirUno(m, otra)).toMatchObject({ status: 'RETRY', errorCode: 'SEPARAR_EN_CURSO' })
    expect(await reserva(m, otra.id)).toBeNull()
    expect(await reserva(m, enCurso)).toMatchObject({ status: 'PROCESSING' })
    // La llamada directa sigue contestando 409.
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'SEPARAR_EN_CURSO' })
    expect(await cuentas(m)).toHaveLength(1)
  })

  it('la mesa cambió de mesero después de separar: la repetición trae el ack original, no TABLE_OWNED_BY_OTHER (8-d)', async () => {
    const m = await mesa()
    const mesero = await otraPersona(m)
    await prisma.order.update({ where: { id: m.orderId }, data: { servedById: mesero } })
    await prisma.venueSettings.create({ data: { venueId: m.venueId, enforceTableOwnership: true } })
    const primera = await subirUno(m, separar(m), { staffId: mesero })
    expect(primera.status).toBe('ACKED')
    await prisma.order.update({ where: { id: m.orderId }, data: { servedById: m.staffId } })
    expect((await subirUno(m, separar(m), { staffId: mesero })).result).toEqual(primera.result)
  })
})

describe('Un rechazo cierra la llave', () => {
  it('un rechazo de negocio deja la reserva REJECTED en la misma transacción', async () => {
    // Todo en cortesía y un servicio automático de monto fijo (8-m): por la cola también dice qué quitar.
    const m = await mesa({ conCupon: false })
    await prisma.orderServiceCharge.updateMany({ where: { orderId: m.orderId }, data: { type: 'FIXED_AMOUNT', value: 30, amount: 30 } })
    await prisma.orderItem.updateMany({ where: { orderId: m.orderId }, data: { isCortesia: true } })
    // Con la separación sola, sin la cola que después cerraría la reserva por fuera: lo que quede lo escribió su transacción.
    const intent = separar(m)
    const { createdAt: turno } = await reservaAbierta(m, intent.id)
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, {
        newLocalOrderId: m.llave,
        cola: { reserva: intent.id, cerrarRechazo: cerrarRechazoCon(m.venueId, intent.id, turno) },
      }),
    ).rejects.toMatchObject({ message: QUITA_LOS_CARGOS })
    expect(await reserva(m, intent.id)).toMatchObject({ status: 'REJECTED', localRefCreado: m.llave, origenOrderId: m.orderId })
    expect(await subirUno(m, separar({ ...m, llave: randomUUID() }))).toMatchObject({ status: 'REJECTED', message: QUITA_LOS_CARGOS })
    expect(await cuentas(m)).toHaveLength(1)
    expect(await renglonesDe(m.orderId)).toHaveLength(3)
    // Nadie la aplica después.
    await prisma.orderServiceCharge.deleteMany({ where: { orderId: m.orderId } })
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave }),
    ).rejects.toMatchObject({ statusCode: 409, message: SEPARACION_YA_RECHAZADA })
  })

  it('el primer rechazo trae su texto y el repetido el genérico; los dos, los mismos details (8-g)', async () => {
    const m = await mesa({ conCupon: false })
    await prisma.order.update({ where: { id: m.orderId }, data: { discountAmount: 25, total: 250, remainingBalance: 250 } })
    const intent = separar(m)
    expect(await subirUno(m, intent)).toMatchObject({ status: 'REJECTED', message: QUITA_LOS_DESCUENTOS })
    expect(await subirUno(m, intent)).toMatchObject({ status: 'REJECTED', message: RECHAZO_REPETIDO })

    const n = await mesa()
    const hecha = await splitOrderItems(n.venueId, n.orderId, [n.refresco], n.staffId, { newLocalOrderId: n.llave })
    const conOtros = separar(n)
    const primero = await subirUno(n, conOtros)
    expect(primero).toMatchObject({ errorCode: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS', details: { newOrderId: hecha.created.id } })
    expect((await subirUno(n, conOtros)).details).toEqual(primero.details)
  })

  it('con la terminal cobrando esa cuenta se espera (RETRY): la llave no se cierra y después sí se separa', async () => {
    const m = await mesa()
    const solicitud = await cobrandoEnLaTerminal(m)
    const intent = separar(m)
    expect(await subirUno(m, intent)).toMatchObject({ status: 'RETRY', errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    expect(await reserva(m, intent.id)).toBeNull()
    await prisma.terminalPaymentRequest.delete({ where: { id: solicitud.id } })
    expect((await subirUno(m, intent)).status).toBe('ACKED')
    expect(await cuentas(m)).toHaveLength(2)
  })

  it('si la app pide no esperar a la terminal, se rechaza y la llave se cierra: la petición que llega tarde ya no separa la cuenta', async () => {
    const m = await mesa()
    const solicitud = await cobrandoEnLaTerminal(m)
    const espera = await subirUno(m, separar(m))
    expect(espera).toMatchObject({ status: 'RETRY', errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    const sinEsperar = separar(m, { payload: { rechazarSiCobraLaTerminal: true } })
    expect(await subirUno(m, sinEsperar)).toEqual({ ...espera, id: sinEsperar.id, status: 'REJECTED' })

    await prisma.terminalPaymentRequest.delete({ where: { id: solicitud.id } })
    expect(await subirUno(m, sinEsperar)).toMatchObject({ status: 'REJECTED', errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave }),
    ).rejects.toMatchObject({ message: SEPARACION_YA_RECHAZADA })
    expect(await cuentas(m)).toHaveLength(1)
    // El efectivo que ya se cobró con esa llave cae en la original.
    const efectivo: SyncIntentInput = { id: randomUUID(), type: 'PAY_CASH', payload: { localOrderId: m.llave, amountCents: 12_870 } }
    expect(await subirUno(m, efectivo)).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
  })

  it('un renglón repetido se rechaza con SPLIT_DUPLICATE_ITEM_IDS', async () => {
    const m = await mesa()
    expect(await subirUno(m, separar(m, { itemRefs: [{ id: m.pozole }, { id: m.pozole }] }))).toMatchObject({
      status: 'REJECTED',
      errorCode: 'SPLIT_DUPLICATE_ITEM_IDS',
    })
    expect(await cuentas(m)).toHaveLength(1)
  })
})

describe('El proceso muere o pierde su turno (R6-7)', () => {
  it('el proceso muere después de commitear: la retoma por huella contesta el ack de la separación, no OUTCOME_UNKNOWN', async () => {
    const m = await mesa()
    const intent = separar(m)
    jest.spyOn(prisma.posSyncIntent, 'updateMany').mockRejectedValueOnce(new Error('se cayó antes de cerrar'))
    const primera = await subirUno(m, intent)
    expect(primera.status).toBe('ACKED')
    const [hecha] = await separaciones(m)
    expect(await reserva(m, intent.id)).toMatchObject({
      status: 'PROCESSING',
      resultJson: { ...MARCA, huella: { orderId: m.orderId, separacionId: hecha.id } },
    })
    await prisma.posSyncIntent.updateMany({ where: { venueId: m.venueId, idempotencyKey: intent.id }, data: { createdAt: hace2Min() } })

    expect(await subirUno(m, intent)).toEqual(primera)
    expect(await reserva(m, intent.id)).toMatchObject({ status: 'ACKED' })
    expect(await separaciones(m)).toHaveLength(1)
  })

  it('el proceso murió antes de commitear: la retoma separa una vez', async () => {
    const m = await mesa()
    const intent = separar(m)
    await reservaAbierta(m, intent.id)
    expect(await subirUno(m, intent)).toMatchObject({ status: 'ACKED' })
    expect(await cuentas(m)).toHaveLength(2)
  })

  it('ACTOR_MISMATCH o sin permiso con la separación ya hecha: ack, no REJECTED', async () => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave })
    const deOtra = separar(m, { staffId: await otraPersona(m) })
    expect(await subirUno(m, deOtra)).toMatchObject({ status: 'ACKED', result: { createdOrderId: directa.created.id } })
    expect(await subirUno(m, separar(m), { authorizeIntent: () => false })).toMatchObject({
      status: 'ACKED',
      result: { createdOrderId: directa.created.id },
    })
    // Con otros productos no es la misma: el rechazo de siempre.
    expect(await subirUno(m, separar(m, { staffId: deOtra.staffId, itemRefs: [{ id: m.tacos }] }))).toMatchObject({
      status: 'REJECTED',
      errorCode: 'ACTOR_MISMATCH',
    })
    // Y sin separación hecha, también.
    const n = await mesa()
    expect(await subirUno(n, separar(n), { authorizeIntent: () => false })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await cuentas(n)).toHaveLength(1)
  })

  it('separación interrumpida que retoma otra persona del mismo aparato: REJECTED y la reserva queda cerrada (8-h)', async () => {
    for (const [errorCode, quien] of [
      ['ACTOR_MISMATCH', async (m: Mesa) => ({ staffId: await otraPersona(m) })],
      ['PERMISSION_DENIED', async () => ({ authorizeIntent: () => false })],
    ] as const) {
      const m = await mesa()
      const intent = separar(m)
      await reservaAbierta(m, intent.id)
      expect(await subirUno(m, intent, await quien(m))).toMatchObject({ status: 'REJECTED', errorCode })
      expect(await reserva(m, intent.id)).toMatchObject({ status: 'REJECTED', errorCode })
      await expect(
        splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave }),
      ).rejects.toMatchObject({ statusCode: 409, code: errorCode })
      expect(await cuentas(m)).toHaveLength(1)
    }
  })

  it('la misma retoma con la separación ya hecha contesta su ack y la cierra; desde otro aparato no se toca la reserva (8-h, 9-f)', async () => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave })
    const intent = separar(m)
    await reservaAbierta(m, intent.id)
    expect(await subirUno(m, intent, { staffId: await otraPersona(m) })).toMatchObject({
      status: 'ACKED',
      result: { createdOrderId: directa.created.id },
    })
    expect(await reserva(m, intent.id)).toMatchObject({
      status: 'ACKED',
      errorCode: null,
      resultJson: { createdOrderId: directa.created.id, newLocalOrderId: m.llave },
    })
    // Lo que sigue en otro envío nombra la cuenta nueva por su llave: la encuentra por esa fila.
    const ronda = { id: randomUUID(), type: 'ADD_ITEMS' as const, payload: { localOrderId: m.llave, items: [linea('Café', 35)] } }
    expect(await subirUno(m, ronda)).toMatchObject({ status: 'ACKED', result: { orderId: directa.created.id } })

    const n = await mesa()
    const ajeno = separar(n)
    await reservaAbierta(n, ajeno.id)
    expect(await subirUno(n, ajeno, { deviceId: 'tableta-2' })).toMatchObject({ status: 'REJECTED', errorCode: 'ACTOR_MISMATCH' })
    expect(await reserva(n, ajeno.id)).toMatchObject({ status: 'PROCESSING', resultJson: MARCA })
  })

  it('un ejecutor lento que perdió su turno revierte: queda una sola separación', async () => {
    const m = await mesa()
    const intent = separar(m)
    const lento = separarLento(m, intent, (await reservaAbierta(m, intent.id)).createdAt)
    await lento.adentro
    // La tableta la vuelve a mandar: otro proceso toma el turno y espera la llave.
    const retoma = subirUno(m, intent)
    await hastaQueAlguienEspere()
    lento.seguir()

    expect(await lento.error).toBeInstanceOf(ReservaPerdida)
    const ack = await hastaElFinal(m, intent, retoma)
    expect(ack.status).toBe('ACKED')
    expect(await cuentas(m)).toHaveLength(2)
    expect((await separaciones(m)).map(s => s.newOrderId)).toEqual([ack.result!.createdOrderId])
  })

  it('el ejecutor lento termina mientras otra persona del aparato la reenvía: se contesta esa separación (8-h)', async () => {
    const m = await mesa()
    const intent = separar(m)
    const lento = separarLento(m, intent, (await reservaAbierta(m, intent.id)).createdAt)
    await lento.adentro
    const reenvio = subirUno(m, intent, { staffId: await otraPersona(m) })
    await hastaQueAlguienEspere()
    lento.seguir()

    expect(await lento.error).toBeNull()
    const [hecha] = await separaciones(m)
    expect(await reenvio).toMatchObject({ status: 'ACKED', result: { createdOrderId: hecha.newOrderId } })
    expect(await cuentas(m)).toHaveLength(2)
  })

  it.each([
    ['otra persona', async (m: Mesa) => ({ staffId: await otraPersona(m) })],
    [
      'la mesa es de otro mesero',
      async (m: Mesa) => {
        await prisma.venueSettings.create({ data: { venueId: m.venueId, enforceTableOwnership: true } })
        return { staffId: await otraPersona(m) }
      },
    ],
  ])(
    'la directa va a media transacción y la cola se rechaza por %s: espera la llave y contesta esa separación (9-f)',
    async (por, quien) => {
      const m = await mesa()
      const extra = await quien(m)
      const { adentro, seguir, directa } = directaLenta(m, { newLocalOrderId: m.llave })
      await adentro
      // «Otra persona»: el toque es de quien separó y lo sube la siguiente en la tableta. La mesa ajena la rechaza ya aplicando.
      const intent = separar(m, por === 'otra persona' ? { staffId: m.staffId } : {})
      const cola = subirUno(m, intent, extra)
      await hastaQueAlguienEspere()
      seguir()

      const { newOrder } = await directa
      expect(await cola).toMatchObject({ status: 'ACKED', result: { createdOrderId: newOrder.id, newLocalOrderId: m.llave } })
      expect(await reserva(m, intent.id)).toMatchObject({ status: 'ACKED', errorCode: null })
      expect(await cuentas(m)).toHaveLength(2)
    },
  )

  it('un rechazo que perdió su turno no cierra la reserva de quien la retomó', async () => {
    const m = await mesa({ conCupon: false })
    await prisma.order.update({ where: { id: m.orderId }, data: { discountAmount: 25, total: 250, remainingBalance: 250 } })
    const { espera, seguir } = pausa()
    const conLaLlave = prisma.$transaction(
      async tx => {
        await tomarLlaveDeSeparar(tx, m.venueId, m.llave)
        await espera
      },
      { timeout: 30_000 },
    )
    const intent = separar(m)
    const cola = subirUno(m, intent)
    await hastaQueAlguienEspere()
    const otroTurno = new Date(Date.now() + 1)
    await prisma.posSyncIntent.updateMany({ where: { venueId: m.venueId, idempotencyKey: intent.id }, data: { createdAt: otroTurno } })
    seguir()
    await conLaLlave

    expect(await cola).toMatchObject({ status: 'RETRY', errorCode: 'INTENT_IN_PROGRESS' })
    expect(await reserva(m, intent.id)).toMatchObject({ status: 'PROCESSING', createdAt: otroTurno, resultJson: MARCA })
  })
})

describe('La directa sin llave y la cola con llave (8-l)', () => {
  it('se perdió la respuesta de la directa: la cola encuentra su pareja, sin tercera cuenta, y le pone la llave', async () => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.pozole, m.refresco], m.staffId)
    const itemRefs = [{ externalId: `sync:${m.orderId}:refresco` }, { id: m.pozole }]
    const ack = await subirUno(m, separar(m, { itemRefs }))
    expect(ack).toMatchObject({
      status: 'ACKED',
      result: { orderId: m.orderId, sourceVersion: directa.source.version, createdOrderId: directa.created.id, newLocalOrderId: m.llave },
    })
    expect(await cuentas(m)).toHaveLength(2)
    expect((await separaciones(m)).map(s => s.newLocalOrderId)).toEqual([m.llave])
    // Ya es su llave: repetirla contesta lo mismo.
    expect((await subirUno(m, separar(m, { itemRefs }))).result).toEqual(ack.result)
  })

  it('otro aparato separó sólo el Refresco: sigue ITEMS_NOT_RESOLVED', async () => {
    const m = await mesa()
    await splitOrderItems(m.venueId, m.orderId, [m.refresco], m.staffId)
    const intent = separar(m)
    expect(await subirUno(m, intent)).toMatchObject({
      status: 'REJECTED',
      errorCode: 'ITEMS_NOT_RESOLVED',
      message:
        'No se pudieron identificar todos los productos a separar (pudieron eliminarse o moverse). ' +
        'Revisa la cuenta y vuelve a separarla manualmente.',
    })
    expect(await reserva(m, intent.id)).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    expect(await cuentas(m)).toHaveLength(2)
    expect((await separaciones(m)).map(s => s.newLocalOrderId)).toEqual([null])
  })

  it('separada y deshecha: la cola separa de nuevo, no adopta la deshecha', async () => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)
    await mergeOrders(m.venueId, m.orderId, directa.created.id, m.staffId, { porCuenta: true, deshacerSeparacion: true })
    const ack = await subirUno(m, separar(m))
    expect(ack.status).toBe('ACKED')
    expect(ack.result!.createdOrderId).not.toBe(directa.created.id)
    expect(await renglonesDe(String(ack.result!.createdOrderId))).toEqual([m.refresco, m.pozole].sort())
    expect((await separaciones(m)).filter(s => s.deshechaAt).map(s => s.newLocalOrderId)).toEqual([null])

    // Y si después de deshacerla otro aparato ya se llevó lo mismo con su llave, la deshecha tampoco sirve de respuesta.
    const n = await mesa()
    const primera = await splitOrderItems(n.venueId, n.orderId, [n.refresco, n.pozole], n.staffId)
    await mergeOrders(n.venueId, n.orderId, primera.created.id, n.staffId, { porCuenta: true, deshacerSeparacion: true })
    await splitOrderItems(n.venueId, n.orderId, [n.refresco, n.pozole], n.staffId, { newLocalOrderId: randomUUID() })
    expect(await subirUno(n, separar(n))).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
  })

  it.each([
    [
      'ya se juntó con otra mesa',
      async (m: Mesa, nueva: string) => void (await mergeOrders(m.venueId, await otraMesa(m), nueva, m.staffId)),
    ],
    [
      'se canceló',
      async (_m: Mesa, nueva: string) => void (await prisma.order.update({ where: { id: nueva }, data: { status: 'CANCELLED' } })),
    ],
  ])('la cuenta nueva %s: no se adopta, ITEMS_NOT_RESOLVED (9-g)', async (_que, despues) => {
    const m = await mesa()
    const directa = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)
    await despues(m, directa.created.id)
    const intent = separar(m)
    expect(await subirUno(m, intent)).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    expect(await reserva(m, intent.id)).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    expect((await separaciones(m)).map(s => s.newLocalOrderId)).toEqual([null])
  })

  it.each([
    ['sin llave (las apps de hoy)', false],
    ['con la misma llave', true],
  ])('directa %s y cola a la vez: una sola pareja y ningún rechazo', async (_quien, conLlave) => {
    const m = await mesa()
    const { adentro, seguir, directa } = directaLenta(m, conLlave ? { newLocalOrderId: m.llave } : {})
    await adentro
    const intent = separar(m)
    const cola = subirUno(m, intent)
    await hastaQueAlguienEspere()
    seguir()

    const { newOrder } = await directa
    const ack = await hastaElFinal(m, intent, cola)
    expect(ack).toMatchObject({ status: 'ACKED', result: { createdOrderId: newOrder.id, newLocalOrderId: m.llave } })
    expect(await cuentas(m)).toHaveLength(2)
    expect((await separaciones(m)).map(s => s.newLocalOrderId)).toEqual([m.llave])
  })
})

describe('Lo que la reserva guarda al nacer', () => {
  it('SPLIT_ORDER con orderId directo guarda origenOrderId; sin orderId ni localOrderId: INVALID_PAYLOAD', async () => {
    const m = await mesa()
    const directo = separar(m)
    await subirUno(m, directo)
    expect(await reserva(m, directo.id)).toMatchObject({ origenOrderId: m.orderId, localRef: null, localRefCreado: m.llave })

    // Con la referencia local de la original (una mesa abierta sin red).
    const n = await mesa()
    const local = randomUUID()
    await prisma.posSyncIntent.create({
      data: {
        venueId: n.venueId,
        deviceId: APARATO,
        type: 'OPEN_TABLE',
        idempotencyKey: randomUUID(),
        localRef: local,
        status: 'ACKED',
        resultJson: { orderId: n.orderId },
      },
    })
    const porLocal = separar(n, { payload: { orderId: undefined, localOrderId: local } })
    expect(await subirUno(n, porLocal)).toMatchObject({ status: 'ACKED' })
    expect(await reserva(n, porLocal.id)).toMatchObject({ origenOrderId: null, localRef: local, localRefCreado: n.llave })

    const sinOrigen = separar(n, { payload: { orderId: undefined, newLocalOrderId: randomUUID() } })
    expect(await subirUno(n, sinOrigen)).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
  })

  it('una llave que no sirve: REJECTED SEPARAR_LLAVE_INVALIDA y no se guarda; sin llave, como hoy (8-i)', async () => {
    const m = await mesa()
    for (const mala of ['corta', 'x'.repeat(65), 7]) {
      const intent = separar(m, { payload: { newLocalOrderId: mala } })
      expect(await subirUno(m, intent)).toMatchObject({ status: 'REJECTED', errorCode: 'SEPARAR_LLAVE_INVALIDA' })
      expect(await reserva(m, intent.id)).toMatchObject({ status: 'REJECTED', localRefCreado: null })
    }
    expect(await cuentas(m)).toHaveLength(1)

    const sinLlave = separar(m, { payload: { newLocalOrderId: undefined } })
    const updateMany = jest.spyOn(prisma.posSyncIntent, 'updateMany').mockRejectedValueOnce(new Error('se cayó antes de cerrar'))
    const ack = await subirUno(m, sinLlave)
    updateMany.mockRestore()
    expect(ack.status).toBe('ACKED')
    expect(ack.result).not.toHaveProperty('newLocalOrderId')
    // Sin llave no hay huella ni retoma.
    expect(await reserva(m, sinLlave.id)).toMatchObject({ status: 'PROCESSING', localRefCreado: null, resultJson: null })
  })

  it('separar otra vez una parte, con su propia llave, no toca el desenlace de la primera', async () => {
    const m = await mesa()
    const nueva = await separarRefrescoYPozole(m)
    const ack = await subirUno(m, separar(m, { itemRefs: [{ id: m.pozole }], payload: { orderId: nueva } }))
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
    expect(await cuentas(m)).toHaveLength(3)
  })
})
