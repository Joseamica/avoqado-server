/**
 * Las dos puertas del panel de varios negocios, montadas como en la app (`dashboard.routes`): quién entra, qué sucursales suma y qué
 * pasa si pide una ajena. La base es una en miniatura que filtra con las condiciones de cada consulta: perder una se nota.
 */
import express from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

let sesion: Record<string, unknown>
/** Toda cifra del panel sale de aquí. */
const leerVentas = jest.fn()
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  ...jest.requireActual('@/middlewares/authenticateToken.middleware'),
  authenticateTokenMiddleware: (req: any, _res: unknown, next: () => void) => {
    req.authContext = sesion
    next()
  },
}))
/** Las sucursales con plan Pro. */
const mockEnPro = new Set<string>()
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venuesWithFeatureAccess: async () => mockEnPro,
}))

import dashboardRouter from '@/routes/dashboard.routes'

const A = 'org-a'
const B = 'org-b'
const VENUES = [
  { id: 'a1', organizationId: A },
  { id: 'a2', organizationId: A },
  { id: 'b1', organizationId: B },
  { id: 'b2', organizationId: B },
].map(v => ({
  ...v,
  name: v.id,
  slug: v.id,
  organization: { name: v.organizationId },
  // `a2`, en otra zona y otra moneda: con `a1` empatan, y el orden decidiría cuál va primero.
  timezone: v.id === 'a2' ? 'America/Tijuana' : 'America/Mexico_City',
  currency: v.id === 'a2' ? 'USD' : 'MXN',
  status: 'ACTIVE',
}))
const orgDe = (venueId: string) => VENUES.find(v => v.id === venueId)!.organizationId

interface Persona {
  organizaciones: { organizationId: string; role: string }[]
  fichas: { venueId: string; role: string }[]
}
/** Las cuatro personas de la prueba; las filas que hay aquí son las activas. */
let personas: Record<string, Persona>

beforeEach(() => {
  VENUES.forEach(v => (v.status = 'ACTIVE'))
  personas = {
    // Dueña de A; mesera en B.
    duena: {
      organizaciones: [
        { organizationId: A, role: 'OWNER' },
        { organizationId: B, role: 'MEMBER' },
      ],
      fichas: [
        { venueId: 'a1', role: 'OWNER' },
        { venueId: 'b1', role: 'WAITER' },
      ],
    },
    // Dueña sólo por su ficha: sin fila en la organización.
    porFicha: { organizaciones: [], fichas: [{ venueId: 'b1', role: 'OWNER' }] },
    gerente: { organizaciones: [{ organizationId: A, role: 'MEMBER' }], fichas: [{ venueId: 'a1', role: 'MANAGER' }] },
    superadmin: { organizaciones: [], fichas: [{ venueId: 'a1', role: 'SUPERADMIN' }] },
  }
  sesion = { userId: 'duena', orgId: A, venueId: 'a1', role: 'OWNER' }

  const p = prismaMock as any
  p.$queryRawUnsafe = leerVentas
  p.staff.findUnique.mockImplementation(async ({ where }: any) => {
    const persona = personas[where.id]
    if (!persona || where.active !== true) return null
    return {
      organizations: persona.organizaciones,
      venues: persona.fichas.map(f => ({ ...f, venue: { organizationId: orgDe(f.venueId) } })),
    }
  })
  p.staffOrganization.findFirst.mockImplementation(
    async ({ where }: any) =>
      personas[where.staffId]?.organizaciones.find(o => o.organizationId === where.organizationId && o.role === where.role) ?? null,
  )
  p.staffVenue.findFirst.mockImplementation(
    async ({ where }: any) =>
      personas[where.staffId]?.fichas.find(
        f => f.role === where.role && (!where.venue || orgDe(f.venueId) === where.venue.organizationId),
      ) ?? null,
  )
  p.venue.findMany.mockImplementation(async ({ where }: any) => {
    const [quien] = where.AND ?? [where]
    const casa = (v: (typeof VENUES)[number], c: any) =>
      c.id ? c.id.in.includes(v.id) : (c.organizationId.in ?? [c.organizationId]).includes(v.organizationId)
    return VENUES.filter(v => (quien.OR ?? [quien]).some((c: any) => casa(v, c)))
  })
  mockEnPro.clear()
  p.venueRolePermission.findMany.mockResolvedValue([]) // todos los puestos, de fábrica
  p.venueModule.findMany.mockResolvedValue([])
  p.organizationModule.findMany.mockResolvedValue([])
  leerVentas.mockReset().mockResolvedValue([])
})

const app = express()
app.use(dashboardRouter)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err.statusCode ?? 500).json({ message: err.message })
})

const MIS_NEGOCIOS = '/my-businesses/overview'
const ver = (url: string) => request(app).get(url)
const sucursales = (res: request.Response) => res.body.data.venues.map((v: { venueId: string }) => v.venueId)
/** Se rechaza sin haber leído una sola venta. */
const sinCifras = async (url: string, status = 403) => {
  leerVentas.mockClear()
  const res = await ver(url)
  expect([url, res.status, res.body.data]).toEqual([url, status, undefined])
  expect(leerVentas).not.toHaveBeenCalled()
}

it('venueIds acota; uno que no es suyo: 403 y ninguna cifra', async () => {
  const todas = await ver(MIS_NEGOCIOS)
  expect(todas.status).toBe(200)
  expect(todas.body).toMatchObject({ success: true, data: { period: { kind: 'today' }, venuesTotal: 2, topProducts: null } })
  expect(sucursales(todas)).toEqual(['a1', 'a2'])

  expect(sucursales(await ver(`${MIS_NEGOCIOS}?venueIds=a2`))).toEqual(['a2'])
  expect(sucursales(await ver(`${MIS_NEGOCIOS}?venueIds=a2,a1,a2`))).toEqual(['a1', 'a2'])
  expect(sucursales(await ver(`/organizations/${A}/panel?venueIds=a2`))).toEqual(['a2'])

  // Donde es mesera, una que no existe, y la suya junto con una ajena.
  for (const ids of ['b1', 'no-existe', 'a1,b2']) {
    await sinCifras(`${MIS_NEGOCIOS}?venueIds=${ids}`)
    await sinCifras(`/organizations/${A}/panel?venueIds=${ids}`)
  }
  sesion = { userId: 'superadmin', orgId: A, venueId: 'a1', role: 'SUPERADMIN' }
  await sinCifras(`/organizations/${A}/panel?venueIds=b1`)
})

it('venueIds repetidas o en otro orden: la misma respuesta, no un 403', async () => {
  for (const url of [MIS_NEGOCIOS, `/organizations/${A}/panel`]) {
    const [normal, ...otras] = await Promise.all(
      ['a1,a2', 'a2,a1', 'a2,a1,a2', ' a1 ,a1,,a2'].map(ids => ver(url).query({ venueIds: ids })),
    )
    expect(normal.body.data).toMatchObject({ venuesTotal: 2, totals: [{ currency: 'MXN' }, { currency: 'USD' }] })
    for (const otra of otras) {
      expect(otra.status).toBe(200)
      expect({ ...otra.body.data, asOf: '' }).toEqual({ ...normal.body.data, asOf: '' })
    }
  }
})

it('venueOptions: todas las que puede elegir, con filtro o sin él, también la cerrada sin ventas; nunca una ajena', async () => {
  VENUES[1].status = 'CLOSED'
  const opcion = (venueId: string, closed = false) => ({ venueId, name: venueId, organizationName: orgDe(venueId), closed })
  const opciones = async (url: string) => (await ver(url)).body.data.venueOptions
  for (const url of [MIS_NEGOCIOS, `/organizations/${A}/panel`]) {
    expect(sucursales(await ver(url))).toEqual(['a1'])
    for (const consulta of ['', '?venueIds=a1', '?venueIds=a2', '?period=custom&from=2026-11-01&to=2026-11-30&venueIds=a1']) {
      expect([url + consulta, await opciones(url + consulta)]).toEqual([url + consulta, [opcion('a1'), opcion('a2', true)]])
    }
  }

  // ADMIN de A, que no tiene Pro, y dueña de B: de A, ni el nombre.
  personas.duena = {
    organizaciones: [
      { organizationId: A, role: 'ADMIN' },
      { organizationId: B, role: 'OWNER' },
    ],
    fichas: [
      { venueId: 'a1', role: 'ADMIN' },
      { venueId: 'b1', role: 'OWNER' },
    ],
  }
  for (const url of [MIS_NEGOCIOS, `/organizations/${B}/panel`, `${MIS_NEGOCIOS}?venueIds=b2`]) {
    expect(await opciones(url)).toEqual([opcion('b1'), opcion('b2')])
  }
  // Con Pro, en la suya de A ya veía reportes: sale junto con las propias. La otra de A, no; ni en la pantalla de B.
  mockEnPro.add('a1')
  expect((await ver(MIS_NEGOCIOS)).body.data).toMatchObject({ managed: ['a1'], venuesTotal: 3 })
  expect(await opciones(MIS_NEGOCIOS)).toEqual([opcion('a1'), opcion('b1'), opcion('b2')])
  expect(await opciones(`/organizations/${B}/panel`)).toEqual([opcion('b1'), opcion('b2')])
  await sinCifras(`${MIS_NEGOCIOS}?venueIds=a2`)
  await sinCifras(`/organizations/${B}/panel?venueIds=a1`)
})

it('sesión de POS, de terminal, de soporte y «Ver como»: 403 en my-businesses', async () => {
  for (const otra of [
    { origen: 'POS' },
    { terminalSerialNumber: 'SERIE-1' },
    { venueId: 'support-personal' },
    { isImpersonating: true, realUserId: 'superadmin' },
  ]) {
    sesion = { userId: 'duena', orgId: A, venueId: 'a1', role: 'OWNER', ...otra }
    await sinCifras(MIS_NEGOCIOS)
  }
})

it('/organizations/:orgId/panel: entra el dueño por ficha sin fila de organización; el SUPERADMIN ve todas', async () => {
  sesion = { userId: 'porFicha', orgId: B, venueId: 'b1', role: 'OWNER' }
  const porFicha = await ver(`/organizations/${B}/panel`)
  expect(porFicha.status).toBe(200)
  expect(sucursales(porFicha)).toEqual(['b1']) // sólo la suya
  await sinCifras(`/organizations/${A}/panel`)

  sesion = { userId: 'superadmin', orgId: A, venueId: 'a1', role: 'SUPERADMIN' }
  expect(sucursales(await ver(`/organizations/${B}/panel`))).toEqual(['b1', 'b2'])

  // El token dice SUPERADMIN y la base que ya no: no entra.
  personas.superadmin.fichas = []
  await sinCifras(`/organizations/${B}/panel`)

  // La dueña de A no ve B por ser mesera ahí, ni un gerente ve A.
  sesion = { userId: 'duena', orgId: A, venueId: 'a1', role: 'OWNER' }
  expect(sucursales(await ver(`/organizations/${A}/panel`))).toEqual(['a1', 'a2'])
  await sinCifras(`/organizations/${B}/panel`)
  sesion = { userId: 'gerente', orgId: A, venueId: 'a1', role: 'MANAGER' }
  await sinCifras(`/organizations/${A}/panel`)
})

it('la dueña de la organización sin ninguna ficha OWNER: 403 en /organizations/:orgId/panel', async () => {
  // A propósito: el DASHBOARD tampoco la deja llegar. Si se abre algún día, el cambio va en `sucursalesDelDueno`.
  for (const fichas of [[], [{ venueId: 'a1', role: 'ADMIN' }]]) {
    personas.duena.fichas = fichas
    await sinCifras(`/organizations/${A}/panel`)
    // `checkOwnerAccess` sí la deja pasar: quien contesta es el panel.
    expect((await ver(`/organizations/${A}/panel`)).body.message).toBe('Sólo el dueño puede ver el panel de sus negocios')
  }
})

it('la sesión de POS de un dueño lee /organizations/:orgId/panel, y my-businesses no', async () => {
  // A propósito: es la puerta de hoy de las rutas de organización.
  sesion = { userId: 'duena', orgId: A, venueId: 'a1', role: 'OWNER', origen: 'POS' }
  expect(sucursales(await ver(`/organizations/${A}/panel`))).toEqual(['a1', 'a2'])
  await sinCifras(MIS_NEGOCIOS)
})

it('la dueña de dos negocios ve en cada uno sólo lo suyo, y juntos los dos', async () => {
  personas.duena.organizaciones[1].role = 'OWNER'
  expect(sucursales(await ver(MIS_NEGOCIOS))).toEqual(['a1', 'a2', 'b1', 'b2'])
  expect(sucursales(await ver(`/organizations/${B}/panel`))).toEqual(['b1', 'b2'])
  // Suya, pero de otro negocio que el de la dirección.
  await sinCifras(`/organizations/${B}/panel?venueIds=a1`)
})

it('quien dejó de ser dueño recibe 403 con el mismo token', async () => {
  expect((await ver(MIS_NEGOCIOS)).status).toBe(200)
  expect((await ver(`/organizations/${A}/panel`)).status).toBe(200)
  personas.duena = { organizaciones: [{ organizationId: A, role: 'MEMBER' }], fichas: [{ venueId: 'a1', role: 'ADMIN' }] }
  await sinCifras(MIS_NEGOCIOS)
  await sinCifras(`/organizations/${A}/panel`)
})

it('period inválido, o custom sin fechas: 400', async () => {
  for (const mala of [
    'period=week',
    'period=today&period=yesterday',
    'period=custom',
    'period=custom&from=2026-12-01',
    'period=custom&from=01/12/2026&to=2026-12-02',
    'period=custom&from=2026-02-30&to=2026-03-01',
    'period=custom&from=2026-12-02&to=2026-12-01',
    'period=custom&from=2024-01-01&to=2026-01-01',
    'period=custom&from=2999-01-01&to=2999-01-02',
    'venueIds=',
    'venueIds=,,',
    `venueIds=${Array.from({ length: 501 }, (_, i) => `v${i}`).join(',')}`,
  ]) {
    await sinCifras(`${MIS_NEGOCIOS}?${mala}`, 400)
    await sinCifras(`/organizations/${A}/panel?${mala}`, 400)
  }
  const buena = await ver(`${MIS_NEGOCIOS}?period=custom&from=2026-11-01&to=2026-11-30`)
  expect(buena.body.data.period).toMatchObject({ kind: 'custom', from: '2026-11-01', to: '2026-11-30' })
  expect(buena.body.data).not.toHaveProperty('alerts')
})

it('si no se pudo leer ninguna sucursal: 503, nunca un total de $0', async () => {
  leerVentas.mockRejectedValue(new Error('conexión perdida'))
  for (const url of [MIS_NEGOCIOS, `/organizations/${A}/panel`]) {
    const res = await ver(url)
    expect([res.status, res.body.data]).toEqual([503, undefined])
  }
})
