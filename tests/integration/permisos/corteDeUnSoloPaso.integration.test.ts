/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el corte en un solo paso, contra Postgres real.
 *
 * El script de la lista exacta aparta la tabla `VenueRolePermission` en modo EXCLUSIVE, convierte las heredadas y pone la marca
 * en la MISMA transacción. Todo escritor toma antes `candadoDelPuesto`, que la aparta en ROW EXCLUSIVE: los dos modos chocan,
 * así que un escritor nunca decide con la fila heredada y escribe encima de la ya convertida. Las lecturas (ACCESS SHARE) no
 * chocan con ninguno. Los cruces se fuerzan reteniendo una transacción y se COMPRUEBAN en `pg_stat_activity`, no por tiempos.
 *
 * Desde la fase 3c la base no acepta heredadas y la marca global (`PlatformSettings.listasExactasDesde`) ya viene puesta:
 * `pisoAntesDe3c` quita el CHECK y la marca al empezar el archivo y los devuelve al terminar, así que exige una base propia del
 * proceso (`CI_DB_POR_PROCESO=1`, como el CI y la nube, o `PERMISOS_F3_BASE_PROPIA=1`); sin ella se salta con aviso.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StaffRole } from '@prisma/client'

import { candadoDelPuesto } from '@/lib/permisosDelRol'
import { deleteRolePermissions, updateRolePermissions } from '@/services/dashboard/rolePermission.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { BASE_PROPIA, pisoAntesDe3c } from '@tests/__helpers__/pisoAntesDe3c'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let staffId: string | undefined
let restaurarPiso: (() => Promise<void>) | undefined

if (!BASE_PROPIA)
  console.warn(
    '⏭️  corteDeUnSoloPaso: SALTADA. Necesita filas heredadas, que desde la fase 3c sólo caben quitando el CHECK: córrela con una ' +
      'base propia del proceso (CI_DB_POR_PROCESO=1 o PERMISOS_F3_BASE_PROPIA=1).',
  )
const describir = BASE_PROPIA ? describe : describe.skip

/** Una transacción que corre `cuerpo`, avisa su pid y se queda con sus candados hasta `soltar()`. Con tope: nunca se cuelga. */
function retener(cuerpo: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let soltar: () => void = () => undefined
  const puedeSoltar = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  const fin = prisma.$transaction(
    async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`
      await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`
      await cuerpo(tx)
      const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await aTiempo(puedeSoltar, 20_000, 'nadie soltó la transacción retenida')
    },
    { timeout: 30_000 },
  )
  // Atada desde que nace: si el pid nunca llega y la prueba sale antes de esperarla, su rechazo no queda sin manejar.
  fin.catch(() => undefined)
  return { pid: aTiempo(pid, 10_000, 'la transacción retenida no llegó a tomar sus candados'), soltar: () => soltar(), fin }
}

/** Lo que hace el script de la lista exacta con UNA fila, bajo su candado de tabla. */
async function convertirComoElScript(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE`
  await tx.venueRolePermission.update({
    where: { venueId_role: { venueId: venueId!, role: StaffRole.WAITER } },
    data: { exactPermissions: ['menu:read', 'orders:read'], exactSince: new Date(), modifiedBy: staffId! },
  })
}

async function filaHeredada() {
  await prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId: venueId!, role: StaffRole.WAITER } },
    create: { venueId: venueId!, role: StaffRole.WAITER, permissions: ['menu:read'], deniedPermissions: [], modifiedBy: staffId! },
    update: { permissions: ['menu:read'], deniedPermissions: [], exactPermissions: [], exactSince: null, modifiedBy: staffId! },
  })
}

beforeAll(async () => {
  if (!BASE_PROPIA) return
  restaurarPiso = await pisoAntesDe3c(prisma)
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Corte ${sello}`, email: `itest-corte-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-corte-${sello}`, slug: `itest-corte-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `itest-corte-${sello}@example.test`, firstName: 'Corte', lastName: 'Prueba' } })).id
})

beforeEach(async () => {
  if (BASE_PROPIA) await filaHeredada()
})

afterAll(async () => {
  try {
    // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
    if (venueId) {
      await prisma.venueRolePermission.deleteMany({ where: { venueId } })
      await prisma.activityLog.deleteMany({ where: { venueId } })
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

describir('el corte en un solo paso (Postgres real)', () => {
  it('🔴 un escritor con el candado del puesto tomado detiene el LOCK EXCLUSIVE del script hasta que termina', async () => {
    const escritor = retener(tx => candadoDelPuesto(tx, venueId!, StaffRole.WAITER))
    let script: Promise<unknown> | undefined
    try {
      const pid = await escritor.pid
      script = prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`
          await tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE`
        },
        { timeout: 20_000 },
      )
      script.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /LOCK TABLE/i })).not.toBeNull()
    } finally {
      escritor.soltar()
    }
    await aTiempo(escritor.fin, 10_000, 'el escritor no terminó')
    await aTiempo(script!, 10_000, 'el script no tomó la tabla al soltarla el escritor')
  })

  it('🔴 PUT viejo que llega mientras el script convierte la fila: espera el candado, relee la lista exacta y responde 409', async () => {
    const script = retener(convertirComoElScript)
    let put: Promise<unknown> | undefined
    try {
      const pid = await script.pid
      put = updateRolePermissions(venueId!, StaffRole.WAITER, ['menu:read', 'orders:create'], staffId!, StaffRole.OWNER)
      put.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /LOCK TABLE/i })).not.toBeNull()
    } finally {
      script.soltar()
    }
    await aTiempo(script.fin, 10_000, 'el script no terminó')
    await expect(aTiempo(put!, 10_000, 'el PUT viejo no terminó')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
    })
    const fila = await prisma.venueRolePermission.findUniqueOrThrow({
      where: { venueId_role: { venueId: venueId!, role: StaffRole.WAITER } },
    })
    expect(fila.exactSince).toBeInstanceOf(Date)
    expect(fila.exactPermissions).toEqual(['menu:read', 'orders:read'])
    expect(fila.permissions).toEqual(['menu:read'])
  })

  it('🔴 «Restablecer» viejo (sin versión) que llega mientras el script convierte la fila: espera y no la borra (409)', async () => {
    const script = retener(convertirComoElScript)
    let borrar: Promise<unknown> | undefined
    try {
      const pid = await script.pid
      borrar = deleteRolePermissions(venueId!, StaffRole.WAITER, StaffRole.OWNER, staffId!)
      borrar.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /LOCK TABLE/i })).not.toBeNull()
    } finally {
      script.soltar()
    }
    await aTiempo(script.fin, 10_000, 'el script no terminó')
    await expect(aTiempo(borrar!, 10_000, 'el Restablecer viejo no terminó')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
    })
    expect(await prisma.venueRolePermission.count({ where: { venueId: venueId!, role: StaffRole.WAITER } })).toBe(1)
  })

  it('una lectura no espera al script: con la tabla apartada en EXCLUSIVE, leer la fila contesta al momento', async () => {
    const script = retener(convertirComoElScript)
    try {
      await script.pid
      const fila = await aTiempo(
        prisma.venueRolePermission.findUnique({ where: { venueId_role: { venueId: venueId!, role: StaffRole.WAITER } } }),
        3_000,
        'la lectura esperó al script',
      )
      // Lo que leyó es la foto de antes del commit del script: todavía heredada.
      expect(fila?.exactSince).toBeNull()
    } finally {
      script.soltar()
    }
    await aTiempo(script.fin, 10_000, 'el script no terminó')
  })
})
