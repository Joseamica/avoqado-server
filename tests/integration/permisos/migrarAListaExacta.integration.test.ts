/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el script que pasa los puestos a lista exacta, contra Postgres real.
 *
 * Sólo se prueban caminos que NO escriben, así que corre en cualquier base, también una compartida con otros procesos. El
 * camino que escribe (convierte TODAS las heredadas y pone la marca global) vive en `migrarAListaExacta.aplica.integration.test.ts`
 * y sólo corre con una base propia del proceso. Aun así, la marca `PlatformSettings.listasExactasDesde` se restaura al
 * terminar: las demás pruebas de integración suponen que está vacía.
 *
 * Todas las esperas tienen tope (`aTiempo`, `lock_timeout`, `statement_timeout`): la prueba nunca se cuelga.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StaffRole } from '@prisma/client'

import { candadoDelPuesto } from '@/lib/permisosDelRol'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'
import { Detenido, aplicarEnUnPaso, huella } from '../../../scripts/permisos-f3-migrar-a-lista-exacta'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let staffId: string | undefined
let marcaPrevia: { existia: boolean; valor: Date | null } | undefined

/** Una transacción que corre `cuerpo`, avisa su pid y se queda con sus candados hasta `soltar()`. Con tope: nunca se cuelga. */
function retener(cuerpo: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let soltar: () => void = () => undefined
  const puedeSoltar = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  let terminada = false
  const fin = prisma
    .$transaction(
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
    .finally(() => (terminada = true))
  fin.catch(() => undefined)
  return {
    pid: aTiempo(pid, 10_000, 'la transacción retenida no llegó a tomar sus candados'),
    soltar: () => soltar(),
    fin,
    terminada: () => terminada,
  }
}

const filaDelPuesto = () =>
  prisma.venueRolePermission.findUniqueOrThrow({ where: { venueId_role: { venueId: venueId!, role: StaffRole.WAITER } } })
const marca = async () => (await prisma.platformSettings.findUnique({ where: { id: 'default' } }))?.listasExactasDesde ?? null

beforeAll(async () => {
  const previa = await prisma.platformSettings.findUnique({ where: { id: 'default' } })
  marcaPrevia = { existia: previa != null, valor: previa?.listasExactasDesde ?? null }
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Lista exacta ${sello}`, email: `itest-lista-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-lista-${sello}`, slug: `itest-lista-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `itest-lista-${sello}@example.test`, firstName: 'Lista', lastName: 'Prueba' } })).id
  await prisma.venueRolePermission.create({
    data: { venueId, role: StaffRole.WAITER, permissions: ['menu:read'], deniedPermissions: [], modifiedBy: staffId },
  })
})

afterAll(async () => {
  try {
    // 🔴 La marca vuelve a como estaba: las demás pruebas suponen que está vacía.
    if (marcaPrevia?.existia)
      await prisma.platformSettings.update({ where: { id: 'default' }, data: { listasExactasDesde: marcaPrevia.valor } })
    else if (marcaPrevia) await prisma.platformSettings.updateMany({ where: { id: 'default' }, data: { listasExactasDesde: null } })
    // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
    if (venueId) {
      await prisma.venueRolePermission.deleteMany({ where: { venueId } })
      await prisma.activityLog.deleteMany({ where: { venueId } })
      await prisma.venue.deleteMany({ where: { id: venueId } })
    }
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  } finally {
    await prisma.$disconnect()
  }
})

describe('el script de la lista exacta (Postgres real)', () => {
  it('🔴 con un escritor sosteniendo candadoDelPuesto, --aplicar sale por lock_timeout (2 s) sin escribir nada', async () => {
    const antes = await filaDelPuesto()
    const marcaAntes = await marca()
    // Una foto vacía y coherente: lo caro (comparar lectores) no corre y el reloj mide sólo la espera del candado.
    const foto = { huella: huella([]), filas: [] }
    const escritor = retener(tx => candadoDelPuesto(tx, venueId!, StaffRole.WAITER))
    let error: unknown
    let tardo = 0
    try {
      await escritor.pid
      const t0 = Date.now()
      error = await aTiempo(aplicarEnUnPaso(prisma, foto), 10_000, '--aplicar no se rindió').then(
        () => undefined,
        e => e,
      )
      tardo = Date.now() - t0
      // Se rindió MIENTRAS el escritor seguía con su candado: no esperó a que terminara.
      expect(escritor.terminada()).toBe(false)
    } finally {
      escritor.soltar()
    }
    await aTiempo(escritor.fin, 10_000, 'el escritor no terminó')

    expect(error).toBeInstanceOf(Detenido)
    expect((error as Error).message).toMatch(/No se pudo apartar la tabla; vuelve a correrlo/)
    expect(tardo).toBeGreaterThanOrEqual(1_500)
    expect(tardo).toBeLessThan(5_000) // «Guardar» tiene 5 s de transacción: esperar más que eso trabaría a los dueños
    const despues = await filaDelPuesto()
    expect(despues.exactSince).toBeNull()
    expect(despues.exactPermissions).toEqual([])
    expect(despues.updatedAt).toEqual(antes.updatedAt)
    expect(await marca()).toEqual(marcaAntes)
    expect(await prisma.activityLog.count({ where: { venueId: venueId!, action: 'ROLE_PERMISSIONS_MIGRATED' } })).toBe(0)
  })

  it('🔴 con una foto vieja (antes de que existiera este puesto), --aplicar aparta la tabla, ve la diferencia y no escribe nada', async () => {
    const antes = await filaDelPuesto()
    const marcaAntes = await marca()
    const foto = { huella: huella([]), filas: [] }
    const error = await aTiempo(aplicarEnUnPaso(prisma, foto), 20_000, '--aplicar no terminó').then(
      () => undefined,
      e => e,
    )
    expect(error).toBeInstanceOf(Detenido)
    expect((error as Detenido).message).toMatch(/Algo cambió desde la foto/)
    expect((error as Detenido).detalle.join('\n')).toContain(antes.id)
    const despues = await filaDelPuesto()
    expect(despues.exactSince).toBeNull()
    expect(despues.updatedAt).toEqual(antes.updatedAt)
    expect(await marca()).toEqual(marcaAntes)
    expect(await prisma.activityLog.count({ where: { venueId: venueId!, action: 'ROLE_PERMISSIONS_MIGRATED' } })).toBe(0)
  })
})
