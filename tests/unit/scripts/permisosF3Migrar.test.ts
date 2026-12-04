/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el script que pasa TODAS las filas heredadas a lista exacta en un solo paso,
 * contra una foto aprobada. Prisma va de mentira; el cálculo de listas y lectores es el real.
 */
import { Prisma, StaffRole } from '@prisma/client'

import { filaConcede, permisosConocidos, type FilaDeRol } from '@/lib/permisosDelRol'
import {
  Detenido,
  MIGRACION_3A,
  aplicarEnUnPaso,
  exigirConfirmacionDeProduccion,
  gananciasNoPermitidas,
  huella,
  medirDesdeFoto,
  revisarMigracion3a,
  tomarFoto,
  type Foto,
} from '../../../scripts/permisos-f3-migrar-a-lista-exacta'

const HOST = 'base-de-prueba.local'

interface FilaBD {
  id: string
  venueId: string
  role: StaffRole
  permissions: string[]
  deniedPermissions: string[]
  exactPermissions: string[]
  exactSince: Date | null
  updatedAt: Date
}

const fila = (id: string, venueId: string, role: StaffRole, permissions: string[], deniedPermissions: string[] = []): FilaBD => ({
  id,
  venueId,
  role,
  permissions,
  deniedPermissions,
  exactPermissions: [],
  exactSince: null,
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
})

const FILAS = (): FilaBD[] => [
  fila('c1', 'v1', StaffRole.MANAGER, ['menu:read', 'catalog-venue:read']),
  fila('c2', 'v1', StaffRole.WAITER, [], ['orders:create']),
  fila('c3', 'v2', StaffRole.CASHIER, ['inventory:read']),
]

/** Texto de una consulta cruda, venga como plantilla etiquetada o como `Prisma.sql`. */
function textoDe(a: unknown): string {
  if (Array.isArray(a)) return a.join('?')
  return (a as Prisma.Sql).sql ?? String(a)
}

/**
 * Una base de mentira. `enLaTransaccion` son las filas heredadas que se leen bajo el candado (por omisión, las de la foto).
 * `orden` registra lo que pasó, en orden, para comprobar que el candado va primero.
 */
function base(opciones: { foto?: FilaBD[]; enLaTransaccion?: FilaBD[]; marca?: Date | null; fallaElCandado?: unknown } = {}) {
  const orden: string[] = []
  let lectura = 0
  const fuera = opciones.foto ?? FILAS()
  const dentro = opciones.enLaTransaccion ?? fuera
  const tx = {
    $executeRaw: jest.fn(async (a: unknown) => {
      const sql = textoDe(a)
      orden.push(sql.trim().split(/\s+/).slice(0, 3).join(' '))
      if (/LOCK TABLE/.test(sql) && opciones.fallaElCandado) throw opciones.fallaElCandado
      if (/^\s*UPDATE/.test(sql)) return ((a as Prisma.Sql).values.length as number) / 2
      return 0
    }),
    venueRolePermission: {
      findMany: jest.fn(async () => {
        orden.push('findMany')
        return (lectura++ === 0 ? dentro : []).map(f => ({ ...f }))
      }),
      count: jest.fn(async () => 0),
    },
    platformSettings: {
      findUnique: jest.fn(async () => ({ listasExactasDesde: opciones.marca ?? null })),
      upsert: jest.fn(async () => ({})),
    },
    activityLog: { createMany: jest.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) },
  }
  const db = {
    $transaction: jest.fn(async (cb: (t: typeof tx) => Promise<unknown>, _opts: unknown) => cb(tx)),
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
    venueRolePermission: { findMany: jest.fn(async () => fuera.map(f => ({ ...f }))), count: jest.fn() },
    platformSettings: { findUnique: jest.fn(async () => ({ listasExactasDesde: opciones.marca ?? null })), upsert: jest.fn() },
    activityLog: { createMany: jest.fn() },
  }
  return { db, tx, orden }
}

async function fotoDe(filas: FilaBD[] = FILAS()): Promise<Foto> {
  return tomarFoto(base({ foto: filas }).db as never, HOST)
}

/** Las listas que el UPDATE escribió, por id. */
function listasEscritas(tx: ReturnType<typeof base>['tx']): Map<string, string[]> {
  const update = tx.$executeRaw.mock.calls.map(c => c[0]).find(a => /^\s*UPDATE/.test(textoDe(a))) as Prisma.Sql
  const v = update.values
  const m = new Map<string, string[]>()
  for (let i = 0; i < v.length; i += 2) m.set(v[i] as string, v[i + 1] as string[])
  return m
}

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined))
afterEach(() => jest.restoreAllMocks())

describe('--foto', () => {
  it('no escribe nada: sólo lee las heredadas', async () => {
    const { db } = base()
    const foto = await tomarFoto(db as never, HOST)
    expect(db.$executeRaw).not.toHaveBeenCalled()
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.platformSettings.upsert).not.toHaveBeenCalled()
    expect(db.activityLog.createMany).not.toHaveBeenCalled()
    expect(db.venueRolePermission.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { exactSince: null } }))
    expect(foto.filas.map(f => f.id)).toEqual(['c1', 'c2', 'c3'])
    expect(foto.host).toBe(HOST)
    expect(foto.huella).toBe(huella(foto.filas))
    expect(foto.resumen.filas).toBe(3)
  })

  it('cada fila trae lo que pide el plan: columnas, la lista que se escribiría y sus diferencias por lector', async () => {
    const foto = await fotoDe()
    expect(Object.keys(foto.filas[0]).sort()).toEqual(
      ['deniedPermissions', 'diferencias', 'id', 'lista', 'permissions', 'role', 'updatedAt', 'venueId'].sort(),
    )
    expect(foto.filas[0].updatedAt).toBe('2026-12-01T10:00:00.000Z')
  })

  it('se niega si la base no corre la migración de 3a', async () => {
    const db = { $queryRaw: jest.fn(async () => [{ n: 0 }]) }
    await expect(revisarMigracion3a(db as never)).rejects.toThrow(Detenido)
    const sinTabla = { $queryRaw: jest.fn(async () => Promise.reject(new Error('relation "_prisma_migrations" does not exist'))) }
    await expect(revisarMigracion3a(sinTabla as never)).rejects.toThrow(Detenido)
    const conTresA = { $queryRaw: jest.fn(async () => [{ n: 1 }]) }
    await expect(revisarMigracion3a(conTresA as never)).resolves.toBeUndefined()
    expect(textoDe(conTresA.$queryRaw.mock.calls[0][0])).toMatch(/_prisma_migrations/)
    expect(MIGRACION_3A).toMatch(/listas_exactas_desde$/)
  })
})

describe('huella', () => {
  it('no depende del orden en que llegan las filas, y cambia si cambia cualquier columna', async () => {
    const foto = await fotoDe()
    expect(huella([...foto.filas].reverse())).toBe(foto.huella)
    expect(huella(foto.filas.map(f => (f.id === 'c2' ? { ...f, updatedAt: '2026-12-02T00:00:00.000Z' } : f)))).not.toBe(foto.huella)
    expect(huella(foto.filas.map(f => (f.id === 'c3' ? { ...f, permissions: [...f.permissions, 'menu:read'] } : f)))).not.toBe(foto.huella)
  })
})

describe('--aplicar', () => {
  it('🔴 aparta la tabla PRIMERO (lock_timeout de 2 s y EXCLUSIVE) en una transacción con plazo de 30 s, y luego lee', async () => {
    const foto = await fotoDe()
    const { db, orden } = base()
    await aplicarEnUnPaso(db as never, foto)
    expect(db.$transaction).toHaveBeenCalledTimes(1)
    expect(db.$transaction.mock.calls[0][1]).toEqual(expect.objectContaining({ timeout: 30_000 }))
    expect(orden[0]).toMatch(/^SET LOCAL lock_timeout/)
    expect(orden[1]).toBe('LOCK TABLE "VenueRolePermission"')
    expect(orden.indexOf('findMany')).toBeGreaterThan(1)
    expect(orden.filter(o => /pg_advisory|ROW EXCLUSIVE/.test(o))).toEqual([]) // ningún candado de puesto: EXCLUSIVE ya los excluye
  })

  it('convierte todas las heredadas en UNA transacción, con un solo UPDATE por lote, y es idempotente', async () => {
    const foto = await fotoDe()
    const { db, tx } = base()
    const r = await aplicarEnUnPaso(db as never, foto)
    expect(r).toEqual(expect.objectContaining({ convertidas: 3, quedan: 0 }))
    const updates = tx.$executeRaw.mock.calls.filter(c => /^\s*UPDATE/.test(textoDe(c[0])))
    expect(updates).toHaveLength(1)
    expect([...listasEscritas(tx).keys()]).toEqual(['c1', 'c2', 'c3'])
    // nada se escribe fuera de la transacción
    expect(db.$executeRaw).not.toHaveBeenCalled()
    expect(db.platformSettings.upsert).not.toHaveBeenCalled()
    expect(db.activityLog.createMany).not.toHaveBeenCalled()

    // Segunda corrida: ya no hay heredadas y la marca está puesta → no hace nada.
    const otra = base({ enLaTransaccion: [], marca: new Date('2026-12-04T12:00:00Z') })
    const r2 = await aplicarEnUnPaso(otra.db as never, foto)
    expect(r2).toEqual(expect.objectContaining({ nada: true, convertidas: 0 }))
    expect(otra.tx.$executeRaw.mock.calls.filter(c => /^\s*UPDATE/.test(textoDe(c[0])))).toHaveLength(0)
    expect(otra.tx.platformSettings.upsert).not.toHaveBeenCalled()
    expect(otra.tx.activityLog.createMany).not.toHaveBeenCalled()
  })

  it('una fila convertida concede lo mismo en la regla general (salvo las dos casillas del catálogo, que manda su ruta)', async () => {
    const foto = await fotoDe()
    const { db, tx } = base()
    await aplicarEnUnPaso(db as never, foto)
    const escritas = listasEscritas(tx)
    const catalogo = ['catalog-venue:read', 'catalog-venue:request-override']
    for (const f of FILAS()) {
      const antes: FilaDeRol = f
      const despues: FilaDeRol = { ...f, exactPermissions: escritas.get(f.id)!, exactSince: new Date() }
      const distintos = permisosConocidos().filter(
        p => !catalogo.includes(p) && filaConcede(f.role, antes, p) !== filaConcede(f.role, despues, p),
      )
      expect(distintos).toEqual([])
    }
  })

  it('🔴 pone listasExactasDesde, deja un ActivityLog por negocio y avanza updatedAt de cada fila, todo en la misma transacción', async () => {
    const foto = await fotoDe()
    const { db, tx } = base()
    await aplicarEnUnPaso(db as never, foto)
    const update = textoDe(tx.$executeRaw.mock.calls.map(c => c[0]).find(a => /^\s*UPDATE/.test(textoDe(a))))
    expect(update).toMatch(/"exactPermissions"\s*=/)
    expect(update).toMatch(/"exactSince"\s*=/)
    expect(update).toMatch(/"updatedAt"\s*=/)
    expect(update).toMatch(/"exactSince" IS NULL/)
    expect(tx.platformSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'default' },
        create: expect.objectContaining({ id: 'default', listasExactasDesde: expect.any(Date) }),
        update: { listasExactasDesde: expect.any(Date) },
      }),
    )
    const datos = tx.activityLog.createMany.mock.calls[0][0].data as Array<Record<string, unknown>>
    expect(datos).toHaveLength(2) // v1 y v2
    expect(datos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'ROLE_PERMISSIONS_MIGRATED',
          venueId: 'v1',
          staffId: null,
          data: expect.objectContaining({ roles: ['MANAGER', 'WAITER'], totalFilas: 2 }),
        }),
        expect.objectContaining({ venueId: 'v2', staffId: null, data: expect.objectContaining({ roles: ['CASHIER'], totalFilas: 1 }) }),
      ]),
    )
  })

  it('la marca ya puesta no se mueve (es de un solo sentido) aunque queden heredadas por convertir', async () => {
    const foto = await fotoDe()
    const { db, tx } = base({ marca: new Date('2026-12-04T12:00:00Z') })
    await aplicarEnUnPaso(db as never, foto)
    expect(tx.platformSettings.upsert).not.toHaveBeenCalled()
    expect(listasEscritas(tx).size).toBe(3)
  })

  it('🔴 una fila que cambió después de la foto aborta sin escribir nada (tampoco las demás) y dice cuál', async () => {
    const foto = await fotoDe()
    const cambiada = FILAS().map(f => (f.id === 'c2' ? { ...f, deniedPermissions: [], updatedAt: new Date('2026-12-03T00:00:00Z') } : f))
    const { db, tx } = base({ foto: FILAS(), enLaTransaccion: cambiada })
    const error = await aplicarEnUnPaso(db as never, foto).catch(e => e)
    expect(error).toBeInstanceOf(Detenido)
    expect(error.detalle.join('\n')).toMatch(/c2/)
    expect(error.detalle.join('\n')).not.toMatch(/c1|c3/)
    expect(tx.$executeRaw.mock.calls.filter(c => /^\s*UPDATE/.test(textoDe(c[0])))).toHaveLength(0)
    expect(tx.platformSettings.upsert).not.toHaveBeenCalled()
    expect(tx.activityLog.createMany).not.toHaveBeenCalled()
  })

  it('🔴 una sucursal duplicada (o un puesto borrado) después de la foto aborta sin escribir', async () => {
    const foto = await fotoDe()
    const conCopia = [...FILAS(), fila('c4', 'v3', StaffRole.MANAGER, ['menu:read', 'catalog-venue:read'])]
    const { db, tx } = base({ foto: FILAS(), enLaTransaccion: conCopia })
    const error = await aplicarEnUnPaso(db as never, foto).catch(e => e)
    expect(error).toBeInstanceOf(Detenido)
    expect(error.detalle.join('\n')).toMatch(/c4/)
    expect(tx.$executeRaw.mock.calls.filter(c => /^\s*UPDATE/.test(textoDe(c[0])))).toHaveLength(0)
    expect(tx.activityLog.createMany).not.toHaveBeenCalled()

    const sinUna = base({ foto: FILAS(), enLaTransaccion: FILAS().slice(1) })
    const e2 = await aplicarEnUnPaso(sinUna.db as never, foto).catch(e => e)
    expect(e2.detalle.join('\n')).toMatch(/c1/)
    expect(sinUna.tx.platformSettings.upsert).not.toHaveBeenCalled()
  })

  it('si en 2 s no consigue la tabla, sale con «No se pudo apartar la tabla; vuelve a correrlo» y no escribe nada', async () => {
    const foto = await fotoDe()
    const candado = Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010', meta: { code: '55P03' } })
    const { db, tx } = base({ fallaElCandado: candado })
    await expect(aplicarEnUnPaso(db as never, foto)).rejects.toThrow(/No se pudo apartar la tabla; vuelve a correrlo/)
    expect(tx.venueRolePermission.findMany).not.toHaveBeenCalled()
    expect(tx.platformSettings.upsert).not.toHaveBeenCalled()
  })

  it('una foto editada a mano (su huella no cuadra con sus filas) no se aplica', async () => {
    const foto = await fotoDe()
    const editada = { ...foto, filas: foto.filas.map(f => (f.id === 'c1' ? { ...f, permissions: ['*:*'] } : f)) }
    const { db } = base()
    await expect(aplicarEnUnPaso(db as never, editada)).rejects.toThrow(Detenido)
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 se niega si alguna fila GANARÍA un permiso en algún lector (y dice cuál)', async () => {
    // SUPERADMIN heredada que nombra sólo `catalog-venue:read`: hoy la ruta del catálogo no le da `request-override`; convertida,
    // su `*:*` se lo daría (lo cierra una tarea posterior). Hasta entonces, el script no la convierte.
    const filas = [fila('c9', 'v9', StaffRole.SUPERADMIN, ['catalog-venue:read'])]
    const foto = await fotoDe(filas)
    expect(foto.resumen.ganan.length).toBeGreaterThan(0)
    const { db } = base({ foto: filas })
    const error = await aplicarEnUnPaso(db as never, foto).catch(e => e)
    expect(error).toBeInstanceOf(Detenido)
    expect(error.detalle.join('\n')).toMatch(/c9/)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})

describe('gananciasNoPermitidas', () => {
  const revisada = (lista: string[], diferencias: { lector: string; gana: string[]; pierde: string[] }[]) =>
    [
      { id: 'cx', venueId: 'vx', role: StaffRole.MANAGER, permissions: [], deniedPermissions: [], updatedAt: '', lista, diferencias },
    ] as never

  it('la TPV puede ganar sólo lo que abre un comodín `*:acción` de la lista', () => {
    expect(gananciasNoPermitidas(revisada(['*:read'], [{ lector: 'tpv', gana: ['menu:read', 'orders:read'], pierde: [] }]))).toEqual([])
  })

  it('cualquier otra ganancia detiene: otro lector, o la TPV con un nombre que ningún `*:acción` cubre', () => {
    expect(gananciasNoPermitidas(revisada(['*:read'], [{ lector: 'general', gana: ['menu:read'], pierde: [] }]))).toHaveLength(1)
    expect(gananciasNoPermitidas(revisada(['*:read'], [{ lector: 'tpv', gana: ['orders:create'], pierde: [] }]))).toHaveLength(1)
    expect(gananciasNoPermitidas(revisada(['*:*'], [{ lector: 'tpv', gana: ['orders:create'], pierde: [] }]))).toHaveLength(1)
  })

  it('perder no detiene (las bajas se declaran, no se bloquean)', () => {
    expect(gananciasNoPermitidas(revisada([], [{ lector: 'general', gana: [], pierde: ['menu:read'] }]))).toEqual([])
  })
})

describe('confirmación contra producción', () => {
  it('🔴 sin --confirmo-produccion contra la base de Render, se niega', () => {
    expect(() => exigirConfirmacionDeProduccion({ host: 'x.render.com', base: undefined, confirmo: false })).toThrow(Detenido)
    expect(() => exigirConfirmacionDeProduccion({ host: 'db.interno', base: 'render', confirmo: false })).toThrow(Detenido)
    expect(() =>
      exigirConfirmacionDeProduccion({ host: 'db.interno', base: undefined, confirmo: false, hostDeRender: 'db.interno' }),
    ).toThrow(Detenido)
    expect(() => exigirConfirmacionDeProduccion({ host: 'x.render.com', base: 'render', confirmo: true })).not.toThrow()
    expect(() => exigirConfirmacionDeProduccion({ host: 'localhost', base: undefined, confirmo: false })).not.toThrow()
  })
})

describe('--desde-foto', () => {
  it('mide por lector sobre una foto sin base (acepta la forma de la foto vieja: `denied`)', () => {
    const r = medirDesdeFoto([
      { id: 'c1', role: 'MANAGER', permissions: ['menu:read'], denied: [] },
      { id: 'c2', role: 'WAITER', permissions: [], denied: ['orders:create'] },
    ])
    expect(r.filas).toBe(2)
    expect(r.ganan).toEqual([])
    for (const lector of ['general', 'sesionDelPanel', 'pin', 'catalogoDeSucursal', 'tpv'])
      expect(r.porLector[lector]).toEqual(
        expect.objectContaining({ filasQuePierden: expect.any(Number), bajas: expect.any(Number), filasQueGanan: 0, altas: 0 }),
      )
  })
})
