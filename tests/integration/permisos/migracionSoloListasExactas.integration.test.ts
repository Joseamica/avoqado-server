/**
 * «Permisos como Square», fase 3c (hz:e255fb63:D3): cómo se portan las DOS migraciones del CHECK contra Postgres real, corridas
 * como las corre `prisma migrate deploy` (el archivo entero en una consulta, una transacción implícita). Codex f3c r1:
 *  #1 · el candado se pide en intentos de 200 ms: una lectura de permisos que llega mientras la migración espera la tabla no
 *       espera más que eso, y si una transacción larga la tiene, la migración termina en cuanto la suelta;
 *  #2 · con una heredada, `…_agregar` no cambia nada (ni CHECK ni marca); sin heredadas pone la marca junto con el CHECK;
 *  #3 · repetir cualquiera de las dos (despliegue cortado después del COMMIT) no choca.
 *
 * Quita y devuelve el CHECK y la marca de toda la base (`pisoAntesDe3c`): exige una base propia del proceso, como el CI y la nube.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { StaffRole } from '@prisma/client'
import { readFileSync } from 'fs'
import { join } from 'path'
import { Client } from 'pg'

import { BASE_PROPIA, pisoAntesDe3c } from '@tests/__helpers__/pisoAntesDe3c'

const CHECK = 'VenueRolePermission_exactSince_not_null'
const migracion = (nombre: string) => readFileSync(join(__dirname, '../../../prisma/migrations', nombre, 'migration.sql'), 'utf8')
const AGREGAR = migracion('20261205180000_vrp_solo_listas_exactas_agregar')
const VALIDAR = migracion('20261205180001_vrp_solo_listas_exactas_validar')

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let staffId: string | undefined
let restaurarPiso: (() => Promise<void>) | undefined
const clientes: Client[] = []

if (!BASE_PROPIA)
  console.warn(
    '⏭️  migracionSoloListasExactas: SALTADA. Quita el CHECK y la marca de toda la base: córrela con una base propia del proceso ' +
      '(CI_DB_POR_PROCESO=1, como el CI y la nube, o PERMISOS_F3_BASE_PROPIA=1).',
  )
const describir = BASE_PROPIA ? describe : describe.skip

async function conexion(): Promise<Client> {
  const c = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 })
  await c.connect()
  clientes.push(c)
  return c
}

async function estado() {
  const [check] = await prisma.$queryRaw<Array<{ convalidated: boolean }>>`
    SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK} AND conrelid = '"VenueRolePermission"'::regclass`
  const marca = (await prisma.platformSettings.findUnique({ where: { id: 'default' } }))?.listasExactasDesde ?? null
  return { check: check ? (check.convalidated ? 'validado' : 'sin validar') : 'no', marca: marca !== null }
}

/** El piso de una base que todavía no corrió 3c: sin CHECK y sin marca. */
async function sinCheckNiMarca() {
  await prisma.$transaction([
    prisma.$executeRawUnsafe(`ALTER TABLE "VenueRolePermission" DROP CONSTRAINT IF EXISTS "${CHECK}"`),
    prisma.platformSettings.updateMany({ where: { id: 'default' }, data: { listasExactasDesde: null } }),
  ])
}

async function esperarQueEspereCandado(pid: number, ms = 5000) {
  const limite = Date.now() + ms
  while (Date.now() < limite) {
    const [fila] = await prisma.$queryRaw<Array<{ esperando: boolean }>>`
      SELECT wait_event_type = 'Lock' AS esperando FROM pg_stat_activity WHERE pid = ${pid}`
    if (fila?.esperando) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`la migración (pid ${pid}) nunca se puso a esperar la tabla`)
}

beforeAll(async () => {
  if (!BASE_PROPIA) return
  restaurarPiso = await pisoAntesDe3c(prisma)
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Migracion 3c ${sello}`, email: `itest-migracion-3c-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `itest-migracion-3c-${sello}`,
        slug: `itest-migracion-3c-${sello}`,
        organizationId: orgId,
        timezone: 'America/Mexico_City',
      },
    })
  ).id
  staffId = (
    await prisma.staff.create({ data: { email: `itest-migracion-3c-${sello}@example.test`, firstName: 'Migracion', lastName: '3c' } })
  ).id
})

beforeEach(async () => {
  if (BASE_PROPIA) await sinCheckNiMarca()
})

afterAll(async () => {
  try {
    await Promise.all(clientes.map(c => c.end().catch(() => undefined)))
    // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
    if (venueId) {
      await prisma.venueRolePermission.deleteMany({ where: { venueId } })
      await prisma.venue.deleteMany({ where: { id: venueId } })
    }
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  } finally {
    try {
      await restaurarPiso?.()
    } finally {
      await prisma.$disconnect()
    }
  }
})

describir('las migraciones del CHECK de la fase 3c', () => {
  it('🔴 con una fila heredada, …_agregar falla sin poner el CHECK ni la marca (#2)', async () => {
    await prisma.venueRolePermission.create({
      data: { venueId: venueId!, role: StaffRole.WAITER, permissions: ['menu:read'], deniedPermissions: [], modifiedBy: staffId! },
    })
    try {
      const m = await conexion()
      await expect(m.query(AGREGAR)).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('Quedan filas heredadas') })
      expect(await estado()).toEqual({ check: 'no', marca: false })
    } finally {
      await prisma.venueRolePermission.deleteMany({ where: { venueId: venueId! } })
    }
  })

  it('sin heredadas pone la marca y el CHECK; repetir cualquiera de las dos no choca (#2, #3)', async () => {
    const m = await conexion()
    await m.query(AGREGAR)
    expect(await estado()).toEqual({ check: 'sin validar', marca: true })
    // Sin validar ya revisa lo nuevo.
    await expect(
      prisma.venueRolePermission.create({
        data: { venueId: venueId!, role: StaffRole.HOST, permissions: [], deniedPermissions: [], modifiedBy: staffId! },
      }),
    ).rejects.toThrow(CHECK)
    await m.query(AGREGAR)
    await m.query(VALIDAR)
    expect(await estado()).toEqual({ check: 'validado', marca: true })
    await m.query(AGREGAR)
    await m.query(VALIDAR)
    expect(await estado()).toEqual({ check: 'validado', marca: true })
  })

  it('🔴 con la tabla tomada, una lectura que llega mientras espera no se queda 2 s detrás; termina al soltarla (#1)', async () => {
    const larga = await conexion()
    await larga.query('BEGIN')
    await larga.query('SELECT 1 FROM "VenueRolePermission" LIMIT 1')
    const m = await conexion()
    const {
      rows: [{ pid }],
    } = await m.query('SELECT pg_backend_pid() AS pid')
    const migrando = m.query(AGREGAR)
    try {
      await esperarQueEspereCandado(Number(pid))
      const lector = await conexion()
      const inicio = Date.now()
      await lector.query('SELECT count(*) FROM "VenueRolePermission"')
      expect(Date.now() - inicio).toBeLessThan(1000)
    } finally {
      await larga.query('COMMIT')
    }
    await migrando
    expect(await estado()).toEqual({ check: 'sin validar', marca: true })
  })

  it('si la transacción larga nunca suelta la tabla, …_agregar se rinde sin cambiar nada', async () => {
    const larga = await conexion()
    await larga.query('BEGIN')
    await larga.query('SELECT 1 FROM "VenueRolePermission" LIMIT 1')
    try {
      const m = await conexion()
      await expect(m.query(AGREGAR)).rejects.toMatchObject({ code: '55P03' })
    } finally {
      await larga.query('COMMIT')
    }
    expect(await estado()).toEqual({ check: 'no', marca: false })
  }, 40_000)
})
