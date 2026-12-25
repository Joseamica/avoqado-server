/**
 * hz:7d798c6d:D7 — el dueño puede borrar una terminal retirada, pero su serie queda bloqueada (founder, 25-dic): no se da de alta otra vez
 * ni se le pone a otra terminal, en ninguna de sus formas, y sólo un superadmin la desbloquea. Contra Postgres, por los servicios que usan
 * las rutas: la autoridad son los disparadores de la migración 20261225130000.
 *
 * Run with (base desechable, nunca av-db-25):
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'dashboard/serieRetirada' --runInBand --ci
 */
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTerminalOrderTerminalsShipped: jest.fn().mockResolvedValue(true) },
}))
// `deleteVenue` y la limpieza de demos borran también la carpeta de la sucursal: aquí nunca sale una llamada de red.
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  deleteVenueFolder: jest.fn().mockResolvedValue(true),
  deleteFileFromStorage: jest.fn().mockResolvedValue(true),
}))

import type { Request, Response } from 'express'
import type { Terminal, TerminalStatus, TerminalType } from '@prisma/client'

import { createVenueWizard } from '@/controllers/superadmin/onboarding.controller'
import { deleteDisposableDemoSession } from '@/services/cleanup/liveDemoCleanup.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { activateTerminal, checkTerminalActivationStatus } from '@/services/dashboard/terminal-activation.service'
import { assignSerials } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import { createTerminal, deleteTerminal } from '@/services/dashboard/terminals.superadmin.service'
import { createTpv, deleteTpv, updateTpv } from '@/services/dashboard/tpv.dashboard.service'
import { deleteVenue } from '@/services/dashboard/venue.dashboard.service'
import { ensureDeviceTerminal } from '@/services/mobile/deviceRegistry.service'
import { createTerminalForOrg, deleteTerminalForOrg } from '@/services/organization-dashboard/orgTerminals.service'
import { bulkCreateVenues } from '@/services/superadmin/bulkVenueCreation.service'
import { staffSignIn } from '@/services/tpv/auth.tpv.service'
import { tpvHealthService } from '@/services/tpv/tpv-health.service'
import prisma from '@/utils/prismaClient'
import { terminalIdentityKey } from '@/utils/terminalSerial'

import { esperarBloqueado, retener, retenerTerminal } from '../customer-display/barrera'
import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

let f: FixtureDeDepositos
let n = 0
beforeAll(async () => {
  f = await crearFixtureDeDepositos('RET')
  await prisma.venue.update({ where: { id: f.venueA }, data: { kycStatus: 'VERIFIED' } }) // sin esto el pedido no se asigna
})
afterEach(async () => {
  if (!f?.venueA) return
  await prisma.terminal.deleteMany({ where: { venue: { organizationId: f.orgId } } })
  await prisma.retiredTerminalSerial.deleteMany({ where: { serialKey: { contains: f.sufijo.toLowerCase() } } })
  await f.limpiar()
})
afterAll(async () => {
  if (!f?.orgId) return
  // Las sucursales que dan de alta el asistente y el lote.
  const otras = await prisma.venue.findMany({
    where: { organizationId: f.orgId, id: { notIn: [f.venueA, f.venueB] } },
    select: { id: true },
  })
  const venueId = { in: otras.map(v => v.id) }
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.venueSettings.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await f.destruir()
})

/** Una serie pelada, como viene impresa en el aparato. */
const serie = () => `${f.sufijo}${++n}`
const terminal = (
  status: TerminalStatus,
  extra: Partial<Pick<Terminal, 'serialNumber' | 'type' | 'activatedAt' | 'selfRegistered'>> = {},
) =>
  prisma.terminal.create({
    data: { venueId: f.venueA, name: 'Caja 1', type: 'TPV_ANDROID', brand: 'PAX', serialNumber: `AVQD-${serie()}`, status, ...extra },
  })
const enLaBase = (id: string) => prisma.terminal.findUnique({ where: { id }, select: { serialNumber: true, status: true, name: true } })
const cuantas = (pelada: string) => prisma.terminal.count({ where: { serialNumber: { contains: pelada, mode: 'insensitive' } } })

type Quien = { staffId: string; role: string }
const duena = (): Quien => ({ staffId: f.duena, role: 'OWNER' })
const superadmin = (): Quien => ({ staffId: f.ana, role: 'SUPERADMIN' })
/** El token (24 h) todavía dice SUPERADMIN; la base ya no. */
const exSuperadmin = (): Quien => ({ staffId: f.duena, role: 'SUPERADMIN' })

const NO_CAMBIA_DE_SERIE = { statusCode: 400, message: expect.stringMatching(/está retirada y no se le puede cambiar la serie.*soporte/) }
const SERIE_RETIRADA = /serie es de una terminal retirada.*escríbenos a soporte\.$/
/** El renglón de la serie bloqueada. */
const bloqueada = (pelada: string) => prisma.retiredTerminalSerial.findUnique({ where: { serialKey: terminalIdentityKey(pelada) } })

/** `hacer` sale mientras otra transacción tiene la fila; ésta la retira y suelta. */
async function laRetiranEnMedio(t: Terminal, hacer: () => Promise<unknown>) {
  const barrera = await retenerTerminal(t.id)
  const intento = hacer()
  intento.catch(() => {})
  const como = await esperarBloqueado(barrera.pid, intento)
  barrera.soltar(async tx => void (await tx.terminal.update({ where: { id: t.id }, data: { status: 'RETIRED' } })))
  await barrera.transaccion
  expect(como).toBe('bloqueada')
  return intento
}

describe.each<[string, (id: string, q: Quien) => Promise<unknown>]>([
  ['la ruta del negocio', (id, q) => deleteTpv(f.venueA, id, q.staffId)],
  ['la ruta de la organización', (id, q) => deleteTerminalForOrg(f.orgId, id, q.staffId)],
  ['la ruta del superadmin', (id, q) => deleteTerminal(id, { staffId: q.staffId })],
])('borrar por %s', (_puerta, borrar) => {
  it('🔴 una retirada se borra y su serie queda bloqueada, con de quién era, cuándo y quién la borró', async () => {
    const t = await terminal('RETIRED')
    const antes = Date.now()
    await borrar(t.id, duena())
    expect(await enLaBase(t.id)).toBeNull()
    const fila = await bloqueada(t.serialNumber!)
    const sucursal = await prisma.venue.findUniqueOrThrow({ where: { id: f.venueA }, select: { name: true } })
    expect(fila).toMatchObject({
      serialNumber: t.serialNumber,
      terminalId: t.id,
      venueId: f.venueA,
      venueName: sucursal.name,
      organizationId: f.orgId,
      deletedById: f.duena,
    })
    expect(Math.abs(fila!.deletedAt.getTime() - antes)).toBeLessThan(60_000) // en UTC, no en la hora de la sesión de Postgres
  })

  it('una que no está retirada se borra igual que hoy, y su serie queda libre', async () => {
    const t = await terminal('INACTIVE')
    await borrar(t.id, duena())
    expect(await enLaBase(t.id)).toBeNull()
    expect(await bloqueada(t.serialNumber!)).toBeNull()
  })

  it('🔴 LA CARRERA: la retiran entre que la leyó y la borra → se borra y su serie queda bloqueada', async () => {
    const t = await terminal('INACTIVE')
    await laRetiranEnMedio(t, () => borrar(t.id, duena()))
    expect(await enLaBase(t.id)).toBeNull()
    expect(await bloqueada(t.serialNumber!)).toMatchObject({ terminalId: t.id, deletedById: f.duena })
  })

  it('🔴 LA CARRERA: dos la borran a la vez → una la borra, la otra recibe 404, y queda bloqueada una vez', async () => {
    const t = await terminal('RETIRED')
    const barrera = await retenerTerminal(t.id)
    const intentos = [borrar(t.id, duena()), borrar(t.id, superadmin())]
    const terminados = Promise.allSettled(intentos)
    expect(await esperarBloqueado(barrera.pid, intentos[0])).toBe('bloqueada')
    barrera.soltar()
    await barrera.transaccion
    const r = await terminados
    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(r.find(x => x.status === 'rejected')).toMatchObject({ reason: { statusCode: 404 } })
    expect(await enLaBase(t.id)).toBeNull()
    expect(await bloqueada(t.serialNumber!)).not.toBeNull()
  })

  it('🔴 si no se puede guardar quién la borró, no se borra', async () => {
    const t = await terminal('RETIRED')
    await expect(borrar(t.id, { staffId: '\u0000', role: 'OWNER' })).rejects.toThrow() // Postgres no acepta ese texto
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED' })
    expect(await bloqueada(t.serialNumber!)).toBeNull()
  })
})

it('por el negocio, una retirada ya activada o con historial sigue sin borrarse', async () => {
  const t = await terminal('RETIRED', { activatedAt: new Date() })
  await expect(deleteTpv(f.venueA, t.id, f.duena)).rejects.toMatchObject({
    statusCode: 400,
    message: expect.stringMatching(/^(?!.*dar de baja).*No se puede eliminar.*historial\.$/),
  })
  expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED' })
})

it('una retirada de otra sucursal sigue siendo un 404', async () => {
  const t = await terminal('RETIRED')
  await expect(deleteTpv(f.venueB, t.id, f.duena)).rejects.toMatchObject({ statusCode: 404 })
  await expect(updateTpv(f.venueB, t.id, { serialNumber: serie() }, duena())).rejects.toMatchObject({ statusCode: 404 })
})

it('un borrado que espera más de 5 s no se deshace: una terminal con años de uso arrastra su historial', async () => {
  const t = await terminal('RETIRED')
  const barrera = await retenerTerminal(t.id)
  const borrado = deleteTpv(f.venueA, t.id, f.duena)
  borrado.catch(() => {})
  await esperarBloqueado(barrera.pid, borrado)
  await new Promise(r => setTimeout(r, 5_500))
  barrera.soltar()
  await barrera.transaccion
  await borrado
  expect(await enLaBase(t.id)).toBeNull()
  expect(await bloqueada(t.serialNumber!)).toMatchObject({ deletedById: f.duena })
}, 20_000)

it('🔴 lo que no se borra dice cómo darlo de baja, sin mandar a la dueña a «retirarla» (no puede)', async () => {
  const activa = await terminal('ACTIVE', { activatedAt: new Date() })
  const pos = await terminal('ACTIVE', { type: 'POS_ANDROID', selfRegistered: true })
  for (const borrar of [
    () => deleteTerminalForOrg(f.orgId, activa.id, f.duena),
    () => deleteTpv(f.venueA, activa.id, f.duena),
    () => deleteTpv(f.venueA, pos.id, f.duena),
    () => deleteTerminalForOrg(f.orgId, pos.id, f.duena),
  ]) {
    await expect(borrar()).rejects.toMatchObject({
      message: expect.stringMatching(
        /o se puede eliminar.*Para dar de baja este aparato, Avoqado lo marca como «Retirado»: escríbenos a soporte\.$/,
      ),
    })
  }
})

describe('cambiar la serie de una retirada', () => {
  it.each([
    ['la dueña', duena],
    ['quien ya no es superadmin (el token sí lo dice)', exSuperadmin],
  ])('🔴 %s no puede, ni mandando RETIRED ni cambiando el tipo de aparato', async (_q, quien) => {
    const t = await terminal('RETIRED')
    for (const extra of [{}, { status: 'RETIRED' as const }, { type: 'KDS' as const }]) {
      await expect(updateTpv(f.venueA, t.id, { serialNumber: serie(), name: 'Otra', ...extra }, quien())).rejects.toMatchObject(
        NO_CAMBIA_DE_SERIE,
      )
    }
    expect(await enLaBase(t.id)).toEqual({ serialNumber: t.serialNumber, status: 'RETIRED', name: 'Caja 1' })
  })

  it('el formulario que reenvía su misma serie sigue guardando el nombre', async () => {
    const t = await terminal('RETIRED')
    await updateTpv(f.venueA, t.id, { serialNumber: t.serialNumber!, name: 'Robada en enero' }, duena())
    expect(await enLaBase(t.id)).toEqual({ serialNumber: t.serialNumber, status: 'RETIRED', name: 'Robada en enero' })
  })

  it('la reenvía y estaba guardada con un espacio de más: guarda el nombre y no toca la serie', async () => {
    const conEspacio = `${serie()} `
    const t = await terminal('RETIRED', { serialNumber: conEspacio, type: 'KDS' })
    await updateTpv(f.venueA, t.id, { serialNumber: conEspacio, name: 'Cocina' }, duena())
    expect(await enLaBase(t.id)).toEqual({ serialNumber: conEspacio, status: 'RETIRED', name: 'Cocina' })
  })

  it('un superadmin de verdad sí, también para ponerle el prefijo que le falta', async () => {
    const pelada = serie()
    const t = await terminal('RETIRED', { serialNumber: pelada })
    await updateTpv(f.venueA, t.id, { serialNumber: `AVQD-${pelada}` }, superadmin())
    expect((await enLaBase(t.id))?.serialNumber).toBe(`AVQD-${pelada}`)
    const otra = serie()
    await updateTpv(f.venueA, t.id, { serialNumber: otra }, superadmin())
    expect((await enLaBase(t.id))?.serialNumber).toBe(`AVQD-${otra}`)
  })

  it('🔴 ni un superadmin le pone una serie bloqueada', async () => {
    const borrada = await terminal('RETIRED')
    await prisma.terminal.delete({ where: { id: borrada.id } })
    const t = await terminal('RETIRED')
    await expect(updateTpv(f.venueA, t.id, { serialNumber: borrada.serialNumber! }, superadmin())).rejects.toThrow(SERIE_RETIRADA)
    expect((await enLaBase(t.id))?.serialNumber).toBe(t.serialNumber)
  })

  it('a una que no está retirada sí se le quita el espacio de más', async () => {
    const limpia = serie()
    const t = await terminal('ACTIVE', { serialNumber: `${limpia} `, type: 'KDS' })
    await updateTpv(f.venueA, t.id, { serialNumber: limpia }, duena())
    expect((await enLaBase(t.id))?.serialNumber).toBe(limpia)
  })

  it('una que no está retirada la cambia igual que hoy', async () => {
    const t = await terminal('ACTIVE')
    const otra = serie()
    await updateTpv(f.venueA, t.id, { serialNumber: otra }, duena())
    expect((await enLaBase(t.id))?.serialNumber).toBe(`AVQD-${otra}`)
  })

  it('🔴 LA CARRERA: la retiran entre que la dueña la leyó y le cambia la serie → conserva la suya', async () => {
    const t = await terminal('ACTIVE')
    await expect(laRetiranEnMedio(t, () => updateTpv(f.venueA, t.id, { serialNumber: serie() }, duena()))).rejects.toMatchObject(
      NO_CAMBIA_DE_SERIE,
    )
    expect(await enLaBase(t.id)).toMatchObject({ serialNumber: t.serialNumber, status: 'RETIRED' })
  })
})

// Cómo quedó guardada la retirada × cómo la teclean. Sólo TPV_ANDROID se normaliza al guardar.
const GUARDADA: [string, (s: string) => string, TerminalType][] = [
  ['con AVQD-', s => `AVQD-${s}`, 'TPV_ANDROID'],
  ['sin AVQD- (alta vieja)', s => s, 'TPV_ANDROID'],
  ['en minúsculas y con espacios', s => ` ${s.toLowerCase()}\t`, 'KDS'],
]
const TECLEADA: [string, (s: string) => string][] = [
  ['tal cual', s => s],
  ['con AVQD-', s => `AVQD-${s}`],
  ['en minúsculas y con espacios', s => ` avqd-${s.toLowerCase()} `],
]

const PUERTAS_DE_ALTA: [string, (tecleada: string) => Promise<unknown>][] = [
  ['«Agregar terminal» del negocio', s => createTpv(f.venueA, { name: 'Nueva', serialNumber: s } as never)],
  ['«Agregar terminal» del negocio, de otro tipo', s => createTpv(f.venueA, { name: 'Nueva', serialNumber: s, type: 'KDS' } as never)],
  [
    'el alta de la organización y del superadmin',
    s => createTerminal({ venueId: f.venueA, serialNumber: s, name: 'Nueva', type: 'TPV_ANDROID', comerciosAutoAdjuntables: null }),
  ],
  [
    'el alta de la organización y del superadmin, de otro tipo',
    s => createTerminal({ venueId: f.venueA, serialNumber: s, name: 'Nueva', type: 'KDS', comerciosAutoAdjuntables: null }),
  ],
  [
    'cambiarle la serie a otra terminal',
    async s =>
      updateTpv(
        f.venueB,
        (await prisma.terminal.create({ data: { venueId: f.venueB, name: 'Otra', type: 'TPV_ANDROID', status: 'ACTIVE' } })).id,
        { serialNumber: s },
        duena(),
      ),
  ],
  [
    'cambiarle la serie a otra terminal, un superadmin',
    async s =>
      updateTpv(
        f.venueB,
        (await prisma.terminal.create({ data: { venueId: f.venueB, name: 'Otra', type: 'KDS', status: 'ACTIVE' } })).id,
        { serialNumber: s },
        superadmin(),
      ),
  ],
  ['asignar las series de un pedido', s => asignar(s)],
  [
    'el alta de sucursales en lote',
    s =>
      bulkCreateVenues({
        organizationId: f.orgId,
        venues: [{ name: `Lote ${serie()}`, terminals: [{ serialNumber: s, name: 'Nueva', type: 'TPV_ANDROID' }] }],
      }),
  ],
]

async function asignar(serial: string) {
  const pedido = await f.pedido(464_000, {
    paymentStatus: 'PAID',
    fulfillmentStatus: 'AWAITING_SERIALS',
    items: {
      create: [{ brand: 'PAX', model: 'A910S', productName: 'PAX A910S', quantity: 1, unitPriceCents: 400_000, namePrefix: 'Caja' }],
    },
  } as Parameters<FixtureDeDepositos['pedido']>[1])
  const item = await prisma.terminalOrderItem.findFirstOrThrow({ where: { orderId: pedido.id } })
  return assignSerials({ orderId: pedido.id, assignedBy: f.ana, items: [{ orderItemId: item.id, units: [{ name: 'Caja', serial }] }] })
}

/** Dónde está la serie: en su terminal, que sigue retirada, o sólo en la lista de bloqueadas. */
const DONDE: [string, boolean][] = [
  ['que sigue en la lista', false],
  ['que ya borraron', true],
]

describe.each(PUERTAS_DE_ALTA.flatMap(([puerta, alta]) => DONDE.map(([d, borrada]) => [puerta, d, alta, borrada] as const)))(
  '%s, con la serie de una retirada %s',
  (_puerta, _d, alta, borrada) => {
    it.each(GUARDADA.flatMap(([g, guardar, tipo]) => TECLEADA.map(([t, teclear]) => [g, t, guardar, teclear, tipo] as const)))(
      '🔴 guardada %s, tecleada %s: no',
      async (_g, _t, guardar, teclear, tipo) => {
        const pelada = serie()
        const t = await terminal('RETIRED', { serialNumber: guardar(pelada), type: tipo })
        if (borrada) await prisma.terminal.delete({ where: { id: t.id } })
        await expect(alta(teclear(pelada))).rejects.toThrow(SERIE_RETIRADA)
        expect(await cuantas(pelada)).toBe(borrada ? 0 : 1)
      },
    )
  },
)

it.each(PUERTAS_DE_ALTA)('%s, con una serie libre: igual que hoy', async (_puerta, alta) => {
  const pelada = serie()
  await terminal('RETIRED')
  await alta(pelada)
  expect(await cuantas(pelada)).toBe(1)
})

describe('🔴 LA CARRERA: dan de alta la serie en el mismo segundo en que borran la retirada', () => {
  const nueva = (serialNumber: string) =>
    prisma.terminal.create({ data: { venueId: f.venueB, name: 'Nueva', type: 'TPV_ANDROID', status: 'INACTIVE', serialNumber } })
  const rechazo = { statusCode: 409, code: 'TERMINAL_SERIAL_TAKEN', message: expect.stringMatching(SERIE_RETIRADA) }

  it('el borrado va a medias: el alta ya la ve retirada, y después la ve bloqueada', async () => {
    const t = await terminal('RETIRED')
    const barrera = await retener(tx => tx.terminal.delete({ where: { id: t.id } }))
    await expect(createTpv(f.venueB, { name: 'Nueva', serialNumber: t.serialNumber! } as never)).rejects.toMatchObject(rechazo)
    barrera.soltar()
    await barrera.transaccion
    await expect(createTpv(f.venueB, { name: 'Nueva', serialNumber: t.serialNumber! } as never)).rejects.toMatchObject(rechazo)
    expect(await cuantas(t.serialNumber!)).toBe(0)
  })

  // Cuando el alta revisa, la terminal todavía no está retirada: pasa, y se queda esperando en el índice único. Sólo la segunda revisión,
  // con lectura nueva y ya ganado el índice, la detiene.
  it.each<[string, (s: string) => Promise<unknown>]>([
    ['un alta', s => nueva(s)],
    [
      'cambiarle la serie a otra',
      async s => {
        const otra = await prisma.terminal.create({ data: { venueId: f.venueB, name: 'Otra', type: 'TPV_ANDROID', status: 'ACTIVE' } })
        return prisma.terminal.update({ where: { id: otra.id }, data: { serialNumber: s } })
      },
    ],
  ])('%s que esperaba a que terminara el borrado no entra', async (_n, alta) => {
    const t = await terminal('INACTIVE')
    const barrera = await retener(async tx => {
      await tx.terminal.update({ where: { id: t.id }, data: { status: 'RETIRED' } })
      await tx.terminal.delete({ where: { id: t.id } })
    })
    const intento = alta(t.serialNumber!)
    intento.catch(() => {})
    expect(await esperarBloqueado(barrera.pid, intento)).toBe('bloqueada')
    barrera.soltar()
    await barrera.transaccion
    await expect(intento).rejects.toMatchObject(rechazo)
    expect(await cuantas(t.serialNumber!)).toBe(0)
  })

  it('si el borrado se deshace, el alta choca con la que sigue ahí', async () => {
    const t = await terminal('RETIRED')
    const barrera = await retener(tx => tx.terminal.delete({ where: { id: t.id } }))
    barrera.soltar(async () => {
      throw new Error('se deshace')
    })
    await expect(barrera.transaccion).rejects.toThrow('se deshace')
    expect(await bloqueada(t.serialNumber!)).toBeNull()
    await expect(nueva(t.serialNumber!)).rejects.toMatchObject(rechazo)
  })
})

it('la llave de la base es la misma que la del código', async () => {
  const formas = ['AVQD-N860', 'n860', ' avqd-N860\t', '\u00a0N860\ufeff', 'AVQD-AVQD-N860', 'N-860 X', 'AVQD-', '  ', '']
  const filas = await prisma.$queryRaw<{ llave: string }[]>`
    SELECT "terminalSerialKey"(s) AS llave FROM unnest(${formas}::text[]) WITH ORDINALITY AS u(s, i) ORDER BY i`
  expect(filas.map(x => x.llave)).toEqual(formas.map(terminalIdentityKey))
})

describe('Avoqado la desbloquea desde el SUPERADMIN', () => {
  const alta = (serialNumber: string, serieBloqueada?: 'avisar' | 'desbloquear', name = 'Nueva') =>
    createTerminal({
      venueId: f.venueB,
      serialNumber,
      name,
      type: 'TPV_ANDROID',
      staffId: f.ana,
      comerciosAutoAdjuntables: null,
      serieBloqueada,
    })
  const borrada = async (pelada = serie()) => {
    const t = await terminal('RETIRED', { serialNumber: pelada })
    await deleteTpv(f.venueA, t.id, f.duena)
    return pelada
  }

  it('🔴 sin confirmar no pasa: dice de qué negocio era y cuándo la borraron, con su propio código', async () => {
    const pelada = await borrada()
    const { name } = await prisma.venue.findUniqueOrThrow({ where: { id: f.venueA }, select: { name: true } })
    await expect(alta(pelada, 'avisar')).rejects.toMatchObject({
      statusCode: 409,
      code: 'TERMINAL_SERIAL_BLOCKED',
      message: expect.stringContaining(name),
      details: { serialNumber: pelada, venueName: name, deletedAt: expect.any(Date) },
    })
    expect(await cuantas(pelada)).toBe(0)
    expect(await bloqueada(pelada)).not.toBeNull()
  })

  it('🔴 confirmando, la desbloquea y la crea; de quién era queda en la bitácora de Avoqado, no en la del negocio que la recibe', async () => {
    jest.mocked(logAction).mockClear()
    const pelada = await borrada()
    const { terminal: creada } = await alta(pelada, 'desbloquear')
    expect(await enLaBase(creada.id)).toMatchObject({ serialNumber: `AVQD-${pelada}`, status: 'INACTIVE' })
    expect(await bloqueada(pelada)).toBeNull()
    const asientos = jest.mocked(logAction).mock.calls.map(([a]) => a)
    const [desbloqueo, ...otros] = asientos.filter(a => a.action === 'TERMINAL_SERIAL_UNBLOCKED')
    expect(desbloqueo).toMatchObject({
      staffId: f.ana,
      entityId: creada.id,
      data: { serialNumber: pelada, venueId: f.venueA, deletedById: f.duena },
    })
    expect(desbloqueo.venueId ?? desbloqueo.organizationId ?? null).toBeNull()
    expect(otros).toEqual([])
    expect(JSON.stringify(asientos.filter(a => a.venueId === f.venueB))).not.toContain(f.venueA)
  })

  it('🔴 desde la organización no se desbloquea aunque la petición lo pida', async () => {
    const pelada = await borrada()
    await prisma.venue.update({ where: { id: f.venueA }, data: { status: 'ACTIVE' } })
    const pide = { venueId: f.venueA, serialNumber: pelada, name: 'Nueva', type: 'TPV_ANDROID', serieBloqueada: 'desbloquear' }
    await expect(createTerminalForOrg(f.orgId, pide, f.duena, { puedeAsignarComercios: false })).rejects.toThrow(SERIE_RETIRADA)
    expect(await bloqueada(pelada)).not.toBeNull()
    expect(await cuantas(pelada)).toBe(0)
  })

  it('🔴 si el alta falla, la serie sigue bloqueada', async () => {
    const pelada = await borrada()
    await expect(alta(pelada, 'desbloquear', '\u0000')).rejects.toThrow()
    expect(await bloqueada(pelada)).not.toBeNull()
    expect(await cuantas(pelada)).toBe(0)
  })

  it('🔴 confirmar no le quita la marca a una retirada que sigue ahí', async () => {
    const t = await terminal('RETIRED')
    for (const como of ['avisar', 'desbloquear'] as const) {
      // Quien lo lee es Avoqado: no le sirve «escríbenos a soporte».
      await expect(alta(t.serialNumber!, como)).rejects.toMatchObject({
        code: 'TERMINAL_SERIAL_TAKEN',
        message: expect.stringMatching(/sigue en la lista como «Retirada».*mismo negocio, cámbiale el estado.*otro, elimínala/i),
      })
    }
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED' })
  })

  it('una serie libre entra igual que hoy, sin preguntar', async () => {
    jest.mocked(logAction).mockClear()
    const pelada = serie()
    await expect(alta(pelada, 'avisar')).resolves.toMatchObject({ terminal: { serialNumber: `AVQD-${pelada}` } })
    expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'TERMINAL_SERIAL_UNBLOCKED' }))
  })
})

describe('🔴 el aparato que sigue prendido se entera igual, siga su terminal en la lista o ya la hayan borrado', () => {
  const PIN = '4821'
  const contesta = async (hacer: () => Promise<unknown>) =>
    hacer().then(
      dato => ({ dato }),
      e => ({ statusCode: e.statusCode, message: e.message }),
    )
  it.each<[string, (s: string) => Promise<unknown>, unknown]>([
    [
      'el latido',
      s => tpvHealthService.processHeartbeat({ terminalId: s, timestamp: new Date().toISOString(), status: 'ACTIVE' }),
      { statusCode: 401, message: expect.stringContaining('retired') }, // la TPV busca esa palabra para borrar sus datos
    ],
    ['activarla con un código', s => activateTerminal(s, 'ABC123'), { statusCode: 401, message: expect.stringContaining('retired') }],
    [
      'su estado al prender',
      s => checkTerminalActivationStatus(s),
      { dato: expect.objectContaining({ isActivated: false, status: 'RETIRED' }) },
    ],
    ['entrar con PIN', s => staffSignIn(f.venueA, PIN, s), { statusCode: 401, message: expect.stringContaining('desactivado') }],
  ])('%s', async (_n, pregunta, esperado) => {
    await prisma.staffVenue.updateMany({ where: { venueId: f.venueA, staffId: f.duena }, data: { pin: PIN } })
    const t = await terminal('RETIRED', { activatedAt: new Date() })
    const antes = await contesta(() => pregunta(t.serialNumber!))
    expect(antes).toEqual(esperado)
    await deleteTerminalForOrg(f.orgId, t.id, f.duena)
    expect(await contesta(() => pregunta(t.serialNumber!))).toEqual(antes)
    // Una serie que nadie conoce sigue contestando 404.
    expect(await contesta(() => pregunta(`AVQD-${serie()}`))).toMatchObject({ statusCode: 404 })
  })
})

describe('borrar una sucursal con una terminal retirada: no truena y su serie queda bloqueada', () => {
  const sucursal = async (status: 'TRIAL' | 'LIVE_DEMO') => {
    const v = await prisma.venue.create({
      data: { name: `Prueba ${serie()}`, slug: `ret-${serie()}`.toLowerCase(), organizationId: f.orgId, status },
    })
    const pelada = serie()
    await prisma.terminal.create({
      data: { venueId: v.id, name: 'Robada', type: 'TPV_ANDROID', status: 'RETIRED', serialNumber: `AVQD-${pelada}` },
    })
    return { v, pelada }
  }

  it('deleteVenue', async () => {
    const { v, pelada } = await sucursal('TRIAL')
    await expect(deleteVenue(f.orgId, v.id)).resolves.toBeUndefined()
    expect(await bloqueada(pelada)).toMatchObject({ venueId: v.id, venueName: v.name, organizationId: f.orgId })
  })

  it('la limpieza de demos', async () => {
    const { v, pelada } = await sucursal('LIVE_DEMO')
    const visitante = await prisma.staff.create({
      data: { firstName: 'Demo', lastName: 'X', email: `${serie()}@staff.test`.toLowerCase() },
    })
    const sesion = await prisma.liveDemoSession.create({
      data: { sessionId: `${v.id}-cookie`, venueId: v.id, staffId: visitante.id, expiresAt: new Date(Date.now() - 3_600_000) },
    })
    await deleteDisposableDemoSession(sesion)
    expect(await prisma.venue.count({ where: { id: v.id } })).toBe(0)
    expect(await bloqueada(pelada)).toMatchObject({ venueId: v.id })
  })
})

it('chocar con una que NO está retirada contesta lo mismo que hoy', async () => {
  const { serialNumber } = await terminal('ACTIVE')
  await expect(createTpv(f.venueA, { name: 'Nueva', serialNumber } as never)).rejects.toMatchObject({ statusCode: 404 })
  await expect(
    createTerminal({ venueId: f.venueA, serialNumber: serialNumber!, name: 'Nueva', type: 'TPV_ANDROID', comerciosAutoAdjuntables: null }),
  ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('already exists') })
  const otra = await terminal('ACTIVE')
  await expect(updateTpv(f.venueA, otra.id, { serialNumber: serialNumber! }, duena())).rejects.toMatchObject({
    statusCode: 409,
    code: 'TERMINAL_SERIAL_TAKEN',
  })
})

it('tomar la serie de una retirada conserva el código que ya leía el panel', async () => {
  const retirada = await terminal('RETIRED')
  const otra = await terminal('ACTIVE')
  await expect(updateTpv(f.venueA, otra.id, { serialNumber: retirada.serialNumber! }, duena())).rejects.toMatchObject({
    statusCode: 409,
    code: 'TERMINAL_SERIAL_TAKEN',
  })
})

describe('el asistente de alta del superadmin', () => {
  const asistente = async (serialNumber: string) => {
    let contesto: any
    const res = { status: () => res, json: (b: unknown) => (contesto = b) }
    await createVenueWizard(
      {
        authContext: { userId: f.ana },
        body: {
          organization: { mode: 'existing', id: f.orgId },
          venue: { name: `Asistente ${serie()}`, venueType: 'SALON' },
          terminal: { serialNumber, brand: 'PAX', model: 'A910S', environment: 'PRODUCTION' },
        },
      } as unknown as Request,
      res as unknown as Response,
      e => {
        throw e
      },
    )
    return (contesto.steps ?? contesto.data.steps).find((p: any) => p.step === 'terminal')
  }

  it.each(DONDE)('🔴 no da de alta la serie de una retirada %s: el paso dice por qué', async (_d, borrada) => {
    const pelada = serie()
    const t = await terminal('RETIRED', { serialNumber: pelada })
    if (borrada) await prisma.terminal.delete({ where: { id: t.id } })
    expect(await asistente(pelada)).toMatchObject({ status: 'error', message: expect.stringMatching(SERIE_RETIRADA) })
    expect(await cuantas(pelada)).toBe(borrada ? 0 : 1)
  })

  it('una serie libre sí', async () => {
    expect(await asistente(serie())).toMatchObject({ status: 'success' })
  })
})

describe('un aparato que se registra solo al entrar', () => {
  const entrar = (serialNumber: string | null) =>
    ensureDeviceTerminal({
      venueId: f.venueB,
      staffId: f.duena,
      identity: { deviceUid: `uid-${serie()}`, platform: 'ANDROID', manufacturer: 'SUNMI', modelIdentifier: 'V2', serialNumber } as never,
    })

  it.each(DONDE)('🔴 no se crea con la serie de una retirada %s, y no truena', async (_d, borrada) => {
    const pelada = serie()
    const t = await terminal('RETIRED', { serialNumber: pelada })
    if (borrada) await prisma.terminal.delete({ where: { id: t.id } })
    await expect(entrar(`AVQD-${pelada}`)).resolves.toBeNull()
    expect(await cuantas(pelada)).toBe(borrada ? 0 : 1)
  })

  it('sin serie, o con una libre, entra igual que hoy', async () => {
    await expect(entrar(null)).resolves.toMatchObject({ created: true })
    await expect(entrar(serie())).resolves.toMatchObject({ created: true })
  })
})
