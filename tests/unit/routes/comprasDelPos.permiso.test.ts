/**
 * D44 (hz:77bc0e80:D44): las compras del POS piden el MISMO permiso que el panel para la misma acción
 * (`permissions-policy.md`, regla 1: un nombre por acción).
 *  · crear la orden → `inventory:create` (panel: POST /purchase-orders).
 *  · cambiar su estado (aprobar, mandar, cancelar…) y recibir mercancía → `inventory:update` (panel: /approve, /cancel, /receive…).
 * Antes el POS pedía `inventory:create` para las tres: un puesto con «crear» y sin «editar» aprobaba y metía existencias.
 * Medido en producción el 7-dic: 0 de 73 puestos guardados tenían «crear» sin «editar»; de fábrica sólo GERENTE o más traen
 * «crear», y todos traen también «editar». Nadie pierde nada.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { exigirVerCostos } from '@/middlewares/ocultarCostos.middleware'
import mobileRouter from '@/routes/mobile.routes'
import * as comprasDelPos from '@/controllers/mobile/purchase-order.mobile.controller'
import inventarioDelPanel from '@/routes/dashboard/inventory.routes' // montado en /venues/:venueId/inventory

type Metodo = 'get' | 'post' | 'put'

const permisosDe = (router: any, ruta: string, metodo: Metodo): string[] => {
  const capa = router.stack.find((l: any) => l.route?.path === ruta && l.route.methods[metodo])
  if (!capa) throw new Error(`No existe ${metodo.toUpperCase()} ${ruta}`)
  return capa.route.stack.map((rl: any) => rl.handle.requiredPermission).filter((p: unknown) => typeof p === 'string')
}

/**
 * Codex r2-2: el nombre solo no basta; si el permiso quedara DESPUÉS del controlador, la escritura correría antes de revisarlo.
 * Exige que el permiso vaya justo antes del controlador, y el controlador al final.
 */
const ordenDe = (router: any, ruta: string, metodo: Metodo) => {
  const capa = router.stack.find((l: any) => l.route?.path === ruta && l.route.methods[metodo])
  return capa.route.stack.map((rl: any) => rl.handle.requiredPermission ?? rl.handle)
}

const PANEL = '/purchase-orders'
const POS = '/venues/:venueId/purchase-orders'

describe('D44 · compras del POS: el mismo permiso que el panel', () => {
  it('crear la orden pide «crear inventario», en el POS y en el panel', () => {
    expect(permisosDe(mobileRouter, POS, 'post')).toEqual(['inventory:create'])
    expect(permisosDe(inventarioDelPanel, PANEL, 'post')).toEqual(['inventory:create'])
  })

  it('cambiar el estado de la orden (aprobar, mandar, cancelar) pide «editar inventario», como el panel', () => {
    expect(permisosDe(mobileRouter, `${POS}/:poId/status`, 'put')).toEqual(['inventory:update'])
    expect(permisosDe(inventarioDelPanel, `${PANEL}/:purchaseOrderId/approve`, 'post')).toEqual(['inventory:update'])
    expect(permisosDe(inventarioDelPanel, `${PANEL}/:purchaseOrderId/cancel`, 'post')).toEqual(['inventory:update'])
  })

  it('recibir mercancía pide «editar inventario», como el panel', () => {
    expect(permisosDe(mobileRouter, `${POS}/:poId/receive`, 'post')).toEqual(['inventory:update'])
    expect(permisosDe(inventarioDelPanel, `${PANEL}/:poId/receive-delivery`, 'post')).toEqual(['inventory:update'])
    expect(permisosDe(inventarioDelPanel, `${PANEL}/:poId/receive-weighed-delivery`, 'post')).toEqual(['inventory:update'])
  })

  it('🔴 el permiso se revisa ANTES de aprobar o recibir: nada escribe antes del candado (Codex r2-2)', () => {
    // En medio, el que pide «ver costos» para mandarla (hz:e255fb63:D1): sólo lee.
    expect(ordenDe(mobileRouter, `${POS}/:poId/status`, 'put').slice(-3)).toEqual([
      'inventory:update',
      expect.any(Function),
      comprasDelPos.updateStatus,
    ])
    expect(ordenDe(mobileRouter, `${POS}/:poId/receive`, 'post').slice(-2)).toEqual(['inventory:update', comprasDelPos.receiveStock])
  })

  it('hz:bac16d16:D1 · mandar la orden por correo pide «editar inventario», igual en el POS y en el panel, y antes de mandar', () => {
    expect(permisosDe(mobileRouter, `${POS}/:poId/email`, 'post')).toEqual(['inventory:update'])
    expect(permisosDe(inventarioDelPanel, `${PANEL}/:purchaseOrderId/email`, 'post')).toEqual(['inventory:update'])
    expect(ordenDe(inventarioDelPanel, `${PANEL}/:purchaseOrderId/email`, 'post')[0]).toBe('inventory:update')
  })

  it('leer sigue pidiendo «ver inventario»', () => {
    expect(permisosDe(mobileRouter, POS, 'get')).toEqual(['inventory:read'])
    expect(permisosDe(mobileRouter, `${POS}/:poId`, 'get')).toEqual(['inventory:read'])
  })

  it('hz:99a60f18:D1 · los costos sugeridos piden «ver inventario» y van ANTES del detalle por folio', () => {
    expect(permisosDe(mobileRouter, `${POS}/costos-sugeridos`, 'get')).toEqual(['inventory:read'])
    const indice = (ruta: string) => mobileRouter.stack.findIndex((l: any) => l.route?.path === ruta && l.route.methods.get)
    expect(indice(`${POS}/costos-sugeridos`)).toBeGreaterThan(-1)
    expect(indice(`${POS}/costos-sugeridos`)).toBeLessThan(indice(`${POS}/:poId`))
    expect(ordenDe(mobileRouter, `${POS}/costos-sugeridos`, 'get').slice(-3)).toEqual([
      'inventory:read',
      exigirVerCostos, // hz:e255fb63:D1: sólo contesta costos
      comprasDelPos.getCostosSugeridos,
    ])
  })
})
