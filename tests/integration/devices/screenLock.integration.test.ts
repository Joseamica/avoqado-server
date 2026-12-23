// tests/integration/devices/screenLock.integration.test.ts
import prisma from '@/utils/prismaClient'
import { POLL_DEPS_REALES, POLL_TERMINAL_SELECT, collectPollFingerprints } from '@/services/customer-display/posPollFingerprints'
import { readSettingsFingerprint } from '@/services/customer-display/settingsEnvelope.service'
import { resetVenuePlanSnapshotsForTests } from '@/services/customer-display/venuePlanSnapshot'
import { getVenueTpvSettings } from '@/controllers/mobile/tpvSettings.mobile.controller'
import { setScreenLock } from '@/services/devices/screenLock.service'
import { listaExacta } from '../../__helpers__/listaExacta'

/**
 * Bloqueo de pantalla con PIN, contra la base real:
 *  - `StaffVenue.pinVersion` sube SÓLO si el PIN cambia de valor (disparador de la migración …_bloqueo_de_pantalla);
 *  - el poll y `/settings` dan la MISMA huella con el candado, para POS_DESKTOP y para WINDOWS fichado como POS_ANDROID, y
 *    la mueven al cambiar el PIN de la persona de la sesión.
 */
const suffix = `lock-${Date.now()}`
let orgId: string
let venueId: string
let staffId: string
let staffVenueId: string
let adminId: string | undefined

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `V ${suffix}`, slug: `v-${suffix}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
  staffId = (
    await prisma.staff.create({ data: { email: `s-${suffix}@example.test`, firstName: 'Caja', lastName: 'Prueba' }, select: { id: true } })
  ).id
  staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId, role: 'CASHIER', pin: '1111' }, select: { id: true } })).id
})

beforeEach(() => resetVenuePlanSnapshotsForTests())

afterAll(async () => {
  if (!venueId) return // sin esta guarda, un id undefined vaciaría tablas enteras (8-oct)
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (adminId) await prisma.staff.deleteMany({ where: { id: adminId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const version = async () =>
  (await prisma.staffVenue.findUniqueOrThrow({ where: { id: staffVenueId }, select: { pinVersion: true } })).pinVersion

describe('StaffVenue.pinVersion — la lleva la base', () => {
  it('🔴 sube SÓLO cuando el PIN cambia de valor; nadie la escribe directo', async () => {
    const inicio = await version()
    await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { pin: '1111' } }) // el mismo PIN
    expect(await version()).toBe(inicio)
    await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { role: 'WAITER' } }) // otro campo
    expect(await version()).toBe(inicio)
    await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { pin: '2222' } })
    expect(await version()).toBe(inicio + 1)
    await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { pin: null } }) // quitar el PIN también cuenta
    expect(await version()).toBe(inicio + 2)
    await prisma.staffVenue.updateMany({ where: { id: staffVenueId }, data: { pinVersion: 99 } }) // escribirla a mano no
    expect(await version()).toBe(inicio + 2)
    await prisma.$executeRaw`UPDATE "StaffVenue" SET pin = '1111' WHERE id = ${staffVenueId}` // SQL a mano también
    expect(await version()).toBe(inicio + 3)
  })
})

describe.each([
  ['WINDOWS con ficha POS_DESKTOP, sin versión de pantalla del cliente', 'POS_DESKTOP'],
  ['WINDOWS fichado como POS_ANDROID (versión «-escritorio»)', 'POS_ANDROID'],
] as const)('el poll y /settings con el candado: %s', (_caso, type) => {
  const device = `dev-${type}-${suffix}`
  let terminalId: string

  beforeAll(async () => {
    terminalId = (
      await prisma.terminal.create({
        data: {
          venueId,
          name: `Caja ${type}`,
          type,
          deviceUid: device,
          version: '2.26.0-escritorio',
          screenLockEnabled: true,
          screenLockMinutes: 5,
        },
        select: { id: true },
      })
    ).id
  })

  const huellas = async () => {
    const fila = await prisma.terminal.findFirstOrThrow({ where: { id: terminalId }, select: POLL_TERMINAL_SELECT })
    const delPoll = await collectPollFingerprints(
      { venueId, terminal: fila, hasRequest: false, staffId },
      { ...POLL_DEPS_REALES, plazoMs: 30_000 },
    )
    const deSettings = await readSettingsFingerprint(venueId, device, staffId)
    return { delPoll: delPoll.settings, deSettings: deSettings.fingerprint }
  }

  const cuerpo = async () => {
    let body: any
    const res: any = { status: () => res, json: (b: unknown) => ((body = b), res) }
    await getVenueTpvSettings(
      { params: { venueId }, headers: { 'x-device-id': device }, authContext: { userId: staffId, venueId } } as any,
      res,
      (e: unknown) => {
        throw e
      },
    )
    return body.data
  }

  it('🔑 la MISMA huella en los dos, y el cuerpo trae el candado del aparato exacto', async () => {
    const { delPoll, deSettings } = await huellas()
    expect(delPoll).toMatch(/^[0-9a-f]{32}$/)
    expect(deSettings).toBe(delPoll)
    const data = await cuerpo()
    expect(data).toMatchObject({
      screenLockEnabled: true,
      screenLockMinutes: 5,
      sessionPinVersion: `${staffVenueId}:${await version()}`,
      sessionHasPin: true,
      fingerprints: { settings: delPoll },
    })
    expect(data.componentsStatus.screenLock).toBe('ok')
  })

  it('🔴 cambiar el PIN de la persona de la sesión mueve las dos por igual', async () => {
    const antes = await huellas()
    await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { pin: `${Date.now()}`.slice(-6) } })
    const despues = await huellas()
    expect(despues.delPoll).not.toBe(antes.delPoll)
    expect(despues.deSettings).toBe(despues.delPoll)
  })

  it('apagar el candado mueve la huella; ya apagado, cambiar el PIN no la mueve', async () => {
    const prendido = await huellas()
    await prisma.terminal.update({ where: { id: terminalId }, data: { screenLockEnabled: false } })
    try {
      const apagado = await huellas()
      expect(apagado.delPoll).not.toBe(prendido.delPoll)
      expect(apagado.deSettings).toBe(apagado.delPoll)
      await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { pin: '4321' } })
      expect((await huellas()).delPoll).toBe(apagado.delPoll)
    } finally {
      await prisma.terminal.update({ where: { id: terminalId }, data: { screenLockEnabled: true } })
    }
  })
})

/**
 * Codex bloqueo r1 #6 y r2: la puerta revisa el permiso al entrar; si el DUEÑO se lo retira a la ADMINISTRADORA antes de que su
 * guardado llegue a escribir, la escritura relee rol y permiso dentro de su transacción y ya no guarda. (La carrera de
 * milisegundos entre esa lectura y el guardado queda como límite aceptado: ver `ponytail:` en screenLock.service.ts.)
 */
describe('🔴 retirarle el permiso antes de que su guardado escriba', () => {
  let svAdmin: string
  let terminal: string

  beforeAll(async () => {
    adminId = (
      await prisma.staff.create({
        data: { email: `a-${suffix}@example.test`, firstName: 'Admin', lastName: 'Prueba' },
        select: { id: true },
      })
    ).id
    svAdmin = (await prisma.staffVenue.create({ data: { staffId: adminId, venueId, role: 'ADMIN' }, select: { id: true } })).id
    terminal = (
      await prisma.terminal.create({
        data: { venueId, name: 'Caja carrera', type: 'POS_ANDROID', deviceUid: `dev-carrera-${suffix}` },
        select: { id: true },
      })
    ).id
  })

  const guardar = () =>
    setScreenLock(terminal, { enabled: true }, { staffId: adminId as string, venueId }, 'DASHBOARD').then(
      () => 'guardó',
      (e: unknown) => e,
    )
  const prendido = async () =>
    (await prisma.terminal.findUniqueOrThrow({ where: { id: terminal }, select: { screenLockEnabled: true } })).screenLockEnabled

  it('el DUEÑO la pasó a CAJERA: la escritura lee el rol nuevo, contesta 403 y no escribe', async () => {
    await prisma.staffVenue.update({ where: { id: svAdmin }, data: { role: 'CASHIER' } })
    try {
      expect(await guardar()).toMatchObject({ statusCode: 403 })
      expect(await prendido()).toBe(false)
    } finally {
      await prisma.staffVenue.update({ where: { id: svAdmin }, data: { role: 'ADMIN' } })
    }
  })

  it('🔴 el DUEÑO le quitó `tpv-settings:update` al rol ADMIN en la sucursal (sigue siendo ADMIN): 403 y no escribe', async () => {
    await prisma.venueRolePermission.create({
      // `scale:configure` lo incluye (permissions.ts): para quitarlo de verdad se quitan los dos, como lo enseña el DASHBOARD.
      data: {
        venueId,
        role: 'ADMIN',
        ...listaExacta('ADMIN', [], ['tpv-settings:update', 'scale:configure']),
        modifiedBy: staffId,
      },
    })
    try {
      expect(await guardar()).toMatchObject({ statusCode: 403 })
      expect(await prendido()).toBe(false)
    } finally {
      await prisma.venueRolePermission.deleteMany({ where: { venueId, role: 'ADMIN' } })
    }
  })

  it('con el permiso de vuelta, guarda, y el renglón de la bitácora YA existe al contestar (Codex bloqueo r2 #9)', async () => {
    expect(await guardar()).toBe('guardó')
    expect(await prendido()).toBe(true)
    const renglon = await prisma.activityLog.findFirst({
      where: { entity: 'Terminal', entityId: terminal, venueId, action: 'TERMINAL_SCREEN_LOCK_UPDATED' },
      select: { staffId: true, data: true },
    })
    expect(renglon).toMatchObject({
      staffId: adminId,
      data: { antes: { screenLockEnabled: false }, despues: { screenLockEnabled: true }, source: 'DASHBOARD' },
    })
  })
})
