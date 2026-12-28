/**
 * hz:7d798c6d:D3 — RETIRED es la marca de robo: sólo un superadmin comprobado en la base la quita, y sólo él activa sin código una
 * terminal que nunca se activó. Contra Postgres de verdad, por los servicios que usan la ruta del negocio, la de la organización, los
 * acuses de comandos y el latido; y con la carrera real: la terminal se retira ENTRE la lectura y la escritura.
 *
 * Run with (base desechable, nunca av-db-25):
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'dashboard/estadoDeTerminal' --runInBand --ci
 */
import { TerminalStatus, type TpvCommandStatus, type TpvCommandType } from '@prisma/client'

import { deactivateTpv, deleteTpv, updateTpv } from '@/services/dashboard/tpv.dashboard.service'
import { deleteTerminal, sendRemoteActivation, updateTerminal } from '@/services/dashboard/terminals.superadmin.service'
import { activateTerminal, checkTerminalActivationStatus, generateActivationCode } from '@/services/dashboard/terminal-activation.service'
import { updateTerminalForOrg } from '@/services/organization-dashboard/orgTerminals.service'
import { terminalQuePuedeEntrar } from '@/services/tpv/auth.tpv.service'
import { tpvCommandQueueService } from '@/services/tpv/command-queue.service'
import { tpvHealthService } from '@/services/tpv/tpv-health.service'
import prisma from '@/utils/prismaClient'

import { esperarBloqueado, retenerTerminal } from '../customer-display/barrera'
import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

let f: FixtureDeDepositos
let n = 0
beforeAll(async () => {
  f = await crearFixtureDeDepositos('EST')
})
afterEach(async () => {
  if (!f?.venueA) return
  await prisma.tpvCommandHistory.deleteMany({ where: { venueId: f.venueA } })
  await prisma.tpvCommandQueue.deleteMany({ where: { venueId: f.venueA } })
  await prisma.terminal.deleteMany({ where: { venueId: f.venueA } })
})
afterAll(() => f?.destruir())

const terminal = (status: TerminalStatus, activada = true) =>
  prisma.terminal.create({
    data: {
      venueId: f.venueA,
      name: 'Caja 1',
      type: 'TPV_ANDROID',
      brand: 'PAX',
      serialNumber: `AVQD-${f.sufijo}${++n}`,
      status,
      activatedAt: activada ? new Date('2026-12-01T18:00:00Z') : null,
    },
  })
const enLaBase = (id: string) =>
  prisma.terminal.findUniqueOrThrow({ where: { id }, select: { status: true, activatedAt: true, activatedBy: true, name: true } })

const RECHAZO = { statusCode: 400, message: expect.stringContaining('Esta terminal está retirada') }
type Quien = { staffId: string; role: string }
const gerente = (): Quien => ({ staffId: f.duena, role: 'MANAGER' })
const superadmin = (): Quien => ({ staffId: f.ana, role: 'SUPERADMIN' })
/** El token (24 h) todavía dice SUPERADMIN; la base ya no. */
const exSuperadmin = (): Quien => ({ staffId: f.duena, role: 'SUPERADMIN' })

type Datos = { status?: TerminalStatus; name?: string }
const PUERTAS: [string, (id: string, d: Datos, q: Quien) => Promise<unknown>][] = [
  ['la ruta del negocio', (id, d, q) => updateTpv(f.venueA, id, d, q)],
  ['la ruta de la organización', (id, d, q) => updateTerminalForOrg(f.orgId, id, d, q.staffId, q.role)],
]

describe.each(PUERTAS)('%s', (_puerta, editar) => {
  it.each(['ACTIVE', 'INACTIVE', 'MAINTENANCE'] as const)('🔴 un gerente no saca de RETIRED poniendo %s', async status => {
    const t = await terminal('RETIRED')
    await expect(editar(t.id, { status, name: 'Otra' }, gerente())).rejects.toMatchObject(RECHAZO)
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED', name: 'Caja 1' })
  })

  it('🔴 un token que dice SUPERADMIN y la base ya no, tampoco', async () => {
    const t = await terminal('RETIRED')
    await expect(editar(t.id, { status: 'ACTIVE' }, exSuperadmin())).rejects.toMatchObject(RECHAZO)
    expect((await enLaBase(t.id)).status).toBe('RETIRED')
  })

  it('un superadmin de verdad sí la regresa', async () => {
    const t = await terminal('RETIRED')
    await editar(t.id, { status: 'ACTIVE' }, superadmin())
    expect((await enLaBase(t.id)).status).toBe('ACTIVE')
  })

  it('🔴 LA CARRERA: la retiran entre que el gerente la leyó y la escribe → se queda retirada y se le dice', async () => {
    const t = await terminal('ACTIVE')
    const barrera = await retenerTerminal(t.id)
    const guardado = editar(t.id, { status: 'ACTIVE', name: 'Otra' }, gerente())
    guardado.catch(() => {})
    const como = await esperarBloqueado(barrera.pid, guardado)
    barrera.soltar(async tx => void (await tx.terminal.update({ where: { id: t.id }, data: { status: 'RETIRED' } })))
    await barrera.transaccion

    expect(como).toBe('bloqueada')
    await expect(guardado).rejects.toMatchObject(RECHAZO)
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED', name: 'Caja 1' })
  })

  it.each([
    ['un gerente', gerente],
    ['quien ya no es superadmin', exSuperadmin],
  ])('🔴 ACTIVE sobre una nunca activada, puesto por %s: cambia el estado y sigue pidiendo código', async (_q, quien) => {
    const t = await terminal('INACTIVE', false)
    await editar(t.id, { status: 'ACTIVE' }, quien())
    expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: null, activatedBy: null })
  })

  it('un superadmin de verdad la activa sin código', async () => {
    const t = await terminal('INACTIVE', false)
    await editar(t.id, { status: 'ACTIVE' }, superadmin())
    expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: f.ana })
  })

  it('sigue como hoy: retirar, cambiar entre los otros estados, y editar una retirada sin cambiarle el estado', async () => {
    const t = await terminal('ACTIVE')
    for (const status of ['INACTIVE', 'MAINTENANCE', 'ACTIVE', 'RETIRED'] as const) {
      await editar(t.id, { status }, gerente())
      expect((await enLaBase(t.id)).status).toBe(status)
    }
    await editar(t.id, { name: 'Robada en enero' }, gerente())
    await editar(t.id, { status: 'RETIRED', name: 'Robada' }, gerente())
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED', name: 'Robada' })
  })
})

it('🔴 cambiar también el tipo de aparato (la otra escritura de la ruta del negocio) no la saca', async () => {
  const t = await terminal('RETIRED')
  await expect(updateTpv(f.venueA, t.id, { status: 'ACTIVE', type: 'KDS' }, gerente())).rejects.toMatchObject(RECHAZO)
  expect((await enLaBase(t.id)).status).toBe('RETIRED')
})

it('la ruta del superadmin sigue pudiendo todo', async () => {
  const t = await terminal('RETIRED', false)
  await updateTerminal(t.id, { status: 'ACTIVE' }, { staffId: f.ana })
  expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: f.ana })
})

it('una terminal de otra sucursal sigue siendo un 404, no «está retirada»', async () => {
  const t = await terminal('RETIRED')
  await expect(updateTpv(f.venueB, t.id, { status: 'ACTIVE' }, gerente())).rejects.toMatchObject({ statusCode: 404 })
})

// Un comando mandado antes de retirarla (o a una retirada) y que la terminal contesta después: el comando se cierra, la marca se queda.
describe('el acuse de un comando no saca de RETIRED', () => {
  const comando = async (status: TerminalStatus, commandType: TpvCommandType) => {
    const t = await terminal(status, false)
    const c = await prisma.tpvCommandQueue.create({
      data: { terminalId: t.id, venueId: f.venueA, commandType, status: 'SENT', requestedBy: f.ana },
    })
    return { t, c }
  }

  it.each([
    ['MAINTENANCE_MODE', 'SUCCESS'],
    ['SHUTDOWN', 'SUCCESS'],
    ['REACTIVATE', 'SUCCESS'],
    ['REMOTE_ACTIVATE', 'SUCCESS'],
    ['EXIT_MAINTENANCE', 'REJECTED'],
    ['MAINTENANCE_MODE', 'REJECTED'],
  ] as const)('🔴 por HTTP: %s contestado %s', async (tipo, resultado) => {
    const { t, c } = await comando('RETIRED', tipo)
    await tpvHealthService.acknowledgeCommand(c.id, t.serialNumber!, resultado)
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED', activatedAt: null })
    expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: c.id } })).status).toBe(
      resultado === 'SUCCESS' ? 'COMPLETED' : 'FAILED',
    )
  })

  it.each(['MAINTENANCE_MODE', 'REACTIVATE'] as const)('🔴 por socket: %s', async tipo => {
    const { t, c } = await comando('RETIRED', tipo)
    await tpvCommandQueueService.handleCommandResult(c.id, t.serialNumber!, 'SUCCESS')
    expect((await enLaBase(t.id)).status).toBe('RETIRED')
    expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('COMPLETED')
  })

  it('una que no está retirada sigue como hoy, por HTTP y por socket', async () => {
    const http = await comando('ACTIVE', 'MAINTENANCE_MODE')
    await tpvHealthService.acknowledgeCommand(http.c.id, http.t.serialNumber!, 'SUCCESS')
    expect((await enLaBase(http.t.id)).status).toBe('MAINTENANCE')

    const socket = await comando('MAINTENANCE', 'EXIT_MAINTENANCE')
    await tpvCommandQueueService.handleCommandResult(socket.c.id, socket.t.serialNumber!, 'SUCCESS')
    expect((await enLaBase(socket.t.id)).status).toBe('ACTIVE')

    // Sólo se le puede pedir a una que nunca se ha activado (`sendRemoteActivation`).
    const remota = await comando('INACTIVE', 'REMOTE_ACTIVATE')
    await prisma.terminal.update({ where: { id: remota.t.id }, data: { activatedAt: null } })
    await tpvHealthService.acknowledgeCommand(remota.c.id, remota.t.serialNumber!, 'SUCCESS')
    expect(await enLaBase(remota.t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: f.ana })
  })

  it('bloquear una retirada sigue funcionando', async () => {
    const { t, c } = await comando('RETIRED', 'LOCK')
    await tpvHealthService.acknowledgeCommand(c.id, t.serialNumber!, 'SUCCESS')
    expect(await prisma.terminal.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ status: 'RETIRED', isLocked: true })
  })
})

it('🔴 LA CARRERA del latido: la retiran mientras se procesa → no la regresa a ACTIVE y contesta como a una retirada', async () => {
  const t = await terminal('ACTIVE')
  const barrera = await retenerTerminal(t.id)
  const latido = tpvHealthService.processHeartbeat({ terminalId: t.id, timestamp: new Date().toISOString(), status: 'ACTIVE' })
  latido.catch(() => {})
  const como = await esperarBloqueado(barrera.pid, latido)
  barrera.soltar(async tx => void (await tx.terminal.update({ where: { id: t.id }, data: { status: 'RETIRED' } })))
  await barrera.transaccion

  expect(como).toBe('bloqueada')
  await expect(latido).rejects.toMatchObject({ statusCode: 401 })
  expect((await enLaBase(t.id)).status).toBe('RETIRED')
})

// hz:4c6cc82a:D2: «Inactiva» la pone y la quita una persona. Antes la terminal volvía sola a «Activa» con su siguiente latido.
describe('una terminal ya activada que alguien puso «Inactiva» no vuelve sola', () => {
  const latir = (id: string) =>
    tpvHealthService.processHeartbeat({ terminalId: id, timestamp: new Date().toISOString(), status: 'ACTIVE', version: '2.22.1' })
  const comando = async (status: TerminalStatus, commandType: TpvCommandType) => {
    const t = await terminal(status)
    const c = await prisma.tpvCommandQueue.create({
      data: { terminalId: t.id, venueId: f.venueA, commandType, status: 'SENT', requestedBy: f.ana },
    })
    return { t, c }
  }

  it('🔴 el latido la deja «Inactiva» y sí anota que sigue viva', async () => {
    const t = await terminal('INACTIVE')
    await latir(t.id)
    await latir(t.id)
    expect(await prisma.terminal.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({
      status: 'INACTIVE',
      version: '2.22.1',
      lastHeartbeat: expect.any(Date),
    })
  })

  it('🔴 LA CARRERA: la ponen «Inactiva» mientras se procesa su latido → se queda «Inactiva»', async () => {
    const t = await terminal('ACTIVE')
    const barrera = await retenerTerminal(t.id)
    const latido = latir(t.id)
    latido.catch(() => {})
    expect(await esperarBloqueado(barrera.pid, latido)).toBe('bloqueada')
    barrera.soltar(async tx => void (await tx.terminal.update({ where: { id: t.id }, data: { status: 'INACTIVE' } })))
    await barrera.transaccion
    await latido
    expect((await enLaBase(t.id)).status).toBe('INACTIVE')
  })

  it('🔴 volver a pedir la activación sin código (app reinstalada) contesta sus datos y no la activa', async () => {
    const t = await terminal('INACTIVE')
    expect(await activateTerminal(t.serialNumber!, 'LOQUESEA')).toMatchObject({ terminalId: t.id, venueId: f.venueA })
    expect((await enLaBase(t.id)).status).toBe('INACTIVE')
  })

  it.each([
    ['por HTTP', (id: string, serie: string) => tpvHealthService.acknowledgeCommand(id, serie, 'SUCCESS')],
    ['por socket', (id: string, serie: string) => tpvCommandQueueService.handleCommandResult(id, serie, 'SUCCESS')],
  ] as const)(
    '%s: ni «Poner en mantenimiento» ni «Salir de mantenimiento» atrasados le quitan lo «Inactiva»; «Reactivar» sí; «Apagar» no la pone',
    async (_via, acusar) => {
      const poner = await comando('INACTIVE', 'MAINTENANCE_MODE')
      await acusar(poner.c.id, poner.t.serialNumber!)
      expect((await enLaBase(poner.t.id)).status).toBe('INACTIVE')
      expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: poner.c.id } })).status).toBe('COMPLETED')
      const aTiempo = await comando('ACTIVE', 'MAINTENANCE_MODE')
      await acusar(aTiempo.c.id, aTiempo.t.serialNumber!)
      expect((await enLaBase(aTiempo.t.id)).status).toBe('MAINTENANCE')

      const salir = await comando('INACTIVE', 'EXIT_MAINTENANCE')
      await acusar(salir.c.id, salir.t.serialNumber!)
      expect((await enLaBase(salir.t.id)).status).toBe('INACTIVE')
      expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: salir.c.id } })).status).toBe('COMPLETED')

      const reactivar = await comando('INACTIVE', 'REACTIVATE')
      await acusar(reactivar.c.id, reactivar.t.serialNumber!)
      expect((await enLaBase(reactivar.t.id)).status).toBe('ACTIVE')

      // Si «Apagar» la dejara «Inactiva», al prenderla nadie podría entrar a cobrar.
      const apagar = await comando('ACTIVE', 'SHUTDOWN')
      await acusar(apagar.c.id, apagar.t.serialNumber!)
      expect((await enLaBase(apagar.t.id)).status).toBe('ACTIVE')
      expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: apagar.c.id } })).status).toBe('COMPLETED')
    },
  )

  it.each([
    ['Salir de mantenimiento', 'EXIT_MAINTENANCE'],
    ['Poner en mantenimiento', 'MAINTENANCE_MODE'],
  ] as const)('🔴 «%s» contestado «ya estaba así»: tampoco le quita lo «Inactiva»', async (_nombre, tipo) => {
    const { t, c } = await comando('INACTIVE', tipo)
    await tpvHealthService.acknowledgeCommand(c.id, t.serialNumber!, 'REJECTED')
    expect((await enLaBase(t.id)).status).toBe('INACTIVE')
  })

  it('🔴 a una «Inactiva» no se le pide mantenimiento: se quedaría en él sin «Salir de mantenimiento» en el panel', async () => {
    const t = await terminal('ACTIVE')
    const pedir = (commandType: TpvCommandType) =>
      tpvCommandQueueService.queueCommand({ terminalId: t.id, venueId: f.venueA, commandType, requestedBy: f.ana, source: 'DASHBOARD' })
    const contestar = (commandId: string) => tpvHealthService.acknowledgeCommand(commandId, t.serialNumber!, 'SUCCESS')
    const poner = (status: TerminalStatus) => prisma.terminal.update({ where: { id: t.id }, data: { status } })

    // Se pidió con la terminal «Activa» y la ponen «Inactiva» antes de que conteste: manda lo «Inactiva».
    const atrasado = await pedir('MAINTENANCE_MODE')
    await poner('INACTIVE')
    await contestar(atrasado.commandId)
    expect((await enLaBase(t.id)).status).toBe('INACTIVE')

    await expect(pedir('MAINTENANCE_MODE')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Esta terminal está «Inactiva»'),
    })
    expect(await prisma.tpvCommandQueue.count({ where: { terminalId: t.id } })).toBe(1)

    // Y desde el panel sí hay salida: activarla, pedir mantenimiento y salir de él.
    await poner('ACTIVE')
    await contestar((await pedir('MAINTENANCE_MODE')).commandId)
    expect((await enLaBase(t.id)).status).toBe('MAINTENANCE')
    await contestar((await pedir('EXIT_MAINTENANCE')).commandId)
    expect((await enLaBase(t.id)).status).toBe('ACTIVE')
  })

  it('🔴 «Activar a distancia» atrasado no activa a la que ya se había activado y después pusieron «Inactiva»', async () => {
    const { t, c } = await comando('INACTIVE', 'REMOTE_ACTIVATE')
    const antes = await enLaBase(t.id)
    await tpvHealthService.acknowledgeCommand(c.id, t.serialNumber!, 'SUCCESS')
    expect(await enLaBase(t.id)).toEqual(antes)
    expect((await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('COMPLETED')
  })

  it('el vigilante de terminales sin conexión no pone «Inactiva» a una ya activada', async () => {
    const t = await terminal('ACTIVE')
    await prisma.terminal.update({ where: { id: t.id }, data: { lastHeartbeat: new Date('2026-12-02T18:00:00Z') } })
    await tpvHealthService.checkOfflineTerminals()
    expect((await enLaBase(t.id)).status).toBe('ACTIVE')
  })
})

// Sin activar, la app no late ni pide comandos: sólo pregunta `activation-status` cada 10 s. Por eso se activa aquí y no con una orden.
describe('activar a distancia una terminal que nunca se ha activado (hz:4c6cc82a:D6)', () => {
  /** Parada en «Activar Terminal»: ya preguntó, nunca ha latido, y SOPORTE le había sacado un código. */
  const enActivarTerminal = async (status: TerminalStatus = 'PENDING_ACTIVATION') => {
    const { id } = await terminal(status, false)
    const t = await prisma.terminal.update({
      where: { id },
      data: { lastActivationStatusCheckAt: new Date(), activationCode: 'A3F9K2', activationAttempts: 5 },
    })
    return { ...t, serie: t.serialNumber! }
  }
  const ordenes = (terminalId: string) =>
    prisma.tpvCommandQueue.findMany({ where: { terminalId }, orderBy: { createdAt: 'asc' }, select: { status: true, requestedBy: true } })

  it.each(['PENDING_ACTIVATION', 'INACTIVE', 'MAINTENANCE'] as const)(
    '🔴 %s: la siguiente pregunta de la app ya la deja pasar',
    async status => {
      const t = await enActivarTerminal(status)
      expect(await checkTerminalActivationStatus(t.serie)).toMatchObject({ isActivated: false, venueId: null })

      await sendRemoteActivation(t.id, f.ana)

      expect(await checkTerminalActivationStatus(t.serie)).toMatchObject({ isActivated: true, status: 'ACTIVE', venueId: f.venueA })
      await expect(terminalQuePuedeEntrar(f.venueA, t.serie)).resolves.toBeUndefined()
      expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: f.ana })
      // Nada que la terminal pueda recoger después: sólo el renglón ya cerrado del historial.
      expect(await ordenes(t.id)).toEqual([{ status: 'COMPLETED', requestedBy: f.ana }])
    },
  )

  it('🔴 una que nunca se ha encendido también: al encenderla ya la deja pasar', async () => {
    const t = await terminal('PENDING_ACTIVATION', false)
    await expect(sendRemoteActivation(t.id, f.ana)).resolves.toMatchObject({
      terminalOnline: false,
      message: 'Terminal activada. En cuanto se encienda con internet, pide el PIN.',
    })
    expect(await checkTerminalActivationStatus(t.serialNumber!)).toMatchObject({ isActivated: true, venueId: f.venueA })
  })

  it.each(['ACTIVE', 'INACTIVE', 'MAINTENANCE', 'RETIRED'] as const)('🔴 una ya activada que está %s no cambia', async status => {
    const t = await terminal(status)
    const antes = await enLaBase(t.id)
    await expect(sendRemoteActivation(t.id, f.ana)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(status === 'RETIRED' ? 'está retirada' : 'ya está activada'),
    })
    expect(await enLaBase(t.id)).toEqual(antes)
    expect(await ordenes(t.id)).toEqual([])
  })

  it('🔴 dos personas a la vez: una la activa y a la otra se le dice que ya lo está', async () => {
    const t = await enActivarTerminal()
    const r = await Promise.allSettled([sendRemoteActivation(t.id, f.ana), sendRemoteActivation(t.id, f.duena)])
    const perdio = r.find(x => x.status === 'rejected') as PromiseRejectedResult
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(perdio.reason).toMatchObject({ statusCode: 400, message: 'Esta terminal ya está activada.' })
    expect(await ordenes(t.id)).toEqual([{ status: 'COMPLETED', requestedBy: (await enLaBase(t.id)).activatedBy }])
  })

  it('🔴 LA CARRERA: la retiran mientras se activa → se queda retirada y se dice', async () => {
    const t = await enActivarTerminal()
    const barrera = await retenerTerminal(t.id)
    const activacion = sendRemoteActivation(t.id, f.ana)
    activacion.catch(() => {})
    const como = await esperarBloqueado(barrera.pid, activacion)
    barrera.soltar(async tx => void (await tx.terminal.update({ where: { id: t.id }, data: { status: 'RETIRED' } })))
    await barrera.transaccion

    expect(como).toBe('bloqueada')
    await expect(activacion).rejects.toMatchObject(RECHAZO)
    expect(await enLaBase(t.id)).toMatchObject({ status: 'RETIRED', activatedAt: null })
  })

  it('teclear después el código que ya tenían la deja pasar, sin volver a activarla ni darle llave', async () => {
    const t = await enActivarTerminal()
    await sendRemoteActivation(t.id, f.ana)
    const antes = await enLaBase(t.id)
    const r = await activateTerminal(t.serie, 'A3F9K2')
    expect(r).toMatchObject({ venueId: f.venueA, terminalId: t.id })
    expect(r).not.toHaveProperty('commandToken')
    expect(await enLaBase(t.id)).toEqual(antes)
  })

  it.each(['la activación a distancia', 'el código'])(
    '🔴 LA CARRERA: el código correcto y la activación a distancia a la vez, primero %s → una sola la activa',
    async primero => {
      const t = await enActivarTerminal()
      await prisma.terminal.update({ where: { id: t.id }, data: { activationAttempts: 0 } })
      const barrera = await retenerTerminal(t.id)
      const lanzar = {
        'la activación a distancia': () => sendRemoteActivation(t.id, f.ana),
        'el código': () => activateTerminal(t.serie, 'A3F9K2'),
      } as Record<string, () => Promise<unknown>>
      const gana = lanzar[primero]()
      gana.catch(() => {})
      expect(await esperarBloqueado(barrera.pid, gana)).toBe('bloqueada')
      const pierde = Object.entries(lanzar).find(([quien]) => quien !== primero)![1]()
      pierde.catch(() => {})
      // Las dos ya la leyeron sin activar y esperan la misma fila.
      const esperando = () => prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      for (let i = 0; i < 200 && (await esperando())[0].n < 2; i++) await new Promise(r => setTimeout(r, 25))
      expect((await esperando())[0].n).toBe(2)
      barrera.soltar()
      await barrera.transaccion

      await expect(gana).resolves.toBeDefined()
      const porCodigo = primero === 'el código'
      await expect(pierde).rejects.toMatchObject(
        porCodigo ? { statusCode: 400, message: 'Esta terminal ya está activada.' } : { statusCode: 409 },
      )
      expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: porCodigo ? null : f.ana })
      expect(await ordenes(t.id)).toEqual(porCodigo ? [] : [{ status: 'COMPLETED', requestedBy: f.ana }])
    },
  )

  /** Lanza `operacion`, y SOPORTE termina de activar la terminal entre su lectura y su escritura. */
  const mientrasLaActivan = async (id: string, operacion: () => Promise<unknown>) => {
    const barrera = await retenerTerminal(id)
    const r = operacion()
    r.catch(() => {})
    expect(await esperarBloqueado(barrera.pid, r)).toBe('bloqueada')
    barrera.soltar(
      async tx =>
        void (await tx.terminal.update({
          where: { id },
          data: { status: 'ACTIVE', activatedAt: new Date(), activatedBy: f.ana, activationCode: null },
        })),
    )
    await barrera.transaccion
    return r
  }

  it('🔴 LA CARRERA: alguien genera un código mientras la activan → no hay código, y quién la activó no cambia', async () => {
    const t = await enActivarTerminal()
    await expect(mientrasLaActivan(t.id, () => generateActivationCode(t.id, f.duena, { venueId: f.venueA }))).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining('cambió mientras se generaba el código'),
    })
    const enBase = await prisma.terminal.findUniqueOrThrow({ where: { id: t.id }, omit: { activationCode: false } })
    expect(enBase).toMatchObject({ activatedAt: expect.any(Date), activatedBy: f.ana, activationCode: null })
  })

  it.each([
    ['la ruta del negocio', (id: string) => deleteTpv(f.venueA, id, f.duena)],
    ['la del superadmin y la de la organización', (id: string) => deleteTerminal(id, { staffId: f.duena })],
  ] as const)('🔴 LA CARRERA: la borran por %s mientras la activan → no se borra', async (_ruta, borrar) => {
    const t = await enActivarTerminal()
    await expect(mientrasLaActivan(t.id, () => borrar(t.id))).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringContaining('cambió mientras se eliminaba'),
    })
    expect(await enLaBase(t.id)).toMatchObject({ status: 'ACTIVE', activatedBy: f.ana })
  })

  it('🔴 LA CARRERA: empieza una migración a otra sucursal mientras se activa → no se activa, como con cualquier otra orden', async () => {
    const t = await enActivarTerminal()
    await prisma.terminal.update({ where: { id: t.id }, data: { commandProtocolVersion: 2 } })
    const barrera = await retenerTerminal(t.id)
    const activacion = sendRemoteActivation(t.id, f.ana)
    activacion.catch(() => {})
    const como = await esperarBloqueado(barrera.pid, activacion)
    // Lo mismo que encola `updateTerminal` al cambiarla de sucursal, con la fila ya apartada.
    const migrationIntent = { toVenueId: f.venueB, assignedMerchantIds: [] }
    barrera.soltar(
      async tx =>
        void (await tpvCommandQueueService.queueCommand(
          { terminalId: t.id, venueId: f.venueA, commandType: 'FACTORY_RESET', requestedBy: f.ana, migrationIntent },
          tx,
        )),
    )
    await barrera.transaccion

    expect(como).toBe('bloqueada')
    await expect(activacion).rejects.toMatchObject({ statusCode: 409, code: 'TERMINAL_MIGRATION_PENDING' })
    expect(await enLaBase(t.id)).toMatchObject({ status: 'PENDING_ACTIVATION', activatedAt: null, activatedBy: null })
    expect(await prisma.tpvCommandQueue.count({ where: { terminalId: t.id } })).toBe(1)
  })

  // Las órdenes de aquí abajo se fabrican sin los datos que el aparato necesita para cumplirlas: esto prueba lo que queda en la base y su
  // acuse tardío, no que una terminal que ya la recibió deje de reiniciarse.
  const ordenVieja = (terminalId: string, status: TpvCommandStatus, protocolo?: number) =>
    prisma.tpvCommandQueue.create({
      data: {
        terminalId,
        venueId: f.venueA,
        commandType: 'REMOTE_ACTIVATE',
        status,
        requestedBy: f.duena,
        payload: protocolo ? { _deliveryProtocol: protocolo } : {},
      },
    })
  const comoQuedo = async (id: string) => (await prisma.tpvCommandQueue.findUniqueOrThrow({ where: { id } })).status

  it.each([
    ['PENDING', undefined],
    ['QUEUED', undefined],
    ['SENT', 2],
    ['RECEIVED', 2],
  ] as const)(
    '🔴 en la base, una orden de activación vieja que la terminal no ha empezado (%s, protocolo %s) se cancela',
    async (status, p) => {
      const t = await enActivarTerminal()
      const vieja = await ordenVieja(t.id, status, p)
      await sendRemoteActivation(t.id, f.ana)
      expect(await comoQuedo(vieja.id)).toBe('CANCELLED')
      expect(await tpvCommandQueueService.getPendingCommandsForTerminal(t.id)).toEqual([])
    },
  )

  it('🔴 se cancelan todas las viejas, no sólo las primeras: cada toque de antes dejaba una más', async () => {
    const t = await enActivarTerminal()
    for (let i = 0; i < 21; i++) await ordenVieja(t.id, 'SENT')
    for (let i = 0; i < 21; i++) await ordenVieja(t.id, 'PENDING')
    await sendRemoteActivation(t.id, f.ana)
    expect(await prisma.tpvCommandQueue.count({ where: { terminalId: t.id, status: 'PENDING' } })).toBe(0)
    expect(await prisma.tpvCommandQueue.count({ where: { terminalId: t.id, status: 'CANCELLED' } })).toBe(21)
  })

  it.each([
    ['SENT', undefined],
    ['EXECUTING', 2],
  ] as const)(
    '🔴 en la base, la que la terminal ya pudo empezar (%s, protocolo %s) no se da por cancelada, y su acuse tardío no cambia nada',
    async (status, p) => {
      const acusar = (id: string, serie: string) => tpvHealthService.acknowledgeCommand(id, serie, 'SUCCESS')
      const activada = await enActivarTerminal()
      const una = await ordenVieja(activada.id, status, p)
      await sendRemoteActivation(activada.id, f.ana)
      expect(await comoQuedo(una.id)).toBe(status)
      const antes = await enLaBase(activada.id)
      await acusar(una.id, activada.serie)
      expect(await enLaBase(activada.id)).toEqual(antes)
      expect(await comoQuedo(una.id)).toBe('COMPLETED')

      // Y si antes de que conteste SOPORTE la desactiva, contestar no la activa otra vez.
      const desactivada = await enActivarTerminal()
      const otra = await ordenVieja(desactivada.id, status, p)
      await sendRemoteActivation(desactivada.id, f.ana)
      await deactivateTpv(f.venueA, desactivada.id)
      await acusar(otra.id, desactivada.serie)
      expect(await comoQuedo(otra.id)).toBe('COMPLETED')
      expect((await enLaBase(desactivada.id)).activatedAt).toBeNull()
    },
  )

  it('las demás órdenes que esperaban a la terminal siguen esperándola', async () => {
    const t = await enActivarTerminal()
    await prisma.tpvCommandQueue.create({
      data: { terminalId: t.id, venueId: f.venueA, commandType: 'RESTART', status: 'PENDING', requestedBy: f.ana },
    })
    await sendRemoteActivation(t.id, f.ana)
    expect(await tpvCommandQueueService.getPendingCommandsForTerminal(t.id)).toMatchObject([{ commandType: 'RESTART' }])
  })
})
