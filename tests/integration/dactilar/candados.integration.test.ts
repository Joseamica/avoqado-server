/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: el alta y el quitar del SERVIDOR contra Postgres real, con transacciones que
 * se cruzan de verdad. Cada cruce se fuerza aparcando una transacción REAL antes de su commit (`aparcarLaSiguienteTransaccion`)
 * y se COMPRUEBA en `pg_stat_activity` (`esperarBloqueado`), nunca por tiempos.
 *  · dos altas a la vez en la sucursal: la segunda espera y recibe HUELLA_LISTA_VIEJA (Review Focus 2);
 *  · una llave que vence mientras su alta espera el candado de la sucursal: HUELLA_LLAVE;
 *  · quitar contra eliminar a la persona, en los dos órdenes: no se traban (un solo orden de candados);
 *  · repartir trae las plantillas descifradas (su `select` le gana al `serverOnlyOmit` del cliente);
 *  · Codex código r1: activar contra «Sacar aparato» en vuelo (#1), retirar o mudar la caja con el guardar o el reparto esperando
 *    (#2) y la sucursal tomada antes que la persona al guardar (#11);
 *  · Codex código r2 #1: la sesión que se cierra (contraseña cambiada, salir) con el reparto o el guardar esperando.
 *  · Codex código r3 #5: «Sacar aparato» terminado mientras quitar desde la caja esperaba: la huella no se quita.
 *  · Codex windows r1 #6: le quitan `teams:update` a quien autorizó mientras el guardar espera: no se guarda.
 *  · Codex windows r2 #3: una sesión de otra sucursal en una caja activada aquí contesta HUELLA_SESION y no toca la activación.
 */
import '../../__helpers__/integration-setup'
import crypto from 'crypto'
import prisma from '@/utils/prismaClient'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { abrirLlave } from '@/services/mobile/dactilar/llaveDeAlta'
import { VERSION_VIGENTE_DEL_PERMISO, textoDelPermiso } from '@/services/mobile/dactilar/textosDelPermiso'
import { revokeSessionsForDevice } from '@/services/auth/session.service'
import {
  FORMATO_DACTILAR,
  activarCaja,
  empezarAlta,
  guardarAlta,
  huellasParaLaCaja,
  quitarPlantillaDactilar,
} from '@/services/mobile/dactilar/plantillaDactilar.service'

const sello = `dactilar2-${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const TOMAS = [Buffer.from([0xa2, 1, 2, 3]).toString('base64')]
/** El secreto de cada caja (`X-Dactilar-Caja`): la base guarda sólo su sha256, como al activarla. */
const secretoDe = (deviceUid: string) => `secreto-${deviceUid}`
const hashDe = (secreto: string) => crypto.createHash('sha256').update(secreto, 'utf8').digest('hex')
let secreto: string
let orgId: string | undefined
let venueId: string | undefined
let otraSucursal: string | undefined
let sesionId: string
let gerente: string
const personas: string[] = []
let n = 0

async function persona(role: 'CASHIER' | 'MANAGER' = 'CASHIER') {
  const i = ++n
  const staffId = (
    await prisma.staff.create({
      data: { email: `p${i}-${sello}@example.test`, firstName: `Persona${i}`, lastName: 'Prueba' },
      select: { id: true },
    })
  ).id
  personas.push(staffId)
  const pin = String(5000 + i)
  const staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId: venueId!, role, pin }, select: { id: true } })).id
  return { staffId, staffVenueId, pin }
}

const version = async () =>
  (await prisma.dactilarDeLaSucursal.findUnique({ where: { venueId: venueId! }, select: { version: true } }))?.version ?? 0

const empezar = async (p: { staffVenueId: string }, sesion: string = sesionId, secretoDeLaCaja: string = secreto) => {
  const { texto, sha256 } = await textoDelPermiso(venueId!, VERSION_VIGENTE_DEL_PERMISO)
  return empezarAlta({
    venueId: venueId!,
    sesionId: sesion,
    secreto: secretoDeLaCaja,
    autorizoStaffVenueId: gerente,
    staffVenueId: p.staffVenueId,
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    consentimientoSha256: sha256,
    consentimientoTexto: texto,
  })
}
const guardar = (llave: string, versionComparada: number, sesion: string = sesionId, secretoDeLaCaja: string = secreto) =>
  guardarAlta({
    venueId: venueId!,
    sesionId: sesion,
    secreto: secretoDeLaCaja,
    llave,
    formato: FORMATO_DACTILAR,
    plantillas: TOMAS,
    versionComparada,
  })

let cajas = 0
/** Una caja propia de la sucursal (su aparato y una sesión viva del gerente en él), para retirarla o mudarla sin tocar «Caja 1». */
async function cajaPropia(activada: boolean) {
  const deviceUid = `uid-${sello}-${++cajas}`
  const terminalId = (
    await prisma.terminal.create({
      data: {
        venueId: venueId!,
        name: `Caja ${cajas + 1}`,
        type: 'TPV_ANDROID',
        status: 'ACTIVE',
        deviceUid,
        dactilarActivadaAt: activada ? new Date() : null,
        dactilarSecretoHash: activada ? hashDe(secretoDe(deviceUid)) : null,
      },
      select: { id: true },
    })
  ).id
  const staffId = (await prisma.staffVenue.findUniqueOrThrow({ where: { id: gerente }, select: { staffId: true } })).staffId
  const sesion = (
    await prisma.session.create({ data: { staffId, venueId: venueId!, deviceId: deviceUid, authMethod: 'PASSWORD' }, select: { id: true } })
  ).id
  return { deviceUid, terminalId, sesion, secreto: secretoDe(deviceUid) }
}
const lector = async (terminalId: string) =>
  (await prisma.terminal.findUniqueOrThrow({ where: { id: terminalId }, select: { dactilarActivadaAt: true } })).dactilarActivadaAt

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${sello}`, email: `${sello}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `Centro ${sello}`, slug: `centro-${sello}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
  otraSucursal = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `Norte ${sello}`, slug: `norte-${sello}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
  const g = await persona('MANAGER')
  gerente = g.staffVenueId
  const deviceUid = `uid-${sello}`
  secreto = secretoDe(deviceUid)
  await prisma.terminal.create({
    data: {
      venueId,
      name: 'Caja 1',
      type: 'TPV_ANDROID',
      status: 'ACTIVE',
      deviceUid,
      dactilarActivadaAt: new Date(),
      dactilarSecretoHash: hashDe(secreto),
    },
  })
  sesionId = (
    await prisma.session.create({
      data: { staffId: g.staffId, venueId, deviceId: deviceUid, authMethod: 'PASSWORD' },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con un id undefined borraría tablas enteras.
  if (!orgId || !venueId) return
  // También la caja que una prueba mudó a la otra sucursal de la organización.
  await prisma.terminal.deleteMany({ where: { venue: { organizationId: orgId } } })
  // Borrar la sucursal se lleva en cascada sus fichas, sus huellas y su fila de versión; borrar a las personas, sus sesiones.
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  if (personas.length) await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

afterEach(() => jest.restoreAllMocks())

it('🔴 dos altas a la vez en la sucursal: la segunda espera el candado y recibe HUELLA_LISTA_VIEJA', async () => {
  const a = await persona()
  const b = await persona()
  const v = await version()
  const llaveA = (await empezar(a)).llave
  const llaveB = (await empezar(b)).llave

  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  try {
    const guardandoA = guardar(llaveA, v)
    const pidA = await aTiempo(aparcada.pid, 10_000, 'el alta de A no llegó a su commit')
    const guardandoB = enEspera(guardar(llaveB, v))
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidA], consulta: /DactilarDeLaSucursal/ })).not.toBeNull()
    aparcada.soltar()

    await expect(guardandoA).resolves.toMatchObject({ staffVenueId: a.staffVenueId, version: v + 1, cambio: 1 })
    await expect(guardandoB).rejects.toMatchObject({ code: 'HUELLA_LISTA_VIEJA' })
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
  }
  expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: b.staffVenueId } })).toBeNull()
  expect(await version()).toBe(v + 1)
})

it('🔴 llave que vence mientras espera el candado de la sucursal ⇒ HUELLA_LLAVE, y no guarda nada', async () => {
  const p = await persona()
  const v = await version()
  const { llave } = await empezar(p)
  const venceAt = abrirLlave(llave, Date.now())!.venceAt
  await prisma.dactilarDeLaSucursal.upsert({ where: { venueId: venueId! }, create: { venueId: venueId! }, update: {} })

  // Otra escritura de la sucursal tiene su fila tomada.
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  try {
    const ocupada = prisma.$transaction(
      async tx => tx.$queryRaw`SELECT 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ${venueId} FOR UPDATE`,
    )
    const pid = await aTiempo(aparcada.pid, 10_000, 'la escritura de la sucursal no tomó su candado')
    const guardando = enEspera(guardar(llave, v))
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /DactilarDeLaSucursal/ })).not.toBeNull()
    // Mientras espera, pasan los 3 min.
    jest.spyOn(Date, 'now').mockReturnValue(venceAt)
    aparcada.soltar()
    await ocupada

    await expect(guardando).rejects.toMatchObject({ code: 'HUELLA_LLAVE' })
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
  }
  expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId } })).toBeNull()
  expect(await version()).toBe(v)
})

it('🔴 le quitan teams:update a quien autorizó mientras el guardar espera la sucursal (Codex windows r1 #6) ⇒ HUELLA_AUTORIZO, no guarda', async () => {
  const p = await persona()
  const v = await version()
  const { llave } = await empezar(p)
  await prisma.dactilarDeLaSucursal.upsert({ where: { venueId: venueId! }, create: { venueId: venueId! }, update: {} })
  const duenoQueQuita = (await prisma.staffVenue.findUniqueOrThrow({ where: { id: gerente }, select: { staffId: true } })).staffId

  // Otra escritura de la sucursal tiene su fila tomada: el guardar se queda en «Guardando…».
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  try {
    const ocupada = prisma.$transaction(
      async tx => tx.$queryRaw`SELECT 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ${venueId} FOR UPDATE`,
    )
    const pid = await aTiempo(aparcada.pid, 10_000, 'la escritura de la sucursal no tomó su candado')
    const guardando = enEspera(guardar(llave, v))
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /DactilarDeLaSucursal/ })).not.toBeNull()
    // Mientras espera, el DUEÑO guarda el puesto de gerente sin «Editar equipo» (lista exacta, como el editor de «Roles y permisos»).
    await prisma.venueRolePermission.create({
      data: {
        venueId: venueId!,
        role: 'MANAGER',
        permissions: [],
        exactPermissions: ['teams:read'],
        exactSince: new Date(),
        modifiedBy: duenoQueQuita,
      },
    })
    aparcada.soltar()
    await ocupada

    await expect(guardando).rejects.toMatchObject({ code: 'HUELLA_AUTORIZO' })
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
    await prisma.venueRolePermission.deleteMany({ where: { venueId: venueId!, role: 'MANAGER' } })
  }
  expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId } })).toBeNull()
  expect(await version()).toBe(v)
})

it('repartir trae las plantillas descifradas: un alta guardada sale con las mismas tomas', async () => {
  const p = await persona()
  const { llave, revision } = await empezar(p)
  await guardar(llave, await version())

  // La constancia guarda el texto aceptado junto a su sha256 (revisión final #3).
  const aceptado = await textoDelPermiso(venueId!, VERSION_VIGENTE_DEL_PERMISO)
  expect(
    await prisma.plantillaDactilar.findUnique({
      where: { staffVenueId: p.staffVenueId },
      select: { consentimientoTexto: true, consentimientoSha256: true },
    }),
  ).toEqual({ consentimientoTexto: aceptado.texto, consentimientoSha256: aceptado.sha256 })

  const r = await huellasParaLaCaja({ venueId: venueId!, sesionId, secreto })
  expect('huellas' in r && r.huellas.find(h => h.staffVenueId === p.staffVenueId)).toEqual({
    staffVenueId: p.staffVenueId,
    staffId: p.staffId,
    nombre: expect.stringContaining('Prueba'),
    rol: 'CASHIER',
    revision,
    formato: FORMATO_DACTILAR,
    plantillas: TOMAS,
  })
  expect(await huellasParaLaCaja({ venueId: venueId!, sesionId, secreto, version: r.version })).toEqual({
    version: r.version,
    sinCambios: true,
  })
})

describe('🔴 quitar contra eliminar a la persona: no se traban (dos clientes)', () => {
  async function registrada() {
    const p = await persona()
    const { llave, revision } = await empezar(p)
    await guardar(llave, await version())
    return { ...p, revision }
  }
  const eliminar = (staffId: string) =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`
      await tx.staff.delete({ where: { id: staffId } })
    })

  it('quitar primero (aparcado con sus candados): eliminar espera y los dos terminan', async () => {
    const p = await registrada()
    const v = await version()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const quitando = quitarPlantillaDactilar({
        venueId: venueId!,
        staffVenueId: p.staffVenueId,
        revision: p.revision,
        quitadaPorStaffVenueId: gerente,
        por: 'pos',
      })
      const pid = await aTiempo(aparcada.pid, 10_000, 'quitar no llegó a su commit')
      const eliminando = eliminar(p.staffId)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /DELETE/ })).not.toBeNull()
      aparcada.soltar()

      const [q, e] = await Promise.allSettled([quitando, eliminando])
      expect(q).toEqual({ status: 'fulfilled', value: { quitada: true } })
      expect(e.status).toBe('fulfilled')
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId } })).toBeNull()
    expect(await version()).toBe(v + 2) // la quitada y el borrado
  })

  it('eliminar primero (aparcado con sus candados): quitar espera y dice ya-no-estaba', async () => {
    const p = await registrada()
    const v = await version()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const eliminando = eliminar(p.staffId)
      const pid = await aTiempo(aparcada.pid, 10_000, 'eliminar no llegó a su commit')
      const quitando = quitarPlantillaDactilar({
        venueId: venueId!,
        staffVenueId: p.staffVenueId,
        revision: p.revision,
        quitadaPorStaffVenueId: gerente,
        por: 'pos',
      })
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /PlantillaDactilar/ })).not.toBeNull()
      aparcada.soltar()

      const [e, q] = await Promise.allSettled([eliminando, quitando])
      expect(e.status).toBe('fulfilled')
      expect(q).toEqual({ status: 'fulfilled', value: { quitada: false, motivo: 'ya-no-estaba' } })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await version()).toBe(v + 1) // sólo el borrado
  })
})

describe('🔴 la caja contra «Sacar aparato», retirarla o mudarla, a media petición (Codex código r1 #1 y #2)', () => {
  it('activar con «Sacar aparato» en vuelo: espera su candado, ve la sesión cerrada y la activación no queda escrita', async () => {
    const caja = await cajaPropia(false)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const sacando = revokeSessionsForDevice({ venueId: venueId!, deviceId: caja.deviceUid, reason: 'device_removed_from_dashboard' })
      const pid = await aTiempo(aparcada.pid, 10_000, '«Sacar aparato» no llegó a su commit')
      // La activación ya leyó la sesión viva (el cierre de «Sacar aparato» todavía no se ve) y va a escribir.
      const activando = enEspera(activarCaja({ venueId: venueId!, sesionId: caja.sesion, autorizoStaffVenueId: gerente }))
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /pg_advisory_xact_lock/ })).not.toBeNull()
      aparcada.soltar()

      await expect(sacando).resolves.toBe(1)
      await expect(activando).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await lector(caja.terminalId)).toBeNull()
  })

  it('🔴 quitar desde la caja con «Sacar aparato» en vuelo: espera la sesión, la ve cerrada y la huella NO se quita (Codex código r3 #5)', async () => {
    const caja = await cajaPropia(true)
    const p = await persona()
    const { llave, revision } = await empezar(p)
    await guardar(llave, await version())
    const v = await version()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const sacando = revokeSessionsForDevice({ venueId: venueId!, deviceId: caja.deviceUid, reason: 'device_removed_from_dashboard' })
      const pid = await aTiempo(aparcada.pid, 10_000, '«Sacar aparato» no llegó a su commit')
      // El quitar ya vio la sesión viva (el cierre todavía no se ve) y va a escribir: la espera es la fila de la sesión.
      const quitando = enEspera(
        quitarPlantillaDactilar({
          venueId: venueId!,
          staffVenueId: p.staffVenueId,
          revision,
          quitadaPorStaffVenueId: gerente,
          por: 'pos',
          caja: { sesionId: caja.sesion, secreto: caja.secreto },
        }),
      )
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Session"/ })).not.toBeNull()
      aparcada.soltar()

      await expect(sacando).resolves.toBe(1)
      await expect(quitando).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    const fila = await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId }, select: { quitadaAt: true } })
    expect(fila?.quitadaAt).toBeNull()
    expect(await version()).toBe(v)
  })

  it('quitar desde una caja que sigue viva y activada sí quita (la misma ruta, sin cruce)', async () => {
    const caja = await cajaPropia(true)
    const p = await persona()
    const { llave, revision } = await empezar(p)
    await guardar(llave, await version())
    const v = await version()
    await expect(
      quitarPlantillaDactilar({
        venueId: venueId!,
        staffVenueId: p.staffVenueId,
        revision,
        quitadaPorStaffVenueId: gerente,
        por: 'pos',
        caja: { sesionId: caja.sesion, secreto: caja.secreto },
      }),
    ).resolves.toEqual({ quitada: true })
    expect(await version()).toBe(v + 1)
  })

  it('🔴 activar entrega el secreto de la caja y guarda sólo su sha256; la lista lo exige (revisión final #2)', async () => {
    const caja = await cajaPropia(false)
    const { secreto: dado } = await activarCaja({ venueId: venueId!, sesionId: caja.sesion, autorizoStaffVenueId: gerente })
    const fila = await prisma.terminal.findUniqueOrThrow({ where: { id: caja.terminalId }, select: { dactilarSecretoHash: true } })
    expect(fila.dactilarSecretoHash).toBe(hashDe(dado))
    expect(fila.dactilarSecretoHash).not.toContain(dado)

    await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: dado })).resolves.toHaveProperty('version')
    await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: null })).rejects.toMatchObject({
      code: 'HUELLA_APARATO',
    })
    // Activar otra vez: otro secreto; el de antes ya no sirve.
    const otro = (await activarCaja({ venueId: venueId!, sesionId: caja.sesion, autorizoStaffVenueId: gerente })).secreto
    await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: dado })).rejects.toMatchObject({
      code: 'HUELLA_APARATO',
    })
    await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: otro })).resolves.toHaveProperty('version')
  })

  it.each([
    ['retirarla', () => ({ status: 'RETIRED' as const })],
    ['mudarla a otra sucursal', () => ({ venueId: otraSucursal! })],
  ])('guardar con la caja a punto de %s: espera su fila, ve el cambio y NO guarda (ni en la sucursal anterior)', async (_caso, cambio) => {
    const caja = await cajaPropia(true)
    const p = await persona()
    const v = await version()
    const { llave } = await empezar(p, caja.sesion, caja.secreto)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const cambiando = prisma.$transaction(async tx => tx.terminal.update({ where: { id: caja.terminalId }, data: cambio() }))
      const pid = await aTiempo(aparcada.pid, 10_000, 'el cambio de la caja no llegó a su commit')
      const guardando = enEspera(guardar(llave, v, caja.sesion, caja.secreto))
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Terminal"/ })).not.toBeNull()
      aparcada.soltar()
      await cambiando

      await expect(guardando).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId } })).toBeNull()
    expect(await version()).toBe(v)
  })

  it('repartir con la caja a punto de retirarse: espera su fila y contesta HUELLA_APARATO, sin plantillas', async () => {
    const caja = await cajaPropia(true)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const retirando = prisma.$transaction(async tx => tx.terminal.update({ where: { id: caja.terminalId }, data: { status: 'RETIRED' } }))
      const pid = await aTiempo(aparcada.pid, 10_000, 'retirar la caja no llegó a su commit')
      const repartiendo = enEspera(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: caja.secreto }))
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Terminal"/ })).not.toBeNull()
      aparcada.soltar()
      await retirando

      // En REPEATABLE READ esa espera termina en 40001; se repite y la segunda vuelta ya ve la caja retirada.
      await expect(repartiendo).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })
})

it('🔴 guardar toma la sucursal ANTES que a la persona (Codex código r1 #11): con la sucursal tomada, espera sin tener su ficha', async () => {
  const p = await persona()
  const v = await version()
  const { llave } = await empezar(p)
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  try {
    // Como el SUPERADMIN al editar a la dueña: toma la sucursal y después iría por la ficha de la persona.
    const editando = prisma.$transaction(async tx => tx.$queryRaw`SELECT "id" FROM "Venue" WHERE "id" = ${venueId} FOR UPDATE`)
    const pid = await aTiempo(aparcada.pid, 10_000, 'la edición no tomó la sucursal')
    const guardando = enEspera(guardar(llave, v))
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Venue"/ })).not.toBeNull()
    // Mientras el alta espera, la ficha de la persona está libre: la edición la tomaría sin trabarse con el alta.
    await prisma.$transaction(async tx => tx.$queryRaw`SELECT "id" FROM "Staff" WHERE "id" = ${p.staffId} FOR UPDATE NOWAIT`)
    aparcada.soltar()
    await editando

    await expect(guardando).resolves.toMatchObject({ staffVenueId: p.staffVenueId, version: v + 1 })
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
  }
})

describe('🔴 la sesión cerrada a media petición (Codex código r2 #1): la transacción la toma y la vuelve a leer', () => {
  // Como el cierre por contraseña cambiada (`revokeAllSessionsForStaff`): escribe la sesión, y nada más.
  const cerrar = (sesion: string) =>
    prisma.$transaction(async tx =>
      tx.session.update({ where: { id: sesion }, data: { revokedAt: new Date(), revokedReason: 'password_changed' } }),
    )

  it('repartir con la sesión a punto de cerrarse: espera su fila y contesta HUELLA_APARATO, sin plantillas', async () => {
    const caja = await cajaPropia(true)
    const p = await persona()
    const { llave } = await empezar(p)
    await guardar(llave, await version())
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const cerrando = cerrar(caja.sesion)
      const pid = await aTiempo(aparcada.pid, 10_000, 'el cierre de la sesión no llegó a su commit')
      const repartiendo = enEspera(huellasParaLaCaja({ venueId: venueId!, sesionId: caja.sesion, secreto: caja.secreto }))
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Session"/ })).not.toBeNull()
      aparcada.soltar()
      await cerrando

      // En REPEATABLE READ esa espera termina en 40001; se repite y la segunda vuelta ya ve la sesión cerrada.
      await expect(repartiendo).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })

  it('guardar con la sesión a punto de cerrarse: espera su fila, la ve cerrada y NO guarda', async () => {
    const caja = await cajaPropia(true)
    const p = await persona()
    const v = await version()
    const { llave } = await empezar(p, caja.sesion, caja.secreto)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const cerrando = cerrar(caja.sesion)
      const pid = await aTiempo(aparcada.pid, 10_000, 'el cierre de la sesión no llegó a su commit')
      const guardando = enEspera(guardar(llave, v, caja.sesion, caja.secreto))
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "Session"/ })).not.toBeNull()
      aparcada.soltar()
      await cerrando

      await expect(guardando).rejects.toMatchObject({ code: 'HUELLA_APARATO' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId } })).toBeNull()
    expect(await version()).toBe(v)
  })
})

it('🔴 una sesión de OTRA sucursal en una caja activada aquí ⇒ HUELLA_SESION (no HUELLA_APARATO) y la activación sigue intacta (Codex windows r2 #3)', async () => {
  // La DUEÑA entró en la otra sucursal y se cambió a ésta sin internet: su sesión sigue siendo de la otra cuando vuelve la red.
  const caja = await cajaPropia(true)
  const staffId = (await prisma.staffVenue.findUniqueOrThrow({ where: { id: gerente }, select: { staffId: true } })).staffId
  const deLaOtra = (
    await prisma.session.create({
      data: { staffId, venueId: otraSucursal!, deviceId: caja.deviceUid, authMethod: 'PASSWORD' },
      select: { id: true },
    })
  ).id
  const antes = await prisma.terminal.findUniqueOrThrow({
    where: { id: caja.terminalId },
    select: { dactilarActivadaAt: true, dactilarSecretoHash: true },
  })

  await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: deLaOtra, secreto: caja.secreto })).rejects.toMatchObject({
    statusCode: 422,
    code: 'HUELLA_SESION',
  })
  await expect(activarCaja({ venueId: venueId!, sesionId: deLaOtra, autorizoStaffVenueId: gerente })).rejects.toMatchObject({
    code: 'HUELLA_SESION',
  })
  expect(
    await prisma.terminal.findUniqueOrThrow({
      where: { id: caja.terminalId },
      select: { dactilarActivadaAt: true, dactilarSecretoHash: true },
    }),
  ).toEqual(antes)

  // Al renovarse para esta sucursal (`venuesConLlave`), la misma sesión con el mismo secreto recibe la lista.
  await prisma.session.update({ where: { id: deLaOtra }, data: { venuesConLlave: { push: venueId! } } })
  await expect(huellasParaLaCaja({ venueId: venueId!, sesionId: deLaOtra, secreto: caja.secreto })).resolves.toHaveProperty('version')
})
