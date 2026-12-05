/**
 * Varias cajas (hz:de3ca3e4:D1, Task 7) contra Postgres REAL: la red de seguridad. Lo cobrado en efectivo en un aparato ANTES de abrir la
 * caja, el mismo día de negocio, se suma a la apertura de esa caja con la nota «Antes de abrir la caja · HH:mm»; nunca a un cierre
 * firmado. Y cada cierre lo barre antes de firmar.
 *
 * La zona del negocio se elige para que AHORA sea mediodía en ella: así ninguna corrida cruza el corte de las 4:00 del día de negocio.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma, StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import { type Caja, VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { abrirTurnoDeCaja, cerrarTurnoDeCaja, esperadoDelCajonAbierto } from '@/services/shared/turnoDeCaja'
import { adoptarLoDeAntesDeAbrir, efectivoAntesDeAbrir, notaAntesDeAbrir } from '@/services/shared/cashDrawerPosting'
import { calculateExpectedAmount, closeSession } from '@/services/mobile/cash-drawer.mobile.service'
import { CashDrawerReconcilerJob } from '@/jobs/cash-drawer-reconciler.job'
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
  const cobro = async (monto: number, hora: Date | null, llega: Date, cashRegisterId: string | null = barraId) => {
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
      },
    })
  }

  /** Un reembolso en efectivo de `venta` (monto negativo, como los guarda el servidor). `hora` null = del panel o del MCP. */
  const reembolso = (venta: { id: string; orderId: string | null }, monto: number, hora: Date | null, llega: Date) =>
    prisma.payment.create({
      data: {
        venueId,
        orderId: venta.orderId!,
        cashRegisterId: barraId,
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

  return { venueId, staffId, barraId, barra, timezone, abrir, cobro, reembolso }
}

const eventos = (sessionId: string) => prisma.cashDrawerEvent.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' }, take: 1000 })
const esperado = async (sessionId: string) =>
  calculateExpectedAmount(await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: sessionId }, include: { events: true } }))
const sesionAbierta = (venueId: string, cashRegisterId: string | null) =>
  prisma.cashDrawerSession.findFirstOrThrow({ where: { venueId, cashRegisterId, status: 'OPEN' } })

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

    await n.abrir(n.barra, 1500)
    const s = await sesionAbierta(n.venueId, n.barraId)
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
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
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
    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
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

    await n.abrir(n.barra, 500)
    const s = await sesionAbierta(n.venueId, n.barraId)
    expect((await eventos(s.id)).filter(e => e.type !== 'OPEN')).toEqual([])
  })

  it('250 cobros antes de abrir: la apertura los anota todos (lotes de 200 + 50) y el esperado los incluye', async () => {
    const n = await negocio()
    for (let i = 0; i < 250; i++) await n.cobro(10, hace(60 - i * 0.1), hace(60 - i * 0.1))

    expect((await efectivoAntesDeAbrir(prisma, { venueId: n.venueId, caja: n.barra }))?.cents).toBe(250_000)
    await n.abrir(n.barra, 100)
    const s = await sesionAbierta(n.venueId, n.barraId)
    expect((await eventos(s.id)).filter(e => e.type === 'CASH_SALE')).toHaveLength(250)
    expect(await esperado(s.id)).toBe(2600)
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

  it('pago guardado antes del cierre pero sin su movimiento (ventana del cierre) → el conciliador lo anota en la cerrada y recalcula', async () => {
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
    expect(Number(despues.overShort)).toBe(0)
    expect((await eventos(s.id)).find(e => e.type === 'CASH_SALE')?.note).toBe(notaAntesDeAbrir(hora, n.timezone))
    // `logAction` está simulado en la integración: se comprueba la llamada.
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: n.venueId, action: 'CASH_DRAWER_ADJUSTED_AFTER_CLOSE', entityId: s.id }),
    )
  })
})
