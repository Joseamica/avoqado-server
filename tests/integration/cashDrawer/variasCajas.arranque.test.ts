/**
 * Varias cajas (hz:de3ca3e4:D1, Task 10, D-M18) contra Postgres REAL: con qué caja nace cada aparato.
 *
 *  - La regla (`cajaPorDefectoDelNegocio`): TPV → principal; POS → principal si la sucursal tuvo una `CashDrawerSession` en 30
 *    días (abierta, o abierta o cerrada desde hace 30 días), si no «Ninguna». El límite se compara en UTC aunque la sesión de la
 *    base esté en America/Mexico_City (Codex r1 #10): un `NOW()` de pared correría el corte 6 horas.
 *  - La migración de datos usa LA MISMA regla por sucursal para cada POS (vc-r1 #11: no mira `createdByDeviceUid`), es
 *    idempotente y no toca un aparato que ya tenga caja (una extra o «Ninguna»). TPV, impresoras y KDS no se tocan.
 *  - Los creadores (`createTpv`, `ensureDeviceTerminal`) y el cambio de tipo (`updateTpv`) usan la regla.
 *
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { Prisma, type TerminalType } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import { cajaPorDefectoDelNegocio } from '@/services/shared/cajaPorDefecto'
import { createTpv, updateTpv } from '@/services/dashboard/tpv.dashboard.service'
import { ensureDeviceTerminal } from '@/services/mobile/deviceRegistry.service'
import { openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { setCajaDelAparato } from '@/services/shared/setCajaDelAparato'
import { runWithContext } from '@/observability/executionContext'
import { enSoloLectura, porSucursal, posSinEfectivo30Dias } from '../../../scripts/varias-cajas-en-seco'

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const DIA = 24 * 60 * 60_000
const HORA = 60 * 60_000
const haceMs = (ms: number) => new Date(Date.now() - ms)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_varias_cajas_arranque'))
if (!carpeta) throw new Error('Falta la migración …_varias_cajas_arranque')
const SQL_DE_LA_MIGRACION = fs.readFileSync(path.join(MIGRACIONES, carpeta, 'migration.sql'), 'utf8')
const SQL_DE_ENCENDER = fs.readFileSync(path.join(MIGRACIONES, '20261222190000_varias_cajas_encender/migration.sql'), 'utf8')

type Sesion = { abiertaHaceMs: number; cerradaHaceMs?: number }

/** Una sucursal con sus sesiones de caja (cualquier caja). */
async function sucursal(sesiones: Sesion[], { conBarra = false } = {}) {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Arranque ${s}`, email: `arr-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Arranque ${s}`, slug: `arr-${s}`, seatCapExempt: true } })).id
  const staffId = (await prisma.staff.create({ data: { email: `arr-${s}@staff.test`, firstName: 'Caja', lastName: 'Arranque' } })).id
  const barraId = conBarra ? (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id : null
  for (const ses of sesiones) {
    await prisma.cashDrawerSession.create({
      data: {
        venueId,
        cashRegisterId: barraId,
        openedByStaffId: staffId,
        openedByName: 'Caja',
        openedAt: haceMs(ses.abiertaHaceMs),
        status: ses.cerradaHaceMs === undefined ? 'OPEN' : 'CLOSED',
        closedAt: ses.cerradaHaceMs === undefined ? null : haceMs(ses.cerradaHaceMs),
        startingAmount: new Prisma.Decimal(500),
      },
    })
  }
  const aparato = (type: TerminalType, caja: { cashRegisterId?: string | null; sinCaja?: boolean; deviceUid?: string } = {}) =>
    prisma.terminal.create({
      data: { venueId, name: `${type} ${randomUUID().slice(0, 6)}`, serialNumber: `ARR-${randomUUID().slice(0, 12)}`, type, ...caja },
      select: { id: true },
    })
  return { venueId, staffId, barraId, aparato }
}

/** Corre `fn` en UNA transacción con la sesión de la base en hora de México, y la deshace al final (nada queda escrito). */
async function enHoraDeMexicoYDeshacer<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  class Deshacer extends Error {
    constructor(readonly valor: T) {
      super('deshacer')
    }
  }
  try {
    await prisma.$transaction(
      async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL timezone = 'America/Mexico_City'`)
        throw new Deshacer(await fn(tx))
      },
      { timeout: 60_000 },
    )
  } catch (e) {
    if (e instanceof Deshacer) return e.valor
    throw e
  }
  throw new Error('inalcanzable')
}

// Los casos de la regla, uno por sucursal. `principal` = lo que debe tocarle a un POS de esa sucursal.
const CASOS: Array<{ nombre: string; sesiones: Sesion[]; principal: boolean }> = [
  { nombre: 'sesión abierta y cerrada hace 29 días', sesiones: [{ abiertaHaceMs: 29 * DIA, cerradaHaceMs: 29 * DIA }], principal: true },
  { nombre: 'sesión de hace 31 días', sesiones: [{ abiertaHaceMs: 31 * DIA, cerradaHaceMs: 31 * DIA }], principal: false },
  { nombre: 'nunca usó caja', sesiones: [], principal: false },
  // ±3 h del corte: un corte calculado con la hora de pared de México (6 h atrás) daría lo contrario en los dos.
  {
    nombre: '30 días menos 3 h (dentro)',
    sesiones: [{ abiertaHaceMs: 30 * DIA - 3 * HORA, cerradaHaceMs: 30 * DIA - 3 * HORA }],
    principal: true,
  },
  {
    nombre: '30 días más 3 h (fuera)',
    sesiones: [{ abiertaHaceMs: 30 * DIA + 3 * HORA, cerradaHaceMs: 30 * DIA + 3 * HORA }],
    principal: false,
  },
  { nombre: 'abierta hace 40 días y cerrada hace 29', sesiones: [{ abiertaHaceMs: 40 * DIA, cerradaHaceMs: 29 * DIA }], principal: true },
  { nombre: 'abierta hace 40 días y sigue abierta', sesiones: [{ abiertaHaceMs: 40 * DIA }], principal: true },
]

describe('varias cajas · arranque: la regla contra Postgres (sesión de la base en hora de México)', () => {
  it.each(CASOS)('POS en una sucursal con $nombre → principal=$principal; una TPV siempre principal', async caso => {
    const s = await sucursal(caso.sesiones)
    const [pos, tpv] = await enHoraDeMexicoYDeshacer(tx =>
      Promise.all([cajaPorDefectoDelNegocio(tx, s.venueId, 'POS_ANDROID'), cajaPorDefectoDelNegocio(tx, s.venueId, 'TPV_ANDROID')]),
    )
    expect(pos).toEqual({ cashRegisterId: null, sinCaja: !caso.principal })
    expect(tpv).toEqual({ cashRegisterId: null, sinCaja: false })
  })
})

describe('varias cajas · arranque: la migración de datos', () => {
  // Codex vc-codigo-r1 #7: el DUEÑO devolvió el POS a «Caja principal» a mano (queda en la bitácora); reaplicar la migración no lo pisa.
  it('no pisa la «Caja principal» elegida a mano en una sucursal sin caja en 30 días', async () => {
    const s = await sucursal([])
    const elegido = (await s.aparato('POS_ANDROID')).id
    const porDefecto = (await s.aparato('POS_ANDROID')).id
    await prisma.activityLog.create({
      data: {
        staffId: s.staffId,
        venueId: s.venueId,
        action: 'TERMINAL_CASH_REGISTER_CHANGED',
        entity: 'Terminal',
        entityId: elegido,
        data: { motivo: 'ELEGIDA', antes: { cashRegisterId: null, sinCaja: true }, despues: { cashRegisterId: null, sinCaja: false } },
      },
    })

    const r = await enHoraDeMexicoYDeshacer(async tx => {
      await tx.$executeRawUnsafe(SQL_DE_LA_MIGRACION)
      return tx.terminal.findMany({ where: { id: { in: [elegido, porDefecto] } }, select: { id: true, sinCaja: true }, take: 2 })
    })

    expect(r.find(t => t.id === elegido)?.sinCaja).toBe(false)
    expect(r.find(t => t.id === porDefecto)?.sinCaja).toBe(true)
  })

  it('aplica la misma regla por sucursal a cada POS, deja TPV/KDS/impresoras y las cajas ya elegidas, y es idempotente', async () => {
    const filas: Array<{ id: string; esperado: { cashRegisterId: string | null; sinCaja: boolean }; que: string }> = []
    for (const caso of CASOS) {
      const s = await sucursal(caso.sesiones, { conBarra: true })
      // Un POS de una sucursal con caja queda en la principal aunque sus cobros no traigan `createdByDeviceUid` (vc-r1 #11):
      // la regla es por sucursal, y estos POS no tienen ni un cobro.
      for (const tipo of ['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'] as TerminalType[]) {
        filas.push({
          id: (await s.aparato(tipo)).id,
          esperado: { cashRegisterId: null, sinCaja: !caso.principal },
          que: `${caso.nombre} · ${tipo}`,
        })
      }
      for (const tipo of ['TPV_ANDROID', 'KDS', 'PRINTER_RECEIPT'] as TerminalType[]) {
        filas.push({ id: (await s.aparato(tipo)).id, esperado: { cashRegisterId: null, sinCaja: false }, que: `${caso.nombre} · ${tipo}` })
      }
      // Ya con caja elegida: no se tocan.
      filas.push({
        id: (await s.aparato('POS_ANDROID', { cashRegisterId: s.barraId })).id,
        esperado: { cashRegisterId: s.barraId, sinCaja: false },
        que: `${caso.nombre} · POS en Barra`,
      })
      filas.push({
        id: (await s.aparato('POS_ANDROID', { sinCaja: true })).id,
        esperado: { cashRegisterId: null, sinCaja: true },
        que: `${caso.nombre} · POS ya en Ninguna`,
      })
      // Y la función contesta lo mismo que la migración para esta sucursal.
      const regla = await enHoraDeMexicoYDeshacer(tx => cajaPorDefectoDelNegocio(tx, s.venueId, 'POS_ANDROID'))
      expect({ caso: caso.nombre, sinCaja: regla.sinCaja }).toEqual({ caso: caso.nombre, sinCaja: !caso.principal })
    }

    const ids = filas.map(f => f.id)
    const leer = (tx: Prisma.TransactionClient) =>
      tx.terminal.findMany({
        where: { id: { in: ids } },
        select: { id: true, cashRegisterId: true, sinCaja: true, updatedAt: true },
        take: ids.length,
      })

    const { primera, segunda, antes, tocadasEnLaSegunda } = await enHoraDeMexicoYDeshacer(async tx => {
      const antes = await leer(tx)
      await tx.$executeRawUnsafe(SQL_DE_LA_MIGRACION)
      const primera = await leer(tx)
      // En la misma transacción la primera ya pasó por TODA la base: la segunda no debe tocar ni una fila.
      const tocadasEnLaSegunda = await tx.$executeRawUnsafe(SQL_DE_LA_MIGRACION)
      const segunda = await leer(tx)
      return { primera, segunda, antes, tocadasEnLaSegunda }
    })

    const porId = new Map(primera.map(r => [r.id, r]))
    for (const f of filas) {
      const r = porId.get(f.id)!
      expect({ que: f.que, cashRegisterId: r.cashRegisterId, sinCaja: r.sinCaja }).toEqual({ que: f.que, ...f.esperado })
    }
    // Idempotente: la segunda corrida no toca ninguna de estas filas y deja todo igual.
    expect(tocadasEnLaSegunda).toBe(0)
    expect(segunda.map(r => [r.id, r.cashRegisterId, r.sinCaja]).sort()).toEqual(
      primera.map(r => [r.id, r.cashRegisterId, r.sinCaja]).sort(),
    )
    // No mueve `updatedAt`: para las apps nada cambió de forma (huellas, sincronización).
    expect(primera.map(r => [r.id, r.updatedAt.getTime()]).sort()).toEqual(antes.map(r => [r.id, r.updatedAt.getTime()]).sort())
  })
})

describe('varias cajas · encender: la migración que regresa a la principal (hz:fb02e3e1:D2)', () => {
  it('con caja abierta o usada en 30 días, el POS que nació en «Ninguna» pasa; el que eligió el DUEÑO, no; sin caja, se queda; idempotente', async () => {
    const abierta = await sucursal([{ abiertaHaceMs: 40 * DIA }])
    const reciente = await sucursal([{ abiertaHaceMs: 2 * DIA, cerradaHaceMs: DIA }])
    const sinCaja = await sucursal([{ abiertaHaceMs: 60 * DIA, cerradaHaceMs: 59 * DIA }])
    const enNinguna = async (s: Awaited<ReturnType<typeof sucursal>>) => (await s.aparato('POS_ANDROID', { sinCaja: true })).id
    const [a, b, c, elegida] = [await enNinguna(abierta), await enNinguna(reciente), await enNinguna(sinCaja), await enNinguna(abierta)]
    await prisma.activityLog.create({
      data: {
        staffId: abierta.staffId,
        venueId: abierta.venueId,
        action: 'TERMINAL_CASH_REGISTER_CHANGED',
        entity: 'Terminal',
        entityId: elegida,
        data: { motivo: 'ELEGIDA', antes: { cashRegisterId: null, sinCaja: false }, despues: { cashRegisterId: null, sinCaja: true } },
      },
    })

    const { filas, segunda } = await enHoraDeMexicoYDeshacer(async tx => {
      await tx.$executeRawUnsafe(SQL_DE_ENCENDER)
      const filas = await tx.terminal.findMany({ where: { id: { in: [a, b, c, elegida] } }, select: { id: true, sinCaja: true }, take: 4 })
      return { filas, segunda: await tx.$executeRawUnsafe(SQL_DE_ENCENDER) }
    })

    expect(Object.fromEntries(filas.map(f => [f.id, f.sinCaja]))).toEqual({ [a]: false, [b]: false, [c]: true, [elegida]: true })
    expect(segunda).toBe(0)
  })
})

describe('varias cajas · arranque: los creadores y el cambio de tipo', () => {
  const conCaja = () => sucursal([{ abiertaHaceMs: 2 * DIA, cerradaHaceMs: 2 * DIA }])
  const sinCaja = () => sucursal([])
  const cajaDe = (id: string) => prisma.terminal.findUniqueOrThrow({ where: { id }, select: { cashRegisterId: true, sinCaja: true } })

  it('createTpv: POS → la regla de la sucursal; TPV → principal', async () => {
    const [a, b] = [await conCaja(), await sinCaja()]
    const posA = await createTpv(a.venueId, { name: 'POS A', type: 'POS_ANDROID' } as any)
    const posB = await createTpv(b.venueId, { name: 'POS B', type: 'POS_DESKTOP' } as any)
    const tpvB = await createTpv(b.venueId, { name: 'TPV B', serialNumber: `ARR${Date.now()}`, type: 'TPV_ANDROID' } as any)
    expect(await cajaDe(posA.id)).toEqual({ cashRegisterId: null, sinCaja: false })
    expect(await cajaDe(posB.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    expect(await cajaDe(tpvB.id)).toEqual({ cashRegisterId: null, sinCaja: false })
  })

  it('ensureDeviceTerminal (la tablet se da de alta sola): la regla de su sucursal', async () => {
    const [a, b] = [await conCaja(), await sinCaja()]
    const alta = (venueId: string, staffId: string) =>
      ensureDeviceTerminal({ venueId, staffId, identity: { deviceUid: randomUUID(), platform: 'ANDROID', manufacturer: 'samsung' } })
    const ra = await alta(a.venueId, a.staffId)
    const rb = await alta(b.venueId, b.staffId)
    expect(await cajaDe(ra!.terminalId)).toEqual({ cashRegisterId: null, sinCaja: false })
    expect(await cajaDe(rb!.terminalId)).toEqual({ cashRegisterId: null, sinCaja: true })
  })

  it('updateTpv: cambiar el tipo aplica la regla del tipo nuevo (Codex r1 #11); sin cambio de tipo no toca la caja', async () => {
    const a = await sucursal([{ abiertaHaceMs: 2 * DIA, cerradaHaceMs: 2 * DIA }], { conBarra: true })
    const b = await sinCaja()

    // Una ficha TPV en una sucursal con caja pasa a POS → principal.
    const fichaA = await a.aparato('TPV_ANDROID')
    await updateTpv(a.venueId, fichaA.id, { type: 'POS_ANDROID' } as any)
    expect(await cajaDe(fichaA.id)).toEqual({ cashRegisterId: null, sinCaja: false })

    // En una sucursal sin caja, a POS → «Ninguna»; y de regreso a TPV → principal.
    const fichaB = await b.aparato('TPV_ANDROID')
    await updateTpv(b.venueId, fichaB.id, { type: 'POS_ANDROID' } as any)
    expect(await cajaDe(fichaB.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    await updateTpv(b.venueId, fichaB.id, { type: 'TPV_ANDROID' } as any)
    expect(await cajaDe(fichaB.id)).toEqual({ cashRegisterId: null, sinCaja: false })

    // Renombrar (o mandar el MISMO tipo) no le quita su caja a un POS en Barra.
    const enBarra = await a.aparato('POS_ANDROID', { cashRegisterId: a.barraId })
    await updateTpv(a.venueId, enBarra.id, { name: 'Barra 1', type: 'POS_ANDROID' } as any)
    expect(await cajaDe(enBarra.id)).toEqual({ cashRegisterId: a.barraId, sinCaja: false })
  })
})

describe('varias cajas · arranque: el script en seco (sólo lectura)', () => {
  const cobro = async (venueId: string, staffId: string, deviceUid: string, method: 'CASH' | 'CREDIT_CARD', haceMs_: number) => {
    const o = await prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID(),
        source: 'APP',
        createdById: staffId,
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        remainingBalance: new Prisma.Decimal(0),
      },
    })
    await prisma.payment.create({
      data: {
        venueId,
        orderId: o.id,
        amount: new Prisma.Decimal(100),
        tipAmount: new Prisma.Decimal(0),
        method,
        status: 'COMPLETED',
        source: 'APP',
        processedById: staffId,
        feePercentage: new Prisma.Decimal(0),
        feeAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(100),
        createdByDeviceUid: deviceUid,
        createdAt: haceMs(haceMs_),
      },
    })
  }

  it('por sucursal da lo mismo que la migración: principal, «Ninguna» y otra caja', async () => {
    const a = await sucursal([{ abiertaHaceMs: 2 * DIA, cerradaHaceMs: 2 * DIA }], { conBarra: true })
    const b = await sucursal([])
    await a.aparato('POS_ANDROID')
    await a.aparato('TPV_ANDROID')
    await a.aparato('POS_ANDROID', { cashRegisterId: a.barraId })
    await b.aparato('POS_ANDROID')
    await b.aparato('POS_IOS')
    await b.aparato('TPV_ANDROID')

    const filas = await enSoloLectura(porSucursal)
    const de = (venueId: string) => {
      const f = filas.find(x => x.venueId === venueId)!
      return { usaCaja: f.usaCaja, principal: f.principal, ninguna: f.ninguna, otraCaja: f.otraCaja }
    }
    expect(de(a.venueId)).toEqual({ usaCaja: true, principal: 2, ninguna: 0, otraCaja: 1 })
    expect(de(b.venueId)).toEqual({ usaCaja: false, principal: 1, ninguna: 2, otraCaja: 0 })
  })

  it('--sin-efectivo-30-dias: sólo POS en la principal de sucursales con caja, sin un cobro en efectivo SUYO en 30 días', async () => {
    const a = await sucursal([{ abiertaHaceMs: 2 * DIA, cerradaHaceMs: 2 * DIA }], { conBarra: true })
    const b = await sucursal([])
    const uid = () => `uid-${randomUUID().slice(0, 8)}`
    const [uConEfectivo, uConTarjeta, uViejo, uSinNada] = [uid(), uid(), uid(), uid()]
    const conEfectivo = await a.aparato('POS_ANDROID', { deviceUid: uConEfectivo })
    const conTarjeta = await a.aparato('POS_ANDROID', { deviceUid: uConTarjeta })
    const efectivoViejo = await a.aparato('POS_ANDROID', { deviceUid: uViejo })
    const sinNada = await a.aparato('POS_DESKTOP', { deviceUid: uSinNada })
    const sinUid = await a.aparato('POS_IOS')
    const enBarra = await a.aparato('POS_ANDROID', { cashRegisterId: a.barraId, deviceUid: uid() })
    const tpv = await a.aparato('TPV_ANDROID')
    const deOtraSucursal = await b.aparato('POS_ANDROID', { deviceUid: uid() })
    await cobro(a.venueId, a.staffId, uConEfectivo, 'CASH', 2 * DIA)
    await cobro(a.venueId, a.staffId, uConTarjeta, 'CREDIT_CARD', 2 * DIA)
    await cobro(a.venueId, a.staffId, uViejo, 'CASH', 31 * DIA)

    const filas = await enSoloLectura(posSinEfectivo30Dias)
    const mias = filas.filter(f => [a.venueId, b.venueId].includes(f.venueId)).map(f => f.terminalId)
    expect(mias.sort()).toEqual([conTarjeta.id, efectivoViejo.id, sinNada.id, sinUid.id].sort())
    for (const fuera of [conEfectivo, enBarra, tpv, deOtraSucursal]) expect(mias).not.toContain(fuera.id)
  })

  it('la transacción del script es de sólo lectura: Postgres rechaza una escritura', async () => {
    const s = await sucursal([])
    const t = await s.aparato('POS_ANDROID')
    await expect(enSoloLectura(db => db.terminal.update({ where: { id: t.id }, data: { sinCaja: true } }))).rejects.toThrow(/read-only/i)
    expect((await prisma.terminal.findUniqueOrThrow({ where: { id: t.id } })).sinCaja).toBe(false)
  })
})

describe('varias cajas · arranque: abrir caja con una app vieja pasa la ficha «Ninguna» a la principal (I1)', () => {
  /** El OPEN móvil de siempre (app vieja: sin `cajaId`), como una petición del POS con su `X-Device-ID`. */
  const abrirDesde = (venueId: string, staffId: string, deviceUid: string, localId?: string, cajaId?: string) =>
    runWithContext(
      {
        correlationId: randomUUID(),
        source: 'http',
        entrypoint: 'POST /api/v1/mobile/venues/:id/cash-drawer/open',
        aparatoDelPos: deviceUid,
      },
      () => openSession({ venueId, staffId, staffName: 'Caja Arranque', startingAmount: 300, localId, cajaId } as any),
    )
  const conEquipo = async (s: Awaited<ReturnType<typeof sucursal>>) => {
    await prisma.venueSettings.create({ data: { venueId: s.venueId, enableShifts: true, requirePinLogin: false } })
    await prisma.staffVenue.create({ data: { venueId: s.venueId, staffId: s.staffId, role: 'OWNER' } })
    return s
  }
  const fichaDe = (id: string) => prisma.terminal.findUniqueOrThrow({ where: { id }, select: { cashRegisterId: true, sinCaja: true } })
  const logsDe = (id: string) =>
    prisma.activityLog.findMany({ where: { entityId: id, action: 'TERMINAL_CASH_REGISTER_CHANGED' }, take: 10 })

  it('un POS en «Ninguna» abre la principal → su ficha queda en la principal, con ActivityLog; el reintento y la ligada no lo repiten', async () => {
    const s = await conEquipo(await sucursal([]))
    const uid = `uid-${randomUUID().slice(0, 8)}`
    const pos = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: uid })
    const llave = randomUUID()

    await abrirDesde(s.venueId, s.staffId, uid, llave)
    expect(await fichaDe(pos.id)).toEqual({ cashRegisterId: null, sinCaja: false })
    const [log] = await logsDe(pos.id)
    expect(log).toMatchObject({ venueId: s.venueId, staffId: s.staffId, entity: 'Terminal' })
    expect(log.data).toMatchObject({ antes: { cashRegisterId: null, sinCaja: true }, despues: { cashRegisterId: null, sinCaja: false } })

    await abrirDesde(s.venueId, s.staffId, uid, llave) // reintento con la misma llave
    await abrirDesde(s.venueId, s.staffId, uid, randomUUID()) // apertura ligada a la caja ya abierta
    expect(await logsDe(pos.id)).toHaveLength(1)
  })

  it('una «Ninguna» que el DUEÑO eligió (app vieja) NO se deshace al abrir caja; una que vino del alta sí pasa a la principal (I1 T11)', async () => {
    const s = await conEquipo(await sucursal([]))
    const [uElegida, uAlta] = [`uid-${randomUUID().slice(0, 8)}`, `uid-${randomUUID().slice(0, 8)}`]
    const elegida = await s.aparato('POS_ANDROID', { deviceUid: uElegida })
    const delAlta = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: uAlta })

    const r = await setCajaDelAparato({
      venueId: s.venueId,
      terminalId: elegida.id,
      destino: 'NINGUNA',
      actor: { staffId: s.staffId, source: 'DASHBOARD' },
    })
    expect(r).toMatchObject({ cambio: true, efectiva: false }) // app vieja: aplica cuando actualice
    expect(await fichaDe(elegida.id)).toEqual({ cashRegisterId: null, sinCaja: true })

    await abrirDesde(s.venueId, s.staffId, uElegida, randomUUID())
    expect(await fichaDe(elegida.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    expect(await logsDe(elegida.id)).toHaveLength(1) // sólo el del DUEÑO

    await abrirDesde(s.venueId, s.staffId, uAlta, randomUUID())
    expect(await fichaDe(delAlta.id)).toEqual({ cashRegisterId: null, sinCaja: false })
  })

  it('abrir la principal desde UN aparato pasa también a los demás POS que nacieron en «Ninguna»; no toca al que eligió el DUEÑO, a Barra ni a otra sucursal (hz:fb02e3e1:D2)', async () => {
    const s = await conEquipo(await sucursal([], { conBarra: true }))
    const otra = await sucursal([])
    const uid = () => `uid-${randomUUID().slice(0, 8)}`
    const uAbre = uid()
    const abre = await s.aparato('POS_ANDROID', { deviceUid: uAbre }) // ya en la principal: la regla no depende de SU ficha
    const hermano = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: uid() })
    const escritorio = await s.aparato('POS_DESKTOP', { sinCaja: true, deviceUid: uid() })
    const elegida = await s.aparato('POS_ANDROID', { deviceUid: uid() })
    const enBarra = await s.aparato('POS_ANDROID', { cashRegisterId: s.barraId, deviceUid: uid() })
    const ajeno = await otra.aparato('POS_ANDROID', { sinCaja: true, deviceUid: uid() })
    await setCajaDelAparato({
      venueId: s.venueId,
      terminalId: elegida.id,
      destino: 'NINGUNA',
      actor: { staffId: s.staffId, source: 'DASHBOARD' },
    })

    await abrirDesde(s.venueId, s.staffId, uAbre, randomUUID())

    for (const t of [abre, hermano, escritorio]) expect(await fichaDe(t.id)).toEqual({ cashRegisterId: null, sinCaja: false })
    expect(await fichaDe(elegida.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    expect(await fichaDe(enBarra.id)).toEqual({ cashRegisterId: s.barraId, sinCaja: false })
    expect(await fichaDe(ajeno.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    expect((await logsDe(hermano.id)).map(l => l.data)).toEqual([expect.objectContaining({ motivo: 'ABRIO_LA_CAJA_PRINCIPAL' })])

    await abrirDesde(s.venueId, s.staffId, uAbre, randomUUID()) // ligada: no repite nada
    expect(await logsDe(hermano.id)).toHaveLength(1)
    expect(await logsDe(abre.id)).toHaveLength(0)
  })

  it('el reintento de una apertura cuya caja ya se cerró no mueve fichas nuevas (Codex r2 #2)', async () => {
    const s = await conEquipo(await sucursal([]))
    const [uAbre, llave] = [`uid-${randomUUID().slice(0, 8)}`, randomUUID()]
    await s.aparato('POS_ANDROID', { deviceUid: uAbre })
    await abrirDesde(s.venueId, s.staffId, uAbre, llave)
    await prisma.cashDrawerSession.updateMany({ where: { venueId: s.venueId }, data: { status: 'CLOSED', closedAt: new Date() } })
    const pendiente = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: `uid-${randomUUID().slice(0, 8)}` })

    await abrirDesde(s.venueId, s.staffId, uAbre, llave)

    expect(await prisma.cashDrawerSession.count({ where: { venueId: s.venueId } })).toBe(1)
    expect(await fichaDe(pendiente.id)).toEqual({ cashRegisterId: null, sinCaja: true })
    expect(await logsDe(pendiente.id)).toHaveLength(0)
  })

  it('el DUEÑO que CONFIRMA «Ninguna» en un aparato que nació así también la eligió: abrir la caja no lo mueve (Codex r2 #3)', async () => {
    const s = await conEquipo(await sucursal([]))
    const uAbre = `uid-${randomUUID().slice(0, 8)}`
    await s.aparato('POS_ANDROID', { deviceUid: uAbre })
    const pos = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: `uid-${randomUUID().slice(0, 8)}` })
    const r = await setCajaDelAparato({
      venueId: s.venueId,
      terminalId: pos.id,
      destino: 'NINGUNA',
      actor: { staffId: s.staffId, source: 'MCP' },
    })
    expect(r.cambio).toBe(false)

    await abrirDesde(s.venueId, s.staffId, uAbre, randomUUID())
    expect(await fichaDe(pos.id)).toEqual({ cashRegisterId: null, sinCaja: true })
  })

  it('el DUEÑO confirma «Ninguna» mientras otro aparato abre la caja: la apertura espera su candado y la respeta (Opus r3 #1)', async () => {
    const s = await conEquipo(await sucursal([]))
    const uAbre = `uid-${randomUUID().slice(0, 8)}`
    await s.aparato('POS_ANDROID', { deviceUid: uAbre })
    const pos = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: `uid-${randomUUID().slice(0, 8)}` })
    let apertura: Promise<unknown> | undefined

    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Terminal" WHERE id = ${pos.id} FOR UPDATE`
        await tx.activityLog.create({
          data: {
            staffId: s.staffId,
            venueId: s.venueId,
            action: 'TERMINAL_CASH_REGISTER_CHANGED',
            entity: 'Terminal',
            entityId: pos.id,
            data: { motivo: 'ELEGIDA' },
          },
        })
        apertura = abrirDesde(s.venueId, s.staffId, uAbre, randomUUID())
        apertura.catch(() => undefined) // si falla, lo dice el `await` de abajo
        // La apertura tiene que estar DETENIDA en este aparato antes de confirmar; si no, la prueba no probaría el cruce.
        for (let i = 0; ; i++) {
          const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"sinCaja"%NO KEY UPDATE%'`
          if (n > 0) break
          if (i > 60) throw new Error('La apertura nunca esperó el candado del aparato')
          await new Promise(r => setTimeout(r, 50))
        }
      },
      { timeout: 15_000 },
    )
    await apertura

    expect(await fichaDe(pos.id)).toEqual({ cashRegisterId: null, sinCaja: true })
  })

  it('abrir sin aparato POS conocido (como la terminal) también pasa a los POS que nacieron en «Ninguna»', async () => {
    const s = await conEquipo(await sucursal([]))
    const pos = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: `uid-${randomUUID().slice(0, 8)}` })
    await openSession({
      venueId: s.venueId,
      staffId: s.staffId,
      staffName: 'Caja Arranque',
      startingAmount: 300,
      localId: randomUUID(),
    } as any)
    expect(await fichaDe(pos.id)).toEqual({ cashRegisterId: null, sinCaja: false })
  })

  it('un aparato ya en la principal, o en «Barra» (abriendo la principal o Barra), no cambia su ficha', async () => {
    const s = await conEquipo(await sucursal([], { conBarra: true }))
    const [uP, uB] = [`uid-${randomUUID().slice(0, 8)}`, `uid-${randomUUID().slice(0, 8)}`]
    const enPrincipal = await s.aparato('POS_ANDROID', { deviceUid: uP })
    const enBarra = await s.aparato('POS_ANDROID', { cashRegisterId: s.barraId, deviceUid: uB })

    await abrirDesde(s.venueId, s.staffId, uP, randomUUID())
    await abrirDesde(s.venueId, s.staffId, uB, randomUUID()) // app vieja: abre la principal aunque su ficha diga Barra
    await abrirDesde(s.venueId, s.staffId, uB, randomUUID(), s.barraId!)

    expect(await fichaDe(enPrincipal.id)).toEqual({ cashRegisterId: null, sinCaja: false })
    expect(await fichaDe(enBarra.id)).toEqual({ cashRegisterId: s.barraId, sinCaja: false })
    expect(await logsDe(enPrincipal.id)).toHaveLength(0)
    expect(await logsDe(enBarra.id)).toHaveLength(0)
  })

  it('si la apertura falla, la ficha no cambia (misma transacción)', async () => {
    const s = await conEquipo(await sucursal([]))
    const uid = `uid-${randomUUID().slice(0, 8)}`
    const pos = await s.aparato('POS_ANDROID', { sinCaja: true, deviceUid: uid })
    // Un cierre de turno en curso: la apertura truena DENTRO de su transacción (SHIFT_CLOSE_IN_PROGRESS), después del cambio de ficha.
    await prisma.shift.create({
      data: { venueId: s.venueId, staffId: s.staffId, startTime: haceMs(HORA), status: 'CLOSING', startingCash: new Prisma.Decimal(0) },
    })
    await expect(abrirDesde(s.venueId, s.staffId, uid, randomUUID())).rejects.toMatchObject({ code: 'SHIFT_CLOSE_IN_PROGRESS' })
    expect(await fichaDe(pos.id)).toEqual({ cashRegisterId: null, sinCaja: true })
  })
})
