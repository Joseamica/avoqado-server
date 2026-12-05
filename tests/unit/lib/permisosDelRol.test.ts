/**
 * El lector único de `VenueRolePermission` («Permisos como Square», tarjeta hz:e255fb63:D3), fase 1 = sólo lectura.
 *
 * - Una fila HEREDADA (todas las de hoy) se evalúa idéntico a como se evaluaba antes, lector por lector: publicar no le cambia
 *   nada a nadie.
 * - Una fila en LISTA EXACTA concede lo que la lista dice, sin dependencias, sin negaciones y sin lo que la fábrica agregue.
 */
import { StaffRole } from '@prisma/client'
import { getEffectiveRolePermissions, hasPermission } from '@/lib/permissions'
import {
  SIN_PERMISOS,
  candadoDelPuesto,
  candadosDePuestos,
  efectivosDeFila,
  efectivosDeFilaParaLaSesionDelPanel,
  esListaExacta,
  escrituraAbierta,
  filaConcede,
  filaConcedeSinQueQuitarConceda,
  type FilaDeRol,
} from '@/lib/permisosDelRol'

const heredada = (permissions: string[], deniedPermissions: string[] = []): FilaDeRol => ({
  permissions,
  deniedPermissions,
  exactPermissions: [],
  exactSince: null,
})
const exacta = (lista: string[], restos: Partial<FilaDeRol> = {}): FilaDeRol => ({
  permissions: [],
  deniedPermissions: [],
  exactPermissions: lista,
  exactSince: new Date('2026-12-02'),
  ...restos,
})

describe('lector único: fila heredada = como antes', () => {
  const casos: [StaffRole, FilaDeRol | null][] = [
    [StaffRole.WAITER, null],
    [StaffRole.WAITER, heredada([], ['inventory:read'])],
    [StaffRole.VIEWER, heredada(['orders:update'], ['inventory:read'])],
    [StaffRole.ADMIN, heredada(['*:*'], ['payments:create'])],
    [StaffRole.MANAGER, heredada([], ['sale-verifications:approve'])],
  ]

  it.each(casos)('%s: los mismos permisos que getEffectiveRolePermissions', (rol, fila) => {
    expect(efectivosDeFila(rol, fila)).toEqual(getEffectiveRolePermissions(rol, fila?.permissions ?? null, fila?.deniedPermissions ?? null))
    expect(esListaExacta(fila)).toBe(false)
  })

  it('la sesión del panel ignora las negaciones en una heredada, como siempre (deuda anotada, no cambia al publicar)', () => {
    const fila = heredada([], ['inventory:read'])
    expect(efectivosDeFilaParaLaSesionDelPanel(StaffRole.WAITER, fila)).toEqual(getEffectiveRolePermissions(StaffRole.WAITER, []))
  })

  it('el PIN de gerente exige las dos lecturas en una heredada, como siempre', () => {
    const fila = heredada(['scale:*'], ['scale:use'])
    for (const p of ['scale:use', 'scale:configure', 'tpv-settings:update']) {
      expect(filaConcedeSinQueQuitarConceda(StaffRole.VIEWER, fila, p)).toBe(
        hasPermission(StaffRole.VIEWER, fila.permissions, p) &&
          hasPermission(StaffRole.VIEWER, fila.permissions, p, fila.deniedPermissions),
      )
    }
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

  it('no lee las columnas viejas: ni las líneas ni las negaciones', () => {
    const fila = exacta(['orders:read'], { permissions: ['menu:read'], deniedPermissions: ['orders:read'] })
    expect(efectivosDeFila(StaffRole.WAITER, fila)).toEqual(['orders:read'])
  })

  it('vacía viaja como SIN_PERMISOS (el POS lee [] como «no llegó nada» y cae a su lista por rol); nadie la concede', () => {
    expect(efectivosDeFila(StaffRole.WAITER, exacta([]))).toEqual([SIN_PERMISOS])
    expect(filaConcede(StaffRole.WAITER, exacta([]), 'orders:read')).toBe(false)
  })

  it('«Todos los permisos» es `*:*` solo, y concede también lo que no tiene casilla', () => {
    expect(efectivosDeFila(StaffRole.ADMIN, exacta(['*:*']))).toEqual(['*:*'])
    expect(filaConcede(StaffRole.ADMIN, exacta(['*:*']), 'orders:delete')).toBe(true)
  })

  it('la sesión del panel y el PIN leen la lista tal cual', () => {
    const fila = exacta(['orders:read'])
    expect(efectivosDeFilaParaLaSesionDelPanel(StaffRole.WAITER, fila)).toEqual(['orders:read'])
    expect(filaConcedeSinQueQuitarConceda(StaffRole.WAITER, fila, 'orders:read')).toBe(true)
    expect(filaConcedeSinQueQuitarConceda(StaffRole.WAITER, fila, 'menu:read')).toBe(false)
  })

  it('SUPERADMIN siempre todo, aunque tenga fila', () => {
    expect(efectivosDeFila(StaffRole.SUPERADMIN, exacta([]))).toEqual(['*:*'])
  })
})

describe('la escritura de listas exactas y el candado del puesto', () => {
  const conMarca = (fila: unknown) => ({ platformSettings: { findUnique: jest.fn().mockResolvedValue(fila) } }) as never

  it('la escritura se abre sólo con la marca `listasExactasDesde` (la pone el script de la fase 3)', async () => {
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
