/**
 * 🔴 Una suspensión puesta por Avoqado (ADMIN_SUSPENDED) sólo la levanta el superadmin (hz:82a72277:D2, Codex r1 #1).
 *
 * `reactivateVenue` decidía «es superadmin» con `skipOrgCheck`. Desde D2 ese interruptor también se prende para el dueño en la
 * sesión del panel (sucursal de otra organización por liga), así que el dueño podía levantar la suspensión. Ahora lo decide
 * `esSuperadmin`, aparte.
 */

import { Prisma, VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { closeVenue, reactivateVenue, sucursalOperativa, suspendVenue } from '@/services/dashboard/venue.dashboard.service'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'

const suspendida = (status: VenueStatus) =>
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', organizationId: 'org-b', status, name: 'Sucursal B' } as never)

beforeEach(() => {
  prismaMock.venue.update.mockReset().mockResolvedValue({ id: 'venue-b', status: VenueStatus.ACTIVE } as never)
})

describe('reactivar una sucursal suspendida', () => {
  it('🔴 sin ser superadmin la suspensión de Avoqado NO se levanta, ni en la propia organización', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await expect(reactivateVenue('org-b', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })).rejects.toThrow(/superadmin/)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  // Rumbo A (Codex r6 #1): la regla va en la MISMA lectura que usa el CAS, no sólo en el controlador: si otro la suspende mientras
  // tanto, la de otra organización ya no se levanta.
  it.each([VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])(
    '🔴 rumbo A: una %s de OTRA organización no se reactiva desde la liga (404, como antes de D2)',
    async status => {
      suspendida(status)
      await expect(reactivateVenue('org-a', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })).rejects.toThrow(/not found/)
      expect(prismaMock.venue.update).not.toHaveBeenCalled()
    },
  )

  // Full-testing de D2: la liga deja SUSPENDER una sucursal de otra organización; sin esto, la pantalla «Suspendido» ofrecía
  // «Reactivar Establecimiento» y contestaba «no existe». La que el dueño suspendió (SUSPENDED) sí se reactiva desde la liga.
  it('🔴 la que el dueño suspendió (SUSPENDED) en OTRA organización sí se reactiva desde la liga, con el estado leído', async () => {
    suspendida(VenueStatus.SUSPENDED)
    await reactivateVenue('org-a', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'venue-b', status: VenueStatus.SUSPENDED },
      data: { status: VenueStatus.ACTIVE, suspensionReason: null },
    })
  })

  it('regresión: el superadmin sí la levanta', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await reactivateVenue('org-a', 'venue-b', 'avoqado', { skipOrgCheck: true, esSuperadmin: true })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })

  it('regresión: el dueño sigue reactivando la que él suspendió (SUSPENDED) en su organización', async () => {
    suspendida(VenueStatus.SUSPENDED)
    await reactivateVenue('org-b', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })
})

// Codex r4 de D2: el selector de sucursal no deja entrar a una sucursal suspendida, así que antes de D2 nadie de otra organización
// podía cerrarla. Cerrarla borraba el motivo de Avoqado y dejaba la sucursal sin vuelta, ni para el superadmin. Ningún cliente
// llama esta ruta: la regla es la misma que reactivar.
describe('cerrar para siempre una sucursal suspendida', () => {
  it('🔴 una suspensión de Avoqado no se convierte en cierre sin el superadmin', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await expect(
      closeVenue('org-b', 'venue-b', 'admin-de-b', 'ya no abrimos', { skipOrgCheck: true, esSuperadmin: false }),
    ).rejects.toThrow(/superadmin/)
    await expect(closeVenue('org-b', 'venue-b', 'admin-de-b', 'ya no abrimos', { skipOrgCheck: false })).rejects.toThrow(/superadmin/)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('regresión: el superadmin sí la cierra', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await closeVenue('org-a', 'venue-b', 'avoqado', 'cierre', { skipOrgCheck: true, esSuperadmin: true })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })

  it.each([VenueStatus.ACTIVE, VenueStatus.SUSPENDED])('regresión: el negocio sigue cerrando una sucursal %s', async status => {
    suspendida(status)
    await closeVenue('org-b', 'venue-b', 'duena', 'cierre', { skipOrgCheck: true, esSuperadmin: false })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })

  it('🔴 rumbo A (Codex r6 #1): una de OTRA organización que se suspendió mientras tanto ya no se cierra desde la liga', async () => {
    suspendida(VenueStatus.SUSPENDED)
    await expect(closeVenue('org-a', 'venue-b', 'duena', 'cierre', { skipOrgCheck: true, esSuperadmin: false })).rejects.toThrow(
      /not found/,
    )
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('regresión: una ACTIVE de otra organización sí se cierra desde la liga; el superadmin, en cualquier estado', async () => {
    suspendida(VenueStatus.ACTIVE)
    await closeVenue('org-a', 'venue-b', 'duena', 'cierre', { skipOrgCheck: true, esSuperadmin: false })
    suspendida(VenueStatus.SUSPENDED)
    await closeVenue('org-a', 'venue-b', 'avoqado', 'cierre', { skipOrgCheck: true, esSuperadmin: true })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(2)
  })
})

// Codex r5 de D2: el estado se leía y luego se escribía sólo por id. Si Avoqado suspendía la sucursal entre las dos, el cierre (o la
// suspensión del negocio) se guardaba encima y borraba la de Avoqado. Ahora se escribe sólo si el estado sigue siendo el leído, como
// el SUPERADMIN (venueAdministration.updateVenueStatus).
describe('cambiar el estado sólo si nadie lo cambió mientras tanto', () => {
  beforeEach(() => prismaMock.venue.findUnique.mockReset())

  const p2025 = () =>
    new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' })
  const cambioDeEnMedio = () => {
    prismaMock.venue.update.mockRejectedValueOnce(p2025())
    prismaMock.venue.findUnique.mockResolvedValueOnce({ id: 'venue-b', status: VenueStatus.ADMIN_SUSPENDED } as never)
  }

  // Codex r6 #4: dos personas tocan el mismo botón a la vez («Reactivar Establecimiento»). Antes de r5 las dos salían bien; con el
  // CAS la segunda recibía 409 y su pantalla se quedaba en «Establecimiento Suspendido». Si el estado ya es el que pidió, sale bien.
  it.each([
    [
      'reactivar',
      VenueStatus.SUSPENDED,
      { status: VenueStatus.ACTIVE, suspensionReason: null },
      () => reactivateVenue('org-b', 'venue-b', 'otra-admin', { skipOrgCheck: false }),
    ],
    [
      'cerrar',
      VenueStatus.ACTIVE,
      { status: VenueStatus.CLOSED, suspensionReason: 'cierre' },
      () => closeVenue('org-b', 'venue-b', 'otra-admin', 'cierre', { skipOrgCheck: false }),
    ],
    [
      'suspender',
      VenueStatus.ACTIVE,
      { status: VenueStatus.SUSPENDED, suspensionReason: 'x' },
      () => suspendVenue('org-b', 'venue-b', 'otra-admin', 'x', { skipOrgCheck: false }),
    ],
  ])('🔴 %s dos veces a la vez: la segunda también sale bien (ya quedó como pidió)', async (_, leido, final, accion) => {
    suspendida(leido)
    prismaMock.venue.update.mockRejectedValueOnce(p2025())
    prismaMock.venue.findUnique.mockResolvedValueOnce({ id: 'venue-b', ...final } as never)
    await expect(accion()).resolves.toMatchObject(final)
  })

  // Codex r7 #1: el mismo estado con OTRO motivo no es «lo que pidió»: el segundo motivo no quedó guardado, así que contesta «cambió».
  it.each([
    ['suspender', () => suspendVenue('org-b', 'venue-b', 'otra-admin', 'inventario', { skipOrgCheck: false }), VenueStatus.SUSPENDED],
    ['cerrar', () => closeVenue('org-b', 'venue-b', 'otra-admin', 'remodelación', { skipOrgCheck: false }), VenueStatus.CLOSED],
  ])('🔴 %s a la vez con otro motivo: la segunda contesta «cambió», no «salió bien»', async (_, accion, final) => {
    suspendida(VenueStatus.ACTIVE)
    prismaMock.venue.update.mockRejectedValueOnce(p2025())
    prismaMock.venue.findUnique.mockResolvedValueOnce({ id: 'venue-b', status: final, suspensionReason: 'vacaciones' } as never)
    await expect(accion()).rejects.toThrow(/cambió/)
  })

  it.each([
    ['cerrar', () => closeVenue('org-a', 'venue-b', 'admin-de-b', 'cierre', { skipOrgCheck: true })],
    ['suspender', () => suspendVenue('org-a', 'venue-b', 'admin-de-b', 'vacaciones', { skipOrgCheck: true })],
  ])('🔴 %s una sucursal ACTIVE escribe con el estado leído y, si cambió, contesta «cambió» sin pisarlo', async (_, accion) => {
    suspendida(VenueStatus.ACTIVE)
    cambioDeEnMedio()
    await expect(accion()).rejects.toThrow(/cambió/)
    expect(prismaMock.venue.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'venue-b', status: VenueStatus.ACTIVE } }))
  })

  it('🔴 reactivar también escribe con el estado leído', async () => {
    suspendida(VenueStatus.SUSPENDED)
    cambioDeEnMedio()
    await expect(reactivateVenue('org-b', 'venue-b', 'duena', { skipOrgCheck: true })).rejects.toThrow(/cambió/)
    expect(prismaMock.venue.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'venue-b', status: VenueStatus.SUSPENDED } }),
    )
  })

  it('regresión: otro error de la base no se disfraza de «cambió»', async () => {
    suspendida(VenueStatus.ACTIVE)
    prismaMock.venue.update.mockRejectedValueOnce(new Error('se cayó la conexión'))
    await expect(closeVenue('org-a', 'venue-b', 'admin-de-b', 'cierre', { skipOrgCheck: true })).rejects.toThrow('se cayó la conexión')
  })
})

// Rumbo A de D2 (founder, tras la parada de Codex r5): la liga abre una sucursal de OTRA organización sólo si está operativa, con la
// misma lista que el selector de sucursal (`switchVenueForStaff`).
describe('¿la sucursal de la liga está operativa?', () => {
  beforeEach(() => prismaMock.venue.findUnique.mockReset())

  it.each(OPERATIONAL_VENUE_STATUSES)('%s sí', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status } as never)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(true)
    expect(prismaMock.venue.findUnique).toHaveBeenLastCalledWith({ where: { id: 'venue-b' }, select: { status: true } })
  })

  it.each([VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])('🔴 %s no', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status } as never)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(false)
  })

  it('una que no existe, no', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(false)
    await expect(sucursalOperativa('venue-b', { oSuspendida: true })).resolves.toBe(false)
  })

  it('para reactivar (`oSuspendida`) también la SUSPENDED; la de Avoqado y la cerrada, no', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ status: VenueStatus.SUSPENDED } as never)
    await expect(sucursalOperativa('venue-b', { oSuspendida: true })).resolves.toBe(true)
    for (const status of [VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED]) {
      prismaMock.venue.findUnique.mockResolvedValue({ status } as never)
      await expect(sucursalOperativa('venue-b', { oSuspendida: true })).resolves.toBe(false)
    }
    prismaMock.venue.findUnique.mockResolvedValue({ status: VenueStatus.ACTIVE } as never)
    await expect(sucursalOperativa('venue-b', { oSuspendida: true })).resolves.toBe(true)
  })
})
