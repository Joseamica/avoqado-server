/**
 * hz:30cef9bc:D3 — Darle o quitarle un conjunto de permisos a un empleado (Equipo › empleado › «Conjunto de permisos») cambiaba su
 * acceso sin dejar rastro en la bitácora: ni quién lo hizo, ni a quién, ni qué conjunto. Ahora queda PERMISSION_SET_ASSIGNED o
 * PERMISSION_SET_REMOVED a nombre de quien lo cambió, con el conjunto nuevo y el anterior. Repetir el mismo conjunto no escribe.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { assignPermissionSet } from '@/services/dashboard/team.dashboard.service'
import { exigirRangoSobreMiembro } from '@/services/access/rangoEnLaSucursal'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/access/rangoEnLaSucursal', () => ({
  ...jest.requireActual('@/services/access/rangoEnLaSucursal'),
  exigirRangoSobreMiembro: jest.fn().mockResolvedValue(undefined),
}))

const VENUE = 'cvenue000000000000000000a'
const OBJETIVO = 'csvobjetivo00000000000000'
const STAFF_OBJETIVO = 'cstobjetivo00000000000000'
const QUIEN_CAMBIA = 'cstquiencambia00000000000'
const MASIVOS = { id: 'cpsmasivos000000000000000', name: 'Masivos' }
const CAJA = { id: 'cpscaja000000000000000000', name: 'Caja' }

function objetivoCon(actual: { id: string; name: string } | null, nuevo: { id: string; name: string } | null) {
  prismaMock.staffVenue.findFirst.mockResolvedValue({
    id: OBJETIVO,
    staffId: STAFF_OBJETIVO,
    venueId: VENUE,
    role: StaffRole.WAITER,
    permissionSetId: actual?.id ?? null,
    permissionSet: actual,
    staff: { firstName: 'Ana', lastName: 'Prueba' },
  } as any)
  prismaMock.permissionSet.findFirst.mockResolvedValue(nuevo ? ({ ...nuevo, venueId: VENUE, permissions: ['orders:read'] } as any) : null)
  prismaMock.staffVenue.update.mockResolvedValue({ id: OBJETIVO, permissionSet: nuevo } as any)
}

const escrito = () => (logAction as jest.Mock).mock.calls.map(([a]) => a)
const filas = (accion: string) => escrito().filter(a => a.action === accion)

beforeEach(() => {
  ;(logAction as jest.Mock).mockClear()
  ;(exigirRangoSobreMiembro as jest.Mock).mockClear()
})

describe('PERMISSION_SET_ASSIGNED / _REMOVED: darle o quitarle un conjunto a un empleado deja quién y qué', () => {
  it('el DUEÑO le da «Masivos» a un mesero sin conjunto: una fila a su nombre, con el conjunto', async () => {
    objetivoCon(null, MASIVOS)
    await assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.OWNER, QUIEN_CAMBIA)

    expect(logAction).toHaveBeenCalledWith({
      staffId: QUIEN_CAMBIA,
      venueId: VENUE,
      action: 'PERMISSION_SET_ASSIGNED',
      entity: 'Staff',
      entityId: STAFF_OBJETIVO,
      data: { nombre: 'Ana Prueba', conjunto: 'Masivos' },
    })
  })

  it('🔒 el administrador no pone uno con algo sólo del dueño: 403 TECHO_DE_PERMISOS y nada se escribe (hz:76b83345:D1)', async () => {
    objetivoCon(null, MASIVOS)
    prismaMock.permissionSet.findFirst.mockResolvedValue({
      ...MASIVOS,
      venueId: VENUE,
      permissions: ['orders:read', 'staffpay:close'],
    } as any)
    await expect(assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.ADMIN, QUIEN_CAMBIA)).rejects.toMatchObject({
      statusCode: 403,
      code: 'TECHO_DE_PERMISOS',
      message: expect.stringMatching(/: staffpay:close$/),
    })
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('cambiarle de «Caja» a «Masivos» dice también cuál tenía antes', async () => {
    objetivoCon(CAJA, MASIVOS)
    await assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.OWNER, QUIEN_CAMBIA)
    expect(filas('PERMISSION_SET_ASSIGNED')).toEqual([
      expect.objectContaining({ data: { nombre: 'Ana Prueba', conjunto: 'Masivos', anterior: 'Caja' } }),
    ])
  })

  it('quitárselo (vuelve a los permisos de su puesto) deja PERMISSION_SET_REMOVED con el que tenía', async () => {
    objetivoCon(CAJA, null)
    await assignPermissionSet(VENUE, OBJETIVO, null, StaffRole.OWNER, QUIEN_CAMBIA)
    expect(filas('PERMISSION_SET_REMOVED')).toEqual([
      expect.objectContaining({ staffId: QUIEN_CAMBIA, entityId: STAFF_OBJETIVO, data: { nombre: 'Ana Prueba', anterior: 'Caja' } }),
    ])
    expect(filas('PERMISSION_SET_ASSIGNED')).toHaveLength(0)
  })

  it('darle el MISMO conjunto que ya tenía, o quitar cuando no tenía, no escribe nada', async () => {
    objetivoCon(MASIVOS, MASIVOS)
    await assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.OWNER, QUIEN_CAMBIA)
    objetivoCon(null, null)
    await assignPermissionSet(VENUE, OBJETIVO, null, StaffRole.OWNER, QUIEN_CAMBIA)
    expect(escrito()).toHaveLength(0)
  })

  it('el rechazo por rango sabe quién lo intentó (para su PERMISSION_DENIED)', async () => {
    objetivoCon(null, MASIVOS)
    await assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.MANAGER, QUIEN_CAMBIA)
    expect(exigirRangoSobreMiembro).toHaveBeenCalledWith(VENUE, OBJETIVO, StaffRole.MANAGER, QUIEN_CAMBIA)
  })

  it('si otro le cambió el conjunto mientras tanto, «antes» dice el que de verdad tenía al guardar (fila tomada)', async () => {
    objetivoCon(null, MASIVOS)
    // La primera lectura (validar) lo ve sin conjunto; ya con la fila tomada, otro le había puesto «Caja».
    prismaMock.staffVenue.findFirst
      .mockResolvedValueOnce({
        id: OBJETIVO,
        staffId: STAFF_OBJETIVO,
        venueId: VENUE,
        permissionSetId: null,
        staff: { firstName: 'Ana', lastName: 'Prueba' },
      } as any)
      .mockResolvedValueOnce({ permissionSetId: CAJA.id, permissionSet: { name: CAJA.name } } as any)
    await assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.OWNER, QUIEN_CAMBIA)

    expect(String((prismaMock.$queryRaw as jest.Mock).mock.calls.at(-1)?.[0]?.join?.('?'))).toMatch(/"venueId" = \?.*FOR NO KEY UPDATE/)
    expect(filas('PERMISSION_SET_ASSIGNED')).toEqual([
      expect.objectContaining({ data: { nombre: 'Ana Prueba', conjunto: 'Masivos', anterior: 'Caja' } }),
    ])
  })

  it('un conjunto de otra sucursal se rechaza y no escribe nada en la bitácora', async () => {
    objetivoCon(null, null)
    await expect(assignPermissionSet(VENUE, OBJETIVO, MASIVOS.id, StaffRole.OWNER, QUIEN_CAMBIA)).rejects.toThrow(/no encontrado/)
    expect(escrito()).toHaveLength(0)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })
})
