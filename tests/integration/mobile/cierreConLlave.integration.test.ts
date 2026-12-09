/**
 * El cierre de caja del POS con LLAVE (`localId`), contra Postgres REAL (hz:de3ca3e4:D1).
 *
 * Antes, si se perdía la respuesta de un cierre que SÍ quedó guardado, el reintento recibía 404 «No hay una caja abierta» y el POS
 * tenía que ADIVINAR si la cerró él u otro aparato. Con `sessionId` + `localId` el SERVIDOR lo dice:
 *   · su propio cierre otra vez → 200 `{ sessionId, status, closedAt, reintento: true }`, sin crear nada;
 *   · lo cerró otro (otro aparato, el panel o el cierre automático) → 409 `CAJA_YA_CERRADA` `{ sessionId, closedAt, cierreAutomatico }`;
 *   Contrato v3: ninguno de los dos lleva importes (el POS cierra con los suyos).
 *   · sin llave (apps viejas) → el 404 de siempre: a ellas nunca se les manda 409.
 */
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { closeSession, openSession, payIn, reintentoDelMismoCierre } from '@/services/mobile/cash-drawer.mobile.service'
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
let otroId: string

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
  otroId = (await prisma.staff.create({ data: { email: `ccl-otra-${suffix}@example.test`, firstName: 'Otra', lastName: 'Cajera' } })).id
  await prisma.staffVenue.create({ data: { staffId: otroId, venueId, role: 'MANAGER' } })
})

afterAll(async () => {
  if (!orgId || !staffId || !venueId || !otraId) return
  const venues = [venueId, otraId]
  await prisma.cashDrawerEvent.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.cashDrawerSession.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.shift.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: [staffId, otroId].filter(Boolean) } } })
  await prisma.staff.deleteMany({ where: { id: { in: [staffId, otroId].filter(Boolean) } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.delete({ where: { id: orgId } })
  await prisma.$disconnect()
})

beforeEach(() => mockLogAction.mockClear())
afterEach(() => jest.restoreAllMocks())

let n = 0
const llave = () => `close-${suffix}-${++n}`
// Cada caja con su turno nuevo: un turno que otra prueba dejó abierto o CLOSING (cierre automático, TPV, r4 #2) no se hereda.
const abrirConTurno = async (v = venueId) => {
  await prisma.shift.updateMany({
    where: { venueId: v, status: { in: ['OPEN', 'CLOSING'] } },
    data: { status: 'CLOSED', endTime: new Date() },
  })
  return openSession({ venueId: v, staffId, staffName: 'Caja Prueba', startingAmount: 500 })
}
const abrir = async (v = venueId) => (await abrirConTurno(v)).id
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

  it('🔴 el MISMO cuerpo otra vez (respuesta perdida) → 200 de reintento sin importes, un solo CLOSE, sin bitácora extra', async () => {
    const id = await abrir()
    const k = llave()
    const primero = await cerrar({ sessionId: id, localId: k })
    mockLogAction.mockClear()
    const otra = await cerrar({ sessionId: id, localId: k, actualAmount: 999 })
    expect(otra).toEqual({ sessionId: id, cashRegisterId: null, status: 'CLOSED', closedAt: primero.closedAt, reintento: true })
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(0)
  })

  it('🔴 otra llave sobre una caja ya cerrada → 409 CAJA_YA_CERRADA con el corte del otro cierre', async () => {
    const id = await abrir()
    const primero = await cerrar({ sessionId: id, localId: llave() })
    mockLogAction.mockClear()
    const error = await cerrar({ sessionId: id, localId: llave(), actualAmount: 1 }).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, code: 'CAJA_YA_CERRADA' })
    expect(error.details).toEqual({ cashRegisterId: null, corte: { sessionId: id, closedAt: primero.closedAt, cierreAutomatico: false } })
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
      details: { corte: { sessionId: id, closedAt: closedAt.toISOString(), cierreAutomatico: true } },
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

  it('🔴 dos peticiones simultáneas con la MISMA llave → la que gana 200 normal, la otra 200 de reintento; un solo CLOSE', async () => {
    const id = await abrir()
    const k = llave()
    const r = await Promise.allSettled([cerrar({ sessionId: id, localId: k }), cerrar({ sessionId: id, localId: k })])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    const v = r.map(x => (x as PromiseFulfilledResult<Record<string, unknown>>).value)
    const normal = v.filter(x => !x.reintento)
    const reintento = v.filter(x => x.reintento === true)
    expect(normal).toHaveLength(1)
    expect(normal[0]).toMatchObject({ id, status: 'CLOSED', actualAmount: 480 })
    expect(reintento).toEqual([{ sessionId: id, cashRegisterId: null, status: 'CLOSED', closedAt: normal[0].closedAt, reintento: true }])
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(1)
  })
  it('la llave ya la usó OTRO movimiento de la caja abierta → 400 y la caja sigue abierta, sin CLOSE', async () => {
    const id = await abrir()
    const k = llave()
    await payIn({ venueId, staffId, staffName: 'Caja Prueba', amount: 10, sessionId: id, localId: k })
    await expect(cerrar({ sessionId: id, localId: k })).rejects.toMatchObject({
      statusCode: 400,
      code: 'CASH_DRAWER_CLOSE_LOCAL_ID_REUSED',
    })
    expect((await prisma.cashDrawerSession.findUnique({ where: { id } }))?.status).toBe('OPEN')
    expect(await closes(id)).toHaveLength(0)
    await cerrar({ sessionId: id, localId: llave() }) // deja la sucursal sin caja abierta para las demás pruebas
  })

  it('🔴 la caja se cerró sola mientras el POS la cerraba (sin liga al turno) → 409 y la caja queda IGUAL, sin escritura', async () => {
    const id = await abrir()
    await prisma.cashDrawerSession.update({ where: { id }, data: { shiftId: null } }) // gaveta sin liga, turno abierto
    let foto: unknown = null
    const real = turnoDeCaja.turnoAbiertoDeLaCaja
    // Justo cuando el POS busca el turno para ligar, el cierre automático le gana la caja.
    jest.spyOn(turnoDeCaja, 'turnoAbiertoDeLaCaja').mockImplementationOnce(async (db, v, caja) => {
      await prisma.cashDrawerSession.update({
        where: { id },
        data: { status: 'CLOSED', closedAt: new Date(), closedByStaffId: null, closedByName: AUTO_CLOSED_BY_NAME, actualAmount: null },
      })
      foto = await prisma.cashDrawerSession.findUnique({ where: { id } })
      return real(db, v, caja)
    })
    await expect(cerrar({ sessionId: id, localId: llave() })).rejects.toMatchObject({ statusCode: 409, code: 'CAJA_YA_CERRADA' })
    expect(foto).not.toBeNull()
    expect(await prisma.cashDrawerSession.findUnique({ where: { id } })).toEqual(foto)
    expect(await closes(id)).toHaveLength(0)
  })
  it('🔴 r3 #1 el reintento llega con la caja cerrada y su turno todavía OPEN → al recibir el 200 el turno ya cerró y la caja nueva abre turno propio', async () => {
    const { id, shiftId } = await abrirConTurno()
    expect(shiftId).toBeTruthy()
    const k = llave()
    // El primer envío cerró el cajón pero todavía no el turno (se perdió su respuesta en ese hueco).
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockResolvedValueOnce({ conConteo: false, motivo: 'CIERRE_EN_CURSO' })
    await cerrar({ sessionId: id, localId: k })
    expect((await prisma.shift.findUnique({ where: { id: shiftId as string } }))?.status).toBe('OPEN')

    const otra = await cerrar({ sessionId: id, localId: k })
    expect(otra).toMatchObject({ sessionId: id, reintento: true })
    expect((await prisma.shift.findUnique({ where: { id: shiftId as string } }))?.status).toBe('CLOSED')

    const b = await openSession({ venueId, staffId, staffName: 'Caja Prueba', startingAmount: 500 })
    expect(b.shiftId).toBeTruthy()
    expect(b.shiftId).not.toBe(shiftId)
    await cerrar({ sessionId: b.id, localId: llave() })
  })

  // r4 #2: el turno de la caja quedó CLOSING (otro cierre lo reclamó y puede terminar o volver a OPEN). El 200 sólo sale con el turno CLOSED.
  const cajaConTurnoClosing = async () => {
    const { id, shiftId } = await abrirConTurno()
    const k = llave()
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockResolvedValueOnce({ conConteo: false, motivo: 'CIERRE_EN_CURSO' })
    await cerrar({ sessionId: id, localId: k })
    await prisma.shift.update({ where: { id: shiftId as string }, data: { status: 'CLOSING' } })
    return { id, shiftId: shiftId as string, k }
  }
  // Ojo: una consulta de Prisma es perezosa; sin `.then()` el cambio programado nunca corre.
  const estadoDelTurno = async (shiftId: string) => (await prisma.shift.findUnique({ where: { id: shiftId } }))?.status

  it('🔴 r4 #2 el turno sigue CLOSING todo el tiempo de espera → 500 (el POS reintenta), nunca 200', async () => {
    const { id, shiftId, k } = await cajaConTurnoClosing()
    const inicio = Date.now()
    await expect(cerrar({ sessionId: id, localId: k })).rejects.toMatchObject({ statusCode: 500 })
    expect(Date.now() - inicio).toBeGreaterThanOrEqual(4000)
    expect(await estadoDelTurno(shiftId)).toBe('CLOSING')
  }, 20000)

  it('🔴 r4 #2 el CLOSING vuelve a OPEN mientras espera → 500, nunca 200', async () => {
    const { id, shiftId, k } = await cajaConTurnoClosing()
    const vuelta = setTimeout(() => prisma.shift.update({ where: { id: shiftId }, data: { status: 'OPEN' } }).then(), 1000)
    await expect(cerrar({ sessionId: id, localId: k })).rejects.toMatchObject({ statusCode: 500 })
    clearTimeout(vuelta)
    expect(await estadoDelTurno(shiftId)).toBe('OPEN')
    // El siguiente reintento sí lo cierra.
    expect(await cerrar({ sessionId: id, localId: k })).toMatchObject({ sessionId: id, reintento: true })
    expect(await estadoDelTurno(shiftId)).toBe('CLOSED')
  }, 20000)

  it('r4 #2 el CLOSING termina en CLOSED mientras espera → 200 de reintento', async () => {
    const { id, shiftId, k } = await cajaConTurnoClosing()
    const fin = setTimeout(
      () => prisma.shift.update({ where: { id: shiftId }, data: { status: 'CLOSED', endTime: new Date() } }).then(),
      1000,
    )
    expect(await cerrar({ sessionId: id, localId: k })).toMatchObject({ sessionId: id, reintento: true })
    clearTimeout(fin)
    expect(await estadoDelTurno(shiftId)).toBe('CLOSED')
  }, 20000)

  it('🔴 r4 #7 el reintento lo manda OTRA sesión → el turno lo firma quien cerró la gaveta, no quien reenvió', async () => {
    const { id, shiftId } = await abrirConTurno()
    const k = llave()
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockResolvedValueOnce({ conConteo: false, motivo: 'CIERRE_EN_CURSO' })
    await cerrar({ sessionId: id, localId: k })
    const r = await closeSession({ venueId, staffId: otroId, staffName: 'Otra Cajera', actualAmount: 480, sessionId: id, localId: k })
    expect(r).toMatchObject({ sessionId: id, reintento: true })
    const turno = await prisma.shift.findUnique({ where: { id: shiftId as string } })
    expect(turno?.status).toBe('CLOSED')
    expect(turno?.closedById).toBe(staffId)
  })
})

// hz:211a4ce9:D4 — lo que usa el atajo que corre ANTES del permiso de la ruta (`devolverCierreYaRegistrado`): sólo contesta si la llave
// cerró ESA caja de ESA sucursal; en cualquier otro caso `null` y la ruta sigue al permiso. Probado con la base real porque decide por
// el único `(venueId, localId)` y por el estado del turno.
describe('reintento del mismo cierre, antes del permiso (D4)', () => {
  it('🔴 su propio cierre ya guardado → el MISMO 200 de reintento que da closeSession, un solo CLOSE, sin bitácora', async () => {
    const id = await abrir()
    const k = llave()
    const primero = await cerrar({ sessionId: id, localId: k })
    mockLogAction.mockClear()
    const r = await reintentoDelMismoCierre(venueId, id, k)
    expect(r).toEqual({ sessionId: id, cashRegisterId: null, status: 'CLOSED', closedAt: primero.closedAt, reintento: true })
    expect(r).toEqual(await cerrar({ sessionId: id, localId: k }))
    expect(await closes(id)).toHaveLength(1)
    expect(cierresEnBitacora()).toBe(0)
  })

  it('el primer envío dejó el turno OPEN → el atajo también lo cierra antes de confirmar (como el reintento de siempre)', async () => {
    const { id, shiftId } = await abrirConTurno()
    const k = llave()
    jest.spyOn(turnoDeCaja, 'cerrarTurnoDeCaja').mockResolvedValueOnce({ conConteo: false, motivo: 'CIERRE_EN_CURSO' })
    await cerrar({ sessionId: id, localId: k })
    jest.restoreAllMocks()
    expect((await prisma.shift.findUnique({ where: { id: shiftId as string } }))?.status).toBe('OPEN')
    expect(await reintentoDelMismoCierre(venueId, id, k)).toMatchObject({ sessionId: id, reintento: true })
    const turno = await prisma.shift.findUnique({ where: { id: shiftId as string } })
    expect(turno?.status).toBe('CLOSED')
    expect(turno?.closedById).toBe(staffId)
  })

  it('caja cerrada por OTRA llave → null (sigue al permiso; con permiso daría el 409 de siempre)', async () => {
    const id = await abrir()
    await cerrar({ sessionId: id, localId: llave() })
    expect(await reintentoDelMismoCierre(venueId, id, llave())).toBeNull()
  })

  it('caja abierta → null, y la llave de un INGRESO de esa caja tampoco cuenta como cierre', async () => {
    const id = await abrir()
    const k = llave()
    await payIn({ venueId, staffId, staffName: 'Caja Prueba', amount: 10, sessionId: id, localId: k })
    expect(await reintentoDelMismoCierre(venueId, id, llave())).toBeNull()
    expect(await reintentoDelMismoCierre(venueId, id, k)).toBeNull()
    expect((await prisma.cashDrawerSession.findUnique({ where: { id } }))?.status).toBe('OPEN')
    await cerrar({ sessionId: id, localId: llave() })
  })

  it('su llave pero con el id de OTRA caja, o desde OTRA sucursal → null', async () => {
    const a = await abrir()
    const k = llave()
    await cerrar({ sessionId: a, localId: k })
    const b = await abrir()
    expect(await reintentoDelMismoCierre(venueId, b, k)).toBeNull()
    expect(await reintentoDelMismoCierre(otraId, a, k)).toBeNull()
    await cerrar({ sessionId: b, localId: llave() })
  })
})
