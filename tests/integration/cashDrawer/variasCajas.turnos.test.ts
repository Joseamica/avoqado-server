/**
 * Varias cajas (hz:de3ca3e4:D1, Task 4) contra Postgres REAL: cada caja tiene su turno. La orden, el cobro, la pantalla de la TPV, la
 * PC de la máquina de efectivo y la pareja turno ↔ gaveta usan el turno de LA caja que toca, nunca «el del negocio».
 *
 * Corre dentro de un contexto de petición (`runWithContext`), como lo abre `requestLogger`. El aparato se reconoce por su serial; para
 * que su caja cuente, la prueba sube `VERSION_MINIMA_VARIAS_CAJAS` de su tipo (hoy todas en null = todo a la principal).
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma, StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { cerrarTurnoDeCaja, turnoDeLaCajaDelAparatoAhora } from '@/services/shared/turnoDeCaja'
import { claimShiftForCapturedPayment } from '@/services/shared/paymentShiftClaim'
import { createOrder } from '@/services/tpv/order.tpv.service'
import { closeShiftForVenue, getCurrentShift } from '@/services/tpv/shift.tpv.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { createOrderWithItems, payCashOrder } from '@/services/mobile/order.mobile.service'
import { initiateCryptoPayment, processWebhook } from '@/services/b4bit/b4bit.service'

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const VERSION = 900
const minimasOriginales = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeAll(() => {
  VERSION_MINIMA_VARIAS_CAJAS.TPV_ANDROID = 1
  VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
  VERSION_MINIMA_VARIAS_CAJAS.POS_DESKTOP = 1
})
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, minimasOriginales))

const hace = (min: number) => new Date(Date.now() - min * 60_000)

/** Un negocio con la principal y «Barra», cada una con su turno y su gaveta abiertos y ligados. Sin limpieza: la base se borra. */
async function negocio({ conGavetas = true }: { conGavetas?: boolean } = {}) {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Turnos ${s}`, email: `turnos-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Turnos ${s}`, slug: `turnos-${s}`, seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `turnos-${s}@staff.test`, firstName: 'Caja', lastName: 'Turnos', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barra = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id

  // 🔴 La principal abre DESPUÉS que Barra: un lector que todavía buscara «el más reciente del negocio» daría la principal donde toca
  // Barra, y la prueba lo vería (con el orden al revés, el lector viejo acertaba por casualidad).
  const abrir = async (cashRegisterId: string | null, minutos: number) => {
    const turno = (await prisma.shift.create({ data: { venueId, staffId, startTime: hace(minutos), status: 'OPEN', cashRegisterId } })).id
    const gaveta = conGavetas
      ? (
          await prisma.cashDrawerSession.create({
            data: {
              venueId,
              cashRegisterId,
              shiftId: turno,
              openedByStaffId: staffId,
              openedByName: 'Caja',
              openedAt: hace(minutos),
              status: 'OPEN',
              startingAmount: new Prisma.Decimal(500),
            },
          })
        ).id
      : null
    return { turno, gaveta }
  }
  const deBarra = await abrir(barra, 60)
  const principal = await abrir(null, 30)

  /** Un aparato con su caja: «Barra», la principal o ninguna. */
  const aparato = async (tipo: 'TPV_ANDROID' | 'POS_ANDROID' | 'POS_DESKTOP', caja: 'BARRA' | 'PRINCIPAL' | 'NINGUNA') => {
    const serialNumber = `SER-${randomUUID().slice(0, 12)}`
    await prisma.terminal.create({
      data: {
        venueId,
        serialNumber,
        name: `${tipo} ${caja}`,
        type: tipo,
        cashRegisterId: caja === 'BARRA' ? barra : null,
        sinCaja: caja === 'NINGUNA',
      },
    })
    return serialNumber
  }
  return { venueId, staffId, barra, principal, deBarra, aparato }
}

/** Corre `fn` como una petición del aparato `serial` (su app ya entiende las varias cajas). */
const desde = <T>(serial: string | null, fn: () => Promise<T>) =>
  runWithContext(
    {
      correlationId: randomUUID(),
      source: 'http',
      entrypoint: 'POST /api/v1/prueba',
      ...(serial ? { terminalSerial: serial, cliente: { versionCode: VERSION } } : {}),
    },
    fn,
  )

const cuenta = (venueId: string, staffId: string, total: number, shiftId: string | null = null) =>
  prisma.order.create({
    data: {
      venueId,
      shiftId,
      orderNumber: `T-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(total),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
      createdById: staffId,
    },
  })

const turno = (id: string) => prisma.shift.findUniqueOrThrow({ where: { id } })
const gaveta = (id: string) => prisma.cashDrawerSession.findUniqueOrThrow({ where: { id } })

describe('varias cajas · cada caja tiene su turno', () => {
  it('la orden de un aparato de «Barra» nace en el turno de Barra; la de un aparato sin caja, en el de la principal', async () => {
    const n = await negocio()
    const deBarra = await n.aparato('TPV_ANDROID', 'BARRA')
    const sinCaja = await n.aparato('TPV_ANDROID', 'NINGUNA')

    const ordenBarra = await desde(deBarra, () => createOrder(n.venueId, { orderType: 'TAKEOUT', source: 'TPV' }))
    const ordenNinguna = await desde(sinCaja, () => createOrder(n.venueId, { orderType: 'TAKEOUT', source: 'TPV' }))
    const ordenSinAparato = await desde(null, () => createOrder(n.venueId, { orderType: 'TAKEOUT', source: 'TPV' }))

    expect(ordenBarra.shiftId).toBe(n.deBarra.turno)
    expect(ordenNinguna.shiftId).toBe(n.principal.turno)
    expect(ordenSinAparato.shiftId).toBe(n.principal.turno)
  })

  it('el cobro en efectivo de Barra va al turno de Barra y sólo sube las ventas de Barra', async () => {
    const n = await negocio()
    const deBarra = await n.aparato('POS_ANDROID', 'BARRA')
    const orden = await cuenta(n.venueId, n.staffId, 80)

    const acks = await desde(deBarra, () =>
      processIntents({
        venueId: n.venueId,
        staffId: n.staffId,
        deviceId: `aparato-${n.venueId}`,
        intents: [
          {
            id: randomUUID(),
            seq: 1,
            type: 'PAY_CASH',
            payload: { orderId: orden.id, amountCents: 8000, tipCents: 0, cajaDelCobro: n.barra },
          },
        ] as any,
        authorizeIntent: () => true,
      }),
    )
    expect(acks.map(a => a.status)).toEqual(['ACKED'])

    const pago = await prisma.payment.findFirstOrThrow({ where: { venueId: n.venueId, orderId: orden.id } })
    expect(pago).toMatchObject({ shiftId: n.deBarra.turno, cashRegisterId: n.barra })
    expect(Number((await turno(n.deBarra.turno)).totalSales)).toBe(80)
    expect(Number((await turno(n.principal.turno)).totalSales)).toBe(0)
  })

  it('la TPV de Barra ve el turno de Barra; una sin caja, el de la principal', async () => {
    const n = await negocio()
    const tpvBarra = await n.aparato('TPV_ANDROID', 'BARRA')
    const tpvPrincipal = await n.aparato('TPV_ANDROID', 'PRINCIPAL')

    expect((await desde(tpvBarra, () => getCurrentShift(n.venueId)))?.id).toBe(n.deBarra.turno)
    expect((await desde(tpvPrincipal, () => getCurrentShift(n.venueId)))?.id).toBe(n.principal.turno)
  })

  it('la PC de la máquina de efectivo en Barra recibe el turno de Barra', async () => {
    const n = await negocio()
    const pc = await n.aparato('POS_DESKTOP', 'BARRA')

    const ahora = await desde(pc, () => turnoDeLaCajaDelAparatoAhora(n.venueId))
    expect(ahora?.shiftId).toBe(n.deBarra.turno)
  })
})

describe('la pareja turno ↔ gaveta usa la caja de la fila (vc-r2 #5)', () => {
  it('la gaveta principal contada se cierra desde un aparato que ya pasó a Barra: cierra el turno de la principal, Barra sigue abierta', async () => {
    const n = await negocio()
    const yaEnBarra = await n.aparato('POS_ANDROID', 'BARRA')
    // Aquí Barra es el turno más reciente: un lector «del negocio» le daría Barra a la gaveta principal.
    await prisma.shift.update({ where: { id: n.deBarra.turno }, data: { startTime: hace(5) } })
    // La CAJERA ya contó la principal (la mitad de la gaveta de `closeSession`); falta la mitad del turno.
    await prisma.cashDrawerSession.update({ where: { id: n.principal.gaveta! }, data: { status: 'CLOSED', closedAt: new Date() } })

    const r = await desde(yaEnBarra, () =>
      cerrarTurnoDeCaja({
        venueId: n.venueId,
        staffId: n.staffId,
        source: 'CAJA_MOVIL',
        yaCerrado: { cashDrawerSessionId: n.principal.gaveta! },
        conteo: new Prisma.Decimal(500),
        esperadoDelCajon: new Prisma.Decimal(500),
        shiftIdDeLaGaveta: n.principal.turno,
      }),
    )

    expect(r.motivo).toBeUndefined()
    expect(r.shiftCerradoId).toBe(n.principal.turno)
    expect((await turno(n.principal.turno)).status).toBe('CLOSED')
    expect((await turno(n.deBarra.turno)).status).toBe('OPEN')
    expect((await gaveta(n.deBarra.gaveta!)).status).toBe('OPEN')
  })

  it('al revés: la TPV de Barra cierra su turno → se cierra la gaveta de Barra, no la de la principal', async () => {
    const n = await negocio()
    const tpvBarra = await n.aparato('TPV_ANDROID', 'BARRA')
    // La gaveta principal sin liga (abierta sin turno): por turno no se distingue de la de Barra; sólo la caja las separa.
    await prisma.cashDrawerSession.update({ where: { id: n.principal.gaveta! }, data: { shiftId: null } })

    await desde(tpvBarra, () => closeShiftForVenue(n.venueId, n.deBarra.turno))

    expect((await turno(n.deBarra.turno)).status).toBe('CLOSED')
    expect((await gaveta(n.deBarra.gaveta!)).status).toBe('CLOSED')
    expect((await gaveta(n.principal.gaveta!)).status).toBe('OPEN')
    expect((await turno(n.principal.turno)).status).toBe('OPEN')
  })
})

describe('«Ninguna» no infla el esperado del turno (vc-r2 #9)', () => {
  it('$90 en efectivo de un aparato sin caja: venta en efectivo del turno, pero fuera del efectivo esperado', async () => {
    const n = await negocio({ conGavetas: false })
    const orden = await cuenta(n.venueId, n.staffId, 90, n.principal.turno)
    await prisma.payment.create({
      data: {
        venueId: n.venueId,
        orderId: orden.id,
        shiftId: n.principal.turno,
        amount: new Prisma.Decimal(90),
        tipAmount: new Prisma.Decimal(0),
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REGULAR',
        sinCaja: true,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 90,
      },
    })

    const cerrado = await desde(null, () => closeShiftForVenue(n.venueId, n.principal.turno))

    expect(Number(cerrado.totalCashPayments)).toBe(90)
    expect(Number(cerrado.endingCash)).toBe(0)
  })
})

describe('un pago sin turno sólo lo firma el turno de SU caja (vc-r3 #5)', () => {
  const pagoSinTurno = (venueId: string, orderId: string, monto: number, cashRegisterId: string | null) =>
    prisma.payment.create({
      data: {
        venueId,
        orderId,
        shiftId: null,
        cashRegisterId,
        amount: new Prisma.Decimal(monto),
        tipAmount: new Prisma.Decimal(0),
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: monto,
      },
    })

  it('la cuenta se abrió en la principal y se cobró en Barra ya cerrada: el corte de la principal no la firma', async () => {
    const n = await negocio({ conGavetas: false })
    const orden = await cuenta(n.venueId, n.staffId, 70, n.principal.turno)
    await pagoSinTurno(n.venueId, orden.id, 70, n.barra)

    const cerrado = await desde(null, () => closeShiftForVenue(n.venueId, n.principal.turno))

    expect(Number(cerrado.totalSales)).toBe(0)
    expect(Number(cerrado.totalCashPayments)).toBe(0)
    expect(Number(cerrado.endingCash)).toBe(0)
  })

  it('regresión: el mismo pago sin turno desde la principal se firma como hoy', async () => {
    const n = await negocio({ conGavetas: false })
    const orden = await cuenta(n.venueId, n.staffId, 70, n.principal.turno)
    await pagoSinTurno(n.venueId, orden.id, 70, null)

    const cerrado = await desde(null, () => closeShiftForVenue(n.venueId, n.principal.turno))

    expect(Number(cerrado.totalSales)).toBe(70)
    expect(Number(cerrado.endingCash)).toBe(70)
  })
  it('Ronda 1 (c): un turno ligado a la caja de OTRA sucursal cuenta como la principal y firma su pago sin turno', async () => {
    const n = await negocio({ conGavetas: false })
    const otra = await negocio({ conGavetas: false })
    // Dato corrupto: el turno apunta a una caja de otra sucursal (sin turno propio). La caja ajena no cuenta: es la principal.
    const ajena = (await prisma.cashRegister.create({ data: { venueId: otra.venueId, name: 'Ajena' } })).id
    await prisma.shift.update({ where: { id: n.principal.turno }, data: { cashRegisterId: ajena } })
    const orden = await cuenta(n.venueId, n.staffId, 70, n.principal.turno)
    await pagoSinTurno(n.venueId, orden.id, 70, null)

    const cerrado = await desde(null, () => closeShiftForVenue(n.venueId, n.principal.turno))

    expect(Number(cerrado.totalSales)).toBe(70)
  })
})

describe('turno capturado de otra caja (vc-r1 #9)', () => {
  const claim = (venueId: string, expectedShiftId: string) =>
    prisma.$transaction(tx =>
      claimShiftForCapturedPayment(tx, {
        venueId,
        amountPesos: new Prisma.Decimal(40),
        tipPesos: new Prisma.Decimal(0),
        incrementTotalOrders: true,
        orderId: null,
        expectedShiftId,
      }),
    )

  it('la venta sin red de Barra, subida desde un aparato que ya está en la principal, entra al turno de Barra si sigue vivo', async () => {
    const n = await negocio()
    const yaEnLaPrincipal = await n.aparato('POS_ANDROID', 'PRINCIPAL')

    const r = await desde(yaEnLaPrincipal, () => claim(n.venueId, n.deBarra.turno))

    expect(r).toMatchObject({ shiftId: n.deBarra.turno, pendingReason: null })
    expect(Number((await turno(n.deBarra.turno)).totalSales)).toBe(40)
    expect(Number((await turno(n.principal.turno)).totalSales)).toBe(0)
  })

  it('con el turno de Barra ya cerrado queda aparte (`SALE_SHIFT_CLOSED`), como hoy', async () => {
    const n = await negocio()
    const yaEnLaPrincipal = await n.aparato('POS_ANDROID', 'PRINCIPAL')
    await prisma.shift.update({ where: { id: n.deBarra.turno }, data: { status: 'CLOSED', endTime: new Date() } })

    const r = await desde(yaEnLaPrincipal, () => claim(n.venueId, n.deBarra.turno))

    expect(r).toMatchObject({ shiftId: null, pendingReason: 'SALE_SHIFT_CLOSED', saleShiftId: n.deBarra.turno })
    expect(Number((await turno(n.principal.turno)).totalSales)).toBe(0)
  })

  it('Ronda 1 (a): la venta sin red de Barra que sube con el aparato ya en la principal ⇒ orden y cobro en el turno de Barra', async () => {
    const n = await negocio()
    // El aparato vendió sin red en Barra y, antes de que subiera la cola, lo pasaron a la principal. Barra sigue abierta.
    const pos = await n.aparato('POS_ANDROID', 'PRINCIPAL')
    const categoryId = (await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Cat', slug: `cat-${randomUUID()}` } })).id
    const productId = (
      await prisma.product.create({
        data: { venueId: n.venueId, categoryId, sku: `SKU-${randomUUID()}`, name: 'Café', price: new Prisma.Decimal(50) },
      })
    ).id
    const hace2 = Date.now() - 2 * 60_000

    const orden = await desde(pos, () =>
      createOrderWithItems(n.venueId, {
        staffId: n.staffId,
        orderType: 'TAKEOUT',
        externalId: `venta-${randomUUID()}`,
        isOfflineReplay: true,
        createdAtLocal: hace2,
        cashDrawerSessionId: n.deBarra.gaveta!,
        items: [{ productId, quantity: 2 }],
      } as any),
    )
    const orderId = orden.id
    await desde(pos, () =>
      payCashOrder(n.venueId, orderId, {
        amount: 10000,
        tip: 0,
        staffId: n.staffId,
        idempotencyKey: `cobro-${randomUUID()}`,
        isOfflineReplay: true,
        cashDrawerSessionId: n.deBarra.gaveta!,
        createdAtLocal: hace2,
        edadDeLaVentaMs: 2 * 60_000,
      } as any),
    )

    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).shiftId).toBe(n.deBarra.turno)
    const pago = await prisma.payment.findFirstOrThrow({ where: { venueId: n.venueId, orderId } })
    expect(pago).toMatchObject({ shiftId: n.deBarra.turno, cashRegisterId: n.barra })
    expect(Number((await turno(n.principal.turno)).totalSales)).toBe(0)
  })

  it('Ronda 1 (b): cripto iniciado en Barra y confirmado por el aviso de B4Bit (sin aparato) ⇒ orden y cobro en el turno de Barra', async () => {
    const n = await negocio()
    const tpv = await n.aparato('TPV_ANDROID', 'BARRA')
    await prisma.venueCryptoConfig.create({
      data: { venueId: n.venueId, status: 'ACTIVE', b4bitDeviceId: 'controlled-provider-stub', b4bitDeviceName: 'Never real provider' },
    })
    const fetchOriginal = global.fetch
    global.fetch = jest.fn(async (_url: unknown, opts: any) => {
      const reference = opts?.body?.get?.('reference')
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ identifier: `request-${reference}`, web_url: `https://controlled.invalid/${reference}` }),
        json: async () => ({ status: 'PE' }),
      }
    }) as any
    try {
      const iniciado: any = await desde(tpv, () =>
        initiateCryptoPayment({ venueId: n.venueId, orgId: n.venueId, staffId: n.staffId, amount: 5000, deviceSerialNumber: tpv }),
      )
      const pendiente = await prisma.payment.findUniqueOrThrow({ where: { id: iniciado.paymentId } })
      expect(pendiente).toMatchObject({ status: 'PENDING', shiftId: n.deBarra.turno, cashRegisterId: n.barra })

      // El aviso de B4Bit llega sin aparato (su propia petición): el turno sale de la caja del pago, no de la principal.
      await desde(null, () =>
        processWebhook({
          identifier: `request-${pendiente.id}`,
          reference: pendiente.id,
          fiat_amount: 50,
          fiat_currency: 'MXN',
          crypto_amount: '0.001',
          currency: 'BTC',
          status: 'CO',
          tx_hash: `0x${randomUUID().replace(/-/g, '')}`,
          confirmations: 3,
        } as Parameters<typeof processWebhook>[0]),
      )
      const pago = await prisma.payment.findUniqueOrThrow({ where: { id: pendiente.id } })
      expect(pago).toMatchObject({ status: 'COMPLETED', shiftId: n.deBarra.turno, cashRegisterId: n.barra })
      expect((await prisma.order.findUniqueOrThrow({ where: { id: pago.orderId! } })).shiftId).toBe(n.deBarra.turno)
      expect(Number((await turno(n.principal.turno)).totalSales)).toBe(0)
    } finally {
      global.fetch = fetchOriginal
    }
  })
})
