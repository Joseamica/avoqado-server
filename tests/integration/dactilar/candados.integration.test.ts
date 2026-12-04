/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: el alta y el quitar del SERVIDOR contra Postgres real, con transacciones que
 * se cruzan de verdad. Cada cruce se fuerza aparcando una transacción REAL antes de su commit (`aparcarLaSiguienteTransaccion`)
 * y se COMPRUEBA en `pg_stat_activity` (`esperarBloqueado`), nunca por tiempos.
 *  · dos altas a la vez en la sucursal: la segunda espera y recibe HUELLA_LISTA_VIEJA (Review Focus 2);
 *  · una llave que vence mientras su alta espera el candado de la sucursal: HUELLA_LLAVE;
 *  · quitar contra eliminar a la persona, en los dos órdenes: no se traban (un solo orden de candados);
 *  · repartir trae las plantillas descifradas (su `select` le gana al `serverOnlyOmit` del cliente).
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { aparcarLaSiguienteTransaccion, aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { abrirLlave } from '@/services/mobile/dactilar/llaveDeAlta'
import { VERSION_VIGENTE_DEL_PERMISO } from '@/services/mobile/dactilar/textosDelPermiso'
import {
  FORMATO_DACTILAR,
  empezarAlta,
  guardarAlta,
  huellasParaLaCaja,
  quitarPlantillaDactilar,
} from '@/services/mobile/dactilar/plantillaDactilar.service'

const sello = `dactilar2-${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const TOMAS = [Buffer.from([0xa2, 1, 2, 3]).toString('base64')]
let orgId: string | undefined
let venueId: string | undefined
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

const empezar = (p: { staffVenueId: string; pin: string }) =>
  empezarAlta({
    venueId: venueId!,
    sesionId,
    autorizoStaffVenueId: gerente,
    staffVenueId: p.staffVenueId,
    pinDeLaPersona: p.pin,
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
  })
const guardar = (llave: string, versionComparada: number) =>
  guardarAlta({ venueId: venueId!, sesionId, llave, formato: FORMATO_DACTILAR, plantillas: TOMAS, versionComparada })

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
  const g = await persona('MANAGER')
  gerente = g.staffVenueId
  const deviceUid = `uid-${sello}`
  await prisma.terminal.create({
    data: { venueId, name: 'Caja 1', type: 'TPV_ANDROID', status: 'ACTIVE', deviceUid, dactilarActivadaAt: new Date() },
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
  await prisma.terminal.deleteMany({ where: { venueId } })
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
    const guardandoB = guardar(llaveB, v)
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
    const guardando = guardar(llave, v)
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

it('repartir trae las plantillas descifradas: un alta guardada sale con las mismas tomas', async () => {
  const p = await persona()
  const { llave, revision } = await empezar(p)
  await guardar(llave, await version())

  const r = await huellasParaLaCaja({ venueId: venueId!, sesionId })
  expect('huellas' in r && r.huellas.find(h => h.staffVenueId === p.staffVenueId)).toEqual({
    staffVenueId: p.staffVenueId,
    staffId: p.staffId,
    nombre: expect.stringContaining('Prueba'),
    rol: 'CASHIER',
    revision,
    formato: FORMATO_DACTILAR,
    plantillas: TOMAS,
  })
  expect(await huellasParaLaCaja({ venueId: venueId!, sesionId, version: r.version })).toEqual({ version: r.version, sinCambios: true })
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
