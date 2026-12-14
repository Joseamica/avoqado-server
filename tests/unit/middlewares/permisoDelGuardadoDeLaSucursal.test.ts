/**
 * 🔴 GUARDAR LA SUCURSAL PIDE EL PERMISO DE LO QUE CAMBIA (hz:a3cf9914:D31, junta hz:b82ca1b7:D3; founder «A», 14-dic).
 *
 * `PUT /dashboard/venues/:venueId` pedía `venues:manage`, que no tiene casilla y protege 16 acciones (borrar, suspender, tarjeta,
 * documentos…). Ahora los DATOS de la sucursal (nombre, dirección, contacto, logo, portada, colores) piden la casilla nueva
 * «Editar datos de la sucursal» (`venues:edit-info`), como Square; lo demás (giro, papel, ventas, zona horaria, moneda, llaves…)
 * sigue con `venues:manage`. Cuenta lo que CAMBIA: lo que llega igual a lo guardado no pide nada y no se escribe (TpvConfiguration
 * manda la zona horaria siempre; así tampoco regresa la zona que un ADMIN cambió un instante antes).
 */
import { Prisma } from '@prisma/client'

const mockVenue = { findUnique: jest.fn() }
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { venue: mockVenue } }))
const mockTiene = jest.fn()
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ permisosEnElVenue: (...a: unknown[]) => mockTiene(...a) }))
const mockLog = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => mockLog(...a) }))
const mockPideLectura = jest.fn((_req: unknown, _res: unknown, next: () => void) => next())
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: jest.fn(() => (req: unknown, res: unknown, next: () => void) => mockPideLectura(req, res, next)),
}))

import {
  DATOS_DE_LA_SUCURSAL,
  PERMISO_ADMINISTRAR_SUCURSAL,
  PERMISO_DATOS_DE_LA_SUCURSAL,
  permisoDelGuardadoDeLaSucursal,
  queNecesitaElGuardado,
  verLaSucursal,
  vistaDeDatosDeLaSucursal,
} from '@/middlewares/permisoDelGuardadoDeLaSucursal.middleware'

const GUARDADA = {
  id: 'venue1',
  name: 'Sucursal Centro',
  address: 'Av. Uno 1',
  phone: null,
  logo: 'https://x/logo.png',
  latitude: new Prisma.Decimal('19.43260000'),
  longitude: new Prisma.Decimal('-99.13320000'),
  timezone: 'America/Mexico_City',
  type: 'RESTAURANT',
  salesEnabled: true,
  stripeCustomerId: 'cus_secreto',
}

describe('queNecesitaElGuardado (qué cambia y qué permiso pide)', () => {
  it('un dato que cambia pide «Editar datos de la sucursal»', () => {
    expect(queNecesitaElGuardado({ name: 'Sucursal Norte' }, GUARDADA)).toEqual({
      cuerpo: { name: 'Sucursal Norte' },
      permisos: [PERMISO_DATOS_DE_LA_SUCURSAL],
    })
  })

  it('la zona horaria, el giro o las ventas que cambian piden venues:manage', () => {
    for (const cambio of [{ timezone: 'America/Cancun' }, { type: 'RETAIL_STORE' }, { salesEnabled: false }]) {
      expect(queNecesitaElGuardado(cambio, GUARDADA).permisos).toEqual([PERMISO_ADMINISTRAR_SUCURSAL])
    }
  })

  it('un campo que no es de la lista (llaves, feature, uno que no es columna) pide venues:manage', () => {
    for (const cambio of [{ apiKeyA: 'k' }, { stripeAccountId: 'acct_1' }, { feature: { x: 1 } }, { inventado: 1 }]) {
      expect(queNecesitaElGuardado(cambio, GUARDADA).permisos).toEqual([PERMISO_ADMINISTRAR_SUCURSAL])
    }
  })

  it('🔴 lo que llega IGUAL a lo guardado se quita y no pide nada (la zona horaria de TpvConfiguration)', () => {
    expect(queNecesitaElGuardado({ name: 'Sucursal Norte', timezone: 'America/Mexico_City' }, GUARDADA)).toEqual({
      cuerpo: { name: 'Sucursal Norte' },
      permisos: [PERMISO_DATOS_DE_LA_SUCURSAL],
    })
  })

  it('latitud y longitud: un número igual al Decimal guardado no cuenta como cambio', () => {
    expect(queNecesitaElGuardado({ latitude: 19.4326, longitude: '-99.1332', timezone: 'America/Cancun' }, GUARDADA)).toEqual({
      cuerpo: { timezone: 'America/Cancun' },
      permisos: [PERMISO_ADMINISTRAR_SUCURSAL],
    })
    expect(queNecesitaElGuardado({ latitude: 19.5 }, GUARDADA).permisos).toEqual([PERMISO_DATOS_DE_LA_SUCURSAL])
    // Más decimales que la columna (8): Postgres los redondea al guardar, así que es lo mismo (Codex r1 #6).
    expect(queNecesitaElGuardado({ latitude: 19.432600001, longitude: -99.133199996 }, GUARDADA).cuerpo).toEqual({})
    expect(queNecesitaElGuardado({ latitude: 'no es número' }, GUARDADA).cuerpo).toEqual({ latitude: 'no es número' })
  })

  it('null contra null es igual; texto vacío contra null es un cambio (dato)', () => {
    expect(queNecesitaElGuardado({ phone: null }, GUARDADA).cuerpo).toEqual({})
    expect(queNecesitaElGuardado({ phone: '' }, GUARDADA)).toEqual({ cuerpo: { phone: '' }, permisos: [PERMISO_DATOS_DE_LA_SUCURSAL] })
  })

  it('datos y ajustes que cambian a la vez piden los dos', () => {
    expect(queNecesitaElGuardado({ name: 'N', timezone: 'America/Cancun' }, GUARDADA).permisos).toEqual([
      PERMISO_DATOS_DE_LA_SUCURSAL,
      PERMISO_ADMINISTRAR_SUCURSAL,
    ])
  })

  // Codex r6 #4: un guardado que no cambia nada no escribe nada: basta cualquiera de los dos (el middleware sigue negando a quien no
  // tiene ninguno). Antes pedía el de lo que mandó, y un ADMIN sin la casilla que regresaba la zona a la de antes recibía 403.
  it('sin cambios no pide un permiso en particular (vacío, datos iguales o ajustes iguales)', () => {
    expect(queNecesitaElGuardado({}, GUARDADA).permisos).toEqual([])
    expect(queNecesitaElGuardado({ name: 'Sucursal Centro' }, GUARDADA).permisos).toEqual([])
    expect(queNecesitaElGuardado({ timezone: 'America/Mexico_City' }, GUARDADA).permisos).toEqual([])
  })

  it('sin sucursal guardada (no existe): todo cuenta como cambio y el servicio contesta 404', () => {
    expect(queNecesitaElGuardado({ name: 'X', timezone: 'America/Cancun' }, null)).toEqual({
      cuerpo: { name: 'X', timezone: 'America/Cancun' },
      permisos: [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL],
    })
  })

  it('la lista de datos es la decidida: ni zona horaria, ni moneda, ni giro, ni ventas, ni papel', () => {
    // El correo (Codex r1 #1): primer destinatario de los avisos del plan, con la liga al portal de Stripe.
    // `instagram` e `image` no son columnas de la sucursal (Codex r2 #10): no se autorizan como datos.
    for (const fuera of [
      'email',
      'instagram',
      'image',
      'timezone',
      'currency',
      'type',
      'salesEnabled',
      'operationalRole',
      'slug',
      'stripeAccountId',
    ]) {
      expect(DATOS_DE_LA_SUCURSAL.has(fuera)).toBe(false)
    }
    for (const dentro of ['name', 'address', 'phone', 'website', 'logo', 'logoFull', 'heroImageUrl', 'primaryColor']) {
      expect(DATOS_DE_LA_SUCURSAL.has(dentro)).toBe(true)
    }
  })
})

describe('permisoDelGuardadoDeLaSucursal (el middleware de la ruta)', () => {
  const correr = async (body: Record<string, unknown>, tiene: string[]) => {
    // Una sola lectura del puesto para los dos permisos (Codex r2 #1).
    mockTiene.mockImplementation(async (_req: unknown, _venueId: string, ps: string[]) =>
      Object.fromEntries(ps.map(p => [p, tiene.includes(p)])),
    )
    const req: any = { params: { venueId: 'venue1' }, body, method: 'PUT', originalUrl: '/x', authContext: { userId: 'staff1' } }
    const next = jest.fn()
    await permisoDelGuardadoDeLaSucursal(req, {} as any, next)
    return { req, error: next.mock.calls[0]?.[0] }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockVenue.findUnique.mockResolvedValue(GUARDADA)
  })

  it('con «Editar datos de la sucursal» guarda el nombre y deja en el cuerpo sólo lo que cambia', async () => {
    const { req, error } = await correr({ name: 'Sucursal Norte', timezone: 'America/Mexico_City' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error).toBeUndefined()
    expect(req.body).toEqual({ name: 'Sucursal Norte' })
  })

  it('🔴 con «Editar datos de la sucursal» y sin venues:manage NO cambia la zona horaria: 403 en español', async () => {
    const { error } = await correr({ name: 'N', timezone: 'America/Cancun' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error?.statusCode).toBe(403)
    expect(error?.message).toMatch(/dueño o un administrador/)
    expect(error?.message).toMatch(/zona horaria/)
  })

  it('con venues:manage y sin la casilla nueva NO cambia el nombre: 403 que nombra «Editar datos de la sucursal»', async () => {
    const { error } = await correr({ name: 'N' }, [PERMISO_ADMINISTRAR_SUCURSAL])
    expect(error?.statusCode).toBe(403)
    expect(error?.message).toMatch(/«Editar datos de la sucursal»/)
  })

  it('sin ninguno de los dos: 403 genérico, sin decir qué campo se comparó', async () => {
    const { error } = await correr({ name: 'Sucursal Centro', timezone: 'America/Cancun' }, [])
    expect(error?.statusCode).toBe(403)
    expect(error?.message).toBe('No tienes permiso para editar esta sucursal. Pídeselo al dueño o a un administrador.')
    const otro = await correr({ name: 'Otra', timezone: 'America/Mexico_City' }, [])
    expect(otro.error?.message).toBe(error?.message)
  })

  it('🔴 un guardado sin cambios pasa con cualquiera de los dos y nunca sin ninguno (Codex r6 #4)', async () => {
    expect((await correr({}, [PERMISO_ADMINISTRAR_SUCURSAL])).error).toBeUndefined()
    expect((await correr({}, [PERMISO_DATOS_DE_LA_SUCURSAL])).error).toBeUndefined()
    expect((await correr({ timezone: 'America/Mexico_City' }, [PERMISO_DATOS_DE_LA_SUCURSAL])).error).toBeUndefined()
    const sinNinguno = await correr({}, [])
    expect(sinNinguno.error?.statusCode).toBe(403)
    expect(sinNinguno.error?.message).toBe('No tienes permiso para editar esta sucursal. Pídeselo al dueño o a un administrador.')
  })

  it('el rechazo deja su renglón PERMISSION_DENIED en la bitácora, como checkPermission', async () => {
    await correr({ name: 'N' }, [])
    expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'PERMISSION_DENIED', venueId: 'venue1', staffId: 'staff1' }))
  })

  it('con los dos (ADMIN o DUEÑO) pasa todo lo que cambia', async () => {
    const { req, error } = await correr({ name: 'N', timezone: 'America/Cancun' }, [
      PERMISO_DATOS_DE_LA_SUCURSAL,
      PERMISO_ADMINISTRAR_SUCURSAL,
    ])
    expect(error).toBeUndefined()
    expect(req.body).toEqual({ name: 'N', timezone: 'America/Cancun' })
  })

  it('🔴 el correo de la sucursal pide venues:manage (recibe los avisos del plan con la liga al portal)', async () => {
    const { error } = await correr({ email: 'otro@correo.mx' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error?.statusCode).toBe(403)
  })

  it('un campo reservado da su 400 de siempre aunque llegue igual a lo guardado', async () => {
    mockVenue.findUnique.mockResolvedValue({ ...GUARDADA, seatCapExempt: true })
    const { error } = await correr({ seatCapExempt: true }, [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL])
    expect(error?.statusCode).toBe(400)
  })

  it('los dos permisos se leen JUNTOS, en una sola consulta del puesto (Codex r2 #1)', async () => {
    await correr({ name: 'N', timezone: 'America/Cancun' }, [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL])
    expect(mockTiene).toHaveBeenCalledTimes(1)
    expect(mockTiene.mock.calls[0][2]).toEqual([PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL])
  })

  it('una latitud que no es número es un 400 (no un 500 de la base) (Codex r2 #10)', async () => {
    // Fuera de rango tampoco cabe en la columna `Decimal(10,8)` (Codex r3 #9).
    for (const latitude of ['abc', '', '19,43', { x: 1 }, 100, '-90.5']) {
      const { error } = await correr({ latitude }, [PERMISO_DATOS_DE_LA_SUCURSAL])
      expect(error?.statusCode).toBe(400)
    }
    const { error } = await correr({ latitude: '19.5' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error).toBeUndefined()
    // Codex r8 #4: la ficha devuelve los decimales chicos como «1e-8»; regresarlos tal cual no tumba el guardado.
    expect((await correr({ name: 'N', latitude: '1e-8' }, [PERMISO_DATOS_DE_LA_SUCURSAL])).error).toBeUndefined()
    expect((await correr({ latitude: 'Infinity' }, [PERMISO_DATOS_DE_LA_SUCURSAL])).error?.statusCode).toBe(400)
  })

  it('una coordenada vieja fuera de rango que nadie tocó no frena el guardado; cambiarla a fuera de rango sí (Codex r9 #3)', async () => {
    // Decimal(11,8) admite 190: una ficha heredada puede traerla. Un panel viejo la reenvía igual al cambiar sólo el teléfono.
    mockVenue.findUnique.mockResolvedValue({ ...GUARDADA, longitude: new Prisma.Decimal('190.00000000') })
    for (const tiene of [[PERMISO_DATOS_DE_LA_SUCURSAL], [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL]]) {
      expect((await correr({ phone: '5512345678', longitude: '190' }, tiene)).error).toBeUndefined()
      expect((await correr({ phone: '5512345678', longitude: '191' }, tiene)).error?.statusCode).toBe(400)
    }
  })

  it('un dato que no es texto es un 400 (no un 500 de la base) (Codex r4 #4)', async () => {
    for (const cuerpo of [{ phone: 5512345678 }, { name: { set: 'X' } }, { logo: ['a'] }]) {
      const { error } = await correr(cuerpo, [PERMISO_DATOS_DE_LA_SUCURSAL])
      expect(error?.statusCode).toBe(400)
    }
  })

  it('🔴 quien guarda sin venues:manage recibe de vuelta sólo los datos (Codex r4 #1)', async () => {
    const sinAdministrar = await correr({ name: 'N' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(sinAdministrar.req.soloDatosDeLaSucursal).toBe(true)
    const conAdministrar = await correr({ name: 'N' }, [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL])
    expect(conAdministrar.req.soloDatosDeLaSucursal).toBeUndefined()
  })

  // Codex r5 #2: sin venues:manage, «igual a lo guardado» sólo cuenta en lo que el puesto ya puede leer. Si no, mandar un dato privado
  // junto con un cambio permitido contestaba 200 o 403 según si adivinaba su valor.
  it('🔴 sin venues:manage, un dato que no puede leer pide venues:manage aunque llegue IGUAL a lo guardado', async () => {
    const adivina = await correr({ name: 'N', stripeCustomerId: 'cus_secreto' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    const falla = await correr({ name: 'N', stripeCustomerId: 'cus_otro' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(adivina.error?.statusCode).toBe(403)
    expect(falla.error?.statusCode).toBe(403)
    expect(adivina.error.message).toBe(falla.error.message)
    // Lo que sí lee (la zona horaria, en la vista de datos) sigue sin pedir nada si llega igual.
    expect((await correr({ name: 'N', timezone: 'America/Mexico_City' }, [PERMISO_DATOS_DE_LA_SUCURSAL])).error).toBeUndefined()
    // Con venues:manage, lo igual se quita como siempre.
    const admin = await correr({ name: 'N', stripeCustomerId: 'cus_secreto' }, [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL])
    expect(admin.error).toBeUndefined()
    expect(admin.req.body).toEqual({ name: 'N' })
  })

  // Codex r7 #1: lo «igual» se mide aquí sin la fila tomada. Un «Quitar» el logo que llega mientras su subida todavía no se confirma
  // se veía igual a lo guardado (vacío) y se perdía. Los datos que el puesto puede escribir siguen al servicio, que compara con la
  // fila tomada y no escribe lo que de verdad quedó igual.
  it('🔴 con la casilla, un dato igual a lo guardado sigue al servicio (que decide con la fila tomada)', async () => {
    const { req, error } = await correr({ logo: 'https://x/logo.png', timezone: 'America/Mexico_City' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error).toBeUndefined()
    expect(req.body).toEqual({ logo: 'https://x/logo.png' })
    // Sin la casilla (sólo venues:manage) un dato igual no sigue: no lo puede escribir.
    const admin = await correr({ name: 'Sucursal Centro', timezone: 'America/Cancun' }, [PERMISO_ADMINISTRAR_SUCURSAL])
    expect(admin.error).toBeUndefined()
    expect(admin.req.body).toEqual({ timezone: 'America/Cancun' })
  })

  it('si la base falla, error (nunca «tiene permiso»)', async () => {
    mockVenue.findUnique.mockRejectedValue(new Error('db caída'))
    const { error } = await correr({ name: 'N' }, [PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(error).toBeInstanceOf(Error)
    expect(error?.statusCode).toBeUndefined()
  })
})

describe('verLaSucursal (GET /venues/:venueId, Codex r3 #1)', () => {
  beforeEach(() => jest.clearAllMocks())
  let req: any
  const pedir = async (tiene: string[]) => {
    mockTiene.mockImplementation(async (_r: unknown, _v: string, ps: string[]) => Object.fromEntries(ps.map(p => [p, tiene.includes(p)])))
    const next = jest.fn()
    req = { params: { venueId: 'venue1' }, authContext: { userId: 's' } }
    await verLaSucursal(req, {} as any, next)
    return next
  }
  it('🔴 con «Editar datos de la sucursal» lee SU sucursal sin pasar por venues:read, y sólo sus datos (Codex r4 #1)', async () => {
    const next = await pedir([PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(next).toHaveBeenCalledWith()
    expect(mockPideLectura).not.toHaveBeenCalled()
    expect(req.soloDatosDeLaSucursal).toBe(true)
  })
  it('con venues:read (ADMIN, DUEÑO) va por el checkPermission de siempre y recibe la ficha completa', async () => {
    await pedir(['venues:read', PERMISO_DATOS_DE_LA_SUCURSAL])
    expect(mockPideLectura).toHaveBeenCalledTimes(1)
    expect(req.soloDatosDeLaSucursal).toBeUndefined()
  })
  it('🔴 la vista de datos no lleva KYC, Stripe ni aparatos', () => {
    const vista = vistaDeDatosDeLaSucursal({
      id: 'v1',
      name: 'Centro',
      phone: '55',
      email: 'a@b.mx',
      timezone: 'America/Mexico_City',
      settings: { enableShifts: true, attendanceGraceMinutes: 10, trackPromoterLocationOverride: true, hiddenSidebarItems: ['menu'] },
      exchangesEnabledEffective: true,
      storeCreditOnly: false,
      kycStatus: 'REJECTED',
      kycRejectionReason: 'Falta INE',
      stripeCustomerId: 'cus_1',
      stripeAccountId: 'acct_1',
      terminals: [{ activationCode: 'X' }],
      apiKeyA: 'k',
      wifiPassword: 'w',
      features: [],
    })
    // Codex r5 #1 y r6 #2: sin ajustes. Quien no lee la configuración no ve el bloque de ajustes de «Información básica» (el panel
    // ya no lo pinta con valores por defecto), así que la ficha no los trae.
    expect(Object.keys(vista).sort()).toEqual(['email', 'id', 'name', 'phone', 'timezone'])
  })
  it('sin la casilla decide el checkPermission(venues:read) de siempre (mismo 403 para las apps)', async () => {
    await pedir([])
    expect(mockPideLectura).toHaveBeenCalledTimes(1)
  })
})
