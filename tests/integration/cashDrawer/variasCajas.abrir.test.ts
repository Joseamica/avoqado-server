/**
 * Varias cajas (hz:de3ca3e4:D1, Task 6) contra Postgres REAL: abrir y cerrar por caja, y la apertura ligada con memoria (D-M17).
 *
 *  - Cada caja tiene su turno y su gaveta: abrir «Barra» nunca se liga a la principal, ni releva ni hereda el fondo de otra caja.
 *  - Dos aperturas sin red de Barra (dos llaves) dejan UNA sesión; la segunda queda ligada y su llave se guarda en `ActivityLog`
 *    `CASH_DRAWER_OPEN_LINKED`. Su reintento, aun con Barra ya cerrada, regresa ESA sesión (no abre otra; Codex r1 #6).
 *  - El OPEN de una app vieja (sin `cajaId`) abre la principal aunque el aparato ya esté en Barra.
 *  - Un ingreso tardío de una sesión ya contada se anota en ESA sesión (como hoy), nunca en la abierta de hoy ni en otra caja.
 *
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
import { runWithContext } from '@/observability/executionContext'
import { type Caja, VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { abrirTurnoDeCaja } from '@/services/shared/turnoDeCaja'
import { closeSession, openSession, payIn } from '@/services/mobile/cash-drawer.mobile.service'

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const VERSION = 900
const minimasOriginales = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeAll(() => {
  VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
})
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, minimasOriginales))

const hace = (min: number) => new Date(Date.now() - min * 60_000)
const d = (v: number) => new Prisma.Decimal(v)
const PRINCIPAL: Caja = { tipo: 'PRINCIPAL' }
// «Abierto hoy» se siembra unos segundos atrás: con minutos, una corrida poco después de las 04:00 (el corte del día de negocio)
// los vería como de AYER y la apertura los relevaría (pasó en la primera corrida verde).
const HOY = 0.05
const HOY_ANTES = 0.1

/** Un negocio con la principal y «Barra», sin nada abierto. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Abrir ${s}`, email: `abrir-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Abrir ${s}`, slug: `abrir-${s}`, seatCapExempt: true } })).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `abrir-${s}@staff.test`, firstName: 'Caja', lastName: 'Abrir', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barraId = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  const barra: Caja = { tipo: 'EXTRA', id: barraId }

  const abrir = (caja: Caja, localId: string | null, startingCash = 500) =>
    abrirTurnoDeCaja({ venueId, staffId, staffName: 'Caja Abrir', startingCash, source: 'CAJA_MOVIL', localId, caja })

  /** Un turno y (si se pide) su gaveta, abiertos a mano en la caja dada, `minutos` atrás. */
  const sembrar = async (cashRegisterId: string | null, minutos: number, fondo: number, { conGaveta = true, fondoTurno = fondo } = {}) => {
    const turno = (
      await prisma.shift.create({
        data: { venueId, staffId, startTime: hace(minutos), status: 'OPEN', cashRegisterId, startingCash: d(fondoTurno) },
      })
    ).id
    const gaveta = conGaveta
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
              startingAmount: d(fondo),
            },
          })
        ).id
      : null
    return { turno, gaveta }
  }

  const aparato = async (caja: 'BARRA' | 'PRINCIPAL') => {
    const serialNumber = `SER-${randomUUID().slice(0, 12)}`
    await prisma.terminal.create({
      data: { venueId, serialNumber, name: `POS ${caja}`, type: 'POS_ANDROID', cashRegisterId: caja === 'BARRA' ? barraId : null },
    })
    return serialNumber
  }
  return { venueId, staffId, barraId, barra, abrir, sembrar, aparato }
}

/** Corre `fn` como una petición del aparato `serial` (con app que entiende las varias cajas). */
const desde = <T>(serial: string, fn: () => Promise<T>) =>
  runWithContext(
    {
      correlationId: randomUUID(),
      source: 'http',
      entrypoint: 'POST /api/v1/prueba',
      terminalSerial: serial,
      cliente: { versionCode: VERSION },
    },
    fn,
  )

const sesionesDe = (venueId: string, cashRegisterId: string | null) =>
  prisma.cashDrawerSession.findMany({ where: { venueId, cashRegisterId }, orderBy: { openedAt: 'asc' }, take: 20 })
const turnosDe = (venueId: string, cashRegisterId: string | null) =>
  prisma.shift.findMany({ where: { venueId, cashRegisterId }, orderBy: { startTime: 'asc' }, take: 20 })

describe('varias cajas · abrir por caja', () => {
  it('abre Barra con su propia sesión y su propio turno, aunque la principal esté abierta (nunca se liga a la principal)', async () => {
    const n = await negocio()
    const principal = await n.abrir(PRINCIPAL, randomUUID())

    const barra = await n.abrir(n.barra, randomUUID())

    expect(barra.cajaCreada).toBe(true)
    expect(barra.shiftCreado).toBe(true)
    expect(barra.ligada).toBe(false)
    expect(barra.cashDrawerSessionId).not.toBe(principal.cashDrawerSessionId)
    expect(barra.shiftId).not.toBe(principal.shiftId)
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: barra.cashDrawerSessionId } })
    expect(gaveta.cashRegisterId).toBe(n.barraId)
    expect(gaveta.shiftId).toBe(barra.shiftId)
    expect((await prisma.shift.findUniqueOrThrow({ where: { id: barra.shiftId } })).cashRegisterId).toBe(n.barraId)
    // La principal sigue con lo suyo.
    expect((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: principal.cashDrawerSessionId } })).status).toBe('OPEN')
  })

  it('dos aperturas sin red de Barra (dos llaves) dejan UNA sesión; la segunda queda ligada y con su memoria', async () => {
    const n = await negocio()
    const l1 = randomUUID()
    const l2 = randomUUID()

    const primera = await n.abrir(n.barra, l1, 500)
    const segunda = await n.abrir(n.barra, l2, 300)

    expect(primera.ligada).toBe(false)
    expect(segunda.ligada).toBe(true)
    expect(segunda.cajaCreada).toBe(false)
    expect(segunda.reintento).toBe(false)
    expect(segunda.cashDrawerSessionId).toBe(primera.cashDrawerSessionId)
    expect(segunda.shiftId).toBe(primera.shiftId)
    expect(segunda.fondoAplicado).toBe('500') // gana el que contó
    expect(await sesionesDe(n.venueId, n.barraId)).toHaveLength(1)

    const memoria = await prisma.activityLog.findMany({ where: { venueId: n.venueId, action: 'CASH_DRAWER_OPEN_LINKED' }, take: 5 })
    expect(memoria).toHaveLength(1)
    expect(memoria[0].data).toMatchObject({ localId: l2, cashDrawerSessionId: primera.cashDrawerSessionId, shiftId: primera.shiftId })
  })

  it('el reintento de la apertura ligada después de CERRAR Barra regresa la sesión ligada; no abre otra (Codex r1 #6)', async () => {
    const n = await negocio()
    const l1 = randomUUID()
    const l2 = randomUUID()
    const primera = await n.abrir(n.barra, l1)
    await n.abrir(n.barra, l2)
    await closeSession({
      venueId: n.venueId,
      staffId: n.staffId,
      staffName: 'Caja',
      actualAmount: 500,
      sessionId: primera.cashDrawerSessionId,
    })
    expect((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: primera.cashDrawerSessionId } })).status).toBe('CLOSED')

    const reintento = await n.abrir(n.barra, l2)

    expect(reintento.reintento).toBe(true)
    expect(reintento.ligada).toBe(true)
    expect(reintento.cajaCreada).toBe(false)
    expect(reintento.cashDrawerSessionId).toBe(primera.cashDrawerSessionId)
    expect(await sesionesDe(n.venueId, n.barraId)).toHaveLength(1)
    expect(await turnosDe(n.venueId, n.barraId)).toHaveLength(1)
    // Y no deja otra memoria.
    expect(await prisma.activityLog.count({ where: { venueId: n.venueId, action: 'CASH_DRAWER_OPEN_LINKED' } })).toBe(1)

    // El reintento de la PRIMERA (la que abrió) también regresa la suya.
    const propia = await n.abrir(n.barra, l1)
    expect(propia).toMatchObject({ reintento: true, cajaCreada: true, ligada: false, cashDrawerSessionId: primera.cashDrawerSessionId })
    expect(propia.shiftId).toBe(primera.shiftId)
  })

  // Codex vc-codigo-r1 #4: lo mismo en la PRINCIPAL (la caja de toda sucursal con una sola caja). La respuesta conserva sus campos.
  it('el reintento de la apertura ligada de la PRINCIPAL después de cerrarla regresa la sesión ligada; no abre otra', async () => {
    const n = await negocio()
    const l1 = randomUUID()
    const l2 = randomUUID()
    const primera = await n.abrir(PRINCIPAL, l1)
    const ligada = await n.abrir(PRINCIPAL, l2)
    expect(ligada.ligada).toBe(true)
    await closeSession({
      venueId: n.venueId,
      staffId: n.staffId,
      staffName: 'Caja',
      actualAmount: 500,
      sessionId: primera.cashDrawerSessionId,
    })

    const reintento = await n.abrir(PRINCIPAL, l2)

    // hz:de3ca3e4:D1 (salida A, S2): el reintento no lleva `versionDeLaOperacion` (su número ya lo dio la primera respuesta).
    const sinNumero = (r: object) =>
      Object.keys(r)
        .filter(k => k !== 'versionDeLaOperacion')
        .sort()
    expect(Object.keys(reintento).sort()).toEqual(sinNumero(ligada))
    expect(reintento).not.toHaveProperty('versionDeLaOperacion')
    expect(reintento).toMatchObject({ reintento: true, ligada: true, cajaCreada: false, cashDrawerSessionId: primera.cashDrawerSessionId })
    expect(reintento.shiftId).toBe(primera.shiftId)
    expect(await sesionesDe(n.venueId, null)).toHaveLength(1)
    expect(await turnosDe(n.venueId, null)).toHaveLength(1)
  })

  it('por la ruta móvil: el OPEN con `cajaId` abre esa caja; el reintento ligado contesta la sesión cerrada con `reintento`', async () => {
    const n = await negocio()
    const tablet = await n.aparato('BARRA')
    const l1 = randomUUID()
    const l2 = randomUUID()

    const a = await desde(tablet, () =>
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 500, localId: l1, cajaId: n.barraId }),
    )
    const b = await desde(tablet, () =>
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 500, localId: l2, cajaId: n.barraId }),
    )
    expect(b.id).toBe(a.id)
    expect(b.cajaCreada).toBe(false)
    expect((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: a.id } })).cashRegisterId).toBe(n.barraId)

    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 500, sessionId: a.id })
    const c = await desde(tablet, () =>
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 500, localId: l2, cajaId: n.barraId }),
    )
    expect(c).toMatchObject({ id: a.id, status: 'CLOSED', reintento: true, cajaCreada: false })
  })

  it('el OPEN viejo sin `cajaId` desde un aparato ya en Barra abre la PRINCIPAL', async () => {
    const n = await negocio()
    const tablet = await n.aparato('BARRA')

    const r = await desde(tablet, () =>
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 200, localId: randomUUID() }),
    )

    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: r.id } })
    expect(gaveta.cashRegisterId).toBeNull()
    expect((await prisma.shift.findUniqueOrThrow({ where: { id: r.shiftId } })).cashRegisterId).toBeNull()
    expect(await sesionesDe(n.venueId, n.barraId)).toHaveLength(0)
  })

  it('un `cajaId` de otra sucursal o ilegible es un 400 legible y no abre nada', async () => {
    const n = await negocio()
    const otro = await negocio()

    await expect(
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 0, cajaId: otro.barraId }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CAJA_NO_EXISTE' })
    await expect(
      openSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', startingAmount: 0, cajaId: 42 as unknown as string }),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.cashDrawerSession.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('«Ninguna» no tiene caja que abrir: 400', async () => {
    const n = await negocio()
    await expect(n.abrir({ tipo: 'NINGUNA' }, null)).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('varias cajas · relevo y fondo por caja', () => {
  it('abrir Barra releva el turno y la gaveta de AYER de Barra, y no toca los de ayer de la principal', async () => {
    const n = await negocio()
    const deAyerPrincipal = await n.sembrar(null, 3 * 24 * 60, 400)
    const deAyerBarra = await n.sembrar(n.barraId, 3 * 24 * 60, 300)

    const r = await n.abrir(n.barra, randomUUID(), 250)

    expect(r.relevo).toEqual({ shiftCerradoId: deAyerBarra.turno, cajaCerradaId: deAyerBarra.gaveta })
    expect(r.cajaCreada).toBe(true)
    expect(r.fondoAplicado).toBe('250')
    expect((await prisma.shift.findUniqueOrThrow({ where: { id: deAyerBarra.turno } })).status).toBe('CLOSED')
    expect((await prisma.shift.findUniqueOrThrow({ where: { id: deAyerPrincipal.turno } })).status).toBe('OPEN')
    expect((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: deAyerPrincipal.gaveta! } })).status).toBe('OPEN')
  })

  it('gana el que contó, dentro de la MISMA caja: la gaveta abierta de Barra manda, la de la principal no', async () => {
    const n = await negocio()
    await n.sembrar(null, HOY_ANTES, 999)
    const barra = await n.sembrar(n.barraId, HOY, 300)

    const r = await n.abrir(n.barra, randomUUID(), 50)

    expect(r.cashDrawerSessionId).toBe(barra.gaveta)
    expect(r.shiftId).toBe(barra.turno)
    expect(r.fondoAplicado).toBe('300')
  })

  it('el turno de Barra sin gaveta con fondo propio da el fondo de la gaveta nueva de Barra (nunca el de la principal)', async () => {
    const n = await negocio()
    await n.sembrar(null, HOY_ANTES, 999)
    const barra = await n.sembrar(n.barraId, HOY, 0, { conGaveta: false, fondoTurno: 200 })

    const r = await n.abrir(n.barra, randomUUID(), 0)

    expect(r.shiftId).toBe(barra.turno)
    expect(r.cajaCreada).toBe(true)
    const gaveta = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: r.cashDrawerSessionId } })
    expect(gaveta.cashRegisterId).toBe(n.barraId)
    expect(Number(gaveta.startingAmount)).toBe(200)
  })
})

describe('varias cajas · ingreso tardío (D-M17)', () => {
  it('un ingreso sin red que llega después del cierre con conteo de SU sesión se anota en ESA sesión, nunca en la abierta de hoy', async () => {
    const n = await negocio()
    const tablet = await n.aparato('PRINCIPAL')
    const barra = await n.sembrar(n.barraId, 120, 500)
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 600, sessionId: barra.gaveta! })
    const antes = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: barra.gaveta! } })
    expect(Number(antes.overShort)).toBe(100)
    const hoy = await n.sembrar(null, 5, 100)

    // El aparato ya está en la principal (abierta): el ingreso viaja con el id de SU sesión.
    const r = await desde(tablet, () =>
      payIn({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', amount: 100, sessionId: barra.gaveta, localId: randomUUID() }),
    )

    expect(r.created).toBe(true)
    expect(r.event.sessionId).toBe(barra.gaveta)
    // hz:de3ca3e4:D1 (plan v11 C, C1): entra marcado y el corte firmado (+100) NO se mueve.
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: barra.gaveta! } })).overShort)).toBe(100)
    expect((await prisma.cashDrawerEvent.findUniqueOrThrow({ where: { id: r.event.id } })).posteriorAlCierre).toBe(true)
    expect(await prisma.cashDrawerEvent.count({ where: { sessionId: hoy.gaveta!, type: 'PAY_IN' } })).toBe(0)
    expect(
      await prisma.activityLog.count({
        where: { venueId: n.venueId, action: 'CASH_DRAWER_EVENT_AFTER_CLOSE', entityId: barra.gaveta! },
      }),
    ).toBe(1)
  })
})
