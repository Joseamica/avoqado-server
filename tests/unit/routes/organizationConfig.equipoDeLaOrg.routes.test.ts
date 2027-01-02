/**
 * «Usuarios» de la organización: lo administra la DUEÑA de la organización, no la dueña de UNA sucursal (hz:4f44541a:D4).
 *
 * `requireOrgOwner` de este router deja pasar a quien tenga ficha OWNER en CUALQUIER sucursal de la organización, y
 * las rutas de equipo escriben en las fichas de la persona en TODAS las sucursales. Así la dueña de la tienda A le
 * cambiaba el PIN a un ADMIN de la tienda B (200) y con ese PIN entraba a las cajas de B. Y al revés: la dueña de la
 * organización sin ficha OWNER en una tienda recibía 403.
 *
 * Ahora las rutas de equipo piden la regla estricta de las demás escrituras de la organización
 * (`soloElDuenoDeLaOrgCambia`: fila ACTIVA de dueña de ESTA organización, de una persona activa, o un superadmin de
 * verdad), y a un superadmin sólo lo cambia otro superadmin. `rolVigente` NO se simula: corre la regla real.
 */

import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

jest.mock('@/services/organization-dashboard/organizationDashboard.service', () => ({
  organizationDashboardService: { resetUserPassword: jest.fn(async () => ({ emailSent: true, email: 'ana@ejemplo.com' })) },
}))

import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'

const ORG = 'org-d4'
const VA = 'venue-a'
const VB = 'venue-b'
const SUCURSAL_DE: Record<string, string> = { [VA]: ORG, [VB]: ORG, 'venue-plataforma': 'org-avoqado' }

/** Fichas `StaffVenue`. */
const FICHAS = [
  { staffId: 'dueno-suc', venueId: VA, role: 'OWNER', active: true }, // dueña de la tienda A, NO de la organización
  { staffId: 'dueno-org', venueId: VB, role: 'ADMIN', active: true }, // dueña de la organización con ficha MENOR en B
  { staffId: 'admin-b', venueId: VB, role: 'ADMIN', active: true, pin: '5555' }, // el objetivo del caso de la tarjeta
  { staffId: 'super-1', venueId: 'venue-plataforma', role: 'SUPERADMIN', active: true },
  { staffId: 'super-en-org', venueId: 'venue-plataforma', role: 'SUPERADMIN', active: true },
  { staffId: 'super-en-org', venueId: VA, role: 'OWNER', active: true },
  { staffId: 'ex-super-en-org', venueId: VA, role: 'SUPERADMIN', active: false }, // su ficha de superadmin está APAGADA
  { staffId: 'ex-super-en-org', venueId: VB, role: 'CASHIER', active: false },
  { staffId: 'ex-miembro', venueId: VB, role: 'CASHIER', active: true }, // soporte lo sacó de la organización; su ficha sigue
  { staffId: 'super-y-duena', venueId: 'venue-plataforma', role: 'SUPERADMIN', active: true }, // superadmin de verdad…
  { staffId: 'super-y-duena', venueId: VB, role: 'ADMIN', active: true }, // …que entró al panel por su ficha ADMIN de B
]
/** Filas `StaffOrganization` de ORG. */
const MIEMBROS = [
  { staffId: 'dueno-suc', role: 'MEMBER', isActive: true },
  { staffId: 'dueno-org', role: 'OWNER', isActive: true },
  { staffId: 'ex-dueno-org', role: 'OWNER', isActive: false },
  { staffId: 'admin-b', role: 'MEMBER', isActive: true },
  { staffId: 'super-en-org', role: 'MEMBER', isActive: true },
  { staffId: 'ex-super-en-org', role: 'MEMBER', isActive: true },
  { staffId: 'dueno-org-baja', role: 'OWNER', isActive: true }, // fila de dueña viva, pero la persona está dada de baja
  { staffId: 'ex-miembro', role: 'MEMBER', isActive: false }, // ya no es de la organización (no sale en la lista)
  { staffId: 'super-y-duena', role: 'OWNER', isActive: true },
]
const DADOS_DE_BAJA = new Set(['dueno-org-baja'])
const ROL_DEL_TOKEN: Record<string, string> = {
  'dueno-suc': 'OWNER',
  'dueno-org': 'OWNER',
  'ex-dueno-org': 'OWNER',
  'super-1': 'SUPERADMIN',
  'ex-super': 'SUPERADMIN', // el token dice superadmin; la base ya no
  'dueno-org-baja': 'OWNER',
  'super-y-duena': 'ADMIN', // la sesión dice su puesto en la sucursal; la base dice superadmin
}

function coincide(filtro: unknown, valor: string): boolean {
  if (filtro === undefined) return true
  if (typeof filtro === 'string') return filtro === valor
  const f = filtro as { in?: string[]; not?: string }
  if (f.in) return f.in.includes(valor)
  if (f.not !== undefined) return f.not !== valor
  return true
}

function app() {
  const a = express()
  a.use(express.json())
  a.use('/dashboard/organizations/:orgId', organizationConfigRouter)
  a.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return a
}

const como = (userId: string, extra: Record<string, unknown> = {}) => ({
  'x-test-auth-context': JSON.stringify({ userId, orgId: ORG, venueId: VA, role: ROL_DEL_TOKEN[userId] ?? 'CASHIER', ...extra }),
})
const BASE = `/dashboard/organizations/${ORG}/team`
const queryRawDeFabrica = (prismaMock.$queryRaw as jest.Mock).getMockImplementation()
const esCandadoDeFichas = (sql: any) => Array.isArray(sql) && /FROM "StaffVenue"[\s\S]*FOR UPDATE/.test(sql.join('?'))
const esCandadoDeMembresia = (sql: any) => Array.isArray(sql) && /FROM "StaffOrganization"[\s\S]*FOR SHARE/.test(sql.join('?'))
const esPrelecturaDeApagadas = (sql: any) => Array.isArray(sql) && /FROM "StaffVenue"[\s\S]*NOT sv\.active/.test(sql.join('?'))
/** Los candados de «Desactivar» (hz:4f44541a:D9) leen membresía y fichas de la base: aquí, de MIEMBROS y FICHAS. */
const candadosDeLaTabla = (sql: any, ...valores: any[]) => {
  // El cambio de puesto aparta a las dueñas del negocio (hz:0817eb11:D2).
  if (Array.isArray(sql) && /so\.role = 'OWNER'[\s\S]*FOR UPDATE OF so/.test(sql.join('?'))) {
    const duenas = MIEMBROS.filter(m => valores[0] === ORG && m.role === 'OWNER' && m.isActive)
    return Promise.resolve(duenas.map(m => ({ staffId: m.staffId, vigente: !DADOS_DE_BAJA.has(m.staffId) })))
  }
  if (esCandadoDeMembresia(sql)) {
    const [staffId, orgId] = valores
    return Promise.resolve(orgId === ORG ? MIEMBROS.filter(m => m.staffId === staffId).map(m => ({ isActive: m.isActive })) : [])
  }
  if (esCandadoDeFichas(sql)) {
    // Las fichas se toman por la organización de su sucursal (una tienda recién creada cuenta): VA y VB son de ORG.
    const [staffId, orgId] = valores
    const venueIds = orgId === ORG ? [VA, VB] : []
    return Promise.resolve(
      FICHAS.filter(f => f.staffId === staffId && venueIds.includes(f.venueId)).map(f => ({
        id: `sv-${f.staffId}-${f.venueId}`,
        role: f.role,
        active: f.active,
        venueId: f.venueId,
      })),
    )
  }
  if (esPrelecturaDeApagadas(sql)) {
    // «Activar» lee antes, sin apartar, dónde tiene fichas apagadas para tomar ahí el candado del tope (hz:6aeee04e:D1).
    const [staffId, orgId] = valores
    const venueIds = orgId === ORG ? [VA, VB] : []
    return Promise.resolve(
      FICHAS.filter(f => f.staffId === staffId && venueIds.includes(f.venueId) && !f.active).map(f => ({ venueId: f.venueId })),
    )
  }
  return queryRawDeFabrica?.(sql, ...valores)
}
/** Fichas de admin-b que SOPORTE cambió después de la puerta. */
const fichasTomadas =
  (fichas: Array<{ id: string; role: string }>) =>
  (sql: any, ...valores: any[]) =>
    esCandadoDeFichas(sql) ? Promise.resolve(fichas) : candadosDeLaTabla(sql, ...valores)

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.staffVenue.findFirst.mockImplementation((({ where }: any) => {
    const fila = FICHAS.find(
      f =>
        coincide(where?.staffId, f.staffId) &&
        coincide(where?.venueId, f.venueId) &&
        coincide(where?.role, f.role) &&
        (where?.active !== true || f.active) &&
        (where?.pin === undefined || false) && // ningún PIN choca en estas pruebas
        (!where?.venue?.organizationId || SUCURSAL_DE[f.venueId] === where.venue.organizationId),
    )
    return Promise.resolve(fila ? { id: `sv-${fila.staffId}-${fila.venueId}`, ...fila } : null)
  }) as any)
  prismaMock.staffOrganization.findFirst.mockImplementation((({ where }: any) => {
    const fila =
      where?.organizationId === ORG
        ? MIEMBROS.find(
            m =>
              m.staffId === where?.staffId &&
              (where?.isActive !== true || m.isActive) &&
              (where?.staff?.active !== true || !DADOS_DE_BAJA.has(m.staffId)) &&
              coincide(where?.role, m.role),
          )
        : undefined
    return Promise.resolve(fila ? { id: `so-${fila.staffId}`, ...fila } : null)
  }) as any)
  // La lista: el ADMIN de B con su PIN.
  prismaMock.staffOrganization.findMany.mockResolvedValue([
    {
      role: 'MEMBER',
      staff: {
        id: 'admin-b',
        firstName: 'Ana',
        lastName: 'B',
        email: 'ana@ejemplo.com',
        phone: null,
        photoUrl: null,
        employeeCode: null,
        active: true,
        venues: [{ id: 'sv-admin-b', role: 'ADMIN', active: true, pin: '5555', venue: { id: VB, name: 'Tienda B', slug: 'b' } }],
      },
    },
  ] as any)
  prismaMock.staffVenue.findMany.mockImplementation((({ where }: any) =>
    Promise.resolve(
      FICHAS.filter(f => f.staffId === where?.staffId && coincide(where?.venueId, f.venueId)).map(f => ({
        id: `sv-${f.staffId}-${f.venueId}`,
        ...f,
        venue: { name: f.venueId },
      })),
    )) as any)
  prismaMock.venue.findMany.mockResolvedValue([{ id: VA }, { id: VB }] as any)
  prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 2 } as any)
  prismaMock.staffVenue.upsert.mockImplementation((({ create }: any) => Promise.resolve({ pin: null, ...create })) as any)
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staff.update.mockResolvedValue({} as any)
  prismaMock.activityLog.findMany.mockResolvedValue([] as any)
  // Las dos tiendas en plan de pago (sin tope) salvo que la prueba diga otra cosa (hz:6aeee04e:D1).
  prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: VA }, { venueId: VB }] as any)
  // Los candados de «Desactivar» (hz:4f44541a:D9) leen membresía y fichas de MIEMBROS y FICHAS.
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(candadosDeLaTabla)
})

const RUTAS: Array<[string, (u: string) => request.Test]> = [
  ['GET /team (trae los PIN de todos)', u => request(app()).get(BASE).set(como(u))],
  ['PATCH /pin', u => request(app()).patch(`${BASE}/admin-b/pin`).set(como(u)).send({ pin: '4321' })],
  ['PATCH /role', u => request(app()).patch(`${BASE}/admin-b/role`).set(como(u)).send({ role: 'CASHIER' })],
  ['PATCH /status', u => request(app()).patch(`${BASE}/admin-b/status`).set(como(u)).send({ active: false })],
  [
    'PATCH /venues',
    u =>
      request(app())
        .patch(`${BASE}/admin-b/venues`)
        .set(como(u))
        .send({ venueIds: [VB] }),
  ],
  ['PATCH /employee-code', u => request(app()).patch(`${BASE}/admin-b/employee-code`).set(como(u)).send({ employeeCode: 'E-1' })],
  ['POST /reset-password', u => request(app()).post(`${BASE}/admin-b/reset-password`).set(como(u))],
  ['GET /activity', u => request(app()).get(`${BASE}/admin-b/activity`).set(como(u))],
  ['POST «Mostrar» el PIN (hz:4f44541a:D2)', u => request(app()).post(`${BASE}/admin-b/venues/${VB}/pin/mostrar`).set(como(u))],
]

describe('🔴 la dueña de UNA sucursal ya no administra el equipo de toda la organización', () => {
  it.each(RUTAS)('%s → 403 ORG_OWNER_REQUIRED, en español, sin escribir nada y con la negativa en la bitácora', async (_n, llamar) => {
    const res = await llamar('dueno-suc')

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('ORG_OWNER_REQUIRED')
    expect(res.body.message).toMatch(/Sólo el dueño del negocio/)
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    expect(prismaMock.staff.update).not.toHaveBeenCalled()
    expect(organizationDashboardService.resetUserPassword).not.toHaveBeenCalled()
    expect((logAction as jest.Mock).mock.calls.map(([p]) => p.action)).toEqual(['PERMISSION_DENIED'])
  })

  it('el caso de la tarjeta: la dueña de A no le cambia el PIN al ADMIN de B', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/pin`).set(como('dueno-suc')).send({ pin: '4321' })

    expect(res.status).toBe(403)
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('un token que dice superadmin sin serlo tampoco pasa', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/pin`).set(como('ex-super')).send({ pin: '4321' })

    expect(res.status).toBe(403)
  })

  it('la dueña de la organización dada de baja (persona apagada) tampoco pasa', async () => {
    const res = await request(app()).get(BASE).set(como('dueno-org-baja'))

    expect(res.status).toBe(403)
  })

  it('quien dejó de ser dueña de la organización (fila apagada) tampoco pasa', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('ex-dueno-org')).send({ active: false })

    expect(res.status).toBe(403)
  })
})

describe('la dueña de la organización sí, aunque en las tiendas sea ADMIN o no tenga ficha', () => {
  it.each(RUTAS)('%s → 200', async (_n, llamar) => {
    const res = await llamar('dueno-org')

    expect(res.status).toBe(200)
  })

  it('la lista le dice a la dueña que hay PIN, pero tapado: el número sólo sale con «Mostrar» (hz:4f44541a:D2)', async () => {
    const res = await request(app()).get(BASE).set(como('dueno-org'))

    expect(res.status).toBe(200)
    expect(res.body.data[0].venues[0]).toEqual(expect.objectContaining({ id: VB, pin: '••••' }))
  })

  it('le agrega la tienda A al ADMIN de B', async () => {
    const res = await request(app())
      .patch(`${BASE}/admin-b/venues`)
      .set(como('dueno-org'))
      .send({ venueIds: [VA, VB] })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffId_venueId: { staffId: 'admin-b', venueId: VA } } }),
    )
  })

  it('el PIN se escribe en las fichas de la organización', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/pin`).set(como('dueno-org')).send({ pin: '4321' })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith({
      where: { staffId: 'admin-b', venueId: { in: [VA, VB] } },
      data: { pin: '4321' },
    })
  })

  it('el superadmin de verdad sí pasa', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/pin`).set(como('super-1')).send({ pin: '4321' })

    expect(res.status).toBe(200)
  })
})

describe('🔴 sólo desde el panel: una sesión de caja abierta con PIN no administra el equipo de la organización', () => {
  it.each([
    ['la TPV', { terminalSerialNumber: 'AVQD-0001' }],
    ['el POS', { origen: 'POS' }],
  ])('la dueña de la organización desde %s → 403 PANEL_SESSION_REQUIRED y nada escrito', async (_n, sesion) => {
    const res = await request(app()).patch(`${BASE}/admin-b/pin`).set(como('dueno-org', sesion)).send({ pin: '4321' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('PANEL_SESSION_REQUIRED')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })
})

describe('«Actividad» trae sólo lo de esta organización', () => {
  it('los eventos sin sucursal entran sólo si son de esta organización (antes entraban los de cualquier otra)', async () => {
    const res = await request(app()).get(`${BASE}/admin-b/activity`).set(como('dueno-org'))

    expect(res.status).toBe(200)
    expect(prismaMock.activityLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          entity: 'Staff',
          entityId: 'admin-b',
          OR: [
            { organizationId: ORG },
            { organizationId: null, venueId: { in: [VA, VB] } },
            { organizationId: null, venueId: null, data: { path: ['orgId'], equals: ORG } },
            { organizationId: null, venueId: null, data: { path: ['organizationId'], equals: ORG } },
          ],
        },
      }),
    )
  })
})

describe('🔴 rango: a un superadmin sólo lo cambia otro superadmin', () => {
  it.each([
    ['PIN', 'pin', { pin: '4321' }],
    ['puesto', 'role', { role: 'CASHIER' }],
    ['estado', 'status', { active: false }],
  ])('la dueña de la organización no le cambia el %s a un superadmin que trabaja en su organización → 403', async (_n, ruta, body) => {
    const res = await request(app()).patch(`${BASE}/super-en-org/${ruta}`).set(como('dueno-org')).send(body)

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('tampoco le prende las fichas a quien tiene una ficha de superadmin APAGADA (le devolvería el rango)', async () => {
    const res = await request(app()).patch(`${BASE}/ex-super-en-org/status`).set(como('dueno-org')).send({ active: true })

    expect(res.status).toBe(403)
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('con alguien que no es de la organización dice 404, no su rango', async () => {
    const res = await request(app()).patch(`${BASE}/super-1/pin`).set(como('dueno-org')).send({ pin: '4321' })

    expect(res.status).toBe(404)
  })

  it('otro superadmin sí', async () => {
    const res = await request(app()).patch(`${BASE}/super-en-org/pin`).set(como('super-1')).send({ pin: '4321' })

    expect(res.status).toBe(200)
  })

  // hz:4f44541a:D1 (Codex r4): si SOPORTE asciende a la persona a SUPERADMIN justo mientras la dueña guarda «Desactivar», la
  // revisión de rango ya pasó; la escritura misma no toca fichas SUPERADMIN, así que la ficha recién ascendida queda prendida.
  // Desde hz:4f44541a:D9 el candado cubre esto: con una ficha SUPERADMIN la dueña recibe el 403 (abajo) y se escriben
  // exactamente las fichas revisadas.
  it('el «Desactivar» de la dueña escribe exactamente las fichas de la organización que revisó', async () => {
    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany.mock.calls[0][0]).toEqual({
      where: { id: { in: [`sv-admin-b-${VB}`] } },
      // Quita también la marca de «suspendida por cupo» (Codex r5 de D9): si no, volver a un plan de pago le devolvía el acceso.
      data: { active: false, deactivatedBySeatCap: false },
    })
  })

  it('el de un superadmin cambia todas las fichas de la organización, también la de superadmin', async () => {
    const res = await request(app()).patch(`${BASE}/ex-super-en-org/status`).set(como('super-1')).send({ active: true })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany.mock.calls[0][0].where).toEqual({
      id: { in: [`sv-ex-super-en-org-${VA}`, `sv-ex-super-en-org-${VB}`] },
    })
  })
})

// hz:4f44541a:D9 (Codex r6 de D1 y r1 de D9): la puerta lee membresía y rango ANTES de escribir. Si SOPORTE asciende la ficha B a
// SUPERADMIN entre la puerta y la escritura, el filtro de D1 apagaba A y dejaba B prendida: una baja a medias que no sale de
// ningún orden (dueña antes: las dos apagadas; soporte antes: 403). Ahora la ruta toma membresía y fichas con candado y vuelve
// a mirar con ELLAS.
describe('🔴 «Desactivar» con candado: soporte cambia a la persona justo mientras la dueña guarda (hz:4f44541a:D9)', () => {
  it('si al tomar el candado alguna ficha ya es SUPERADMIN → 403, en español, y no escribe ninguna ficha', async () => {
    // La puerta (findFirst sobre FICHAS) no la vio: soporte la ascendió después.
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(
      fichasTomadas([
        { id: 'sv-a', role: 'ADMIN' },
        { id: 'sv-b', role: 'SUPERADMIN' },
      ]),
    )

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('si al tomar el candado SOPORTE ya la sacó de la organización → 404, como la puerta, y no prende ninguna ficha', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any, ...valores: any[]) =>
      esCandadoDeMembresia(sql) ? Promise.resolve([{ isActive: false }]) : candadosDeLaTabla(sql, ...valores),
    )

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: true })

    expect(res.status).toBe(404)
    expect(res.body.message).toBe('Esta persona ya no es parte de este negocio.')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  it('una ficha que SOPORTE crea después del candado no se toca: se escriben sólo las fichas tomadas', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(fichasTomadas([{ id: 'sv-a', role: 'ADMIN' }]))

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany.mock.calls[0][0].where).toEqual({ id: { in: ['sv-a'] } })
  })

  it('toma la membresía y luego las fichas de la organización, en orden, dentro de la transacción y antes de escribir', async () => {
    const pasos: string[] = []
    let enTransaccion = false
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (cb: any) => {
      enTransaccion = true
      try {
        return await cb(prismaMock)
      } finally {
        enTransaccion = false
      }
    })
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any, ...valores: any[]) => {
      if (esCandadoDeMembresia(sql)) pasos.push(`${enTransaccion ? 'membresía' : 'membresía FUERA'} ${valores.join(',')}`)
      if (esCandadoDeFichas(sql)) {
        pasos.push(`${enTransaccion ? 'fichas' : 'fichas FUERA'} ${valores[0]} ${valores[1]}`)
        expect(sql.join('?')).toMatch(
          /FROM "StaffVenue" sv\s+JOIN "Venue" v ON v\.id = sv\."venueId"\s+WHERE sv\."staffId" = \? AND v\."organizationId" = \?\s+ORDER BY sv\.id\s+FOR UPDATE OF sv/,
        )
      }
      return candadosDeLaTabla(sql, ...valores)
    })
    prismaMock.staffVenue.updateMany.mockImplementation((() => {
      pasos.push(enTransaccion ? 'escribe' : 'escribe FUERA')
      return Promise.resolve({ count: 1 })
    }) as any)

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    // La segunda lectura confirma que no apareció otra ficha mientras esperaba el candado.
    expect(pasos).toEqual([`membresía admin-b,${ORG}`, `fichas admin-b ${ORG}`, `fichas admin-b ${ORG}`, 'escribe'])
  })

  // Codex r2 de D9, #1 y #2: PERSONA acepta una invitación «a todas las sucursales» (o SOPORTE duplica una tienda con ella) mientras
  // la dueña desactiva. La primera lectura esperó por la ficha A y no veía la B que esa otra operación creó: quedaban A apagada y B
  // prendida. Una lectura nueva, después de esperar, ve todo lo que la otra guardó.
  it('vuelve a leer las fichas hasta que no aparezca otra: la que se creó mientras esperaba también se apaga', async () => {
    let lecturas = 0
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any, ...valores: any[]) => {
      if (!esCandadoDeFichas(sql)) return candadosDeLaTabla(sql, ...valores)
      lecturas += 1
      return Promise.resolve(
        lecturas === 1
          ? [{ id: 'sv-a', role: 'ADMIN' }]
          : [
              { id: 'sv-a', role: 'ADMIN' },
              { id: 'sv-c', role: 'CASHIER' },
            ],
      )
    })

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    expect(lecturas).toBe(3)
    expect(prismaMock.staffVenue.updateMany.mock.calls[0][0].where).toEqual({ id: { in: ['sv-a', 'sv-c'] } })
  })

  it('el rango se mira con la ÚLTIMA lectura: si la ficha nueva es SUPERADMIN → 403 y no escribe', async () => {
    let lecturas = 0
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any, ...valores: any[]) => {
      if (!esCandadoDeFichas(sql)) return candadosDeLaTabla(sql, ...valores)
      lecturas += 1
      return Promise.resolve(
        lecturas === 1
          ? [{ id: 'sv-a', role: 'ADMIN' }]
          : [
              { id: 'sv-a', role: 'ADMIN' },
              { id: 'sv-c', role: 'SUPERADMIN' },
            ],
      )
    })

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(403)
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  // Codex r2 de D9, #3: «Eliminar mi cuenta» (y la baja del equipo del CRM) toma primero la ficha y luego la membresía; «Desactivar»,
  // al revés. Si Postgres elige a «Desactivar» como víctima del bloqueo mutuo, se repite entera en vez de darle un error a la dueña.
  it('si Postgres la elige como víctima de un bloqueo mutuo, la repite entera y la dueña ve el resultado normal', async () => {
    const deFabrica = (prismaMock.$transaction as jest.Mock).getMockImplementation()
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error('deadlock'), { code: '40P01' })),
    )
    if (deFabrica) (prismaMock.$transaction as jest.Mock).mockImplementationOnce(deFabrica)

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledTimes(1)
  })

  it('un superadmin de la sesión sí la desactiva aunque ya sea SUPERADMIN, y cambia todas sus fichas', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(
      fichasTomadas([
        { id: 'sv-a', role: 'ADMIN' },
        { id: 'sv-b', role: 'SUPERADMIN' },
      ]),
    )

    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('super-1')).send({ active: false })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany.mock.calls[0][0].where).toEqual({ id: { in: ['sv-a', 'sv-b'] } })
  })
})

describe('🔴 quien ya no es de la organización (soporte lo sacó) no se cambia ni se lee desde aquí (Codex r2 de D4)', () => {
  it.each([
    ['PIN', 'pin', { pin: '4321' }],
    ['puesto', 'role', { role: 'CASHIER' }],
    ['estado', 'status', { active: true }],
    ['ID interno', 'employee-code', { employeeCode: 'E-9' }],
    ['sucursales', 'venues', { venueIds: [VB] }],
  ])('%s → 404, como en la lista, en español y nada escrito', async (_n, ruta, body) => {
    const res = await request(app()).patch(`${BASE}/ex-miembro/${ruta}`).set(como('dueno-org')).send(body)

    expect(res.status).toBe(404)
    expect(res.body.message).toBe('Esta persona ya no es parte de este negocio.')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    expect(prismaMock.staff.update).not.toHaveBeenCalled()
  })

  it('enlace de contraseña → 404 sin mandar nada', async () => {
    const res = await request(app()).post(`${BASE}/ex-miembro/reset-password`).set(como('dueno-org'))

    expect(res.status).toBe(404)
    expect(organizationDashboardService.resetUserPassword).not.toHaveBeenCalled()
  })

  it('«Actividad» → 404 sin leer la bitácora', async () => {
    const res = await request(app()).get(`${BASE}/ex-miembro/activity`).set(como('dueno-org'))

    expect(res.status).toBe(404)
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled()
  })
})

describe('🔴 rango también en sucursales e ID interno (Codex r2 de D4)', () => {
  it('la dueña de la organización no le cambia el ID interno a un superadmin → 403', async () => {
    const res = await request(app()).patch(`${BASE}/super-en-org/employee-code`).set(como('dueno-org')).send({ employeeCode: 'E-1' })

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(prismaMock.staff.update).not.toHaveBeenCalled()
  })

  it('ni le manda el enlace de contraseña → 403, sin mandar nada', async () => {
    const res = await request(app()).post(`${BASE}/super-en-org/reset-password`).set(como('dueno-org'))

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(organizationDashboardService.resetUserPassword).not.toHaveBeenCalled()
  })

  it('leer su «Actividad» sí se puede (el rango es para cambiar, no para ver)', async () => {
    const res = await request(app()).get(`${BASE}/super-en-org/activity`).set(como('dueno-org'))

    expect(res.status).toBe(200)
  })

  // Codex r4 #1: «Puesto», «Sucursales» y «Dar acceso» deciden por la sesión de superadmin (la sesión dice SUPERADMIN y la
  // base lo confirma). El rango usa la misma regla; si no, este paso lo dejaba pasar y «Sucursales» lo frenaba después.
  it.each([
    ['ID interno', 'employee-code', { employeeCode: 'E-1' }],
    ['sucursales', 'venues', { venueIds: [VB] }],
  ])(
    'un superadmin que entró con su ficha de tienda cuenta como dueña: %s de otro superadmin → 403 (entra como superadmin)',
    async (_n, ruta, body) => {
      const res = await request(app()).patch(`${BASE}/super-en-org/${ruta}`).set(como('super-y-duena')).send(body)

      expect(res.status).toBe(403)
      expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
      expect(prismaMock.staff.update).not.toHaveBeenCalled()
      expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    },
  )

  it('HEAD de «Actividad» es lectura, como GET (Codex r4)', async () => {
    const res = await request(app()).head(`${BASE}/super-en-org/activity`).set(como('dueno-org'))

    expect(res.status).toBe(200)
  })

  it('ni le quita o le da sucursales → 403', async () => {
    const res = await request(app())
      .patch(`${BASE}/super-en-org/venues`)
      .set(como('dueno-org'))
      .send({ venueIds: [VB] })

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })
})

describe('🔴 el PIN ya no viaja en la lista de «Usuarios»: sólo sale con «Mostrar», y queda en la bitácora (hz:4f44541a:D2)', () => {
  const MOSTRAR = (staffId: string, venueId: string) => `${BASE}/${staffId}/venues/${venueId}/pin/mostrar`

  it.each(['dueno-org', 'super-1'])('la lista no trae ningún PIN en claro, tampoco para %s', async quien => {
    const res = await request(app()).get(BASE).set(como(quien))

    expect(res.status).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain('5555')
    expect(res.body.data[0].venues[0].pin).toBe('••••')
  })

  it('quien no tiene PIN sigue llegando con pin null (la pantalla dice «sin PIN»)', async () => {
    prismaMock.staffOrganization.findMany.mockResolvedValueOnce([
      {
        role: 'MEMBER',
        staff: {
          id: 'admin-b',
          firstName: 'Ana',
          lastName: 'B',
          email: 'ana@ejemplo.com',
          phone: null,
          photoUrl: null,
          employeeCode: null,
          active: true,
          venues: [{ id: 'sv-admin-b', role: 'ADMIN', active: true, pin: null, venue: { id: VB, name: 'Tienda B', slug: 'b' } }],
        },
      },
    ] as any)

    const res = await request(app()).get(BASE).set(como('dueno-org'))

    expect(res.body.data[0].venues[0].pin).toBeNull()
  })

  it('la dueña de la organización toca «Mostrar»: ve el PIN de ESA sucursal y queda quién, a quién y dónde', async () => {
    const res = await request(app()).post(MOSTRAR('admin-b', VB)).set(como('dueno-org'))

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ pin: '5555' })
    // Fila «clasificada»: autor y organización que la base no deja borrar (Codex r1 #4).
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: ORG,
        actorType: 'HUMAN',
        staffId: 'dueno-org',
        actorStaffId: 'dueno-org',
        venueId: VB,
        action: 'PIN_REVEALED',
        entity: 'Staff',
        entityId: 'admin-b',
        data: expect.objectContaining({ orgId: ORG, venueId: VB }),
      }),
    })
  })

  it('🔴 si la bitácora no se guarda, NO sale el PIN (Codex p1 #4)', async () => {
    ;(prismaMock.activityLog.create as jest.Mock).mockRejectedValueOnce(new Error('la base no contestó'))

    const res = await request(app()).post(MOSTRAR('admin-b', VB)).set(como('dueno-org'))

    expect(res.status).toBe(500)
    expect(JSON.stringify(res.body)).not.toContain('5555')
  })

  it('la misma lectura del PIN vuelve a exigir que siga en la organización y sin ficha de superadmin (Codex p1 #5)', async () => {
    await request(app()).post(MOSTRAR('admin-b', VB)).set(como('dueno-org'))

    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          staffId: 'admin-b',
          venueId: VB,
          venue: { organizationId: ORG },
          staff: {
            organizations: { some: { organizationId: ORG, isActive: true } },
            venues: { none: { role: 'SUPERADMIN' } },
          },
        },
      }),
    )
  })

  it('sin PIN en esa sucursal contesta pin null y no deja «PIN_REVEALED» (no se enseñó nada)', async () => {
    const deLaTabla = prismaMock.staffVenue.findFirst.getMockImplementation()!
    prismaMock.staffVenue.findFirst.mockImplementation(((args: any) =>
      args?.where?.staff ? Promise.resolve({ pin: null, venue: { name: 'Tienda B' } }) : deLaTabla(args)) as any)

    const res = await request(app()).post(MOSTRAR('admin-b', VB)).set(como('super-1'))

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ pin: null })
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('soporte de Avoqado (superadmin de verdad) también puede, y también queda en la bitácora', async () => {
    const res = await request(app()).post(MOSTRAR('admin-b', VB)).set(como('super-1'))

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ pin: '5555' })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'PIN_REVEALED', staffId: 'super-1' }),
    })
  })

  it('una sucursal de OTRA organización → 404, sin enseñar nada ni dejar «PIN_REVEALED»', async () => {
    const res = await request(app()).post(MOSTRAR('admin-b', 'venue-plataforma')).set(como('dueno-org'))

    expect(res.status).toBe(404)
    expect(res.body.data).toBeUndefined()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('una sucursal de la organización donde la persona no tiene ficha → 404', async () => {
    const res = await request(app()).post(MOSTRAR('admin-b', VA)).set(como('dueno-org'))

    expect(res.status).toBe(404)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('el PIN de alguien de rango mayor (superadmin) no se muestra → 403', async () => {
    const res = await request(app()).post(MOSTRAR('super-en-org', VA)).set(como('dueno-org'))

    expect(res.status).toBe(403)
    expect(res.body.message).toBe('No puedes cambiar a alguien con un rol mayor al tuyo.')
    expect(res.body.data).toBeUndefined()
  })

  it('quien ya no es de la organización → 404 (como la lista)', async () => {
    const res = await request(app()).post(MOSTRAR('ex-miembro', VB)).set(como('dueno-org'))

    expect(res.status).toBe(404)
  })

  it.each([
    ['la TPV', { terminalSerialNumber: 'AVQD-0001' }],
    ['el POS', { origen: 'POS' }],
  ])('desde una sesión de caja (%s) → 403 PANEL_SESSION_REQUIRED, sin PIN', async (_n, sesion) => {
    const res = await request(app()).post(MOSTRAR('admin-b', VB)).set(como('dueno-org', sesion))

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('PANEL_SESSION_REQUIRED')
    expect(res.body.data).toBeUndefined()
  })
})

// hz:6aeee04e:D1 — prender a alguien en toda la organización, o darle sucursales, ocupa un lugar del plan en cada sucursal
// donde no estaba activa. Con una llena: 403 SEAT_CAP_REACHED y no se escribe nada.
describe('el tope de usuarios del plan, desde «Usuarios» de la organización', () => {
  const tiendaBEnGratis = () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: VA }] as any) // A con plan de pago; B en Gratis
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 2 } }] as any) // B: 2 de 2
    prismaMock.invitation.groupBy.mockResolvedValue([] as any)
  }
  const candadoDelTope = () =>
    (prismaMock.$queryRaw as jest.Mock).mock.calls.find(([sql]) => Array.isArray(sql) && sql.join('?').includes('pg_advisory_xact_lock'))

  it('«Activar» a quien está apagado en una tienda llena → 403 SEAT_CAP_REACHED y no prende ninguna ficha', async () => {
    tiendaBEnGratis()
    const res = await request(app()).patch(`${BASE}/ex-super-en-org/status`).set(como('super-1')).send({ active: true })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SEAT_CAP_REACHED')
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    expect(candadoDelTope()?.slice(1)).toEqual([[`seat-cap:${VA}`, `seat-cap:${VB}`]]) // donde tiene fichas apagadas
    expect(prismaMock.staffVenue.groupBy).toHaveBeenCalled() // y sólo cuenta B (A tiene plan; la de superadmin no cuenta)
  })

  it('el candado del tope va ANTES de apartar las fichas (orden de los demás: no se traba con dar sucursales; Codex r1 #5)', async () => {
    tiendaBEnGratis()
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 1 } }] as any)
    await request(app()).patch(`${BASE}/ex-super-en-org/status`).set(como('super-1')).send({ active: true })

    const llamadas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([sql]) => sql)
    const tope = llamadas.findIndex(sql => Array.isArray(sql) && sql.join('?').includes('pg_advisory_xact_lock'))
    const fichas = llamadas.findIndex(esCandadoDeFichas)
    const membresia = llamadas.findIndex(esCandadoDeMembresia)
    expect(membresia).toBeLessThan(tope)
    expect(tope).toBeLessThan(fichas)
  })

  it('regresión: con lugar libre sí lo prende', async () => {
    tiendaBEnGratis()
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: VB, _count: { _all: 1 } }] as any)
    const res = await request(app()).patch(`${BASE}/ex-super-en-org/status`).set(como('super-1')).send({ active: true })

    expect(res.status).toBe(200)
    expect(prismaMock.staffVenue.updateMany).toHaveBeenCalled()
  })

  it('regresión: «Desactivar» nunca cuenta el tope', async () => {
    tiendaBEnGratis()
    const res = await request(app()).patch(`${BASE}/admin-b/status`).set(como('dueno-org')).send({ active: false })

    expect(res.status).toBe(200)
    expect(candadoDelTope()).toBeUndefined()
  })

  it('darle una tienda llena → 403 SEAT_CAP_REACHED y no se le da', async () => {
    tiendaBEnGratis()
    const res = await request(app())
      .patch(`${BASE}/dueno-suc/venues`)
      .set(como('dueno-org'))
      .send({ venueIds: [VA, VB] })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('SEAT_CAP_REACHED')
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
    expect(candadoDelTope()?.slice(1)).toEqual([[`seat-cap:${VB}`]])
  })
})
