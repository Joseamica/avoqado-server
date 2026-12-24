/**
 * 🔴 Dueño con dos organizaciones: editar, borrar o pagar el plan de una sucursal de la OTRA organización (hz:82a72277:D2).
 *
 * Aparte de hz:0817eb11:D4, que arregló sólo la LECTURA de la ficha: las escrituras del mismo controlador filtraban por la
 * organización de la SESIÓN. El panel cambia de sucursal desde la liga sin cambiar la sesión, así que «Editar sucursal», el
 * plan o el método de pago de una sucursal de la otra organización daban 404 («no existe»).
 *
 * Cada una de estas rutas lleva `:venueId` y pasa por `checkPermission` contra ESA sucursal: en la sesión del PANEL de la
 * persona se busca por la sucursal de la liga. Una sesión de alcance limitado (PIN de la TPV o del POS, la ayuda por WhatsApp,
 * «Ver como», una invitación sin sucursal) conserva el filtro, como en D4 (`checkPermission` mira la cuenta, no la sesión).
 * `getVenueBySlug` NO entra: su ruta no lleva `:venueId` (el permiso se revisa en otra sucursal) y ningún cliente la llama.
 */
const servicio: Record<string, jest.Mock> = {}
jest.mock('@/services/dashboard/venue.dashboard.service', () => {
  const real = jest.requireActual('@/services/dashboard/venue.dashboard.service')
  const nombres = [
    'updateVenue',
    'deleteVenue',
    'convertDemoVenue',
    'updateVenuePaymentMethod',
    'createVenueBillingPortalSession',
    'listVenuePaymentMethods',
    'detachVenuePaymentMethod',
    'createVenuePlanCheckoutSession',
    'setVenueDefaultPaymentMethod',
    'createVenueSetupIntent',
    'suspendVenue',
    'closeVenue',
    'reactivateVenue',
    'getVenueBySlug',
    'sucursalOperativa',
  ]
  const falsos: Record<string, unknown> = {}
  for (const n of nombres) falsos[n] = (...a: unknown[]) => servicio[n](...a)
  return { ...real, ...falsos }
})
const mockStaffHasPermissionInVenue = jest.fn()
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  staffHasPermissionInVenue: (...a: unknown[]) => mockStaffHasPermissionInVenue(...a),
}))
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminDeLaSesion: jest.fn().mockResolvedValue(false),
}))

import type { NextFunction, Request, Response } from 'express'
import * as controlador from '@/controllers/dashboard/venue.dashboard.controller'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'

function makeRes(): Response {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as unknown as Response
}

// Sesión en la organización A; la liga es de una sucursal de la organización B.
const sesionDelPanel = { userId: 'duena', orgId: 'org-a', venueId: 'venue-de-a', role: 'OWNER' }
const conSesion = (authContext: Record<string, unknown>) =>
  ({
    params: { venueId: 'venue-de-b', paymentMethodId: 'pm_1' },
    body: { paymentMethodId: 'pm_1', returnUrl: 'https://panel.test/plan', reason: 'cierre de temporada', rfc: 'XAXX010101000' },
    authContext,
  }) as unknown as Request<any>

// [controlador, función del servicio que llama]
const RUTAS: Array<[keyof typeof controlador, string]> = [
  ['updateVenue', 'updateVenue'],
  ['deleteVenue', 'deleteVenue'],
  ['convertDemoVenue', 'convertDemoVenue'],
  ['updateVenuePaymentMethod', 'updateVenuePaymentMethod'],
  ['createBillingPortalSession', 'createVenueBillingPortalSession'],
  ['listVenuePaymentMethods', 'listVenuePaymentMethods'],
  ['detachVenuePaymentMethod', 'detachVenuePaymentMethod'],
  ['createVenuePlanCheckoutSession', 'createVenuePlanCheckoutSession'],
  ['setVenueDefaultPaymentMethod', 'setVenueDefaultPaymentMethod'],
  ['createVenueSetupIntent', 'createVenueSetupIntent'],
  ['suspendVenue', 'suspendVenue'],
  ['closeVenue', 'closeVenue'],
  ['reactivateVenue', 'reactivateVenue'],
]

/** Las opciones (último argumento) con que el controlador llamó al servicio. */
async function opcionesDeLaLlamada(nombre: keyof typeof controlador, fn: string, authContext: Record<string, unknown>) {
  servicio[fn].mockClear()
  const next = jest.fn() as unknown as NextFunction
  await (controlador[nombre] as any)(conSesion(authContext), makeRes(), next)
  expect(next).not.toHaveBeenCalled()
  expect(servicio[fn]).toHaveBeenCalledTimes(1)
  const args = servicio[fn].mock.calls[0]
  expect(args[0]).toBe('org-a')
  expect(args[1]).toBe('venue-de-b')
  return args[args.length - 1] as { skipOrgCheck?: boolean }
}

beforeEach(() => {
  jest.clearAllMocks()
  const sucursalB = { id: 'venue-de-b', name: 'Sucursal B', organizationId: 'org-b', status: 'ACTIVE' }
  for (const n of [...RUTAS.map(r => r[1]), 'getVenueBySlug']) servicio[n] = jest.fn().mockResolvedValue(sucursalB)
  servicio.listVenuePaymentMethods.mockResolvedValue([])
  servicio.createVenueBillingPortalSession.mockResolvedValue('https://stripe.test/portal')
  servicio.createVenuePlanCheckoutSession.mockResolvedValue('https://stripe.test/checkout')
  servicio.createVenueSetupIntent.mockResolvedValue('seti_secret')
  servicio.sucursalOperativa = jest.fn().mockResolvedValue(true)
  jest.mocked(esSuperadminDeLaSesion).mockReset().mockResolvedValue(false)
})

describe('escrituras sobre una sucursal de otra organización del mismo dueño', () => {
  it.each(RUTAS)('🔴 %s se busca por la sucursal de la liga, no por la organización de la sesión', async (nombre, fn) => {
    expect(await opcionesDeLaLlamada(nombre, fn, sesionDelPanel)).toMatchObject({ skipOrgCheck: true })
  })

  it.each([
    ['un PIN de la TPV', { terminalSerialNumber: 'AVQD-1' }],
    ['un PIN o una sesión del POS', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal', orgId: 'support-personal' }],
    ['«Ver como»', { isImpersonating: true }],
    ['una invitación sin sucursal todavía', { venueId: 'pending-invitation' }],
    ['un PIN de gerente prestado (X-Permission-Override, Codex r1 #2)', { overrideAuthorizedBy: 'sv-gerente-de-b' }],
  ])('regresión: %s conserva el filtro de la organización de la sesión en las 13', async (_, cambio) => {
    for (const [nombre, fn] of RUTAS) {
      const sesion = { ...sesionDelPanel, ...cambio, orgId: 'org-a' }
      expect(await opcionesDeLaLlamada(nombre, fn, sesion)).toMatchObject({ skipOrgCheck: false })
    }
  })

  it.each([
    ['«Predeterminado» lleva quién la cambió (B4 P6)', 'setVenueDefaultPaymentMethod'],
    ['«Eliminar» lleva quién la borró (hz:126035cb:D16)', 'detachVenuePaymentMethod'],
  ] as const)('🔴 %s, para su renglón de bitácora', async (_, fn) => {
    expect(await opcionesDeLaLlamada(fn, fn, sesionDelPanel)).toEqual({ skipOrgCheck: true, staffId: 'duena' })
  })

  it('regresión: la búsqueda por slug sigue filtrando por la organización de la sesión (sin :venueId no hay otra barrera)', async () => {
    const req = { params: { slug: 'sucursal-b' }, authContext: sesionDelPanel } as unknown as Request<any>
    await controlador.getVenueBySlug(req, makeRes(), jest.fn())
    expect(servicio.getVenueBySlug).toHaveBeenCalledWith('org-a', 'sucursal-b', { skipOrgCheck: false })
  })

  it('🔴 reactivar: «sin filtro» NO es «superadmin» (una suspensión de Avoqado sólo la levanta el superadmin, Codex r1 #1)', async () => {
    expect(await opcionesDeLaLlamada('reactivateVenue', 'reactivateVenue', sesionDelPanel)).toEqual({
      skipOrgCheck: true,
      esSuperadmin: false,
    })

    jest.mocked(esSuperadminDeLaSesion).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    expect(await opcionesDeLaLlamada('reactivateVenue', 'reactivateVenue', sesionDelPanel)).toEqual({
      skipOrgCheck: true,
      esSuperadmin: true,
    })
  })

  it('🔴 la lista de tarjetas sólo elige la predeterminada con permiso de administrarlas en ESA sucursal (Codex r2)', async () => {
    const opciones = await opcionesDeLaLlamada('listVenuePaymentMethods', 'listVenuePaymentMethods', sesionDelPanel)
    expect(opciones).toMatchObject({ skipOrgCheck: true, puedeElegirPredeterminada: expect.any(Function) })
  })

  it('🔴 con «Ver como» la lista nunca elige la tarjeta (Codex r3: el superadmin no se apaga fuera de checkPermission)', async () => {
    const opciones = (await opcionesDeLaLlamada('listVenuePaymentMethods', 'listVenuePaymentMethods', {
      ...sesionDelPanel,
      isImpersonating: true,
    })) as { puedeElegirPredeterminada: () => Promise<boolean> }
    mockStaffHasPermissionInVenue.mockResolvedValue(true)
    await expect(opciones.puedeElegirPredeterminada()).resolves.toBe(false)
  })

  it('regresión: en la sesión normal del panel la pregunta es el permiso de administrar tarjetas en ESA sucursal', async () => {
    const opciones = (await opcionesDeLaLlamada('listVenuePaymentMethods', 'listVenuePaymentMethods', sesionDelPanel)) as {
      puedeElegirPredeterminada: () => Promise<boolean>
    }
    mockStaffHasPermissionInVenue.mockResolvedValue(true)
    await expect(opciones.puedeElegirPredeterminada()).resolves.toBe(true)
    expect(mockStaffHasPermissionInVenue).toHaveBeenCalledWith({
      staffId: 'duena',
      venueId: 'venue-de-b',
      permission: 'billing:payment-methods:manage',
    })
  })

  it('🔴 cerrar: «sin filtro» NO es «superadmin» (Codex r4: una suspensión de Avoqado no se vuelve cierre)', async () => {
    expect(await opcionesDeLaLlamada('closeVenue', 'closeVenue', sesionDelPanel)).toEqual({ skipOrgCheck: true, esSuperadmin: false })
  })

  // Rumbo A (founder, tras la parada de Codex r5): como el selector de sucursal, la liga abre una sucursal de OTRA organización sólo
  // si está operativa. Suspendida o cerrada conserva el filtro: el mismo 404 de antes de D2. De la propia organización, el filtro la
  // encuentra igual.
  it('🔴 rumbo A: una sucursal de la liga suspendida o cerrada conserva el filtro en las 13', async () => {
    servicio.sucursalOperativa.mockResolvedValue(false)
    for (const [nombre, fn] of RUTAS) {
      expect(await opcionesDeLaLlamada(nombre, fn, sesionDelPanel)).toMatchObject({ skipOrgCheck: false })
    }
    expect(servicio.sucursalOperativa).toHaveBeenCalledWith('venue-de-b', {})
  })

  // Full-testing de D2: reactivar es la salida de lo que la misma liga dejó suspender; sólo esa ruta acepta la SUSPENDED.
  it('🔴 sólo reactivar pregunta con `oSuspendida`; las otras 12 piden operativa', async () => {
    for (const [nombre, fn] of RUTAS) {
      servicio.sucursalOperativa.mockClear()
      await opcionesDeLaLlamada(nombre, fn, sesionDelPanel)
      expect(servicio.sucursalOperativa).toHaveBeenCalledWith('venue-de-b', nombre === 'reactivateVenue' ? { oSuspendida: true } : {})
    }
  })

  it('regresión: el superadmin sigue sin filtro aunque la sucursal esté suspendida o cerrada (el selector también lo deja)', async () => {
    servicio.sucursalOperativa.mockResolvedValue(false)
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    for (const [nombre, fn] of RUTAS) {
      expect(await opcionesDeLaLlamada(nombre, fn, sesionDelPanel)).toMatchObject({ skipOrgCheck: true })
    }
  })

  it('regresión: una sesión de alcance limitado ni pregunta el estado (conserva el filtro como siempre)', async () => {
    await opcionesDeLaLlamada('updateVenue', 'updateVenue', { ...sesionDelPanel, isImpersonating: true })
    expect(servicio.sucursalOperativa).not.toHaveBeenCalled()
  })
})
