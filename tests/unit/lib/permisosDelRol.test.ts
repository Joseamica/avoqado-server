/**
 * El lector único de `VenueRolePermission` («Permisos como Square», tarjetas hz:e255fb63:D3 y hz:a3cf9914:D29).
 *
 * - Un puesto sin fila recibe la fábrica.
 * - Una fila concede lo que la lista dice, sin dependencias, sin negaciones y sin lo que la fábrica agregue.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS } from '@/lib/permissions'
import {
  SIN_PERMISOS,
  candadoDelPuesto,
  candadosDePuestos,
  efectivosDeFila,
  escrituraAbierta,
  filaConcede,
  type FilaDeRol,
} from '@/lib/permisosDelRol'

const exacta = (exactPermissions: string[]): FilaDeRol => ({ exactPermissions })

describe('lector único: un puesto sin fila recibe la fábrica', () => {
  it.each(Object.values(StaffRole))('%s: su lista de fábrica, tal cual está escrita', rol => {
    expect(efectivosDeFila(rol, null)).toEqual(rol === StaffRole.SUPERADMIN ? ['*:*'] : DEFAULT_PERMISSIONS[rol])
  })
})

describe('lector único: lista exacta = lo que dice la lista', () => {
  it('sin dependencias: Actualizar pedidos no trae Ver inventario si no está en la lista (el caso del Mesero)', () => {
    const fila = exacta(['orders:read', 'orders:update'])
    expect(filaConcede(StaffRole.WAITER, fila, 'orders:update')).toBe(true)
    expect(filaConcede(StaffRole.WAITER, fila, 'inventory:read')).toBe(false)
  })

  it('sin la fábrica: un MESERO con lista exacta no recibe lo de fábrica que no está en la lista', () => {
    expect(filaConcede(StaffRole.WAITER, exacta(['orders:read']), 'menu:read')).toBe(false)
  })

  it('vacía viaja como SIN_PERMISOS (el POS lee [] como «no llegó nada» y cae a su lista por rol); nadie la concede', () => {
    expect(efectivosDeFila(StaffRole.WAITER, exacta([]))).toEqual([SIN_PERMISOS])
    expect(filaConcede(StaffRole.WAITER, exacta([]), 'orders:read')).toBe(false)
  })

  it('«Todos los permisos» es `*:*` solo, y concede también lo que no tiene casilla', () => {
    expect(efectivosDeFila(StaffRole.ADMIN, exacta(['*:*']))).toEqual(['*:*'])
    expect(filaConcede(StaffRole.ADMIN, exacta(['*:*']), 'orders:delete')).toBe(true)
  })

  it('SUPERADMIN siempre todo, aunque tenga fila', () => {
    expect(efectivosDeFila(StaffRole.SUPERADMIN, exacta([]))).toEqual(['*:*'])
  })
})

describe('la escritura de listas exactas y el candado del puesto', () => {
  const conMarca = (fila: unknown) => ({ platformSettings: { findUnique: jest.fn().mockResolvedValue(fila) } }) as never

  it('la escritura se abre sólo con la marca `listasExactasDesde` ', async () => {
    expect(await escrituraAbierta(conMarca(null))).toBe(false)
    expect(await escrituraAbierta(conMarca({ listasExactasDesde: null }))).toBe(false)
    expect(await escrituraAbierta(conMarca({ listasExactasDesde: new Date() }))).toBe(true)
  })

  it('escrituraAbierta lee la base en cada llamada (sin memoria en el proceso)', async () => {
    const tx = conMarca({ listasExactasDesde: new Date() }) as unknown as { platformSettings: { findUnique: jest.Mock } }
    await escrituraAbierta(tx as never)
    await escrituraAbierta(tx as never)
    expect(tx.platformSettings.findUnique).toHaveBeenCalledTimes(2)
    expect(tx.platformSettings.findUnique).toHaveBeenCalledWith({ where: { id: 'default' }, select: { listasExactasDesde: true } })
  })

  it('el candado del puesto aparta la tabla (ROW EXCLUSIVE) y toma un pg_advisory_xact_lock por negocio y puesto', async () => {
    const executeRaw = jest.fn().mockResolvedValue(1)
    await candadoDelPuesto({ $executeRaw: executeRaw } as never, 'venue-1', StaffRole.WAITER)
    expect(executeRaw.mock.calls[0][0].join('?')).toBe('LOCK TABLE "VenueRolePermission" IN ROW EXCLUSIVE MODE')
    const [partes, llaves] = executeRaw.mock.calls[1]
    expect(partes.join('?')).toContain('pg_advisory_xact_lock(hashtext(llave))')
    expect(llaves).toEqual(['puesto:venue-1:WAITER'])
  })

  it('varios candados van en UNA consulta, sin repetidos y en orden estable (después de apartar la tabla)', async () => {
    const executeRaw = jest.fn().mockResolvedValue(1)
    await candadosDePuestos({ $executeRaw: executeRaw } as never, ['v-b', 'v-a', 'v-b'], StaffRole.MANAGER)
    expect(executeRaw).toHaveBeenCalledTimes(2)
    expect(executeRaw.mock.calls[1][1]).toEqual(['puesto:v-a:MANAGER', 'puesto:v-b:MANAGER'])
  })

  it('sin puestos no aparta nada', async () => {
    const executeRaw = jest.fn().mockResolvedValue(1)
    await candadosDePuestos({ $executeRaw: executeRaw } as never, [], StaffRole.MANAGER)
    expect(executeRaw).not.toHaveBeenCalled()
  })
})
