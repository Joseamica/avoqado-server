/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 1: la plantilla del dedo y su constancia, contra Postgres real.
 *
 * La base, no el código, quita la plantilla cuando la persona se da de baja (de la sucursal o de toda la organización) y sube
 * el `cambio` de la persona y la `version` de la sucursal en la MISMA escritura, para todo escritor (también los que no saben
 * de huellas). Un solo orden de candados: Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal. Los cruces se fuerzan
 * aparcando una transacción con sus candados tomados y se COMPRUEBAN en `pg_stat_activity` (`esperarBloqueado`).
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const sello = `dactilar-${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let otraSucursalId: string | undefined
const personas: string[] = []
let n = 0

interface Persona {
  staffId: string
  staffVenueId: string
}

async function sucursal(nombre: string): Promise<string> {
  return (
    await prisma.venue.create({
      data: { organizationId: orgId!, name: `${nombre} ${sello}`, slug: `${nombre}-${sello}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
}

/** Una persona con su ficha (y PIN) en cada sucursal dada. */
async function persona(sucursales: string[] = [venueId!]): Promise<Persona & { fichas: string[] }> {
  const i = ++n
  const staffId = (
    await prisma.staff.create({
      data: { email: `p${i}-${sello}@example.test`, firstName: `Persona${i}`, lastName: 'Prueba' },
      select: { id: true },
    })
  ).id
  personas.push(staffId)
  const fichas: string[] = []
  for (const v of sucursales) {
    fichas.push(
      (await prisma.staffVenue.create({ data: { staffId, venueId: v, role: 'CASHIER', pin: String(4000 + i) }, select: { id: true } })).id,
    )
  }
  return { staffId, staffVenueId: fichas[0], fichas }
}

/** Registro vigente de la persona en esa sucursal (lo que guardará el alta de la Task 2), con la fila de la sucursal creada. */
async function registrar(p: Persona, v: string = venueId!, staffVenueId: string = p.staffVenueId) {
  await prisma.dactilarDeLaSucursal.upsert({ where: { venueId: v }, create: { venueId: v }, update: {} })
  return prisma.plantillaDactilar.create({
    data: {
      venueId: v,
      staffVenueId,
      staffId: p.staffId,
      revision: cuid(),
      formato: 'ansi-378',
      plantillasCifradas: Buffer.from([0xa1, 0x01, 0x02, 0x03]),
      registradaAt: new Date(),
      registradaPorNombre: 'Gerente',
      consentimientoVersion: '2026-12-03',
      aceptadaConPinAt: new Date(),
    },
  })
}

// `plantillasCifradas` va omitida por defecto en el cliente (`serverOnlyOmit`): la prueba la pide por nombre.
const fila = (staffVenueId: string) =>
  prisma.plantillaDactilar.findUniqueOrThrow({ where: { staffVenueId }, omit: { plantillasCifradas: false } })
const version = async (v: string = venueId!) =>
  (await prisma.dactilarDeLaSucursal.findUniqueOrThrow({ where: { venueId: v }, select: { version: true } })).version

function quitada(f: Awaited<ReturnType<typeof fila>>, por: string) {
  expect(f.plantillasCifradas).toBeNull()
  expect(f.formato).toBeNull()
  expect(f.quitadaAt).not.toBeNull()
  expect(f.quitadaPor).toBe(por)
}

/**
 * Una transacción con candados tomados que se queda esperando ANTES de terminar. `pid` resuelve cuando ya los tiene; `soltar`
 * la deja seguir con `despues` y hacer commit. Red: 5 s por sentencia.
 */
function aparcar(antes: (tx: any) => Promise<unknown>, despues: (tx: any) => Promise<unknown> = async () => undefined) {
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  let soltar: () => void = () => undefined
  const puedeSeguir = new Promise<void>(r => (soltar = r))
  const fin = prisma.$transaction(
    async (tx: any) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`
      await antes(tx)
      const [{ pid: propio }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puedeSeguir
      await despues(tx)
    },
    { timeout: 30_000 },
  )
  return { pid, soltar: () => soltar(), fin }
}

/** El alta de la Task 2, en su orden de candados: persona → ficha → huella → sucursal. */
const candadosDelAlta =
  (p: Persona, v: string = venueId!) =>
  async (tx: any) => {
    await tx.$queryRaw`SELECT 1 FROM "Staff" WHERE "id" = ${p.staffId} FOR SHARE`
    await tx.$queryRaw`SELECT 1 FROM "StaffVenue" WHERE "id" = ${p.staffVenueId} FOR SHARE`
    await tx.$queryRaw`SELECT 1 FROM "PlantillaDactilar" WHERE "staffVenueId" = ${p.staffVenueId} FOR UPDATE`
    await tx.$queryRaw`SELECT 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ${v} FOR UPDATE`
  }

/** Lo que el alta escribe sobre la constancia o el registro de la persona: vigente otra vez, otra revisión. */
const guardarAlta =
  (p: Persona, v: string = venueId!) =>
  async (tx: any) => {
    await tx.plantillaDactilar.update({
      where: { staffVenueId: p.staffVenueId },
      data: {
        revision: cuid(),
        formato: 'ansi-378',
        plantillasCifradas: Buffer.from([0xa1, 0x09]),
        quitadaAt: null,
        quitadaPor: null,
        cambio: { increment: 1 },
      },
    })
    await tx.dactilarDeLaSucursal.update({ where: { venueId: v }, data: { version: { increment: 1 } } })
  }

/** Una escritura con su propia red de 5 s (si se trabara en cruz, la prueba lo dice en vez de colgarse). */
const conRed = (escritura: (tx: any) => Promise<unknown>) =>
  prisma.$transaction(async (tx: any) => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`
    await escritura(tx)
  })

const bajaDeLaFicha = (staffVenueId: string) => conRed(tx => tx.staffVenue.update({ where: { id: staffVenueId }, data: { active: false } }))

/** Quitar (caja, panel o MCP) no toma persona ni ficha: huella y luego sucursal. Se aparca con la huella tomada. */
const quitarAparcada = (p: Persona) =>
  aparcar(
    async tx => {
      await tx.$queryRaw`SELECT 1 FROM "PlantillaDactilar" WHERE "staffVenueId" = ${p.staffVenueId} FOR UPDATE`
    },
    async tx => {
      await tx.$queryRaw`SELECT 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ${venueId} FOR UPDATE`
      await tx.plantillaDactilar.update({
        where: { staffVenueId: p.staffVenueId },
        data: { plantillasCifradas: null, formato: null, quitadaAt: new Date(), quitadaPor: 'pos', cambio: { increment: 1 } },
      })
      await tx.dactilarDeLaSucursal.update({ where: { venueId }, data: { version: { increment: 1 } } })
    },
  )

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${sello}`, email: `${sello}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = await sucursal('centro')
  otraSucursalId = await sucursal('norte')
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con un id undefined borraría tablas enteras.
  if (!orgId || !venueId) return
  // Borrar la sucursal se lleva en cascada sus fichas, sus huellas y su fila de versión.
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  if (personas.length) await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('PlantillaDactilar: la baja la quita la base y deja constancia', () => {
  it('baja en la sucursal deja constancia sin plantilla, sube cambio y versión', async () => {
    const p = await persona()
    const antes = await registrar(p)
    const v0 = await version()
    // La sesión en la zona de México: la constancia debe llevar la hora en UTC, como la escribe Prisma.
    await prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'America/Mexico_City'`
      await tx.staffVenue.update({ where: { id: p.staffVenueId }, data: { active: false } })
    })
    const f = await fila(p.staffVenueId)
    quitada(f, 'baja')
    expect(f.cambio).toBe(antes.cambio + 1)
    expect(f.revision).toBe(antes.revision) // la constancia sigue diciendo qué registro se quitó
    expect(f.registradaPorNombre).toBe('Gerente')
    expect(Math.abs(f.quitadaAt!.getTime() - Date.now())).toBeLessThan(60_000)
    expect(await version()).toBe(v0 + 1)
  })

  it('baja en toda la organización hace lo mismo en cada sucursal', async () => {
    const p = await persona([venueId!, otraSucursalId!])
    await registrar(p, venueId!, p.fichas[0])
    await registrar(p, otraSucursalId!, p.fichas[1])
    const [v0, w0] = [await version(venueId), await version(otraSucursalId)]
    await prisma.staff.update({ where: { id: p.staffId }, data: { active: false } })
    for (const ficha of p.fichas) {
      const f = await fila(ficha)
      quitada(f, 'baja')
      expect(f.cambio).toBe(2)
    }
    expect(await version(venueId)).toBe(v0 + 1)
    expect(await version(otraSucursalId)).toBe(w0 + 1)
  })

  it('quitar la sucursal (active false y pin null en una escritura) la quita', async () => {
    const p = await persona()
    await registrar(p)
    const v0 = await version()
    await prisma.staffVenue.update({ where: { id: p.staffVenueId }, data: { active: false, pin: null } })
    const f = await fila(p.staffVenueId)
    quitada(f, 'baja')
    expect(f.cambio).toBe(2)
    expect(await version()).toBe(v0 + 1)
  })

  it('borrar la fila de StaffVenue sube la versión', async () => {
    const p = await persona()
    await registrar(p)
    const v0 = await version()
    await prisma.staffVenue.delete({ where: { id: p.staffVenueId } })
    expect(await prisma.plantillaDactilar.count({ where: { staffVenueId: p.staffVenueId } })).toBe(0)
    expect(await version()).toBe(v0 + 1)
  })

  it('volver a activar no la revive', async () => {
    const p = await persona()
    await registrar(p)
    await prisma.staffVenue.update({ where: { id: p.staffVenueId }, data: { active: false } })
    await prisma.staff.update({ where: { id: p.staffId }, data: { active: false } })
    const [f0, v0] = [await fila(p.staffVenueId), await version()]
    await prisma.staff.update({ where: { id: p.staffId }, data: { active: true } })
    await prisma.staffVenue.update({ where: { id: p.staffVenueId }, data: { active: true } })
    const f = await fila(p.staffVenueId)
    quitada(f, 'baja')
    expect(f.cambio).toBe(f0.cambio) // la segunda baja (la de la organización) ya la encontró quitada
    expect(f0.cambio).toBe(2)
    expect(await version()).toBe(v0)
  })

  it('una sola por persona', async () => {
    const p = await persona()
    await registrar(p)
    await expect(registrar(p)).rejects.toMatchObject({ code: 'P2002' })
  })

  it('borrar la sucursal con huellas no choca y se lleva todo', async () => {
    const v = await sucursal('sur')
    const p = await persona([v])
    await registrar(p, v)
    await prisma.venue.delete({ where: { id: v } })
    expect(await prisma.plantillaDactilar.count({ where: { venueId: v } })).toBe(0)
    expect(await prisma.dactilarDeLaSucursal.count({ where: { venueId: v } })).toBe(0)
  })
})

describe('PlantillaDactilar: un solo orden de candados (Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal)', () => {
  it('una baja con un alta en curso de la misma persona espera y termina quitada', async () => {
    const p = await persona()
    await registrar(p)
    await bajaDeLaFicha(p.staffVenueId) // queda la constancia (cambio 2)…
    await prisma.staffVenue.update({ where: { id: p.staffVenueId }, data: { active: true } }) // …y vuelve a trabajar
    const [c0, v0] = [(await fila(p.staffVenueId)).cambio, await version()]

    const alta = aparcar(candadosDelAlta(p), guardarAlta(p))
    let baja: Promise<unknown> | undefined
    try {
      const pid = await aTiempo(alta.pid, 8_000, 'el alta no tomó sus candados')
      baja = bajaDeLaFicha(p.staffVenueId)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /UPDATE.*"StaffVenue"/ })).not.toBeNull()
    } finally {
      alta.soltar()
    }
    const r = await Promise.allSettled([alta.fin, baja!])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    const f = await fila(p.staffVenueId)
    quitada(f, 'baja')
    expect(f.cambio).toBe(c0 + 2) // el alta y luego la baja
    expect(await version()).toBe(v0 + 2)
  })

  it('una baja de otra persona durante un alta no se bloquea en cruz', async () => {
    const a = await persona()
    const b = await persona()
    await registrar(a)
    await registrar(b)
    const v0 = await version()

    const alta = aparcar(candadosDelAlta(a), guardarAlta(a))
    let baja: Promise<unknown> | undefined
    try {
      const pid = await aTiempo(alta.pid, 8_000, 'el alta no tomó sus candados')
      baja = bajaDeLaFicha(b.staffVenueId)
      // La baja de B quita su huella y espera la fila de la sucursal, que tiene el alta de A.
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /UPDATE.*"StaffVenue"/ })).not.toBeNull()
    } finally {
      alta.soltar()
    }
    const r = await Promise.allSettled([alta.fin, baja!])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    quitada(await fila(b.staffVenueId), 'baja')
    expect((await fila(a.staffVenueId)).quitadaAt).toBeNull()
    expect(await version()).toBe(v0 + 2)
  })

  it('una quitada en curso y la baja de la misma persona no se traban: primero la huella, luego la versión', async () => {
    const p = await persona()
    await registrar(p)
    const [c0, v0] = [(await fila(p.staffVenueId)).cambio, await version()]

    const quitar = quitarAparcada(p)
    let baja: Promise<unknown> | undefined
    try {
      const pid = await aTiempo(quitar.pid, 8_000, 'la quitada no tomó la huella')
      baja = bajaDeLaFicha(p.staffVenueId)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /UPDATE.*"StaffVenue"/ })).not.toBeNull()
    } finally {
      quitar.soltar()
    }
    const r = await Promise.allSettled([quitar.fin, baja!])
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    const f = await fila(p.staffVenueId)
    quitada(f, 'pos') // la baja la encontró ya quitada: no la vuelve a contar
    expect(f.cambio).toBe(c0 + 1)
    expect(await version()).toBe(v0 + 1)
  })

  // Una sola escritura que da de baja a varias personas (bajar de plan, eliminar a alguien): por fila, la base tomaría la
  // sucursal por la primera persona y luego esperaría la huella de la segunda, que tiene una quitada que quiere la sucursal.
  it.each([
    [
      'de fichas (staffVenue.updateMany)',
      (ps: Persona[]) => (tx: any) =>
        tx.staffVenue.updateMany({ where: { id: { in: ps.map(p => p.staffVenueId) } }, data: { active: false } }),
    ],
    [
      'de personas (staff.updateMany)',
      (ps: Persona[]) => (tx: any) => tx.staff.updateMany({ where: { id: { in: ps.map(p => p.staffId) } }, data: { active: false } }),
    ],
  ])(
    'una baja de varias personas en una sola escritura %s no se traba con una quitada en curso de la segunda',
    async (_caso, escritura) => {
      const [a, b, c] = [await persona(), await persona(), await persona()]
      for (const p of [a, b, c]) await registrar(p)
      const v0 = await version()

      const quitar = quitarAparcada(b)
      let baja: Promise<unknown> | undefined
      try {
        const pid = await aTiempo(quitar.pid, 8_000, 'la quitada no tomó la huella')
        baja = conRed(escritura([a, b, c]))
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /UPDATE.*"Staff(Venue)?"/ })).not.toBeNull()
      } finally {
        quitar.soltar()
      }
      const r = await Promise.allSettled([quitar.fin, baja!])
      expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
      quitada(await fila(a.staffVenueId), 'baja')
      quitada(await fila(b.staffVenueId), 'pos')
      quitada(await fila(c.staffVenueId), 'baja')
      expect(await version()).toBe(v0 + 3) // una por huella quitada: A y C por la baja, B por la quitada
    },
  )
})
