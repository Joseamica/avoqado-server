/**
 * El conteo ciego del cajón necesita saber si el llamante puede ver el efectivo esperado
 * SIN cortarle la petición, y `checkPermission` no sirve para eso: su única salida es un
 * 403. Por eso existe `tienePermisoEnVenue`.
 *
 * 🔴 Y por eso existe ESTE archivo. Dos funciones que contestan "¿puede este usuario?" son
 * dos definiciones de permisos, y en este repo así nacieron los permisos que responden
 * distinto según la puerta por la que entres. Estas pruebas corren AMBAS sobre la misma
 * matriz de casos y fallan en cuanto una diga algo distinto de la otra.
 *
 * La única divergencia aceptada, y es deliberada: el override por PIN de gerente
 * (`x-permission-override`). Ese PIN autoriza UNA acción; revelar el esperado no es una
 * acción, es un dato que se quedaría a la vista el resto del turno. Aquí no se manda ese
 * header, así que no interviene en ninguno de los dos lados.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import type { StaffRole } from '@prisma/client'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import {
  checkTodosLosPermisos,
  marcarPermiso,
  permisosEnElVenue,
  PERMISO_VER_ESPERADO,
  tienePermisoEnVenue,
} from '@/middlewares/permissionFlag.middleware'
import { prismaMock } from '../../__helpers__/setup'

const VENUE = 'venue-1'
const STAFF = 'staff-1'

interface Caso {
  nombre: string
  rol: string | null
  esSuperadmin?: boolean
  custom?: string[] | null
  denegados?: string[] | null
  esperado: boolean
}

function armar(caso: Caso) {
  ;(prismaMock as any).staffVenue = {
    // `findFirst` es la detección de SUPERADMIN; `findUnique` resuelve el rol en el venue.
    findFirst: jest.fn(async () => (caso.esSuperadmin ? { id: 'sv-superadmin' } : null)),
    findUnique: jest.fn(async () => (caso.rol ? { role: caso.rol, active: true, permissionSetId: null, permissionSet: null } : null)),
  }
  ;(prismaMock as any).venueRolePermission = {
    findUnique: jest.fn(async () =>
      caso.custom || caso.denegados ? listaExacta(caso.rol as StaffRole, caso.custom ?? [], caso.denegados ?? []) : null,
    ),
  }
  ;(prismaMock as any).venue = { findUnique: jest.fn(async () => ({ organizationId: 'org-1' })) }
  // La persona existe y está ACTIVA (H2: sin eso el resolutor niega).
  ;(prismaMock as any).staff = { findUnique: async () => ({ active: true }) }
  ;(prismaMock as any).staffOrganization = { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) }
}

function pedido() {
  return {
    authContext: { userId: STAFF, venueId: VENUE, role: 'CASHIER', orgId: 'org-1' },
    params: { venueId: VENUE },
    headers: {},
    query: {},
    method: 'GET',
    originalUrl: `/api/v1/dashboard/venues/${VENUE}/cash-drawer/status`,
    ip: '127.0.0.1',
    get: () => undefined,
  } as any
}

/** Corre el middleware real y traduce su efecto a un booleano. */
async function autorizaElMiddleware(permiso: string): Promise<boolean> {
  const req = pedido()
  let permitido = false
  const res: any = { status: () => ({ json: () => undefined }), json: () => undefined }
  await checkPermission(permiso)(req, res, () => {
    permitido = true
  })
  return permitido
}

const CASOS: Caso[] = [
  { nombre: 'CASHIER no puede ver el esperado', rol: 'CASHIER', esperado: false },
  { nombre: 'WAITER tampoco', rol: 'WAITER', esperado: false },
  { nombre: 'MANAGER sí puede', rol: 'MANAGER', esperado: true },
  { nombre: 'OWNER sí puede', rol: 'OWNER', esperado: true },
  { nombre: 'SUPERADMIN sí puede', rol: 'CASHIER', esManager: false, esSuperadmin: true, esperado: true } as Caso,
  { nombre: 'sin acceso al venue, no', rol: null, esperado: false },
  {
    nombre: 'a un MANAGER se le puede DENEGAR explícitamente',
    rol: 'MANAGER',
    custom: [PERMISO_VER_ESPERADO],
    denegados: [PERMISO_VER_ESPERADO],
    esperado: false,
  },
  {
    nombre: 'a un CASHIER se le puede CONCEDER a mano',
    rol: 'CASHIER',
    custom: [PERMISO_VER_ESPERADO],
    esperado: true,
  },
]

beforeEach(() => jest.clearAllMocks())

describe('tienePermisoEnVenue responde lo mismo que checkPermission', () => {
  for (const caso of CASOS) {
    it(`${caso.nombre} — y las dos implementaciones coinciden`, async () => {
      armar(caso)
      const porLaBandera = await tienePermisoEnVenue(pedido(), PERMISO_VER_ESPERADO)

      armar(caso)
      const porElMiddleware = await autorizaElMiddleware(PERMISO_VER_ESPERADO)

      // Lo que de verdad protege este archivo: que no puedan divergir.
      expect(porLaBandera).toBe(porElMiddleware)
      // Y que además acierten, para que un mock mal armado no las haga coincidir en falso.
      expect(porLaBandera).toBe(caso.esperado)
    })
  }

  // 🔴 Falla CERRADO: si la base truena, se OCULTA el dato. Es el lado seguro aquí, al revés
  // que en un gate de acceso, donde ocultar dejaría a alguien sin trabajar.
  //
  // El nombre viejo de esta prueba mentía: decía "oculta el dato" pero sólo comprobaba que
  // `tienePermisoEnVenue` LANZARA — nunca ejercitaba el `catch` de `marcarPermiso`, que es
  // quien de verdad decide qué ve el usuario. Ahora se prueban las dos mitades.
  it('el resolver PROPAGA el error de base (no se lo traga en silencio)', async () => {
    ;(prismaMock as any).staffVenue = {
      findFirst: jest.fn(async () => {
        throw new Error('P2024: pool agotado')
      }),
    }
    await expect(tienePermisoEnVenue(pedido(), PERMISO_VER_ESPERADO)).rejects.toThrow()
  })

  it('🔴 y `marcarPermiso` lo convierte en OCULTAR, sin tumbar la petición', async () => {
    ;(prismaMock as any).staffVenue = {
      findFirst: jest.fn(async () => {
        throw new Error('P2024: pool agotado')
      }),
    }
    const req = pedido()
    let siguio = false
    await marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado')(req, {} as any, () => {
      siguio = true
    })
    expect(req.puedeVerEsperado).toBe(false) // se oculta
    expect(siguio).toBe(true) // y la lectura sigue: un fallo de infra no deja al cajero sin su caja
  })

  it('sin authContext no revela nada', async () => {
    const req = pedido()
    req.authContext = undefined
    await expect(tienePermisoEnVenue(req, PERMISO_VER_ESPERADO)).resolves.toBe(false)
  })
})

/**
 * hz:a3cf9914:D31 (Codex r2 #1): «los dos permisos» (el portal de Stripe de la tarjeta del plan) se leen JUNTOS, de una sola consulta
 * del puesto, y cada uno contesta lo mismo que `tienePermisoEnVenue`. Sin PIN de gerente.
 */
describe('permisosEnElVenue y checkTodosLosPermisos', () => {
  const DOS = ['billing:subscriptions:manage', 'billing:payment-methods:manage']

  it('una sola lectura del puesto para los dos, y cada uno igual que tienePermisoEnVenue', async () => {
    const caso: Caso = { nombre: '', rol: 'MANAGER', custom: ['billing:subscriptions:manage'], esperado: false }
    armar(caso)
    const juntos = await permisosEnElVenue(pedido(), VENUE, DOS)
    expect((prismaMock as any).venueRolePermission.findUnique).toHaveBeenCalledTimes(1)
    for (const p of DOS) {
      armar(caso)
      expect(juntos[p]).toBe(await tienePermisoEnVenue(pedido(), p))
    }
  })

  it.each([
    ['OWNER de fábrica pasa', { rol: 'OWNER' }, true],
    ['SUPERADMIN pasa', { rol: 'CASHIER', esSuperadmin: true }, true],
    ['MANAGER sin los dos no pasa', { rol: 'MANAGER' }, false],
    ['sin acceso a la sucursal no pasa', { rol: null }, false],
  ])('%s', async (_n, c, pasa) => {
    armar({ nombre: '', esperado: pasa, ...(c as any) })
    let siguio = false
    let error: any
    await checkTodosLosPermisos(DOS, 'Mensaje en español')(pedido(), {} as any, (e?: unknown) => {
      if (e) error = e
      else siguio = true
    })
    expect(siguio).toBe(pasa)
    if (!pasa) {
      expect(error?.statusCode).toBe(403)
      expect(error?.message).toBe('Mensaje en español')
    }
  })

  it('lo que la operación preguntará después se lee en la misma lectura, queda en el request y no se exige (hz:433063d4:D18)', async () => {
    armar({ nombre: '', rol: 'MANAGER', custom: DOS, esperado: true })
    const req = pedido()
    const siguiente = jest.fn()
    await checkTodosLosPermisos(DOS, 'Mensaje', ['payments:refund-to-cash'])(req, {} as any, siguiente)
    expect(siguiente).toHaveBeenCalledWith()
    expect((prismaMock as any).venueRolePermission.findUnique).toHaveBeenCalledTimes(1)
    expect((req as any).permisosLeidos).toEqual({ [DOS[0]]: true, [DOS[1]]: true, 'payments:refund-to-cash': expect.any(Boolean) })
  })

  it('🔴 no gasta un PIN de gerente: con X-Permission-Override y sin los permisos, igual 403', async () => {
    armar({ nombre: '', rol: 'MANAGER', esperado: false })
    const req = pedido()
    req.headers['x-permission-override'] = 'token-de-otro-gerente'
    let error: any
    await checkTodosLosPermisos(DOS, 'Mensaje')(req, {} as any, (e?: unknown) => (error = e))
    expect(error?.statusCode).toBe(403)
  })
})
