/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el script de la lista exacta ESCRIBE de verdad en Postgres.
 *
 * Corre el camino real de `--aplicar` (foto con las funciones del script → una transacción con la tabla apartada → UPDATE por
 * lote, marca y bitácora) sobre puestos heredados propios, y comprueba lo que quedó en la base.
 *
 * 🔴 Sólo corre con una base PROPIA del proceso (una base por proceso de jest y sus archivos en fila): `--aplicar` convierte TODAS
 * las heredadas de la base y pone la marca global, como en producción. En una base compartida con otros procesos les cambiaría
 * el piso a media prueba. Por eso se salta si no recibe `CI_DB_POR_PROCESO=1` o `PERMISOS_F3_BASE_PROPIA=1`. Aun con base
 * propia, si un archivo anterior del mismo proceso dejó una heredada sin limpiar, también se convierte.
 * Desde la fase 3c la base no acepta heredadas y la marca ya viene puesta: `pisoAntesDe3c` quita el CHECK y la marca al empezar
 * y los devuelve al terminar (por eso también exige la base propia). Todas las esperas tienen tope.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { StaffRole } from '@prisma/client'

import { DEFAULT_PERMISSIONS } from '@/lib/permissions'

import { listaDeMigracion } from '@/lib/migracionListaExacta'
import { filaConcedeElCatalogoDeSucursal, type FilaDeRol } from '@/lib/permisosDelRol'
import { guardarCambiosDelPuesto, versionDelPuesto } from '@/services/dashboard/rolePermission.service'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'
import { BASE_PROPIA, pisoAntesDe3c } from '@tests/__helpers__/pisoAntesDe3c'
import { aplicarEnUnPaso, tomarFoto } from '../../../scripts/permisos-f3-migrar-a-lista-exacta'

/** La base es sólo de este proceso: sin eso, la prueba no escribe (se salta con aviso). */
if (!BASE_PROPIA)
  console.warn(
    '⏭️  migrarAListaExacta.aplica: SALTADA. Convierte TODAS las heredadas de la base: córrela sólo con una base propia del proceso ' +
      '(CI_DB_POR_PROCESO=1 o PERMISOS_F3_BASE_PROPIA=1).',
  )
const describir = BASE_PROPIA ? describe : describe.skip

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueA: string | undefined
let venueB: string | undefined
let staffId: string | undefined
let marcaPrevia: { existia: boolean; valor: Date | null } | undefined
let restaurarPiso: (() => Promise<void>) | undefined

/**
 * Los puestos heredados de la prueba: con una negación, con `*:*`, sin nada propio, y uno al que se le niega todo lo de su
 * fábrica (y lo que sus dependencias le devolvían): su lista exacta sale VACÍA y viaja como `text[]` vacío.
 */
const PUESTOS = () => [
  { venueId: venueA!, role: StaffRole.MANAGER, permissions: ['menu:read'], deniedPermissions: ['orders:create'] },
  { venueId: venueA!, role: StaffRole.OWNER, permissions: ['*:*'], deniedPermissions: [] as string[] },
  { venueId: venueB!, role: StaffRole.WAITER, permissions: [] as string[], deniedPermissions: [] as string[] },
  {
    venueId: venueB!,
    role: StaffRole.VIEWER,
    permissions: [] as string[],
    deniedPermissions: [...DEFAULT_PERMISSIONS.VIEWER, 'products:read'],
  },
]

const listaEsperada = (role: StaffRole, permissions: string[], deniedPermissions: string[]) => {
  const fila: FilaDeRol = { permissions, deniedPermissions, exactPermissions: [], exactSince: null }
  return listaDeMigracion(role, fila, {
    read: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:read'),
    requestOverride: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:request-override'),
  }).sort()
}

const filasDeLaPrueba = () =>
  prisma.venueRolePermission.findMany({ where: { venueId: { in: [venueA!, venueB!] } }, orderBy: { id: 'asc' }, take: 10 })
const marca = async () => (await prisma.platformSettings.findUnique({ where: { id: 'default' } }))?.listasExactasDesde ?? null
const bitacora = () =>
  prisma.activityLog.findMany({
    where: { venueId: { in: [venueA!, venueB!] }, action: 'ROLE_PERMISSIONS_MIGRATED' },
    take: 10,
  })

beforeAll(async () => {
  if (!BASE_PROPIA) return
  restaurarPiso = await pisoAntesDe3c(prisma)
  const previa = await prisma.platformSettings.findUnique({ where: { id: 'default' } })
  marcaPrevia = { existia: previa != null, valor: previa?.listasExactasDesde ?? null }
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Aplica lista ${sello}`, email: `itest-aplica-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueA = (
    await prisma.venue.create({
      data: { name: `itest-aplica-a-${sello}`, slug: `itest-aplica-a-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  venueB = (
    await prisma.venue.create({
      data: { name: `itest-aplica-b-${sello}`, slug: `itest-aplica-b-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `itest-aplica-${sello}@example.test`, firstName: 'Aplica', lastName: 'Prueba' } }))
    .id
  for (const p of PUESTOS()) await prisma.venueRolePermission.create({ data: { ...p, modifiedBy: staffId } })
})

afterAll(async () => {
  try {
    if (!BASE_PROPIA) return
    // La marca vuelve a como la dejó `pisoAntesDe3c` (vacía); `restaurarPiso`, al final, devuelve la de antes del archivo.
    if (marcaPrevia?.existia)
      await prisma.platformSettings.update({ where: { id: 'default' }, data: { listasExactasDesde: marcaPrevia.valor } })
    else if (marcaPrevia) await prisma.platformSettings.deleteMany({ where: { id: 'default' } })
    // 🔴 Sin fixture no se limpia NADA: un filtro con ids undefined borraría tablas enteras.
    const venues = [venueA, venueB].filter((v): v is string => !!v)
    if (venues.length) {
      await prisma.venueRolePermission.deleteMany({ where: { venueId: { in: venues } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
      await prisma.venue.deleteMany({ where: { id: { in: venues } } })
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

describir('--aplicar escribe de verdad (Postgres real; exige CI_DB_POR_PROCESO=1 o PERMISOS_F3_BASE_PROPIA=1)', () => {
  it('🔴 convierte las heredadas, avanza updatedAt, pone la marca, deja la bitácora, y la versión vieja da 409', async () => {
    const antes = await filasDeLaPrueba()
    expect(antes).toHaveLength(4)
    expect(antes.every(f => f.exactSince === null)).toBe(true)
    const versionVieja = new Map(antes.map(f => [f.id, f.updatedAt]))

    const foto = await aTiempo(tomarFoto(prisma, 'integracion'), 60_000, 'la foto no terminó')
    expect(foto.filas.map(f => f.id)).toEqual(expect.arrayContaining(antes.map(f => f.id)))
    expect(foto.resumen.ganan).toEqual([])

    const r = await aTiempo(aplicarEnUnPaso(prisma, foto), 60_000, '--aplicar no terminó')
    expect(r.nada).toBeUndefined()
    expect(r.convertidas).toBe(foto.filas.length)
    expect(r.quedan).toBe(0)

    const despues = await filasDeLaPrueba()
    expect(despues.filter(f => f.exactSince === null)).toEqual([])
    for (const f of despues) {
      const p = PUESTOS().find(x => x.venueId === f.venueId && x.role === f.role)!
      expect([...f.exactPermissions].sort()).toEqual(listaEsperada(p.role, p.permissions, p.deniedPermissions))
      expect(f.exactSince).toBeInstanceOf(Date)
      expect(f.updatedAt.getTime()).toBeGreaterThan(versionVieja.get(f.id)!.getTime())
      // las líneas heredadas no se tocan (la migración 3c las retira aparte)
      expect(f.permissions).toEqual(p.permissions)
      expect(f.deniedPermissions).toEqual(p.deniedPermissions)
    }
    // La lista vacía se escribe como `[]` (el bind de un `text[]` vacío) y la fila igual queda exacta.
    const vacia = despues.find(f => f.role === StaffRole.VIEWER)!
    expect(listaEsperada(StaffRole.VIEWER, [], [...DEFAULT_PERMISSIONS.VIEWER, 'products:read'])).toEqual([])
    expect(vacia.exactPermissions).toEqual([])
    expect(vacia.exactSince).toBeInstanceOf(Date)
    expect(await prisma.venueRolePermission.count({ where: { exactSince: null } })).toBe(0)
    expect(await marca()).toBeInstanceOf(Date)

    const logs = await bitacora()
    expect(logs).toHaveLength(2)
    for (const l of logs) expect(l.staffId).toBeNull()
    const deA = logs.find(l => l.venueId === venueA)!
    const deB = logs.find(l => l.venueId === venueB)!
    expect(deA.data).toEqual(expect.objectContaining({ roles: ['MANAGER', 'OWNER'], totalFilas: 2 }))
    expect(deB.data).toEqual(expect.objectContaining({ roles: ['VIEWER', 'WAITER'], totalFilas: 2 }))

    // Una pestaña abierta ANTES de la migración guarda con su versión vieja: 409, nada se escribe.
    const manager = despues.find(f => f.role === StaffRole.MANAGER)!
    await expect(
      guardarCambiosDelPuesto({
        venueId: venueA!,
        role: StaffRole.MANAGER,
        cambios: { marcar: [], desmarcar: ['menu:read'] },
        // La versión del editor es «updatedAt|huella del catálogo» (4c); sólo cambia la fecha, así el 409 es por la fecha.
        version: versionDelPuesto({ updatedAt: versionVieja.get(manager.id)! }, StaffRole.MANAGER),
        modifiedById: staffId!,
        modifierRole: StaffRole.OWNER,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect((await filasDeLaPrueba()).find(f => f.id === manager.id)!.updatedAt).toEqual(manager.updatedAt)
    // Control: con la versión nueva el editor sí entra (sin cambios, no escribe): el 409 de arriba es por la versión.
    await expect(
      guardarCambiosDelPuesto({
        venueId: venueA!,
        role: StaffRole.MANAGER,
        cambios: { marcar: [], desmarcar: [] },
        version: versionDelPuesto(manager, StaffRole.MANAGER),
        modifiedById: staffId!,
        modifierRole: StaffRole.OWNER,
      }),
    ).resolves.toMatchObject({ cambio: false })
  }, 150_000)

  it('una segunda corrida no hace nada', async () => {
    const filas = await filasDeLaPrueba()
    const marcaAntes = await marca()
    const nueva = await aTiempo(tomarFoto(prisma, 'integracion'), 60_000, 'la foto no terminó')
    expect(nueva.filas).toEqual([])
    const r = await aTiempo(aplicarEnUnPaso(prisma, nueva), 30_000, '--aplicar no terminó')
    expect(r).toMatchObject({ nada: true, convertidas: 0, quedan: 0 })
    expect(await filasDeLaPrueba()).toEqual(filas)
    expect(await marca()).toEqual(marcaAntes)
    expect(await bitacora()).toHaveLength(2)
  }, 120_000)
})
