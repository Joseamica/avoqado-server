/**
 * 🔴 Inventario › «Modificadores» de la sucursal que la persona está viendo (hz:76b83345:D4).
 *
 * Al volver a entrar, el DASHBOARD abre la última sucursal usada, pero la sesión puede nacer en otra. Las rutas ya pasaron
 * `checkPermission('inventory:read')` contra la sucursal de la liga; después, el controlador la comparaba con la de la SESIÓN y daba
 * 403. Misma regla que «Menú» (hz:76b83345:D3): en el panel de la propia persona basta el permiso, y una sucursal de otra organización
 * sólo si está operativa. Una sesión de alcance limitado conserva la comparación.
 */
import type { NextFunction, Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/dashboard/modifierInventoryAnalytics.service')

import * as controlador from '@/controllers/dashboard/modifierInventoryAnalytics.controller'
import * as servicio from '@/services/dashboard/modifierInventoryAnalytics.service'
import { ForbiddenError, NotFoundError } from '@/errors/AppError'

// La sesión nació en la sucursal 1 (organización A); la liga es de la sucursal 2.
const sesionDelPanel = { userId: 'gerente', orgId: 'org-a', venueId: 'csucursal1', role: 'MANAGER' }

/** Pide la sucursal 2, que en la base es `sucursal2`. Devuelve con qué error terminó (o ninguno). */
async function pedir(handler: unknown, authContext: Record<string, unknown>, sucursal2 = { organizationId: 'org-a', status: 'ACTIVE' }) {
  prismaMock.venue.findFirst.mockReset()
  prismaMock.venue.findFirst.mockImplementation((({ where }: any) => {
    const cumple = (w: any) => w.organizationId === sucursal2.organizationId || !!w.status?.in.includes(sucursal2.status)
    return Promise.resolve(where.id === 'csucursal2' && (where.OR ?? [where]).some(cumple) ? { id: 'csucursal2' } : null)
  }) as never)
  const res = { json: jest.fn() } as unknown as Response
  res.status = jest.fn(() => res) as never
  const next = jest.fn()
  const req = { params: { venueId: 'csucursal2' }, query: {}, authContext } as unknown as Request
  await (handler as (q: Request, s: Response, n: NextFunction) => Promise<void>)(req, res, next)
  return next.mock.calls[0]?.[0]
}

beforeEach(() => jest.clearAllMocks())

describe.each([
  ['uso', controlador.getModifierUsageStatsHandler, servicio.getModifierUsageStats, []],
  ['existencias bajas', controlador.getModifiersLowStockHandler, servicio.getModifiersLowStock, []],
  ['resumen', controlador.getModifierInventorySummaryHandler, servicio.getModifierInventorySummary, {}],
  ['lista', controlador.getModifiersWithInventoryHandler, servicio.getModifiersWithInventory, []],
])('modificadores del inventario · %s', (_, handler, leer, respuesta) => {
  beforeEach(() => jest.mocked(leer as jest.Mock).mockResolvedValue(respuesta))

  it.each([
    ['de la misma organización', { organizationId: 'org-a', status: 'ACTIVE' }],
    ['de otra organización, operativa', { organizationId: 'org-b', status: 'ACTIVE' }],
    ['de la misma organización, suspendida (como «Menú»)', { organizationId: 'org-a', status: 'SUSPENDED' }],
  ])('🔴 el panel de la persona ve la sucursal de la liga aunque la sesión naciera en otra: %s', async (_caso, sucursal2) => {
    expect(await pedir(handler, sesionDelPanel, sucursal2)).toBeUndefined()
    expect((leer as jest.Mock).mock.calls[0][0]).toBe('csucursal2')
  })

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])('una de otra organización en %s sigue cerrada', async status => {
    expect(await pedir(handler, sesionDelPanel, { organizationId: 'org-b', status })).toBeInstanceOf(NotFoundError)
    expect(leer).not.toHaveBeenCalled()
  })

  const limitadas: [string, Record<string, unknown>][] = [
    ['un PIN de la TPV', { terminalSerialNumber: 'AVQD-1' }],
    ['un PIN o una sesión del POS', { origen: 'POS' }],
    ['«Ver como»', { isImpersonating: true }],
    ['un PIN de gerente prestado', { overrideAuthorizedBy: 'otra-gerente' }],
  ]

  it.each([
    ...limitadas,
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
    ['una invitación sin aceptar', { venueId: 'pending-invitation' }],
    ['un alta sin sucursal todavía', { venueId: 'pending' }],
  ])('regresión: %s no ve otra sucursal que la de su sesión', async (_sesion, cambio) => {
    expect(await pedir(handler, { ...sesionDelPanel, ...cambio })).toBeInstanceOf(ForbiddenError)
    expect(leer).not.toHaveBeenCalled()
  })

  it.each([['el panel', {}], ...limitadas])(
    'regresión: %s sigue viendo la sucursal de su sesión, sin consultas de más',
    async (_s, cambio) => {
      expect(await pedir(handler, { ...sesionDelPanel, ...cambio, venueId: 'csucursal2' })).toBeUndefined()
      expect(leer).toHaveBeenCalledTimes(1)
      expect(prismaMock.venue.findFirst).not.toHaveBeenCalled()
    },
  )

  it('regresión: OWNER sigue pasando sin que se consulte la sucursal', async () => {
    expect(await pedir(handler, { ...sesionDelPanel, role: 'OWNER' }, { organizationId: 'org-b', status: 'SUSPENDED' })).toBeUndefined()
    expect(leer).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.findFirst).not.toHaveBeenCalled()
  })
})
