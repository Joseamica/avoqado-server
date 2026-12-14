/**
 * 🔴 LA TARJETA DEL PLAN SE ADMINISTRA CON «Administrar métodos de pago» (hz:54570a1c:D4).
 *
 * El 3-jun-2026 (466f979ea) las rutas de la tarjeta del plan pasaron de `venues:manage` a `billing:payment-methods:*`, pero
 * agregar (`POST …/setup-intent`) y reemplazar (`PUT …/payment-method`) se quedaron con `venues:manage`. Mientras los puestos se
 * evaluaban con dependencias no se notaba: el alias de `permissions.ts` ataba los dos nombres. Con la lista exacta («Permisos
 * como Square», fase 3) el alias ya no llega, y un puesto con «Editar sucursal» y SIN «Administrar métodos de pago» podía poner
 * una tarjeta que el aviso de Stripe deja como predeterminada para el siguiente cobro del plan. Regla 1 de
 * `.claude/rules/permissions-policy.md`: un nombre por acción, y la ruta pide ESE nombre.
 *
 * Introspección estática del router REAL de Express: sin mocks y sin DB.
 */

import { StaffRole } from '@prisma/client'
import dashboardRouter from '@/routes/dashboard.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { hasPermission } from '@/lib/permissions'
import { filaConcede, type FilaDeRol } from '@/lib/permisosDelRol'

function permisoDeLaRuta(method: string, routePath: string): { autenticada: boolean; permiso?: string } | undefined {
  for (const layer of (dashboardRouter as any).stack ?? []) {
    if (!layer.route || layer.route.path !== routePath) continue
    const capas: any[] = layer.route.stack ?? []
    if (!capas.some(c => c.method === method)) continue
    const conPermiso = capas.find(c => typeof (c.handle as any)?.requiredPermission === 'string')
    return {
      autenticada: capas.some(c => c.handle === authenticateTokenMiddleware),
      permiso: (conPermiso?.handle as any)?.requiredPermission,
    }
  }
  return undefined
}

const ADMINISTRAR = 'billing:payment-methods:manage'

const RUTAS_QUE_CAMBIAN_LA_TARJETA: Array<[string, string]> = [
  ['post', '/venues/:venueId/setup-intent'],
  ['put', '/venues/:venueId/payment-method'],
  ['put', '/venues/:venueId/payment-methods/set-default'],
  ['delete', '/venues/:venueId/payment-methods/:paymentMethodId'],
]

const exacta = (lista: string[]): FilaDeRol => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: new Date() })

describe('Rutas que cambian la tarjeta del plan', () => {
  it.each(RUTAS_QUE_CAMBIAN_LA_TARJETA)('%s %s pide «Administrar métodos de pago»', (method, ruta) => {
    const r = permisoDeLaRuta(method, ruta)
    expect(r).toBeDefined()
    expect(r!.autenticada).toBe(true)
    expect(r!.permiso).toBe(ADMINISTRAR)
  })

  it('ver la lista sigue pidiendo «Ver métodos de pago»', () => {
    expect(permisoDeLaRuta('get', '/venues/:venueId/payment-methods')?.permiso).toBe('billing:payment-methods:read')
  })
})

describe('A quién le llega', () => {
  it('🔴 un puesto con «Editar sucursal» y sin «Administrar métodos de pago» no pasa', () => {
    expect(filaConcede(StaffRole.MANAGER, exacta(['venues:manage', 'venues:read']), ADMINISTRAR)).toBe(false)
  })

  it('un puesto con «Administrar métodos de pago» y sin «Editar sucursal» pasa', () => {
    expect(filaConcede(StaffRole.MANAGER, exacta(['billing:payment-methods:manage', 'billing:payment-methods:read']), ADMINISTRAR)).toBe(
      true,
    )
  })

  // Sin fila guardada (puesto de fábrica) los dos nombres siguen atados por el alias: el cambio de ruta no le cambia nada a nadie.
  it.each(Object.values(StaffRole))('%s de fábrica: el cambio de nombre no le cambia la respuesta', role => {
    expect(hasPermission(role, null, ADMINISTRAR)).toBe(hasPermission(role, null, 'venues:manage'))
  })
})
