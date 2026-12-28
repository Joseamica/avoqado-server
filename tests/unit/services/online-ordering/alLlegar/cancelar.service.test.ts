// tests/unit/services/online-ordering/alLlegar/cancelar.service.test.ts
/**
 * Pedir sin caja prendida (spec §3.5 y §3.8): cancelar un pedido guardado (caja, panel, MCP o la clienta) y el seguimiento de la clienta
 * por las rutas públicas de hoy. Aquí: los desenlaces, los candados (los de «Ya llegó», en el mismo orden), la bitácora sólo del que
 * gana y el orden de lectura del seguimiento (primero la cuenta, luego el guardado, y si ya llegó, otra vez la cuenta). Las carreras
 * reales y las rutas con sus permisos viven en `tests/integration/online-ordering/alLlegar.seguimiento.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { NotFoundError } from '@/errors/AppError'

jest.mock('@/services/online-ordering/order.service', () => ({
  __esModule: true,
  getTrackingByToken: jest.fn(),
  lockKey: jest.fn(),
  lockAdmission: jest.fn(),
}))
jest.mock('@/services/online-ordering/transitions.service', () => ({ __esModule: true, cancelOnlineOrderByCustomer: jest.fn() }))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  exigirPinDeOperacionEnTx: jest.fn(),
  pinGastadoEnSuLlave: jest.fn(),
}))

import { getTrackingByToken, lockAdmission, lockKey } from '@/services/online-ordering/order.service'
import { cancelOnlineOrderByCustomer } from '@/services/online-ordering/transitions.service'
import { cancelarDesdeSeguimiento, cancelarGuardado, seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
import {
  AutorizacionNoSirveError,
  exigirPinDeOperacionEnTx,
  pinGastadoEnSuLlave,
} from '@/services/mobile/permission-override.mobile.service'

const VENUE = 'cmicancelar0venue00000001'
const GUARDADO = 'cmicancelar0guard00000001'
const STAFF = 'cmicancelar0staff00000001'
const P1 = 'cmicancelar0prod100000001'
const P2 = 'cmicancelar0prod200000001'
const M1 = 'cmicancelar0modif00000001'
const TOKEN = 't'.repeat(32)
const FOLIO = '042'
const AHORA = new Date('2026-12-03T16:00:00.000Z')
const VALE_HASTA = new Date('2026-12-04T03:00:00.000Z')
const ABRIMOS = new Date('2026-12-03T15:00:00.000Z')

const guardado = (extra: Record<string, unknown> = {}) => ({
  id: GUARDADO,
  venueId: VENUE,
  folio: FOLIO,
  trackingToken: TOKEN,
  idempotencyKey: 'g'.repeat(32),
  requestHash: 'h'.repeat(64),
  request: {
    items: [
      { productId: P1, quantity: 2, modifiers: [{ modifierId: M1, quantity: 2 }], note: 'sin cebolla' },
      { productId: P2, quantity: 1 },
    ],
    expectedTotal: '230.00',
    customer: { name: 'La clienta', phone: '+525500000001', email: null },
    note: null,
    channel: 'QR',
    whatsappConsent: false,
    beneficios: null,
  },
  total: new Prisma.Decimal('230.00'),
  verifiedPhone: '+525500000001',
  customerId: null,
  valeHasta: VALE_HASTA,
  abrimos: ABRIMOS,
  status: 'GUARDADO',
  orderId: null,
  llegoAt: null,
  cerradoAt: null,
  createdAt: AHORA,
  updatedAt: AHORA,
  ...extra,
})
const sinEscribir = () => {
  expect(prismaMock.onlineOrderGuardado.update).not.toHaveBeenCalled()
  expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
}
const cancelar = (extra: Partial<Parameters<typeof cancelarGuardado>[0]> = {}) =>
  cancelarGuardado({ venueId: VENUE, guardadoId: GUARDADO, por: 'CAJA', staffId: STAFF, now: AHORA, ...extra })

beforeEach(() => {
  for (const m of [
    getTrackingByToken,
    lockKey,
    lockAdmission,
    cancelOnlineOrderByCustomer,
    prismaMock.$queryRaw,
    prismaMock.onlineOrderGuardado.findFirst,
    prismaMock.onlineOrderGuardado.update,
    prismaMock.product.findMany,
    prismaMock.modifier.findMany,
    prismaMock.activityLog.create,
  ])
    (m as jest.Mock).mockReset()
  prismaMock.$queryRaw.mockResolvedValue([] as never)
  prismaMock.onlineOrderGuardado.update.mockResolvedValue({} as never)
  prismaMock.activityLog.create.mockResolvedValue({} as never)
})

describe('cancelarGuardado', () => {
  it('caja cancela un guardado vivo: CANCELADO con su cerradoAt y la bitácora con quién fue, bajo los candados de «Ya llegó»', async () => {
    const orden: string[] = []
    ;(lockKey as jest.Mock).mockImplementation(async (_tx, venueId, llave) => orden.push(`llave:${venueId}:${llave}`))
    ;(lockAdmission as jest.Mock).mockImplementation(async (_tx, venueId) => orden.push(`admision:${venueId}`))
    prismaMock.$queryRaw.mockImplementation((async () => {
      orden.push('fila')
      return []
    }) as never)
    prismaMock.onlineOrderGuardado.findFirst.mockImplementation((async () => {
      orden.push('lee')
      return guardado()
    }) as never)

    expect(await cancelar()).toEqual({ outcome: 'CANCELADO' })

    expect(orden).toEqual([`llave:${VENUE}:guardado:${GUARDADO}`, `admision:${VENUE}`, 'fila', 'lee'])
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith({ where: { id: GUARDADO, venueId: VENUE } })
    expect(prismaMock.onlineOrderGuardado.update).toHaveBeenCalledWith({
      where: { id: GUARDADO },
      data: { status: 'CANCELADO', cerradoAt: AHORA },
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: {
        action: 'ONLINE_ORDER_CANCELLED_BY_STAFF',
        entity: 'OnlineOrderGuardado',
        entityId: GUARDADO,
        staffId: STAFF,
        venueId: VENUE,
        data: { folio: FOLIO, por: 'CAJA' },
      },
    })
  })

  it('MCP: la procedencia (source y la app) va al final de los datos de la bitácora del que gana; el que repite no escribe', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as never)
    const procedencia = { source: 'customer-mcp', mcpClientId: 'app1' }
    expect(await cancelar({ por: 'MCP', procedencia })).toEqual({ outcome: 'CANCELADO' })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ staffId: STAFF, data: { folio: FOLIO, por: 'MCP', source: 'customer-mcp', mcpClientId: 'app1' } }),
    })

    prismaMock.activityLog.create.mockClear()
    prismaMock.onlineOrderGuardado.update.mockClear()
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'CANCELADO', cerradoAt: AHORA }) as never)
    expect(await cancelar({ por: 'MCP', procedencia })).toEqual({ outcome: 'CANCELADO' })
    sinEscribir()
  })

  it('caja cancela y repetir devuelve CANCELADO sin escribir otra vez', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'CANCELADO', cerradoAt: AHORA }) as never)
    expect(await cancelar()).toEqual({ outcome: 'CANCELADO' })
    sinEscribir()
  })

  it('cancelar uno que «Ya llegó» cerró sin convertir («cóbralo como venta nueva»): CANCELADO sin escribir', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(
      guardado({ status: 'CANCELADO', cerradoAt: AHORA, desenlaceDeCierre: { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' } }) as never,
    )
    expect(await cancelar()).toEqual({ outcome: 'CANCELADO' })
    sinEscribir()
  })

  it.each(['PANEL', 'MCP'] as const)('%s cancela: CANCELADO y la bitácora dice la puerta y la persona', async por => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as never)
    expect(await cancelar({ por })).toEqual({ outcome: 'CANCELADO' })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', staffId: STAFF, data: { folio: FOLIO, por } }),
    })
  })

  it('la clienta cancela por su token: CANCELADO_POR_CLIENTA, sin persona en la bitácora', async () => {
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce({ id: GUARDADO } as never) // la búsqueda del token, sin candado
      .mockResolvedValue(guardado() as never)
    const r = await cancelarGuardado({ venueId: VENUE, trackingToken: TOKEN, por: 'CLIENTA', staffId: STAFF, now: AHORA })
    expect(r).toEqual({ outcome: 'CANCELADO_POR_CLIENTA' })
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenNthCalledWith(1, {
      where: { trackingToken: TOKEN, venueId: VENUE },
      select: { id: true },
    })
    expect(prismaMock.onlineOrderGuardado.update).toHaveBeenCalledWith({
      where: { id: GUARDADO },
      data: { status: 'CANCELADO_POR_CLIENTA', cerradoAt: AHORA },
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER',
        staffId: null,
        data: { folio: FOLIO, por: 'CLIENTA' },
      }),
    })
  })

  it('la caja repite sobre uno que canceló la clienta: devuelve CANCELADO_POR_CLIENTA (el estado actual), sin escribir', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'CANCELADO_POR_CLIENTA' }) as never)
    expect(await cancelar()).toEqual({ outcome: 'CANCELADO_POR_CLIENTA' })
    sinEscribir()
  })

  it('ya llegó: YA_LLEGO sin escribir (el folio se cancela como hoy)', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'LLEGO', orderId: 'cmicancelar0order00000001' }) as never)
    expect(await cancelar()).toEqual({ outcome: 'YA_LLEGO' })
    sinEscribir()
  })

  it('vencido (valeHasta = ahora, sin que nadie lo marque): VENCIDO sin escribir', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ valeHasta: AHORA }) as never)
    expect(await cancelar()).toEqual({ outcome: 'VENCIDO' })
    sinEscribir()
  })

  it('el reloj se lee bajo el candado: sin `now`, un vale que vence antes de tomar la fila ya es VENCIDO', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ valeHasta: new Date(Date.now() - 1) }) as never)
    expect(await cancelar({ now: undefined })).toEqual({ outcome: 'VENCIDO' })
    sinEscribir()
  })

  it('no existe en esta sucursal (por id o por token): 404 GUARDADO_NOT_FOUND y no toma candados', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(null as never)
    await expect(cancelar()).rejects.toMatchObject({ statusCode: 404, code: 'GUARDADO_NOT_FOUND' })
    await expect(cancelarGuardado({ venueId: VENUE, trackingToken: TOKEN, por: 'CLIENTA', staffId: null })).rejects.toBeInstanceOf(
      NotFoundError,
    )
    expect(lockKey).toHaveBeenCalledTimes(1) // sólo el de id (la fila puede haberse ido); el del token ni lo intenta
    sinEscribir()
  })
})

describe('seguimientoPorToken (GET /orders/:trackingToken)', () => {
  const HOY = { venueId: VENUE, orderNumber: FOLIO, status: 'PENDING_ACCEPTANCE' }

  it('primero la cuenta (lo de hoy): no busca el guardado', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(HOY)
    expect(await seguimientoPorToken(VENUE, TOKEN)).toEqual({ hoy: HOY })
    expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
  })

  it('una cuenta de otra sucursal: null (404), sin buscar el guardado', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue({ ...HOY, venueId: 'otra' })
    expect(await seguimientoPorToken(VENUE, TOKEN)).toBeNull()
    expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
  })

  it('sin cuenta, el guardado de esta sucursal con sus renglones por nombre', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as never)
    prismaMock.product.findMany.mockResolvedValue([
      { id: P1, name: 'Flautas' },
      { id: P2, name: 'Gorditas' },
    ] as never)
    prismaMock.modifier.findMany.mockResolvedValue([{ id: M1, name: 'Verde' }] as never)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' } as never)

    expect(await seguimientoPorToken(VENUE, TOKEN, AHORA)).toEqual({
      guardado: {
        folio: FOLIO,
        status: 'GUARDADO',
        valeHasta: VALE_HASTA.toISOString(),
        abrimos: ABRIMOS.toISOString(),
        total: '230.00',
        lines: [
          { name: 'Flautas', quantity: 2, note: 'sin cebolla', modifiers: [{ name: 'Verde', quantity: 2 }] },
          { name: 'Gorditas', quantity: 1, note: null, modifiers: [] },
        ],
        venueTimezone: 'America/Tijuana',
      },
    })
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith({ where: { trackingToken: TOKEN, venueId: VENUE } })
    expect(prismaMock.product.findMany).toHaveBeenCalledWith({
      where: { id: { in: [P1, P2] }, venueId: VENUE },
      select: { id: true, name: true },
      take: 2,
    })
    expect(prismaMock.modifier.findMany).toHaveBeenCalledWith({
      where: { id: { in: [M1] }, group: { venueId: VENUE } },
      select: { id: true, name: true },
      take: 1,
    })
    // hz:a5bfc2b4:D1: la zona, con una sola lectura y sólo de esa columna.
    expect(prismaMock.venue.findUnique.mock.calls).toEqual([[{ where: { id: VENUE }, select: { timezone: true } }]])
  })

  it('un negocio sin zona: la de CDMX, como el seguimiento de una cuenta', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    prismaMock.modifier.findMany.mockResolvedValue([] as never)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: '' } as never)
    expect(await seguimientoPorToken(VENUE, TOKEN, AHORA)).toMatchObject({ guardado: { venueTimezone: 'America/Mexico_City' } })
  })

  it.each([
    ['vencido sin que nadie lo marque', 'VENCIDO', { valeHasta: AHORA }],
    ['cancelado por la caja', 'CANCELADO', { status: 'CANCELADO' }],
    ['cancelado por la clienta', 'CANCELADO', { status: 'CANCELADO_POR_CLIENTA' }],
  ])('%s: status %s', async (_c, status, extra) => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado(extra) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    prismaMock.modifier.findMany.mockResolvedValue([] as never)
    const r = await seguimientoPorToken(VENUE, TOKEN, AHORA)
    expect(r).toMatchObject({ guardado: { status } })
    // hz:a5bfc2b4:D1: sin nada pagado con su paquete, ni el campo ni la consulta.
    expect(r).not.toHaveProperty('guardado.beneficioRegresado')
    expect(prismaMock.creditTransaction.findFirst).not.toHaveBeenCalled()
  })

  it('un producto que ya no se encuentra: el renglón sigue, con nombre null', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as never)
    prismaMock.product.findMany.mockResolvedValue([{ id: P1, name: 'Flautas' }] as never)
    prismaMock.modifier.findMany.mockResolvedValue([] as never)
    const r = await seguimientoPorToken(VENUE, TOKEN, AHORA)
    expect(r && 'guardado' in r && r.guardado.lines.map(l => l.name)).toEqual(['Flautas', null])
  })

  it('ya llegó mientras se leía: vuelve a leer la cuenta y responde lo de hoy (nunca 404)', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(HOY)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'LLEGO' }) as never)
    expect(await seguimientoPorToken(VENUE, TOKEN, AHORA)).toEqual({ hoy: HOY })
    expect(getTrackingByToken).toHaveBeenCalledTimes(2)
  })

  it('ni cuenta ni guardado en esta sucursal: null (404)', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(null as never)
    expect(await seguimientoPorToken(VENUE, TOKEN)).toBeNull()
  })
})

describe('cancelarDesdeSeguimiento (POST /orders/:trackingToken/cancel)', () => {
  it('primero la cuenta (lo de hoy): si la encontró, no toca el guardado', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' })
    expect(await cancelarDesdeSeguimiento(VENUE, TOKEN, AHORA)).toEqual({ hoy: { outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' } })
    expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
  })

  it('sin cuenta: cancela el guardado como la clienta y responde su seguimiento', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'NOT_FOUND' })
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce({ id: GUARDADO } as never) // el token
      .mockResolvedValueOnce(guardado() as never) // bajo candado
      .mockResolvedValueOnce(guardado({ status: 'CANCELADO_POR_CLIENTA', cerradoAt: AHORA }) as never) // la vista
    prismaMock.product.findMany.mockResolvedValue([] as never)
    prismaMock.modifier.findMany.mockResolvedValue([] as never)
    const r = await cancelarDesdeSeguimiento(VENUE, TOKEN, AHORA)
    expect(r).toMatchObject({ guardado: { folio: FOLIO, status: 'CANCELADO' } })
    expect(prismaMock.onlineOrderGuardado.update).toHaveBeenCalledWith({
      where: { id: GUARDADO },
      data: { status: 'CANCELADO_POR_CLIENTA', cerradoAt: AHORA },
    })
  })

  it('el guardado ya llegó cuando el cancelador toma la fila: cancela el folio de hoy con el mismo token', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock)
      .mockResolvedValueOnce({ outcome: 'NOT_FOUND' })
      .mockResolvedValueOnce({ outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' })
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce({ id: GUARDADO } as never)
      .mockResolvedValue(guardado({ status: 'LLEGO' }) as never)
    expect(await cancelarDesdeSeguimiento(VENUE, TOKEN, AHORA)).toEqual({ hoy: { outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' } })
    expect(cancelOnlineOrderByCustomer).toHaveBeenNthCalledWith(2, { venueId: VENUE, trackingToken: TOKEN, now: AHORA })
    sinEscribir()
  })

  it('ni cuenta ni guardado: el NOT_FOUND de hoy (404)', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'NOT_FOUND' })
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(null as never)
    expect(await cancelarDesdeSeguimiento(VENUE, TOKEN, AHORA)).toEqual({ hoy: { outcome: 'NOT_FOUND' } })
    sinEscribir()
  })
})

describe('Permisos 4d-2 (hz:a3cf9914:D28): cancelar un guardado con el PIN de un gerente', () => {
  const a = {
    token: 'tok',
    llave: `pedido-guardado:cancelar:${GUARDADO}`,
    permisos: ['orders:cancel-unpaid'],
    pidio: 'sv',
    requerido: true,
  }
  const exigir = exigirPinDeOperacionEnTx as jest.Mock
  const gastado = pinGastadoEnSuLlave as jest.Mock
  beforeEach(() => {
    exigir.mockReset().mockResolvedValue('sv-gerente')
    gastado.mockReset().mockResolvedValue(false)
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado() as any)
  })

  it('el PIN se gasta en la transacción que cancela y la bitácora dice quién autorizó', async () => {
    gastado.mockResolvedValue(true) // recién gastado por esta misma petición: no es un reenvío
    await expect(cancelar({ autorizacion: a })).resolves.toEqual({ outcome: 'CANCELADO' })
    expect(exigir).toHaveBeenCalledWith(prismaMock, VENUE, a)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ONLINE_ORDER_CANCELLED_BY_STAFF',
        data: { folio: FOLIO, por: 'CAJA', autorizadoPor: 'sv-gerente' },
      }),
    })
  })

  it('si el PIN ya no sirve: sale su 403 sin cancelar', async () => {
    exigir.mockRejectedValue(new AutorizacionNoSirveError('NO_SIRVE'))
    await expect(cancelar({ autorizacion: a })).rejects.toBeInstanceOf(AutorizacionNoSirveError)
    expect(prismaMock.onlineOrderGuardado.update).not.toHaveBeenCalled()
  })

  it('con el permiso propio no se toca el PIN', async () => {
    await cancelar({ autorizacion: { ...a, requerido: false } })
    expect(exigir).not.toHaveBeenCalled()
  })

  it('el reenvío del mismo PIN sobre lo que ese PIN ya canceló: CANCELADO con aplicadoAqui, sin escribir', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'CANCELADO', cerradoAt: AHORA }) as any)
    gastado.mockResolvedValue(true)
    await expect(cancelar({ autorizacion: a })).resolves.toEqual({ outcome: 'CANCELADO', aplicadoAqui: true })
    expect(exigir).not.toHaveBeenCalled()
    sinEscribir()
  })
})
