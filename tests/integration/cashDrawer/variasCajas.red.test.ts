/**
 * Varias cajas (hz:de3ca3e4:D1, Task 7) contra Postgres REAL: la red de seguridad. Lo cobrado en efectivo en un aparato ANTES de abrir la
 * caja, el mismo día de negocio, se suma a la apertura de esa caja con la nota «Antes de abrir la caja · HH:mm»; nunca a un cierre
 * firmado. Y cada cierre lo barre antes de firmar.
 *
 * La zona del negocio se elige para que AHORA sea mediodía en ella: el corte de las 4:00 de hoy quedó hace 8 o 9 horas, y las pruebas que lo
 * cruzan ponen sus horas a partir de él (`corte`).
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
import { type Caja, cajaKey, VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { businessDayStart } from '@/services/shared/cashDrawerAutoClose'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import cuid from 'cuid'
import * as shiftLifecycleLock from '@/services/shared/shiftLifecycleLock'
import { abrirTurnoDeCaja, cerrarTurnoDeCaja, esperadoDelCajonAbierto } from '@/services/shared/turnoDeCaja'
import * as turnoDeCaja from '@/services/shared/turnoDeCaja'
import { closeShiftForVenueWithResult } from '@/services/tpv/shift.tpv.service'
import * as cashDrawerPosting from '@/services/shared/cashDrawerPosting'
import { adoptarLoDeAntesDeAbrir, efectivoAntesDeAbrir, notaAntesDeAbrir } from '@/services/shared/cashDrawerPosting'
import { calculateExpectedAmount, closeSession, payOut } from '@/services/mobile/cash-drawer.mobile.service'
import { CashDrawerReconcilerJob, defaults } from '@/jobs/cash-drawer-reconciler.job'
import { ShiftCloseWatchdogJob } from '@/jobs/shift-close-watchdog.job'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.setTimeout(120_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const minimasOriginales = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeAll(() => {
  VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
})
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, minimasOriginales))

const hace = (min: number) => new Date(Date.now() - min * 60_000)
const minutos = (t: Date, min: number) => new Date(t.getTime() + min * 60_000)
const d = (v: number) => new Prisma.Decimal(v)

/** Una zona fija (Etc/GMT±N) donde ahora son ~las 12:00: el día de negocio empezó hace ~8 h. */
function zonaAlMediodia(): string {
  let desfase = 12 - new Date().getUTCHours()
  if (desfase > 14) desfase -= 24
  if (desfase < -12) desfase += 24
  return desfase === 0 ? 'Etc/GMT' : `Etc/GMT${desfase > 0 ? '-' : '+'}${Math.abs(desfase)}`
}

async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const timezone = zonaAlMediodia()
  const organizationId = (
    await prisma.organization.create({ data: { name: `Red ${s}`, email: `red-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (
    await prisma.venue.create({ data: { organizationId, name: `Red ${s}`, slug: `red-${s}`, seatCapExempt: true, timezone } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (await prisma.staff.create({ data: { email: `red-${s}@staff.test`, firstName: 'Caja', lastName: 'Red', active: true } }))
    .id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barraId = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  const barra: Caja = { tipo: 'EXTRA', id: barraId }

  const abrir = (caja: Caja, startingCash: number) =>
    abrirTurnoDeCaja({ venueId, staffId, staffName: 'Caja Red', startingCash, source: 'CAJA_MOVIL', localId: randomUUID(), caja })

  /** Un cobro en efectivo de un aparato: `hora` = la hora segura del aparato (null = desconocida); `llega` = createdAt. */
  const cobro = async (
    monto: number,
    hora: Date | null,
    llega: Date,
    cashRegisterId: string | null = barraId,
    extra: { sinCaja?: boolean; thirdPartyCashAmount?: Prisma.Decimal } = {},
  ) => {
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `R-${randomUUID().slice(0, 8)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotal: d(monto),
        taxAmount: d(0),
        tipAmount: d(0),
        total: d(monto),
        paidAmount: d(monto),
        remainingBalance: d(0),
        createdById: staffId,
      },
    })
    return prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        cashRegisterId,
        amount: d(monto),
        tipAmount: d(0),
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: 'REGULAR',
        source: 'TPV',
        processedById: staffId,
        feePercentage: 0,
        feeAmount: d(0),
        netAmount: d(monto),
        horaDelCobro: hora,
        createdAt: llega,
        ...extra,
      },
    })
  }

  /** Un reembolso en efectivo de `venta` (monto negativo, como los guarda el servidor). `hora` null = del panel o del MCP. */
  const reembolso = (
    venta: { id: string; orderId: string | null },
    monto: number,
    hora: Date | null,
    llega: Date,
    extra: { sinCaja?: boolean } = {},
  ) =>
    prisma.payment.create({
      data: {
        venueId,
        orderId: venta.orderId!,
        cashRegisterId: barraId,
        ...extra,
        amount: d(-monto),
        tipAmount: d(0),
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: 'REFUND',
        source: 'TPV',
        processedById: staffId,
        feePercentage: 0,
        feeAmount: d(0),
        netAmount: d(-monto),
        processorData: { originalPaymentId: venta.id },
        horaDelCobro: hora,
        createdAt: llega,
      },
    })

  /** Una sesión de Barra con la hora que pide la prueba (sin turno). */
  const sesionDeBarra = (openedAt: Date, closedAt: Date | null = null) =>
    prisma.cashDrawerSession.create({
      data: {
        venueId,
        cashRegisterId: barraId,
        openedByStaffId: staffId,
        openedByName: 'Caja',
        openedAt,
        closedAt,
        status: closedAt ? 'CLOSED' : 'OPEN',
        startingAmount: d(100),
        ...(closedAt ? { actualAmount: d(100) } : {}),
      },
    })

  /** Las 4:00 de hoy en la zona del negocio: el inicio del día de negocio. */
  const corte = businessDayStart(new Date(), timezone)

  return { venueId, staffId, barraId, barra, timezone, abrir, cobro, reembolso, sesionDeBarra, corte }
}

const eventos = (sessionId: string) => prisma.cashDrawerEvent.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' }, take: 1000 })
/** El esperado del CORTE: lo que llegó después de firmar (`posteriorAlCierre`) no entra (hz:de3ca3e4:D1, plan v11 C). */
const esperado = async (sessionId: string) =>
  calculateExpectedAmount(
    await prisma.cashDrawerSession.findUniqueOrThrow({
      where: { id: sessionId },
      include: { events: { where: { posteriorAlCierre: false } } },
    }),
  )
const sesionAbierta = (venueId: string, cashRegisterId: string | null) =>
  prisma.cashDrawerSession.findFirstOrThrow({ where: { venueId, cashRegisterId, status: 'OPEN' } })
/** Lo que la regla 2 anotó en la sesión, en centavos: ventas − reembolsos (sin la apertura). */
const anotadoCents = async (sessionId: string) =>
  (await eventos(sessionId)).reduce(
    (t, e) => t + (e.type === 'CASH_SALE' ? 1 : e.type === 'PAY_OUT' ? -1 : 0) * Math.round(Number(e.amount) * 100),
    0,
  )

/**
 * «La hoja y la apertura dicen lo mismo» (D-M8): `efectivoAntesDeAbrir` antes de abrir = lo que anota la apertura. Abre la caja y lo
 * comprueba; devuelve la sesión y lo anotado.
 */
async function abrirYComparar(n: Awaited<ReturnType<typeof negocio>>, caja: Caja, fondo: number) {
  const hoja = await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja })
  await n.abrir(caja, fondo)
  const s = await sesionAbierta(n.venueId, cajaKey(caja))
  const anotado = await anotadoCents(s.id)
  expect(anotado).toBe(hoja?.cents ?? 0)
  return { s, anotado, hoja }
}

describe('varias cajas · la red de seguridad: lo cobrado antes de abrir', () => {
  it('$326 y $135 cobrados sin caja; Barra abre con $1,500 → dos CASH_SALE con su nota y esperado $1,961; reabrir no duplica', async () => {
    const n = await negocio()
    const h1 = hace(55)
    const h2 = hace(3)
    await n.cobro(326, h1, h1)
    await n.cobro(135, h2, h2)

    // La hoja «Antes de abrir» dice lo mismo que va a anotar la apertura.
    const hoja = await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra })
    expect(hoja).toEqual({ cents: 46100, desde: h1 })

    const { s } = await abrirYComparar(n, n.barra, 1500)
    const ventas = (await eventos(s.id)).filter(e => e.type === 'CASH_SALE')
    expect(ventas.map(e => [Number(e.amount), e.note])).toEqual(
      expect.arrayContaining([
        [326, notaAntesDeAbrir(h1, n.timezone)],
        [135, notaAntesDeAbrir(h2, n.timezone)],
      ]),
    )
    expect(ventas).toHaveLength(2)
    expect(await esperado(s.id)).toBe(1961)

    // Reintento de la apertura (mismo efecto): la llave `srv-cash-sale:<paymentId>` no deja duplicar.
    expect(await prisma.$transaction(tx => adoptarLoDeAntesDeAbrir(tx, s))).toBe(0)
    expect(await esperado(s.id)).toBe(1961)
    // Ya adoptado, la hoja queda vacía.
    expect(await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra })).toBeNull()
  })

  it('adopta el reembolso con su venta: $326 y reembolso de $100 del aparato → CASH_SALE 326 y PAY_OUT 100; la hoja dice $226', async () => {
    const n = await negocio()
    const venta = await n.cobro(326, hace(50), hace(50))
    await n.reembolso(venta, 100, hace(30), hace(30))

    expect((await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra }))?.cents).toBe(22600)
    const { s } = await abrirYComparar(n, n.barra, 500)
    const ev = await eventos(s.id)
    expect(ev.filter(e => e.type === 'CASH_SALE').map(e => Number(e.amount))).toEqual([326])
    expect(ev.filter(e => e.type === 'PAY_OUT').map(e => [Number(e.amount), e.note])).toEqual([[100, 'Reembolso:']])
    expect(await esperado(s.id)).toBe(726)
  })

  it('venta devuelta desde el panel (reembolso sin hora): ni la venta ni el reembolso se adoptan; la hoja es null', async () => {
    const n = await negocio()
    const venta = await n.cobro(326, hace(50), hace(50))
    await n.reembolso(venta, 100, null, hace(30))

    expect(await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra })).toBeNull()
    const { s } = await abrirYComparar(n, n.barra, 500)
    expect((await eventos(s.id)).filter(e => e.type !== 'OPEN')).toEqual([])
  })

  it('no adopta lo del panel (sin hora), lo de otra caja, ni lo cobrado antes del último cierre de la caja', async () => {
    const n = await negocio()
    await n.cobro(50, null, hace(40)) // pago manual del panel: hora desconocida
    await n.cobro(60, hace(40), hace(40), null) // de la principal
    await n.cobro(70, hace(40), hace(40)) // de Barra, pero antes del cierre de abajo
    await prisma.cashDrawerSession.create({
      data: {
        venueId: n.venueId,
        cashRegisterId: n.barraId,
        openedByStaffId: n.staffId,
        openedByName: 'Caja',
        openedAt: hace(45),
        closedAt: hace(20),
        status: 'CLOSED',
        startingAmount: d(100),
        actualAmount: d(100),
      },
    })

    const { s } = await abrirYComparar(n, n.barra, 500)
    expect((await eventos(s.id)).filter(e => e.type !== 'OPEN')).toEqual([])
  })

  it('250 cobros antes de abrir: la apertura los anota todos (lotes de 200 + 50) y el esperado los incluye', async () => {
    const n = await negocio()
    for (let i = 0; i < 250; i++) await n.cobro(10, hace(60 - i * 0.1), hace(60 - i * 0.1))

    expect((await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra }))?.cents).toBe(250_000)
    const { s } = await abrirYComparar(n, n.barra, 100)
    expect((await eventos(s.id)).filter(e => e.type === 'CASH_SALE')).toHaveLength(250)
    expect(await esperado(s.id)).toBe(2600)
  })
  it('el corte de las 4:00 en el barrido de la apertura: lo de las 3:30 es del día anterior; lo de las 4:30, de hoy', async () => {
    const n = await negocio()
    await n.cobro(40, minutos(n.corte, -30), minutos(n.corte, -30))
    const deHoy = minutos(n.corte, 30)
    await n.cobro(45, deHoy, deHoy)

    const { s, anotado } = await abrirYComparar(n, n.barra, 100)
    expect(anotado).toBe(4500)
    expect((await eventos(s.id)).filter(e => e.type === 'CASH_SALE').map(e => e.note)).toEqual([notaAntesDeAbrir(deHoy, n.timezone)])
  })

  it('cobro 3:30 y apertura 3:50 → la misma (los dos del día de negocio anterior)', async () => {
    const n = await negocio()
    await n.cobro(40, minutos(n.corte, -30), minutos(n.corte, -30))
    const s = await n.sesionDeBarra(minutos(n.corte, -10))

    const hoja = await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, sesion: s })
    expect(await prisma.$transaction(tx => adoptarLoDeAntesDeAbrir(tx, s))).toBe(1)
    expect(await anotadoCents(s.id)).toBe(4000)
    expect(hoja?.cents).toBe(4000)
  })

  /** «La hoja y la apertura dicen lo mismo» en los casos que la apertura deja fuera o reparte (cada uno en su negocio). */
  const casos: Array<[string, (n: Awaited<ReturnType<typeof negocio>>) => Promise<unknown>, number]> = [
    ['cobro de un aparato «Ninguna»', n => n.cobro(30, hace(40), hace(40), n.barraId, { sinCaja: true }), 0],
    ['cobro por cuenta de Rappi (I-1)', n => n.cobro(30, hace(40), hace(40), n.barraId, { thirdPartyCashAmount: d(20) }), 0],
    [
      'reembolso hecho en un aparato «Ninguna» (M-1): ni la venta ni el reembolso',
      async n => n.reembolso(await n.cobro(326, hace(50), hace(50)), 100, hace(30), hace(30), { sinCaja: true }),
      0,
    ],
    [
      'reembolso suelto de una venta de AYER hecho en un aparato antes de abrir',
      async n => n.reembolso(await n.cobro(326, minutos(n.corte, -120), minutos(n.corte, -120)), 100, hace(30), hace(30)),
      0,
    ],
    ['cobro de la cola con la hora descartada (sin hora)', n => n.cobro(30, null, hace(10)), 0],
    [
      // Codex vc-codigo-r1 #3: el «Cambio» con la caja cerrada devuelve $100 a «sin caja»; si la venta de $326 entrara sola, el corte
      // esperaría $326 con $226 físicos. Venta y devolución juntas o ninguna.
      'un «Cambio» con la caja cerrada que devolvió $100 en efectivo: ni la venta ni la devolución',
      async n => {
        const venta = await n.cobro(326, hace(50), hace(50))
        const nueva = await prisma.order.create({
          data: {
            venueId: n.venueId,
            orderNumber: `X-${randomUUID().slice(0, 8)}`,
            type: 'TAKEOUT',
            source: 'TPV',
            createdById: n.staffId,
            subtotal: d(226),
            taxAmount: d(0),
            total: d(226),
          },
        })
        const x = await prisma.exchange.create({
          data: {
            venueId: n.venueId,
            idempotencyKey: randomUUID(),
            requestHash: randomUUID(),
            status: 'COMPLETED',
            originalOrderId: venta.orderId!,
            originalPaymentId: venta.id,
            newOrderId: nueva.id,
            returnedAmount: d(326),
            takenAmount: d(226),
            differenceAmount: d(-100),
            settlementKind: 'PAYOUT',
            settlementMethod: 'CASH',
            lines: {},
            staffId: n.staffId,
            cashDrawerSessionId: null,
          },
        })
        const devolucion = await n.reembolso(venta, 100, hace(30), hace(30))
        await prisma.payment.update({
          where: { id: devolucion.id },
          data: {
            processorData: { originalPaymentId: venta.id, exchange: { exchangeId: x.id, role: 'DIFFERENCE', rootPaymentId: venta.id } },
          },
        })
      },
      0,
    ],
    [
      'dos de Barra, uno de la principal y uno de antes de las 4:00',
      async n => {
        await n.cobro(10, hace(50), hace(50))
        await n.cobro(15, hace(20), hace(20))
        await n.cobro(99, hace(20), hace(20), null)
        await n.cobro(77, minutos(n.corte, -5), minutos(n.corte, -5))
      },
      2500,
    ],
  ]
  it.each(casos)('la hoja y la apertura dicen lo mismo: %s', async (_nombre, siembra, cents) => {
    const n = await negocio()
    await siembra(n)
    const { anotado } = await abrirYComparar(n, n.barra, 100)
    expect(anotado).toBe(cents)
  })
})

describe('varias cajas · barrido antes de cada firma', () => {
  /** Barra abierta con $500; luego llega un cobro de $80 hecho ANTES de abrir, sin su movimiento (el conciliador no ha pasado). */
  async function conCobroTardio() {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = new Date(s.openedAt.getTime() - 20 * 60_000)
    const pago = await n.cobro(80, hora, new Date())
    return { n, s, hora, pago }
  }

  it('closeSession del POS: «Debe haber» ya lo incluye (sin sobrante)', async () => {
    const { n, s, hora } = await conCobroTardio()
    const r = await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 580, sessionId: s.id })
    expect(r).toBeTruthy()
    const cerrada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(Number(cerrada.overShort)).toBe(0)
    expect((await eventos(s.id)).find(e => e.type === 'CASH_SALE')?.note).toBe(notaAntesDeAbrir(hora, n.timezone))
  })

  it('cerrarTurnoDeCaja (el turno cierra la gaveta): el corte firmado lo incluye', async () => {
    const { n, s } = await conCobroTardio()
    await prisma.shift.update({ where: { id: s.shiftId! }, data: { status: 'CLOSED', endTime: new Date() } })
    await cerrarTurnoDeCaja({
      venueId: n.venueId,
      staffId: n.staffId,
      source: 'TURNO_TPV',
      yaCerrado: { shiftId: s.shiftId! },
      conteo: d(580),
    })
    const cerrada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(cerrada.status).toBe('CLOSED')
    expect(Number(cerrada.overShort)).toBe(0)
  })

  it('«Turno» en la TPV: el esperado del turno (esperadoDelCajonAbierto) ya lo incluye', async () => {
    const { n, s } = await conCobroTardio()
    const r = await esperadoDelCajonAbierto(n.venueId, s.shiftId!, new Date())
    expect(r && Number(r.esperado)).toBe(580)
  })

  // Codex vc-codigo-r1 #2: la ruta real de la TPV (`shift.tpv.service`) pasa el esperado que ya firmó el turno ($500). El cobro que entra
  // entre esa foto y el cierre de la gaveta no se barre al cerrar (la gaveta firmaría $500 con el movimiento adentro y el conciliador ya no
  // lo vería): lo repone el conciliador en la cerrada. hz:de3ca3e4:D1 (plan v11 C, C1): entra marcado «llegó después» y las DOS firmas
  // (gaveta y turno) se quedan como se firmaron.
  it('TPV: un cobro de antes de abrir que entra entre el esperado del turno y el cierre de la gaveta lo repone el conciliador marcado, sin mover las dos firmas', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const foto = await esperadoDelCajonAbierto(n.venueId, s.shiftId!, new Date())
    expect(Number(foto?.esperado)).toBe(500)

    // Entra justo después de que la TPV leyó su esperado, antes de que el turno cierre la gaveta.
    const hora = minutos(s.openedAt, -15)
    await n.cobro(80, hora, new Date())
    // El turno firma con la foto: contó $580, esperaba $500.
    await prisma.shift.update({
      where: { id: s.shiftId! },
      data: { status: 'CLOSED', endTime: new Date(), cashDeclared: d(580), cashDifference: d(80) },
    })
    await cerrarTurnoDeCaja({
      venueId: n.venueId,
      staffId: n.staffId,
      source: 'TURNO_TPV',
      yaCerrado: { shiftId: s.shiftId! },
      conteo: d(580),
      esperadoDelCajon: foto!.esperado,
    })
    expect((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('CLOSED')

    await new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) }).runNow()

    const cerrada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(Number(cerrada.overShort)).toBe(80)
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).cashDifference)).toBe(80)
    const venta = (await eventos(s.id)).find(e => e.type === 'CASH_SALE')
    expect([venta?.note, venta?.posteriorAlCierre]).toEqual([notaAntesDeAbrir(hora, n.timezone), true])
  })
})

/**
 * Corre `inyectar` una vez, cuando el turno ya está reclamado (CLOSING) y su cierre va a firmar: al empezar la transacción de la firma,
 * cuyo primer paso es el candado del ciclo de vida del turno. Es justo después de donde la TPV leía antes su «foto» del esperado.
 */
const candadoReal = shiftLifecycleLock.lockShiftLifecycleForVenue
function alFirmar(shiftId: string, inyectar: () => Promise<unknown>) {
  let hecho = false
  jest.spyOn(shiftLifecycleLock, 'lockShiftLifecycleForVenue').mockImplementation(async (tx, venueId) => {
    if (!hecho && (await prisma.shift.findUnique({ where: { id: shiftId }, select: { status: true } }))?.status === 'CLOSING') {
      hecho = true
      await inyectar()
    }
    return candadoReal(tx, venueId)
  })
}

// Codex vc-codigo-r2 #1: lo mismo, pero por la RUTA REAL de la TPV (`closeShiftForVenue` → `closeShiftUsingRequest` →
// `cerrarLaGavetaDelTurno`) y con SUS horas: el turno se reclama (`claimedAt`) y sólo después firma. El cobro de $80 hecho antes de abrir
// se guarda después del reclamo, justo cuando empieza la firma (`alFirmar`).
describe('varias cajas · la TPV cierra el turno por su ruta real (Codex vc-codigo-r2 #1)', () => {
  afterEach(() => jest.restoreAllMocks())
  const conciliador = () => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) })
  const contexto = <T>(fn: () => Promise<T>) =>
    runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /api/v1/prueba' }, fn)

  async function cerrarConCobroTrasLaFoto(conMovimientoAntesDelCierre: boolean) {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = minutos(s.openedAt, -15)
    alFirmar(s.shiftId!, async () => {
      // Llega (createdAt) DESPUÉS del inicio del trámite de la TPV.
      await n.cobro(80, hora, new Date())
      // (a) su movimiento entra a la gaveta abierta antes de que la cierre el turno (lo anota la regla 2).
      if (conMovimientoAntesDelCierre) await conciliador().runNow()
    })
    // El conteo de la TPV (protocolo nuevo, como el controlador de `POST /tpv/…/shifts/:id/close`): requiere la conciliación prendida.
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashReconciliationEnabled: true } })
    const r = await contexto(() =>
      closeShiftForVenueWithResult(
        n.venueId,
        s.shiftId!,
        { cashReconciliationAction: 'COUNTED', countedCash: '580.00' },
        { actorStaffId: n.staffId },
      ),
    )
    // (b) sin movimiento al cerrar: lo que quede lo repone el conciliador después, como haría el cron.
    await conciliador().runNow()
    return { n, s, hora, r }
  }

  it.each([
    ['(a) su movimiento entra a la gaveta abierta antes del cierre', true],
    ['(b) todavía sin movimiento cuando el turno cierra la gaveta', false],
  ])(
    '«Cerrar turno» con $580 contados y un cobro de $80 de antes de abrir que llega tras el reclamo: %s → sin sobrante en las dos firmas',
    async (_caso, conMovimiento) => {
      const { n, s, hora, r } = await cerrarConCobroTrasLaFoto(conMovimiento)
      expect(r.reconciliation.outcome).toBe('APPLIED')
      // Lo que la TPV enseña al cerrar es lo que quedó firmado.
      expect(r.reconciliation.cashDifference).toBe('0.00')

      const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
      expect(gaveta.status).toBe('CLOSED')
      expect(Number(gaveta.overShort)).toBe(0)
      expect(await esperado(s.id)).toBe(580)
      const turno = await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })
      expect(turno.status).toBe('CLOSED')
      expect(Number(turno.cashDeclared)).toBe(580)
      expect(Number(turno.cashDifference)).toBe(0)
      expect((await eventos(s.id)).find(e => e.type === 'CASH_SALE')?.note).toBe(notaAntesDeAbrir(hora, n.timezone))
    },
  )
})

// Codex vc-r3-final #9 y #10: la TPV firma el turno y la gaveta con UNA sola lectura, bajo el candado de la gaveta y en la MISMA
// transacción que cierra los dos y guarda la respuesta de la llave. Lo que entra después de que la TPV reclama el turno se inyecta al
// empezar esa transacción (su primer paso es el candado del ciclo de vida del turno): es justo después de la lectura que antes firmaba.
describe('varias cajas · la TPV firma con una sola lectura (Codex vc-r3-final #9 y #10)', () => {
  afterEach(() => jest.restoreAllMocks())
  const conciliador = () => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) })
  const contexto = <T>(fn: () => Promise<T>) =>
    runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /api/v1/prueba' }, fn)

  it('#9 · GERENTE devuelve $100 de una venta de antes de abrir y el conciliador lo anota al cerrar: $726 contados → 0 en las dos firmas', async () => {
    const n = await negocio()
    const venta = await n.cobro(326, hace(50), hace(50))
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    expect(await esperado(s.id)).toBe(826)
    // La devolución se cruzó con la apertura: guardada antes de abrir y sin su movimiento.
    await n.reembolso(venta, 100, null, minutos(s.openedAt, -1))
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashReconciliationEnabled: true } })
    // El conciliador anota la salida de $100 en la gaveta abierta mientras la TPV cierra.
    alFirmar(s.shiftId!, () => conciliador().runNow())

    const r = await contexto(() =>
      closeShiftForVenueWithResult(
        n.venueId,
        s.shiftId!,
        { cashReconciliationAction: 'COUNTED', countedCash: '726.00' },
        { actorStaffId: n.staffId },
      ),
    )
    await conciliador().runNow()

    expect(r.reconciliation.cashDifference).toBe('0.00')
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(gaveta.status).toBe('CLOSED')
    expect(await esperado(s.id)).toBe(726)
    expect(Number(gaveta.overShort)).toBe(0)
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).cashDifference)).toBe(0)
  })

  it('#10 · se pierde la respuesta del cierre: el reintento con la misma llave dice la MISMA diferencia que la primera ($0)', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const serial = `AVQD-${randomUUID().slice(0, 8)}`
    await prisma.terminal.create({ data: { venueId: n.venueId, serialNumber: serial, name: 'TPV', type: 'TPV_ANDROID', status: 'ACTIVE' } })
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashReconciliationEnabled: true } })
    // Un cobro de $80 hecho antes de abrir llega mientras la TPV cierra; la CAJERA contó $580.
    alFirmar(s.shiftId!, () => n.cobro(80, minutos(s.openedAt, -15), new Date()))
    const cuerpo = { cashReconciliationAction: 'COUNTED', countedCash: '580.00' }
    const llave = {
      actorStaffId: n.staffId,
      operation: {
        operationId: cuid(),
        terminalSerial: serial,
        closedAtLocal: new Date().toISOString(),
        isOfflineReplay: false,
        cashDrawerSessionId: s.id,
      },
    }

    const primera = await contexto(() => closeShiftForVenueWithResult(n.venueId, s.shiftId!, cuerpo, llave))
    const reintento = await contexto(() => closeShiftForVenueWithResult(n.venueId, s.shiftId!, cuerpo, llave))

    expect(primera.reconciliation.cashDifference).toBe('0.00')
    expect(reintento.reconciliation.cashDifference).toBe('0.00')
    expect(reintento.shift.cashDifference?.toFixed(2)).toBe('0.00')
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).cashDifference)).toBe(0)
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(0)
  })
})

// Ronda 6 (founder, dirección B: «sólo firma el primero que empezó a cerrar»; Codex vc-codigo-r4 #1, vc-codigo-r5 #1 y #2). La TPV del
// GERENTE y el POS de la CAJERA cierran la misma caja a la vez. Quien empezó primero firma, con su conteo, su esperado y su nombre, en la
// gaveta y en el turno; el otro recibe «ya la cerró otro aparato; tu conteo no se guardó» (409 `CAJA_YA_CERRADA` en el POS, CONFLICT con
// `countApplied=false` en la TPV), lo mismo en el reintento con su llave.
describe('varias cajas · la TPV y el POS cierran la misma caja: sólo firma el primero (ronda 6)', () => {
  afterEach(() => jest.restoreAllMocks())
  const contexto = <T>(fn: () => Promise<T>) =>
    runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'POST /api/v1/prueba' }, fn)
  const PRINCIPAL: Caja = { tipo: 'PRINCIPAL' }
  const conciliador = () => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) })

  /** Caja principal con $500 y un retiro de $50 (esperado $450); la CAJERA cierra en el POS y el GERENTE en una TPV con su llave. */
  async function conRetiro() {
    const n = await negocio()
    await n.abrir(PRINCIPAL, 500)
    const s = await sesionAbierta(n.venueId, null)
    await payOut({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', amount: 50, sessionId: s.id })
    expect(await esperado(s.id)).toBe(450)
    const gerente = (
      await prisma.staff.create({
        data: { email: `gerente-${randomUUID()}@staff.test`, firstName: 'Gerente', lastName: 'Red', active: true },
      })
    ).id
    await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: gerente, role: StaffRole.MANAGER } })
    const serial = `AVQD-${randomUUID().slice(0, 8)}`
    await prisma.terminal.create({ data: { venueId: n.venueId, serialNumber: serial, name: 'TPV', type: 'TPV_ANDROID', status: 'ACTIVE' } })
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashReconciliationEnabled: true } })
    // Fija: el reintento con la misma llave manda el MISMO cuerpo.
    const closedAtLocal = new Date().toISOString()
    const cerrarEnLaTpv = (contado: string, operationId: string) =>
      contexto(() =>
        closeShiftForVenueWithResult(
          n.venueId,
          s.shiftId!,
          { cashReconciliationAction: 'COUNTED', countedCash: contado },
          {
            actorStaffId: gerente,
            operation: { operationId, terminalSerial: serial, closedAtLocal, isOfflineReplay: false, cashDrawerSessionId: s.id },
          },
        ),
      )
    const cerrarEnElPos = (contado: number, localId: string) =>
      closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: contado, sessionId: s.id, localId })
    return { n, s, gerente, cerrarEnLaTpv, cerrarEnElPos }
  }

  async function lasDosFirmas(sessionId: string, shiftId: string) {
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: sessionId } })
    const turno = await prisma.shift.findUniqueOrThrow({ where: { id: shiftId } })
    return {
      gaveta: {
        status: gaveta.status,
        contado: gaveta.actualAmount?.toFixed(2),
        diferencia: gaveta.overShort?.toFixed(2),
        quien: gaveta.closedByStaffId,
      },
      turno: {
        status: turno.status,
        contado: turno.cashDeclared?.toFixed(2),
        diferencia: turno.cashDifference?.toFixed(2),
        quien: turno.closedById,
      },
    }
  }

  /** El POS cierra la gaveta y, ENTRE sus dos commits (gaveta → turno), corre `enMedio` (la TPV reclama el turno). */
  function entreLosDosCommitsDelPos(enMedio: () => Promise<unknown>, alEntregar?: () => Promise<unknown>) {
    const real = turnoDeCaja.cerrarTurnoDeCaja
    let llamada = 0
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockImplementation(async p => {
      // 1ª: la mitad del turno del POS. 2ª: la entrega de la TPV a la gaveta firmada (ocurre DENTRO de la 1ª: cada una con su número).
      const esta = ++llamada
      if (esta === 1) await enMedio()
      if (esta === 2 && alEntregar) await alEntregar()
      return real(p)
    })
    return () => llamada
  }

  /** Lo que hay firmado en la gaveta en este momento: su estado y sus movimientos de cierre. */
  async function firmaDeLaGaveta(sessionId: string) {
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({
      where: { id: sessionId },
      select: { status: true, actualAmount: true },
    })
    return {
      status: gaveta.status,
      contado: gaveta.actualAmount?.toFixed(2) ?? null,
      cierres: await prisma.cashDrawerEvent.count({ where: { sessionId, type: 'CLOSE' } }),
    }
  }

  // Ronda 7 (Codex vc-codigo-r6 #1): mientras la TPV cierra y la gaveta sigue SIN firmar, la respuesta al POS no es final: 409
  // `SHIFT_CLOSE_IN_PROGRESS` (el POS la reintenta y no saca el conteo de su cola), con llave y sin llave. `CAJA_YA_CERRADA` sólo ya firmada.
  it('TPV primero: el GERENTE confirma $440 y la CAJERA manda $450 con el turno ya reclamado → el POS, con y sin llave, recibe 409 SHIFT_CLOSE_IN_PROGRESS y nada se firma; la TPV firma $440 (−$10) con su nombre en las dos; el reintento del POS con su llave recibe CAJA_YA_CERRADA', async () => {
    const { n, s, gerente, cerrarEnLaTpv, cerrarEnElPos } = await conRetiro()
    const llaveDelPos = randomUUID()
    let delPos: unknown
    let sinLlave: unknown
    let mientras: Awaited<ReturnType<typeof firmaDeLaGaveta>> | undefined
    alFirmar(s.shiftId!, async () => {
      delPos = await cerrarEnElPos(450, llaveDelPos).catch(e => e)
      // Una app que no manda llave ni gaveta: la abierta de la caja del aparato (la principal).
      sinLlave = await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 450 }).catch(e => e)
      mientras = await firmaDeLaGaveta(s.id)
    })

    const llaveDeLaTpv = cuid()
    const primera = await cerrarEnLaTpv('440.00', llaveDeLaTpv)
    const reintento = await cerrarEnLaTpv('440.00', llaveDeLaTpv)

    expect(delPos).toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(sinLlave).toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(mientras).toEqual({ status: 'OPEN', contado: null, cierres: 0 })
    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '440.00', diferencia: '-10.00', quien: gerente },
      turno: { status: 'CLOSED', contado: '440.00', diferencia: '-10.00', quien: gerente },
    })
    expect(primera.operation?.state).toBe('APPLIED')
    expect(primera.reconciliation.cashDifference).toBe('-10.00')
    expect(reintento.operation).toEqual(primera.operation)
    expect(reintento.reconciliation).toEqual(primera.reconciliation)
    // El reintento del POS con su llave, ya firmada por la TPV: «ya la cerró otro aparato», y su $450 no se aplica.
    await expect(cerrarEnElPos(450, llaveDelPos)).rejects.toMatchObject({ statusCode: 409, code: 'CAJA_YA_CERRADA' })
    expect(await firmaDeLaGaveta(s.id)).toEqual({ status: 'CLOSED', contado: '440.00', cierres: 1 })
    expect(await prisma.cashDrawerEvent.count({ where: { venueId: n.venueId, localId: llaveDelPos } })).toBe(0)
    expect(await esperado(s.id)).toBe(450)
  })

  it('TPV primero, con la TPV ya buscando la gaveta y antes de apartarla: el POS con $450 recibe 409 SHIFT_CLOSE_IN_PROGRESS; la TPV firma sus $440', async () => {
    const { s, gerente, cerrarEnLaTpv, cerrarEnElPos } = await conRetiro()
    const real = cashDrawerPosting.adoptarAntesDeFirmar
    let delPos: unknown
    let entro = false
    jest.spyOn(cashDrawerPosting, 'adoptarAntesDeFirmar').mockImplementation(async (tx, venueId, sessionId) => {
      // Una sola vez: el cierre del POS también pasa por aquí (con la marca puesta antes, va directo al real).
      if (!entro && (await prisma.shift.findUnique({ where: { id: s.shiftId! }, select: { status: true } }))?.status === 'CLOSING') {
        entro = true
        delPos = await cerrarEnElPos(450, randomUUID()).catch(e => e)
      }
      return real(tx, venueId, sessionId)
    })

    const primera = await cerrarEnLaTpv('440.00', cuid())

    expect(delPos).toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(primera.operation?.state).toBe('APPLIED')
    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '440.00', diferencia: '-10.00', quien: gerente },
      turno: { status: 'CLOSED', contado: '440.00', diferencia: '-10.00', quien: gerente },
    })
  })

  it('TPV primero, pero la TPV falla y suelta el turno: el POS recibió SHIFT_CLOSE_IN_PROGRESS (lo reintenta) y su reintento con la MISMA llave cierra $450 ($0) a nombre de la CAJERA; el de la TPV recibe CONFLICT', async () => {
    const { n, s, cerrarEnLaTpv, cerrarEnElPos } = await conRetiro()
    const llaveDelPos = randomUUID()
    let delPos: unknown
    alFirmar(s.shiftId!, async () => {
      delPos = await cerrarEnElPos(450, llaveDelPos).catch(e => e)
      throw new Error('la TPV se cae a media firma')
    })
    const llaveDeLaTpv = cuid()
    await expect(cerrarEnLaTpv('440.00', llaveDeLaTpv)).rejects.toThrow('la TPV se cae a media firma')
    // No es final: el POS (desde 2.22) deja el conteo en su cola y lo reintenta con la misma llave y el mismo cuerpo.
    expect(delPos).toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect((await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).status).toBe('OPEN')
    expect(await firmaDeLaGaveta(s.id)).toEqual({ status: 'OPEN', contado: null, cierres: 0 })

    expect(await cerrarEnElPos(450, llaveDelPos)).toMatchObject({ status: 'CLOSED' })
    const tpv = await cerrarEnLaTpv('440.00', llaveDeLaTpv)

    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
      turno: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
    })
    expect(tpv.operation).toMatchObject({ state: 'CONFLICT', countApplied: false, submittedCountedCash: '440.00' })
  })

  // Ronda 7, medición pedida (vc-r6 #1): si la TPV muere con el turno en CLOSING, el reclamo NO es para siempre. El vigilante
  // (`shift-close-watchdog`, cada minuto en el segundo :35) reabre el turno cuando su reclamo lleva 5 min sin moverse; el reintento del POS
  // cierra entonces con su conteo. Antes de eso, el POS sigue recibiendo SHIFT_CLOSE_IN_PROGRESS (lo reintenta: entre 5 y 6 min).
  it('la TPV muere con el turno reclamado: el POS recibe SHIFT_CLOSE_IN_PROGRESS; a los 4 min sigue igual; pasados 5 min el vigilante reabre el turno y el reintento del POS cierra $450 ($0)', async () => {
    const { n, s, cerrarEnElPos } = await conRetiro()
    await prisma.shift.update({ where: { id: s.shiftId! }, data: { status: 'CLOSING' } })
    // Sólo los turnos de este negocio (la base de pruebas es compartida con otras suites).
    const vigilante = (minutos: number) =>
      new ShiftCloseWatchdogJob({
        cron: { start: () => undefined, stop: () => undefined },
        now: () => new Date(Date.now() + minutos * 60_000),
        retryEntry: (async (fn: () => Promise<Array<{ venueId: string }>>) => (await fn()).filter(c => c.venueId === n.venueId)) as never,
      }).runNow()
    const llave = randomUUID()

    await expect(cerrarEnElPos(450, llave)).rejects.toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(await vigilante(4)).toMatchObject({ reopened: 0 })
    await expect(cerrarEnElPos(450, llave)).rejects.toMatchObject({ statusCode: 409, code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(await vigilante(6)).toMatchObject({ reopened: 1 })

    expect(await cerrarEnElPos(450, llave)).toMatchObject({ status: 'CLOSED' })
    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
      turno: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
    })
  })

  it('POS primero (Codex r5 #2): la CAJERA firma $450 y la TPV del GERENTE reclama entre los dos commits del POS con $440 → CONFLICT; el turno dice $450, $0 y el nombre y la hora de la CAJERA; cada reintento dice lo mismo', async () => {
    const { n, s, cerrarEnLaTpv, cerrarEnElPos } = await conRetiro()
    const llaveDeLaTpv = cuid()
    let primera: Awaited<ReturnType<typeof cerrarEnLaTpv>> | undefined
    const llamadas = entreLosDosCommitsDelPos(async () => {
      primera = await cerrarEnLaTpv('440.00', llaveDeLaTpv)
    })
    const llaveDelPos = randomUUID()

    expect(await cerrarEnElPos(450, llaveDelPos)).toMatchObject({ status: 'CLOSED' })

    expect(llamadas()).toBe(2)
    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
      turno: { status: 'CLOSED', contado: '450.00', diferencia: '0.00', quien: n.staffId },
    })
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    const turno = await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })
    // La hora es la del cierre del POS (como cuando el POS cierra solo), nunca la del reclamo de la TPV, que fue antes.
    expect(turno.endTime!.getTime()).toBeGreaterThanOrEqual(gaveta.closedAt!.getTime())
    expect(primera?.operation).toMatchObject({ state: 'CONFLICT', countApplied: false, submittedCountedCash: '440.00' })
    expect(primera?.reconciliation.outcome).toBe('CONFLICT')
    const reintento = await cerrarEnLaTpv('440.00', llaveDeLaTpv)
    expect(reintento.operation).toEqual(primera?.operation)
    expect(reintento.reconciliation).toEqual(primera?.reconciliation)
    expect(await cerrarEnElPos(450, llaveDelPos)).toMatchObject({ sessionId: s.id, status: 'CLOSED', reintento: true })
  })

  // hz:de3ca3e4:D1 (plan v11 C, C1): antes el conciliador recalculaba las dos firmas a $0; ahora el corte firmado (+$80) no se mueve y
  // el cobro queda debajo, «llegó después» (+$80 → diferencia con lo que llegó $0).
  it('POS primero (Codex r5 #1): $500 − $50; la CAJERA cierra $530 y un cobro de $80 sin su movimiento (llegó antes del cierre, se guardó después del barrido) deja la gaveta en +$80; el conciliador lo repone marcado mientras el turno se cierra desde la gaveta → las dos firmas dicen +$80', async () => {
    const { n, s, cerrarEnLaTpv, cerrarEnElPos } = await conRetiro()
    let primera: Awaited<ReturnType<typeof cerrarEnLaTpv>> | undefined
    let repuesto: Awaited<ReturnType<ReturnType<typeof conciliador>['runNow']>> | undefined
    let alEntregar: string | undefined
    entreLosDosCommitsDelPos(
      async () => {
        // La gaveta ya firmó $530 contra $450 esperados; el cobro de $80 llega a la base con su hora de llegada antes del cierre.
        const { closedAt } = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id }, select: { closedAt: true } })
        await n.cobro(80, null, new Date(closedAt!.getTime() - 1), null)
        primera = await cerrarEnLaTpv('530.00', cuid())
      },
      // Después de leer la firma de la gaveta (+$80) y antes de que el turno la firme.
      async () => {
        alEntregar = (
          await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id }, select: { overShort: true } })
        ).overShort?.toFixed(2)
        repuesto = await conciliador().runNow()
      },
    )

    await cerrarEnElPos(530, randomUUID())

    expect(alEntregar).toBe('80.00')
    expect(repuesto).toMatchObject({ reposted: 1, errors: 0 })
    expect(await esperado(s.id)).toBe(450)
    expect((await eventos(s.id)).find(e => e.type === 'CASH_SALE')?.posteriorAlCierre).toBe(true)
    expect(await lasDosFirmas(s.id, s.shiftId!)).toEqual({
      gaveta: { status: 'CLOSED', contado: '530.00', diferencia: '80.00', quien: n.staffId },
      turno: { status: 'CLOSED', contado: '530.00', diferencia: '80.00', quien: n.staffId },
    })
    expect(primera?.operation).toMatchObject({ state: 'CONFLICT', countApplied: false })
  })
})

// Codex vc-codigo-r2 #2: el GERENTE devuelve $100 en efectivo desde el panel (sin hora) justo cuando la CAJERA abre. La apertura leyó la
// venta de $326 antes de ver la devolución (la sumó), y la devolución buscó la caja abierta antes de verla (salió sin movimiento) y quedó
// fechada antes de abrir. Venta y devolución van juntas: la devolución entra a la sesión que adoptó su venta.
describe('varias cajas · devolución que se cruza con la apertura (Codex vc-codigo-r2 #2)', () => {
  const conciliador = () => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) })

  async function aperturaQueAdoptoLaVenta() {
    const n = await negocio()
    const venta = await n.cobro(326, hace(50), hace(50))
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    expect(await esperado(s.id)).toBe(826)
    // La devolución se guardó (sin hora: panel) con su llegada ANTES de la apertura, y su movimiento no se pudo anotar.
    await n.reembolso(venta, 100, null, minutos(s.openedAt, -1))
    return { n, s, venta }
  }

  it('con la caja aún abierta: el conciliador anota la salida de $100 en la sesión que sumó la venta → «Debe haber» $726', async () => {
    const { s } = await aperturaQueAdoptoLaVenta()

    await conciliador().runNow()

    const salida = (await eventos(s.id)).find(e => e.type === 'PAY_OUT')
    expect(salida && Number(salida.amount)).toBe(100)
    expect(await esperado(s.id)).toBe(726)
  })

  it('si la caja ya cerró con $726 contados (−$100), el conciliador la repone en ESA sesión, marcada, y el corte firmado se queda en −$100 (C1)', async () => {
    const { n, s } = await aperturaQueAdoptoLaVenta()
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 726, sessionId: s.id })
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(-100)

    await conciliador().runNow()

    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(-100)
    const salida = (await eventos(s.id)).find(e => e.type === 'PAY_OUT')
    expect([salida && Number(salida.amount), salida?.posteriorAlCierre]).toEqual([100, true])
  })

  it('una devolución de esa venta hecha DESPUÉS de cerrar (sin caja abierta) no entra a la sesión cerrada', async () => {
    const n = await negocio()
    const venta = await n.cobro(326, hace(50), hace(50))
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 826, sessionId: s.id })
    await n.reembolso(venta, 100, null, new Date(Date.now() + 1000))

    await conciliador().runNow()

    expect((await eventos(s.id)).filter(e => e.type === 'PAY_OUT')).toEqual([])
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(0)
  })
})

describe('varias cajas · el conciliador y el cobro que llega después de abrir', () => {
  const conciliador = () => new CashDrawerReconcilerJob({ cron: { start: () => undefined, stop: () => undefined }, now: () => hace(-10) })

  it('cobro sin red a las 9:40 que llega DESPUÉS de abrir → el conciliador lo anota en esa sesión con la nota', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = new Date(s.openedAt.getTime() - 25 * 60_000)
    await n.cobro(90, hora, new Date(s.openedAt.getTime() + 1000))

    await conciliador().runNow()
    const venta = (await eventos(s.id)).find(e => e.type === 'CASH_SALE')
    expect(venta && [Number(venta.amount), venta.note]).toEqual([90, notaAntesDeAbrir(hora, n.timezone)])
  })

  it('el mismo cobro llegando después del cierre → no entra (Sin caja)', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 500, sessionId: s.id })
    const hora = new Date(s.openedAt.getTime() - 25 * 60_000)
    await n.cobro(90, hora, new Date(Date.now() + 1000))

    await conciliador().runNow()
    expect((await eventos(s.id)).filter(e => e.type === 'CASH_SALE')).toEqual([])
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(0)
  })

  it('pago guardado antes del cierre pero sin su movimiento (ventana del cierre) → el conciliador lo anota en la cerrada, marcado, sin recalcular (C1)', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = new Date(s.openedAt.getTime() - 25 * 60_000)
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 570, sessionId: s.id })
    const cerrada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(Number(cerrada.overShort)).toBe(70)
    // Llegó (createdAt) antes del cierre, pero se guardó después del barrido: lo simula un createdAt anterior al closedAt.
    await n.cobro(70, hora, new Date(cerrada.closedAt!.getTime() - 1000))

    await conciliador().runNow()
    const despues = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    expect(Number(despues.overShort)).toBe(70)
    const venta = (await eventos(s.id)).find(e => e.type === 'CASH_SALE')
    expect([venta?.note, venta?.posteriorAlCierre]).toEqual([notaAntesDeAbrir(hora, n.timezone), true])
    // `logAction` está simulado en la integración: se comprueba la llamada.
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: n.venueId, action: 'CASH_DRAWER_EVENT_AFTER_CLOSE', entityId: s.id }),
    )
  })

  /** Barra abierta con $500 y cerrada por el turno (`cerrarTurnoDeCaja`) con `conteo`. */
  async function cerradaPorElTurno(conteo: number) {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    await prisma.shift.update({ where: { id: s.shiftId! }, data: { status: 'CLOSED', endTime: new Date() } })
    await cerrarTurnoDeCaja({
      venueId: n.venueId,
      staffId: n.staffId,
      source: 'TURNO_TPV',
      yaCerrado: { shiftId: s.shiftId! },
      conteo: d(conteo),
    })
    const cerrada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })
    return { n, s, cerrada, hora: minutos(s.openedAt, -25) }
  }

  it('cerrarTurnoDeCaja (b): guardado después del barrido con createdAt antes del cierre → el conciliador lo anota en la cerrada', async () => {
    const { n, s, cerrada, hora } = await cerradaPorElTurno(570)
    expect(Number(cerrada.overShort)).toBe(70)
    await n.cobro(70, hora, minutos(cerrada.closedAt!, -1 / 60))

    await conciliador().runNow()
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(70)
    const venta = (await eventos(s.id)).find(e => e.type === 'CASH_SALE')
    expect([venta?.note, venta?.posteriorAlCierre]).toEqual([notaAntesDeAbrir(hora, n.timezone), true])
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: n.venueId, action: 'CASH_DRAWER_EVENT_AFTER_CLOSE', entityId: s.id }),
    )
  })

  it('cerrarTurnoDeCaja (c): llega después del cierre → Sin caja; el corte firmado no cambia', async () => {
    const { n, s, cerrada, hora } = await cerradaPorElTurno(500)
    expect(Number(cerrada.overShort)).toBe(0)
    await n.cobro(70, hora, new Date(Date.now() + 1000))

    await conciliador().runNow()
    expect((await eventos(s.id)).filter(e => e.type === 'CASH_SALE')).toEqual([])
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(0)
  })

  it('C-1: 212 ventas que la regla 2 nunca adopta no tapan la fila; la venta real que sí toca se repone', async () => {
    const n = await negocio()
    const h = (min: number) => minutos(n.corte, min)
    // La caja cerró ayer a las 21:00; abrió hoy a las 4:30 y cerró a las 6:00; abrió otra vez a las 8:00 (abierta).
    await n.sesionDeBarra(h(-8 * 60), h(-7 * 60))
    const a = await n.sesionDeBarra(h(30), h(120))
    const b = await n.sesionDeBarra(h(240))

    const imposibles: string[] = []
    for (let i = 0; i < 70; i++) {
      // De otro día de negocio: el POS cobró $180 a las 22:00 de ayer, con la caja cerrada.
      imposibles.push((await n.cobro(180, h(-6 * 60 + i / 60), h(-6 * 60 + i / 60))).id)
      // Antes del último cierre: cobrado a las 5:30 (la de las 4:30 seguía abierta) y subido con la de las 8:00 abierta.
      imposibles.push((await n.cobro(50, h(90), h(360 + i / 60))).id)
      // Con un reembolso sin hora (del panel): venta y devoluciones juntas.
      const conReembolso = await n.cobro(60, h(180), h(361 + i / 60))
      await n.reembolso(conReembolso, 10, null, h(362 + i / 60))
      imposibles.push(conReembolso.id)
    }
    // Por cuenta de Rappi (I-1): fuera de la regla 2.
    imposibles.push((await n.cobro(200, h(150), h(400), n.barraId, { thirdPartyCashAmount: d(20) })).id)
    // De una caja archivada que tenía una sesión abierta: no adopta.
    const archivada = (await prisma.cashRegister.create({ data: { venueId: n.venueId, name: 'Archivada' } })).id
    await prisma.cashDrawerSession.create({
      data: {
        venueId: n.venueId,
        cashRegisterId: archivada,
        openedByStaffId: n.staffId,
        openedByName: 'Caja',
        openedAt: h(240),
        status: 'OPEN',
        startingAmount: d(100),
      },
    })
    imposibles.push((await n.cobro(70, h(150), h(401), archivada)).id)
    await prisma.cashRegister.update({ where: { id: archivada }, data: { archivedAt: h(410) } })
    // La venta real: cobrada a las 6:30 sin caja, subida con la de las 8:00 abierta, y su movimiento se perdió.
    const real = await n.cobro(90, h(150), h(420))

    // Plan v12 §4 (B6): el conciliador ya no filtra por la regla 2 en su SQL; decide `destinoDelEfectivo` por pago y cada intento
    // rota al final (revisadoPorConciliadorAt, NULLS FIRST). Con 213 pendientes y lotes de 200, la venta real llega a más tardar en la
    // segunda pasada, y ninguna de las imposibles entra a un cajón.
    const fila = await defaults.findUnpostedCashPayments(hace(7 * 24 * 60), hace(-10), 1000)
    expect(fila.filter(p => p.venueId === n.venueId).map(p => p.id)).toContain(real.id)

    await conciliador().runNow()
    await conciliador().runNow()
    const venta = (await eventos(b.id)).find(e => e.type === 'CASH_SALE')
    expect(venta && [Number(venta.amount), venta.note]).toEqual([90, notaAntesDeAbrir(real.horaDelCobro!, n.timezone)])
    expect((await eventos(b.id)).filter(e => e.type === 'CASH_SALE')).toHaveLength(1)
    expect((await eventos(a.id)).filter(e => e.type === 'CASH_SALE')).toEqual([])
    expect(
      await prisma.cashDrawerEvent.count({ where: { venueId: n.venueId, localId: { in: imposibles.map(id => `srv-cash-sale:${id}`) } } }),
    ).toBe(0)
  })
})

describe('varias cajas · el cobro de la cola que llega con la caja abierta (payCashOrder, en línea)', () => {
  const VERSION = 900
  beforeAll(() => {
    VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
  })

  /** Barra abierta y un POS de Barra; `hora` = cuándo cobró sin red; el cobro llega AHORA por la cola. */
  async function cobroDeLaCola(n: Awaited<ReturnType<typeof negocio>>, hora: Date, monto: number) {
    const serial = `SER-${randomUUID().slice(0, 12)}`
    await prisma.terminal.create({
      data: { venueId: n.venueId, serialNumber: serial, name: 'POS Barra', type: 'POS_ANDROID', cashRegisterId: n.barraId },
    })
    const orden = await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `Q-${randomUUID().slice(0, 8)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        paymentStatus: 'PENDING',
        subtotal: d(monto),
        taxAmount: d(0),
        total: d(monto),
        remainingBalance: d(monto),
        createdById: n.staffId,
      },
    })
    await runWithContext(
      {
        correlationId: randomUUID(),
        source: 'http',
        entrypoint: 'POST /api/v1/mobile/venues/:id/sync/intents',
        terminalSerial: serial,
        cliente: { versionCode: VERSION },
        deLaCola: true,
        // La cola manda la caja en que se cobró (`cajaDelCobro` del PAY_CASH), como `/sync/intents`.
        cajaDelCobroPedida: n.barraId,
      },
      () =>
        payCashOrder(n.venueId, orden.id, {
          amount: monto * 100,
          tip: 0,
          staffId: n.staffId,
          idempotencyKey: randomUUID(),
          isOfflineReplay: true,
          createdAtLocal: hora.getTime(),
          horaDelAparato: hora.getTime(),
        }),
    )
    return prisma.payment.findFirstOrThrow({ where: { venueId: n.venueId, orderId: orden.id }, select: { id: true, horaDelCobro: true } })
  }

  it('cobrado antes de abrir, el mismo día → entra a la sesión abierta con la nota «Antes de abrir»', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = minutos(s.openedAt, -20)

    const pago = await cobroDeLaCola(n, hora, 80)
    expect(pago.horaDelCobro).toEqual(hora)
    const venta = (await eventos(s.id)).find(e => e.localId === `srv-cash-sale:${pago.id}`)
    expect(venta && [Number(venta.amount), venta.note]).toEqual([80, notaAntesDeAbrir(hora, n.timezone)])
  })

  it('cobrado el día de negocio anterior (3:30) → no entra por su llegada a la sesión de hoy: Sin caja', async () => {
    const n = await negocio()
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    const hora = minutos(n.corte, -30)

    const pago = await cobroDeLaCola(n, hora, 80)
    expect(pago.horaDelCobro).toEqual(hora)
    expect(await prisma.cashDrawerEvent.count({ where: { venueId: n.venueId, localId: `srv-cash-sale:${pago.id}` } })).toBe(0)
    expect(await esperado(s.id)).toBe(500)
  })
})
