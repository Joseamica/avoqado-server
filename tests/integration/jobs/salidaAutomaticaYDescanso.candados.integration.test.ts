/**
 * La salida automática y «terminar descanso» sobre la MISMA checada, a la vez, contra Postgres real (hz:4c64c58b:D2, 10-nov-2026).
 *
 * Antes se trababan: la salida automática tomaba la checada y luego el descanso, y «terminar descanso» (TPV y POS) al revés.
 * Postgres abortaba una (interbloqueo) y el fin de descanso devolvía 500. El cruce se FUERZA sosteniendo una fila con
 * `FOR UPDATE` y se COMPRUEBA en `pg_stat_activity` (candadosDePostgres), no por tiempos.
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration \
 *     --testPathPattern "jobs/salidaAutomaticaYDescanso" --detectOpenHandles=false --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { BadRequestError } from '@/errors/AppError'
import { AutoClockOutJob } from '@/jobs/auto-clockout.job'
import {
  clockOut as salirTpv,
  endBreak as terminarDescansoTpv,
  startBreak as iniciarDescansoTpv,
} from '@/services/tpv/time-entry.tpv.service'
import { endBreak as terminarDescansoPos } from '@/services/mobile/time-entry.mobile.service'
import { tomarCandadoDeEntrada } from '@/services/tpv/candadoDeEntrada'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const PIN = String(100000 + Math.floor(Math.random() * 899999))
let orgId: string
let venueId: string
let staffId: string
const job = new AutoClockOutJob()

/** Una transacción aparte que sostiene UNA fila con `FOR UPDATE` hasta `soltar()`. */
async function sostenerFila(tabla: 'time_entries' | 'time_entry_breaks', id: string) {
  let soltar: () => void = () => undefined
  const puede = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  const fin = prisma.$transaction(
    async tx => {
      await tx.$queryRawUnsafe(`SELECT id FROM ${tabla} WHERE id = $1 FOR UPDATE`, id)
      const [{ pid: propio }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puede
    },
    { timeout: 30_000 },
  )
  return { pid: await aTiempo(pid, 10_000, `sostener ${tabla}`), soltar: () => soltar(), fin }
}

/** Una checada en descanso desde hace una hora (entró hace tres). */
async function checadaEnDescanso() {
  const ahora = Date.now()
  const entrada = await prisma.timeEntry.create({
    data: { staffId, venueId, clockInTime: new Date(ahora - 3 * 3600_000), status: 'ON_BREAK' },
  })
  const descanso = await prisma.timeEntryBreak.create({ data: { timeEntryId: entrada.id, startTime: new Date(ahora - 3600_000) } })
  return { entrada, descanso, foto: { id: entrada.id, clockInTime: entrada.clockInTime, breaks: [{ ...descanso }] } }
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Descanso ${sufijo}`, email: `descanso-${sufijo}@example.test`, phone: '5500000000' },
    })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Descanso ${sufijo}`, slug: `descanso-${sufijo}` } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: `descanso-${sufijo}@example.test`,
        firstName: 'Ana',
        lastName: 'Descanso',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: [{ venueId, role: 'CASHIER', active: true, pin: PIN }] },
      },
    })
  ).id
})

beforeEach(() => prisma.timeEntry.deleteMany({ where: { staffId } }))

afterAll(async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

/**
 * Sostiene la fila, corre `cuerpo` y SIEMPRE suelta y recoge lo que el cuerpo arrancó, aunque falle una comprobación
 * (Codex r1: sin esto, un cruce que no llega deja el candado tomado y tapa el error real con errores del arnés).
 */
async function conFilaSostenida(
  tabla: 'time_entries' | 'time_entry_breaks',
  id: string,
  cuerpo: (s: { pid: number; soltar: () => Promise<void> }, iniciar: <T>(p: Promise<T>) => Promise<T>) => Promise<void>,
) {
  const s = await sostenerFila(tabla, id)
  const iniciadas: Promise<unknown>[] = [s.fin]
  const iniciar = <T>(p: Promise<T>) => {
    p.catch(() => undefined) // se revisa con allSettled; que un rechazo temprano no quede sin atender
    iniciadas.push(p)
    return p
  }
  const soltar = async () => {
    s.soltar()
    await s.fin
  }
  try {
    await cuerpo({ pid: s.pid, soltar }, iniciar)
  } finally {
    s.soltar()
    await aTiempo(Promise.allSettled(iniciadas), 30_000, 'recoger lo iniciado').catch(() => undefined)
  }
}

describe.each<[string, (timeEntryId: string) => Promise<unknown>]>([
  ['TPV', timeEntryId => terminarDescansoTpv({ timeEntryId, venueId })],
  ['POS', () => terminarDescansoPos(venueId, PIN)],
])('«terminar descanso» de la %s contra la salida automática', (_app, terminar) => {
  it('la salida automática llega mientras «terminar descanso» espera: las dos terminan y el descanso conserva su hora real', async () => {
    const { entrada, descanso, foto } = await checadaEnDescanso()

    await conFilaSostenida('time_entry_breaks', descanso.id, async (s, iniciar) => {
      const fin = iniciar(terminar(entrada.id))
      const terminando = await esperarBloqueado(prisma, { bloqueadoPor: [s.pid], consulta: /time_entry_breaks/ })
      expect(terminando).not.toBeNull()
      const cierre = iniciar((job as any).clockOutEntry(foto, 'prueba') as Promise<boolean>)
      const cerrando = await esperarBloqueado(prisma, {
        bloqueadoPor: [s.pid, terminando!.pid],
        consulta: /time_entr/,
        excepto: [terminando!.pid],
      })
      expect(cerrando).not.toBeNull()
      await s.soltar()

      const [rFin, rCierre] = await aTiempo(Promise.allSettled([fin, cierre]), 20_000, 'las dos terminan')
      expect(rFin.status).toBe('fulfilled')
      expect(rCierre).toEqual({ status: 'fulfilled', value: true })
    })

    const fila = await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id }, include: { breaks: true } })
    expect(fila).toMatchObject({ status: 'CLOCKED_OUT', autoClockOut: true })
    expect(fila.breaks).toHaveLength(1)
    // Lo terminó la persona antes de la salida: la salida automática no se lo estira hasta su hora.
    expect(fila.breaks[0].endTime!.getTime()).toBeLessThan(fila.clockOutTime!.getTime())
  })

  it('«terminar descanso» llega mientras la salida automática espera: la salida gana y el descanso contesta 400, sin revivir la checada', async () => {
    const { entrada, foto } = await checadaEnDescanso()

    await conFilaSostenida('time_entries', entrada.id, async (s, iniciar) => {
      const cierre = iniciar((job as any).clockOutEntry(foto, 'prueba') as Promise<boolean>)
      const cerrando = await esperarBloqueado(prisma, { bloqueadoPor: [s.pid], consulta: /time_entries/ })
      expect(cerrando).not.toBeNull()
      const fin = iniciar(terminar(entrada.id))
      const terminando = await esperarBloqueado(prisma, {
        bloqueadoPor: [s.pid, cerrando!.pid],
        consulta: /time_entries/,
        excepto: [cerrando!.pid],
      })
      expect(terminando).not.toBeNull()
      await s.soltar()

      const [rCierre, rFin] = await aTiempo(Promise.allSettled([cierre, fin]), 20_000, 'las dos terminan')
      expect(rCierre).toEqual({ status: 'fulfilled', value: true })
      expect(rFin.status).toBe('rejected')
      expect((rFin as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestError)
    })

    const fila = await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id }, include: { breaks: true } })
    expect(fila).toMatchObject({ status: 'CLOCKED_OUT', autoClockOut: true })
    expect(fila.breaks[0].endTime).toEqual(fila.clockOutTime)
  })
})

// hz:47a60776:D1 (Codex r1 #1 y #3): entre que el proceso lee los turnos y los cierra, la persona puede empezar o terminar su descanso.
describe('las horas salen de los descansos como quedaron al cerrar, no de los que el proceso había leído', () => {
  const hace = (minutos: number) => new Date(Date.now() - minutos * 60_000)
  const cerrarCon = async (leidos: { inicio: Date; fin?: Date }[], cambia: (timeEntryId: string) => Promise<unknown>) => {
    const entrada = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: hace(480), status: 'CLOCKED_IN' } })
    for (const { inicio, fin } of leidos) {
      await prisma.timeEntryBreak.create({ data: { timeEntryId: entrada.id, startTime: inicio, endTime: fin } })
    }
    const loQueLeyo = await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id }, include: { breaks: true } })
    await cambia(entrada.id)
    expect(await (job as any).clockOutEntry(loQueLeyo, 'prueba')).toBe(true)
    const fila = await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id }, include: { breaks: true } })
    expect(fila).toMatchObject({ status: 'CLOCKED_OUT', autoClockOut: true, autoClockOutNote: '[Sistema] Salida automática: prueba' })
    return fila
  }

  it('empezó su descanso después de la lectura: se cierra con la salida y no se paga', async () => {
    const fila = await cerrarCon([], timeEntryId => prisma.timeEntryBreak.create({ data: { timeEntryId, startTime: hace(60) } }))
    expect(fila.breaks[0].endTime).toEqual(fila.clockOutTime)
    expect({ descanso: fila.breakMinutes, horas: Number(fila.totalHours) }).toEqual({ descanso: 60, horas: 7 })
  })

  it('lo terminó después de la lectura: cuenta hasta su hora real', async () => {
    const fin = hace(30)
    const fila = await cerrarCon([{ inicio: hace(60) }], timeEntryId =>
      prisma.timeEntryBreak.updateMany({ where: { timeEntryId }, data: { endTime: fin } }),
    )
    expect(fila.breaks[0].endTime).toEqual(fin)
    expect({ descanso: fila.breakMinutes, horas: Number(fila.totalHours) }).toEqual({ descanso: 30, horas: 7.5 })
  })

  it('un descanso que empieza después de la salida termina en su propio inicio, nunca antes', async () => {
    const inicio = hace(-5)
    const fila = await cerrarCon([{ inicio }], async () => undefined)
    expect(fila.breaks[0].endTime).toEqual(inicio)
    expect({ descanso: fila.breakMinutes, horas: Number(fila.totalHours) }).toEqual({ descanso: 0, horas: 8 })
  })

  // Codex r2 #3: la entrada de un celular adelantado puede quedar después del inicio de un descanso.
  it('un descanso que empezó antes de la entrada sólo cuenta desde la entrada', async () => {
    const fila = await cerrarCon([{ inicio: hace(510), fin: hace(450) }], async () => undefined)
    expect({ descanso: fila.breakMinutes, horas: Number(fila.totalHours) }).toEqual({ descanso: 30, horas: 7.5 })
  })

  // Codex r2 #2: antes sumaba a lo más 1,000.
  it('suma todos los descansos aunque sean más de mil', async () => {
    const muchos = Array.from({ length: 1200 }, (_, i) => ({ inicio: hace(480 - i * 0.3), fin: hace(480 - i * 0.3 - 0.2) }))
    const fila = await cerrarCon([], timeEntryId =>
      prisma.timeEntryBreak.createMany({ data: muchos.map(m => ({ timeEntryId, startTime: m.inicio, endTime: m.fin })) }),
    )
    expect({ descanso: fila.breakMinutes, horas: Number(fila.totalHours) }).toEqual({ descanso: 240, horas: 4 })
  })

  it('un turno de más de 999.99 h se cierra con ese tope (Decimal(5,2)), no truena', async () => {
    const entrada = await prisma.timeEntry.create({ data: { staffId, venueId, clockInTime: hace(50 * 24 * 60), status: 'CLOCKED_IN' } })
    expect(await (job as any).clockOutEntry(entrada, 'prueba')).toBe(true)
    expect(Number((await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id } })).totalHours)).toBe(999.99)
  })
})

// Codex r2 #1: la TPV terminaba el descanso antes de saber si ella cerraba el turno.
describe('la salida de la TPV', () => {
  const salida = () =>
    salirTpv({
      venueId,
      staffId,
      pin: PIN,
      checkOutPhotoUrl: 'https://fotos/salida.jpg',
      depositPhotoUrl: 'https://fotos/deposito.jpg',
      skipReason: 'sin depósito',
      latitude: 19.4,
      longitude: -99.1,
      accuracy: 5,
    })

  it('si el cierre automático gana, no toca el descanso: conserva la hora de la salida guardada', async () => {
    const { entrada } = await checadaEnDescanso()
    await conFilaSostenida('time_entries', entrada.id, async (s, iniciar) => {
      const cierre = iniciar((job as any).clockOutEntry(entrada, 'prueba') as Promise<boolean>)
      const cerrando = await esperarBloqueado(prisma, { bloqueadoPor: [s.pid], consulta: /time_entries/ })
      expect(cerrando).not.toBeNull()
      const tpv = iniciar(salida())
      expect(
        await esperarBloqueado(prisma, { bloqueadoPor: [s.pid, cerrando!.pid], consulta: /time_entries/, excepto: [cerrando!.pid] }),
      ).not.toBeNull()
      await s.soltar()
      const [rCierre, rTpv] = await aTiempo(Promise.allSettled([cierre, tpv]), 20_000, 'las dos terminan')
      expect(rCierre).toEqual({ status: 'fulfilled', value: true })
      expect((rTpv as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestError)
    })
    const fila = await prisma.timeEntry.findUniqueOrThrow({ where: { id: entrada.id }, include: { breaks: true } })
    expect(fila).toMatchObject({ status: 'CLOCKED_OUT', autoClockOut: true, depositPhotoUrl: null })
    expect(fila.breaks[0].endTime).toEqual(fila.clockOutTime)
  })

  // Codex r3 #1: la salida de A espera el candado y, mientras, A se cierra y la persona ya entró otra vez.
  it('si mientras espera se cerró ese turno y empezó otro, no cierra el nuevo ni le pone sus fotos', async () => {
    const { entrada: a } = await checadaEnDescanso()
    let soltar: () => void = () => undefined
    const puede = new Promise<void>(r => (soltar = r))
    let avisar: (x: { pid: number; b: string }) => void = () => undefined
    const listo = new Promise<{ pid: number; b: string }>(r => (avisar = r))
    const otra = prisma.$transaction(
      async tx => {
        await tomarCandadoDeEntrada(tx, staffId)
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        await tx.timeEntry.update({ where: { id: a.id }, data: { clockOutTime: new Date(), status: 'CLOCKED_OUT', autoClockOut: true } })
        const b = await tx.timeEntry.create({ data: { staffId, venueId, clockInTime: new Date(), status: 'CLOCKED_IN' } })
        avisar({ pid: Number(pid), b: b.id })
        await puede
      },
      { timeout: 30_000 },
    )
    const { pid, b } = await aTiempo(listo, 10_000, 'la otra entrada')
    const tpv = salida()
    tpv.catch(() => undefined)
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /advisory/ })).not.toBeNull()
    } finally {
      soltar()
      await otra
    }
    await expect(tpv).rejects.toBeInstanceOf(BadRequestError)
    expect(await prisma.timeEntry.findUniqueOrThrow({ where: { id: b } })).toMatchObject({
      status: 'CLOCKED_IN',
      clockOutTime: null,
      checkOutPhotoUrl: null,
      depositPhotoUrl: null,
    })
  })

  // Codex r3 #3: la evidencia de la salida de hoy no se anota en la «salida olvidada» de ayer.
  it('si el cierre automático gana, sus fotos no se anotan en una salida olvidada de otro día', async () => {
    const ayer = await prisma.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: new Date(Date.now() - 30 * 3600_000),
        clockOutTime: new Date(Date.now() - 22 * 3600_000),
        status: 'CLOCKED_OUT',
        autoClockOut: true,
        salidaOlvidada: true,
      },
    })
    const { entrada } = await checadaEnDescanso()
    await conFilaSostenida('time_entries', entrada.id, async (s, iniciar) => {
      const cierre = iniciar((job as any).clockOutEntry(entrada, 'prueba') as Promise<boolean>)
      const cerrando = await esperarBloqueado(prisma, { bloqueadoPor: [s.pid], consulta: /time_entries/ })
      const tpv = iniciar(salida())
      await esperarBloqueado(prisma, { bloqueadoPor: [s.pid, cerrando!.pid], consulta: /time_entries/, excepto: [cerrando!.pid] })
      await s.soltar()
      const [, rTpv] = await aTiempo(Promise.allSettled([cierre, tpv]), 20_000, 'las dos terminan')
      expect((rTpv as PromiseRejectedResult).reason).toMatchObject({ message: 'El empleado no tiene entrada registrada' })
    })
    expect(await prisma.timeEntry.findUniqueOrThrow({ where: { id: ayer.id } })).toMatchObject({ notes: null, depositPhotoUrl: null })
  })

  it('sin nadie más: termina el descanso con la salida y guarda foto, depósito, motivo y ubicación, como siempre', async () => {
    const { entrada } = await checadaEnDescanso()
    const r = await salida()
    expect(r).toMatchObject({
      id: entrada.id,
      status: 'CLOCKED_OUT',
      autoClockOut: false,
      breakMinutes: 60,
      checkOutPhotoUrl: 'https://fotos/salida.jpg',
      depositPhotoUrl: 'https://fotos/deposito.jpg',
      checkoutSkipReason: 'sin depósito',
      staff: { firstName: 'Ana', lastName: 'Descanso' },
    })
    expect(Number(r.totalHours)).toBe(2)
    expect(Number(r.clockOutLatitude)).toBeCloseTo(19.4)
    expect(r.breaks[0].endTime).toEqual(r.clockOutTime)
  })
})

describe('Codex r8 #36: los que escriben el descanso van en fila (candado de la persona)', () => {
  it('«DESCANSO» de la TPV espera a que el POS termine su descanso y ve el estado final: el nuevo empieza después', async () => {
    const { entrada, descanso } = await checadaEnDescanso()
    // El POS termina el descanso y se queda ANTES del commit, con el candado de la persona tomado.
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    const iniciadas: Promise<unknown>[] = []
    try {
      const pos = terminarDescansoPos(venueId, PIN)
      iniciadas.push(pos.catch(() => undefined))
      const pidPos = await aTiempo(aparcada.pid, 10_000, 'el POS termina su cuerpo')
      const tpv = iniciarDescansoTpv({ timeEntryId: entrada.id, venueId })
      iniciadas.push(tpv.catch(() => undefined))
      const esperando = await esperarBloqueado(prisma, { bloqueadoPor: [pidPos], consulta: /pg_advisory_xact_lock/ })
      expect(esperando).not.toBeNull()
      aparcada.soltar()
      const [rPos, rTpv] = await aTiempo(Promise.allSettled([pos, tpv]), 20_000, 'los dos terminan')
      expect(rPos.status).toBe('fulfilled')
      expect(rTpv.status).toBe('fulfilled')
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
      await aTiempo(Promise.allSettled(iniciadas), 30_000, 'recoger lo iniciado').catch(() => undefined)
    }

    const fila = await prisma.timeEntry.findUniqueOrThrow({
      where: { id: entrada.id },
      include: { breaks: { orderBy: { startTime: 'asc' } } },
    })
    expect(fila.status).toBe('ON_BREAK')
    expect(fila.breaks).toHaveLength(2)
    const [viejo, nuevo] = fila.breaks
    expect(viejo.id).toBe(descanso.id)
    expect(viejo.endTime).not.toBeNull()
    expect(nuevo.endTime).toBeNull()
    expect(nuevo.startTime.getTime()).toBeGreaterThanOrEqual(viejo.endTime!.getTime())
  })
})
