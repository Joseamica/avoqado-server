/**
 * hz:0e9fdf20:D25: guardar los AJUSTES de reservas (depósito, cancelación, horario en línea, marca) es otra acción que modificar una
 * cita, y pide su propio permiso. Con `reservations:update` se atiende la agenda; con `reservations:configure` se cambian las reglas.
 */
import express from 'express'
import request from 'supertest'
import { StaffRole } from '@prisma/client'

jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: (perm: string) => (req: any, res: any, next: any) =>
    String(req.headers['x-permisos'] ?? '')
      .split(',')
      .includes(perm)
      ? next()
      : res.status(403).json({ required: perm }),
}))
jest.mock(
  '@/controllers/dashboard/reservation.dashboard.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)

import reservationRoutes from '@/routes/dashboard/reservation.routes'
import { evaluatePermissionList, fabricaConcede } from '@/lib/permissions'

const app = express()
app.use(express.json())
app.use('/venues/:venueId/reservations', reservationRoutes)
const BASE = '/venues/v1/reservations'
const CONFIGURAR = 'reservations:configure'

describe('ajustes de reservas: su propio permiso', () => {
  it.each(['/settings', '/branding/config'])('🔴 PUT %s: quien sólo atiende la agenda no los guarda', async ruta => {
    const r = await request(app)
      .put(BASE + ruta)
      .set('x-permisos', 'reservations:read,reservations:create,reservations:update,reservations:cancel')
      .send({})
    expect(r.status).toBe(403)
    expect(r.body.required).toBe(CONFIGURAR)
  })

  it.each(['/settings', '/branding/config'])('PUT %s: con la casilla sí llega a guardar', async ruta => {
    const r = await request(app)
      .put(BASE + ruta)
      .set('x-permisos', CONFIGURAR)
      .send(ruta === '/settings' ? { autoConfirm: true } : {})
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
  })

  it.each(['/settings', '/branding/config'])(
    'GET %s: leerlos sigue pidiendo sólo ver reservaciones (el POS los lee para agendar)',
    async ruta => {
      expect(
        (
          await request(app)
            .get(BASE + ruta)
            .set('x-permisos', 'reservations:read')
        ).status,
      ).toBe(200)
    },
  )
})

describe('quién lo trae de fábrica', () => {
  it('gerente, administrador y dueño configuran', () => {
    for (const role of [StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER]) expect(fabricaConcede(role, CONFIGURAR)).toBe(true)
  })

  it('🔴 quien está en el mostrador atiende la agenda completa y no toca las reglas', () => {
    for (const role of [StaffRole.CASHIER, StaffRole.HOST]) {
      for (const accion of ['read', 'create', 'update', 'cancel']) expect(fabricaConcede(role, `reservations:${accion}`)).toBe(true)
      expect(fabricaConcede(role, CONFIGURAR)).toBe(false)
      expect(fabricaConcede(role, 'reservations:manage-passes')).toBe(false)
    }
  })

  it('la cajera cobra y devuelve; la recepcionista sigue sin cobrar', () => {
    expect(fabricaConcede(StaffRole.CASHIER, 'payments:create')).toBe(true)
    expect(fabricaConcede(StaffRole.CASHIER, 'payments:refund')).toBe(true)
    expect(fabricaConcede(StaffRole.HOST, 'payments:create')).toBe(false)
  })

  it('mesero, cocina y consulta no reciben nada', () => {
    for (const role of [StaffRole.WAITER, StaffRole.KITCHEN, StaffRole.VIEWER]) {
      expect(fabricaConcede(role, 'reservations:update')).toBe(false)
      expect(fabricaConcede(role, CONFIGURAR)).toBe(false)
    }
  })

  it('editar citas nunca lo concede', () => {
    expect(evaluatePermissionList(['reservations:update'], CONFIGURAR)).toBe(false)
    expect(evaluatePermissionList(['*:update'], CONFIGURAR)).toBe(false)
  })
})
