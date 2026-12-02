import { Request } from 'express'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnElVenue: jest.fn() }))
import { tienePermisoEnElVenue } from '@/middlewares/permissionFlag.middleware'
import {
  PERMISO_HISTORIAL_DE_TODOS,
  alcanceDeHistorialDeLaPeticion,
  whereCuentaPropia,
  whereOrdenesVisibles,
  wherePagosVisibles,
} from '@/services/shared/alcanceDeHistorial'

const tiene = tienePermisoEnElVenue as jest.Mock
const req = { authContext: { userId: 'cstaffaaaaaaaaaaaaaaaaaaa' } } as unknown as Request

const PROPIA = {
  OR: [
    { createdById: 'yo' },
    { servedById: 'yo' },
    { payments: { some: { processedById: 'yo', status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] } } },
  ],
}

describe('alcance del historial de ventas', () => {
  beforeEach(() => tiene.mockReset())

  it('con el permiso ve todo y pregunta por el permiso exacto en esa sucursal', async () => {
    tiene.mockResolvedValue(true)
    expect(await alcanceDeHistorialDeLaPeticion(req, 'cvenueaaaaaaaaaaaaaaaaaaa')).toEqual({ todo: true })
    expect(tiene).toHaveBeenCalledWith(req, 'cvenueaaaaaaaaaaaaaaaaaaa', PERMISO_HISTORIAL_DE_TODOS)
    expect(PERMISO_HISTORIAL_DE_TODOS).toBe('orders:read-all')
  })

  it('sin el permiso ve sólo lo suyo', async () => {
    tiene.mockResolvedValue(false)
    expect(await alcanceDeHistorialDeLaPeticion(req, 'v')).toEqual({ todo: false, staffId: 'cstaffaaaaaaaaaaaaaaaaaaa' })
  })

  it('🔴 si el resolvedor truena, la lista NO se contesta a medias: el error sube (la app dice que no cargó)', async () => {
    // Antes devolvía «sólo lo suyo»: quien sí tiene el permiso veía una lista recortada o vacía sin ningún aviso.
    tiene.mockRejectedValue(new Error('base caída'))
    await expect(alcanceDeHistorialDeLaPeticion(req, 'v')).rejects.toThrow('base caída')
  })

  it('cuenta propia: a su nombre (creada o atendida) o con un cobro de venta suyo; un reembolso no la vuelve propia', () => {
    expect(whereCuentaPropia('yo')).toEqual(PROPIA)
  })

  it('con todo, las listas no cambian', () => {
    expect(whereOrdenesVisibles({ todo: true })).toEqual({})
    expect(wherePagosVisibles({ todo: true })).toEqual({})
  })

  it('sin todo: lo que aún debe de todos (aunque esté «Completado») o lo propio', () => {
    expect(whereOrdenesVisibles({ todo: false, staffId: 'yo' })).toEqual({
      OR: [{ paymentStatus: { in: ['PENDING', 'PARTIAL'] }, status: { not: 'CANCELLED' } }, PROPIA],
    })
  })

  it('sin todo: los cobros que procesó (también sus reembolsos) o los de una cuenta propia', () => {
    expect(wherePagosVisibles({ todo: false, staffId: 'yo' })).toEqual({ OR: [{ processedById: 'yo' }, { order: PROPIA }] })
  })
})
