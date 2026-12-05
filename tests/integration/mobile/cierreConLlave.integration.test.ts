/**
 * El cierre de caja del POS con LLAVE (`localId`), contra Postgres REAL (hz:de3ca3e4:D1).
 *
 * Antes, si se perdía la respuesta de un cierre que SÍ quedó guardado, el reintento recibía 404 «No hay una caja abierta» y el POS
 * tenía que ADIVINAR si la cerró él u otro aparato. Con `sessionId` + `localId` el SERVIDOR lo dice:
 *   · su propio cierre otra vez → 200 con el MISMO corte, sin crear nada;
 *   · lo cerró otro (otro aparato, el panel o el cierre automático) → 409 `CAJA_YA_CERRADA` con el corte de ese cierre;
 *   · sin llave (apps viejas) → el 404 de siempre: a ellas nunca se les manda 409.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { correctCashCount } from '@/services/dashboard/cashCountCorrection.service'
import { closeSession, openSession, payIn, payOut } from '@/services/mobile/cash-drawer.mobile.service'
import { AUTO_CLOSED_BY_NAME } from '@/services/shared/cashDrawerAutoClose'
import * as turnoDeCaja from '@/services/shared/turnoDeCaja'

// `integration-setup.ts` mockea `logAction`: aquí se cuenta en el mock que el reintento no escribe bitácora.
const mockLogAction = logAction as jest.MockedFunction<typeof logAction>
const cierresEnBitacora = () => mockLogAction.mock.calls.filter(([e]) => (e as { action?: string }).action === 'CASH_DRAWER_CLOSED').length

const suffix = `${Date.now()}-${process.pid}`
let orgId: string
let venueId: string
let otraId: string
let staffId: string

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `CierreConLlave Org ${suffix}`, email: `ccl-${suffix}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgId = org.id
  const mk = (n: string) =>
    prisma.venue.create({
      data: { organizationId: orgId, name: `ccl-${n}-${suffix}`, slug: `ccl-${n}-${suffix}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  venueId = (await mk('a')).id
  otraId = (await mk('b')).id
  staffId = (await prisma.staff.create({ data: { email: `ccl-${suffix}@example.test`, firstName: 'Caja', lastName: 'Prueba' } })).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER' } })
  await prisma.staffVenue.create({ data: { staffId, venueId: otraId, role: 'MANAGER' } })
})

afterAll(async () => {
  if (!orgId || !staffId || !venueId || !otraId) return
  const venues = [venueId, otraId]
  await prisma.cashDrawerEvent.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.cashDrawerSession.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.shift.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.staffVenue.deleteMany({ where: { staffId } })
  await prisma.staff.delete({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.delete({ where: { id: orgId } })
  await prisma.$disconnect()
})

beforeEach(() => mockLogAction.mockClear())
afterEach(() => jest.restoreAllMocks())

let n = 0
const llave = () => `close-${suffix}-${++n}`
// Cada caja con su turno nuevo: un turno que otra prueba dejó abierto (cierre automático, TPV) no se hereda.
const abrirConTurno = async (v = venueId) => {
  await prisma.shift.updateMany({ where: { venueId: v, status: 'OPEN' }, data: { status: 'CLOSED', endTime: new Date() } })
  return openSession({ venueId: v, staffId, staffName: 'Caja Prueba', startingAmount: 500 })
}
const abrir = async (v = venueId) => (await abrirConTurno(v)).id
const tardio = (sessionId: string, tipo: 'PAY_IN' | 'PAY_OUT', amount = 50) =>
  (tipo === 'PAY_IN' ? payIn : payOut)({ venueId, staffId, staffName: 'Caja Prueba', amount, sessionId, localId: llave() })
const espera = (ms: number) => new Promise(r => setTimeout(r, ms))
const cerrar = (over: { sessionId?: string | null; localId?: string | null; actualAmount?: number; venueId?: string } = {}) =>
  closeSession({ venueId, staffId, staffName: 'Caja Prueba', actualAmount: 480, ...over } as Parameters<typeof closeSession>[0])
const closes = (sessionId: string) => prisma.cashDrawerEvent.findMany({ where: { sessionId, type: 'CLOSE' } })

describe('cierre de caja con llave', () => {
  it('cierre normal con localId → cierra y el evento CLOSE guarda la llave', async () => {
    const id = await abrir()
    const k = llave()
    const r = await cerrar({ sessionId: id, localId: k })
    expect(r).toMatchObject({ id, status: 'CLOSED', actualAmount: 480, expectedAmount: 500, overShort: -20 })
    const ev = await closes(id)
    expect(ev).toHaveLength(1)
    expect(ev[0].localId).toBe(k)
    expect(cierresEnBitacora()).toBe(1)
  })

  it('🔴 el MISMO cuerpo otra vez (respuesta perdida) → 200 con el MISMO corte, un solo CLOSE, sin bitácora extra', async () => {
    const id = await abrir()
    const k = llave()
    const primero = await cerrar({ sessionId: id, localId: k })
    mockLogAction.mockClear()
    const otra = await cerrar({ sessionId: id, localId: k, actualAmount: 999 })
    expect(otra).toEqual(primero)
    expect(otra.actualAmount).toBe(480)
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(0)
  })

  it('🔴 otra llave sobre una caja ya cerrada → 409 CAJA_YA_CERRADA con el corte del otro cierre', async () => {
    const id = await abrir()
    const primero = await cerrar({ sessionId: id, localId: llave() })
    mockLogAction.mockClear()
    await expect(cerrar({ sessionId: id, localId: llave(), actualAmount: 1 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAJA_YA_CERRADA',
      details: {
        corte: {
          sessionId: id,
          closedAt: primero.closedAt,
          actualAmount: 480,
          expectedAmount: 500,
          closedByName: 'Caja Prueba',
          cierreAutomatico: false,
        },
      },
    })
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(0)
  })

  it('cerrada por el cierre automático (sin llave, sin conteo) → 409 con cierreAutomatico: true', async () => {
    const id = await abrir()
    // Lo que escribe `autoCloseStaleDrawerSessions`: sin conteo, sin persona y sin evento CLOSE.
    const closedAt = new Date()
    await prisma.cashDrawerSession.update({
      where: { id },
      data: { status: 'CLOSED', closedAt, closedByStaffId: null, closedByName: AUTO_CLOSED_BY_NAME, actualAmount: null },
    })
    await expect(cerrar({ sessionId: id, localId: llave() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAJA_YA_CERRADA',
      details: {
        corte: {
          sessionId: id,
          closedAt: closedAt.toISOString(),
          actualAmount: null,
          // Nadie contó: no hay esperado firmado que devolver (antes se recalculaba con los movimientos de ahora).
          expectedAmount: null,
          closedByName: AUTO_CLOSED_BY_NAME,
          cierreAutomatico: true,
        },
      },
    })
    expect(await closes(id)).toHaveLength(0)
  })

  it('🔴 SIN localId sobre una caja cerrada → el 404 de siempre (apps viejas: nunca 409)', async () => {
    const id = await abrir()
    await cerrar({ sessionId: id, localId: llave() })
    await expect(cerrar({ sessionId: id })).rejects.toMatchObject({ statusCode: 404 })
    expect(await closes(id)).toHaveLength(1)
  })

  it('la caja de OTRA sucursal, aunque traiga su misma llave → 404', async () => {
    const id = await abrir(otraId)
    const k = llave()
    await cerrar({ venueId: otraId, sessionId: id, localId: k })
    await expect(cerrar({ sessionId: id, localId: k })).rejects.toMatchObject({ statusCode: 404 })
    await expect(cerrar({ sessionId: id, localId: llave() })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('🔴 dos peticiones simultáneas con la MISMA llave → una cierra, la otra 200 idempotente; un solo CLOSE', async () => {
    const id = await abrir()
    const k = llave()
    const r = await Promise.allSettled([cerrar({ sessionId: id, localId: k }), cerrar({ sessionId: id, localId: k })])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    const [a, b] = r.map(x => (x as PromiseFulfilledResult<Awaited<ReturnType<typeof closeSession>>>).value)
    expect(a.id).toBe(id)
    expect(b.id).toBe(id)
    expect(a.closedAt).toBe(b.closedAt)
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(1)
  })
  // ── Ronda 1 (Codex llave-r1): el corte que se devuelve es el GUARDADO al cerrar, nunca una suma de los movimientos de ahora ──

  it('🔴 #1 un retiro tardío después del cierre NO cambia el corte del reintento con la misma llave', async () => {
    const id = await abrir()
    const k = llave()
    const primero = await cerrar({ sessionId: id, localId: k })
    await tardio(id, 'PAY_OUT', 50) // otra cajera recupera red: el retiro sí salió de ESTA caja
    const otra = await cerrar({ sessionId: id, localId: k })
    expect(otra).toMatchObject({ actualAmount: 480, expectedAmount: 500, overShort: -20 })
    expect({ e: otra.expectedAmount, o: otra.overShort, a: otra.actualAmount, s: otra.shiftId }).toEqual({
      e: primero.expectedAmount,
      o: primero.overShort,
      a: primero.actualAmount,
      s: primero.shiftId,
    })
  })

  it('🔴 #1 «Corregir conteo» del gerente → el reintento devuelve lo guardado vigente con corregido: true', async () => {
    const id = await abrir()
    const k = llave()
    const primero = await cerrar({ sessionId: id, localId: k })
    expect(primero.shiftId).toBeTruthy()
    await correctCashCount({
      venueId,
      shiftId: primero.shiftId as string,
      countedCash: 470,
      reason: 'error de dedo',
      expectedCurrentCount: 480,
      expectedResultingDifference: -30,
      expectedCorrectionCount: 0,
      staffId,
      source: 'DASHBOARD',
    })
    const otra = await cerrar({ sessionId: id, localId: k })
    expect(otra).toMatchObject({ actualAmount: 470, expectedAmount: 500, overShort: -30, corregido: true })
  })

  it('🔴 #2 el 409 trae el esperado que firmó el cierre de la TPV, aunque después entre un ingreso tardío', async () => {
    const { id, shiftId } = await abrirConTurno()
    await turnoDeCaja.cerrarTurnoDeCaja({
      venueId,
      staffId,
      staffName: 'Gerente TPV',
      source: 'TURNO_TPV',
      yaCerrado: { shiftId: shiftId as string },
      conteo: new Prisma.Decimal('480.00'),
    })
    await tardio(id, 'PAY_IN', 50)
    await expect(cerrar({ sessionId: id, localId: llave() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAJA_YA_CERRADA',
      details: { corte: { sessionId: id, actualAmount: 480, expectedAmount: 500, overShort: -20, cierreAutomatico: false } },
    })
  })

  it('🔴 #3 el reintento que llega mientras el primero cierra el turno ESPERA y devuelve el mismo shiftId y el mismo corte', async () => {
    const id = await abrir()
    const k = llave()
    const real = turnoDeCaja.cerrarTurnoDeCaja
    // El primero tarda en cerrar el turno: la gaveta ya está cerrada y commiteada cuando llega el reintento.
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockImplementationOnce(async p => {
      await espera(800)
      return real(p)
    })
    const a = cerrar({ sessionId: id, localId: k })
    await espera(300)
    const b = cerrar({ sessionId: id, localId: k })
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.shiftId).toBeTruthy()
    expect(rb.shiftId).toBe(ra.shiftId)
    expect(rb).toEqual(ra)
    expect(await closes(id)).toHaveLength(1)
  })

  it('🔴 #4 la caja se cerró sola mientras el POS la cerraba (sin liga al turno) → 409 y la caja queda IGUAL, sin escritura', async () => {
    const id = await abrir()
    await prisma.cashDrawerSession.update({ where: { id }, data: { shiftId: null } }) // gaveta sin liga, turno abierto
    let foto: unknown = null
    const real = turnoDeCaja.turnoAbiertoDelNegocio
    // Justo cuando el POS busca el turno para ligar, el cierre automático le gana la caja.
    jest.spyOn(turnoDeCaja, 'turnoAbiertoDelNegocio').mockImplementationOnce(async (db, v) => {
      await prisma.cashDrawerSession.update({
        where: { id },
        data: { status: 'CLOSED', closedAt: new Date(), closedByStaffId: null, closedByName: AUTO_CLOSED_BY_NAME, actualAmount: null },
      })
      foto = await prisma.cashDrawerSession.findUnique({ where: { id } })
      return real(db, v)
    })
    await expect(cerrar({ sessionId: id, localId: llave() })).rejects.toMatchObject({ statusCode: 409, code: 'CAJA_YA_CERRADA' })
    expect(foto).not.toBeNull()
    expect(await prisma.cashDrawerSession.findUnique({ where: { id } })).toEqual(foto)
    expect(await closes(id)).toHaveLength(0)
  })
})
