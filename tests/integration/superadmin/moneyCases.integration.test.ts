/**
 * Casos de dinero (hz:38974bf4:D2) — SUPERADMIN: listar y cerrar, por HTTP real contra Postgres real.
 *
 * Los casos de este archivo llevan una categoría propia (`ZTEST_<sufijo>`) y es lo único que se borra. Los conteos `total` y
 * `vencidos` son globales (casos abiertos de toda la base), así que se miden como DIFERENCIA contra una foto previa.
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'superadmin/moneyCases' --ci
 */
import { Prisma, StaffRole } from '@prisma/client'
import jwt from 'jsonwebtoken'
import app from '@/app'
import { startApiServer, api } from '@tests/__helpers__/apiServer'
import { createSession } from '@/services/auth/session.service'
import prisma from '@/utils/prismaClient'

// La bitácora de verdad (el setup de integración la reemplaza por un doble): aquí se comprueba el asiento en la tabla.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

jest.setTimeout(120_000)

const suffix = `mc${Date.now()}`
const CATEGORY = `ZTEST_${suffix}`
const BASE = '/api/v1/superadmin/money-cases'
const DIA = 24 * 60 * 60 * 1000

const creado = { staff: [] as string[], venues: [] as string[], orgs: [] as string[] }
let superToken = ''
let ownerToken = ''
let superId = ''
let otroSuperToken = ''
let venueId = ''
let n = 0

// Con su sesión guardada, como la real (hz:4c6cc82a:D1).
const firmar = async (staffId: string, org: string, venue: string, role: StaffRole) => {
  const { id: sid } = await createSession({ staffId, venueId: venue, authMethod: 'PASSWORD' })
  return jwt.sign({ sub: staffId, orgId: org, venueId: venue, role, sid }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '30m' })
}

const sembrar = async (over: Partial<Prisma.MoneyAnomalyUncheckedCreateInput> = {}) =>
  prisma.moneyAnomaly.create({
    data: {
      category: CATEGORY,
      stripeEventId: `${suffix}-${++n}`,
      expectedState: {},
      observedState: {},
      venueId,
      amount: new Prisma.Decimal('100.00'),
      ...over,
    },
  })

const get = (qs = '', token = superToken) => api().get(`${BASE}${qs}`).set('Authorization', `Bearer ${token}`)
const cerrar = (id: string, body: object, token = superToken) =>
  api().post(`${BASE}/${id}/cerrar`).set('Authorization', `Bearer ${token}`).send(body)
const mios = (casos: any[]) => casos.filter(c => c.category === CATEGORY)

/** Recorre todas las páginas de una lista con ese límite; falla si el cursor no termina. */
async function todas(qs: string, limit: number) {
  const ids: string[] = []
  let cursor: string | null = null
  for (let i = 0; i < 200; i++) {
    const res: any = await get(`?${qs}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    expect(res.status).toBe(200)
    ids.push(...res.body.data.casos.map((c: any) => c.id))
    cursor = res.body.data.nextCursor
    if (!cursor) return ids
  }
  throw new Error('el cursor no termina')
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: `Org ${suffix}`, email: `org-${suffix}@test.mx`, phone: '5555555555' } })
  creado.orgs.push(org.id)
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Venue ${suffix}`, slug: `venue-${suffix}` } })
  creado.venues.push(venue.id)
  venueId = venue.id
  const mk = (email: string, firstName: string) =>
    prisma.staff.create({ data: { email: `${email}-${suffix}@test.mx`, firstName, lastName: 'Casos', emailVerified: true } })
  const [superadmin, otro, owner] = await Promise.all([mk('super', 'Súper'), mk('super2', 'Otro'), mk('owner', 'Dueño')])
  creado.staff.push(superadmin.id, otro.id, owner.id)
  superId = superadmin.id
  for (const [s, role] of [
    [superadmin, StaffRole.SUPERADMIN],
    [otro, StaffRole.SUPERADMIN],
    [owner, StaffRole.OWNER],
  ] as const) {
    await prisma.staffVenue.create({ data: { staffId: s.id, venueId: venue.id, role, active: true } })
  }
  superToken = await firmar(superadmin.id, org.id, venue.id, StaffRole.SUPERADMIN)
  otroSuperToken = await firmar(otro.id, org.id, venue.id, StaffRole.SUPERADMIN)
  ownerToken = await firmar(owner.id, org.id, venue.id, StaffRole.OWNER)
})

afterAll(async () => {
  // Sólo lo que este archivo creó (categoría propia y ids propios); nada de `where` con valores vacíos.
  await prisma.moneyAnomaly.deleteMany({ where: { OR: [{ category: CATEGORY }, { stripeEventId: { startsWith: `${suffix}-` } }] } })
  if (creado.staff.length) {
    await prisma.activityLog.deleteMany({ where: { staffId: { in: creado.staff } } })
    await prisma.staffVenue.deleteMany({ where: { staffId: { in: creado.staff } } })
    await prisma.staff.deleteMany({ where: { id: { in: creado.staff } } })
  }
  if (creado.venues.length) await prisma.venue.deleteMany({ where: { id: { in: creado.venues } } })
  if (creado.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: creado.orgs } } })
})

startApiServer(() => app)

describe('SUPERADMIN · casos de dinero', () => {
  it('non-superadmin → 403', async () => {
    expect((await get('', ownerToken)).status).toBe(403)
    const c = await sembrar()
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Texto largo', montoVisto: '100.00' }, ownerToken)
    expect(res.status).toBe(403)
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })).resolvedAt).toBeNull()
  })

  it('lists open cases with total and vencidos', async () => {
    const antes = (await get('?estado=abiertos')).body.data
    const ahora = Date.now()
    const vencido = await sembrar({ dueAt: new Date(ahora - DIA), amount: new Prisma.Decimal('1234') })
    const vigente = await sembrar({ dueAt: new Date(ahora + 5 * DIA) })
    const res = await get('?estado=abiertos')
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    const d = res.body.data
    expect(d.total - antes.total).toBe(2)
    expect(d.vencidos - antes.vencidos).toBe(1)
    const v = d.casos.find((c: any) => c.id === vencido.id)
    expect(v).toMatchObject({
      category: CATEGORY,
      venueId,
      venueName: `Venue ${suffix}`,
      amount: '1234.00',
      owner: 'Avoqado',
      vencido: true,
      resolvedAt: null,
      resolvedByName: null,
    })
    expect(d.casos.find((c: any) => c.id === vigente.id).vencido).toBe(false)
    // Abiertos por plazo: el vencido va antes que el vigente.
    const ids = d.casos.map((c: any) => c.id)
    expect(ids.indexOf(vencido.id)).toBeLessThan(ids.indexOf(vigente.id))
  })

  it('case without venue lists', async () => {
    const c = await sembrar({ venueId: null })
    const res = await get('?estado=abiertos')
    const fila = res.body.data.casos.find((x: any) => x.id === c.id)
    expect(fila).toMatchObject({ venueId: null, venueName: null })
  })

  it('cursor crosses a dueAt tie without repeats', async () => {
    const empate = new Date(Date.now() + 40 * DIA)
    const a = await sembrar({ dueAt: empate })
    const b = await sembrar({ dueAt: empate })
    const c = await sembrar({ dueAt: empate })
    const sinPlazo = await sembrar({ dueAt: null })
    const ids = await todas('estado=abiertos', 2)
    expect(new Set(ids).size).toBe(ids.length) // ningún repetido
    const orden = ids.filter(id => [a.id, b.id, c.id, sinPlazo.id].includes(id))
    // Empate de plazo → por id ascendente; sin plazo al final.
    expect(orden).toEqual([...[a.id, b.id, c.id].sort(), sinPlazo.id])
  })

  it('closing the cursor row between pages does not skip', async () => {
    const base = Date.now() + 80 * DIA
    const filas = []
    for (let i = 0; i < 4; i++) filas.push(await sembrar({ dueAt: new Date(base + i * 1000) }))
    // Se pagina de a una fila hasta llegar a filas[1]: ésa es la fila del cursor.
    let cur: string | null = null
    const visto: string[] = []
    for (let i = 0; i < 500; i++) {
      const r: any = await get(`?estado=abiertos&limit=1${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`)
      const id = r.body.data.casos[0]?.id
      if (id) visto.push(id)
      cur = r.body.data.nextCursor
      if (id === filas[1].id) break
      if (!cur) break
    }
    expect(visto).toContain(filas[1].id)
    // Se cierra la fila del cursor entre páginas: las siguientes no se saltan.
    expect((await cerrar(filas[1].id, { tipo: 'EXPLICADO', texto: 'Ya revisado', montoVisto: '100.00' })).status).toBe(200)
    const resto: string[] = []
    while (cur) {
      const r: any = await get(`?estado=abiertos&limit=1&cursor=${encodeURIComponent(cur)}`)
      resto.push(...r.body.data.casos.map((c: any) => c.id))
      cur = r.body.data.nextCursor
    }
    expect(resto).toEqual(expect.arrayContaining([filas[2].id, filas[3].id]))
    expect(resto).not.toContain(filas[1].id)
  })

  it('cerrados: cursor crosses a resolvedAt tie without repeats, newest first', async () => {
    // Tres cerrados con la MISMA fecha de cierre (en el futuro, para quedar arriba de todo lo demás) y un cuarto más viejo.
    const empate = new Date(Date.now() + 400 * DIA)
    const filas = [await sembrar(), await sembrar(), await sembrar()]
    for (const f of filas) {
      await prisma.moneyAnomaly.update({
        where: { id: f.id },
        data: { resolvedAt: empate, resolvedBy: superId, resolutionKind: 'EXPLICADO', resolution: 'Cerrado de prueba' },
      })
    }
    const viejo = await sembrar()
    await prisma.moneyAnomaly.update({
      where: { id: viejo.id },
      data: { resolvedAt: new Date(empate.getTime() - DIA), resolvedBy: superId, resolutionKind: 'EXPLICADO', resolution: 'Cerrado viejo' },
    })
    const esperado = [
      ...filas
        .map(f => f.id)
        .sort()
        .reverse(),
      viejo.id,
    ] // resolvedAt desc, id desc

    const vistos: string[] = []
    let cursor: string | null = null
    let paginas = 0
    do {
      const res: any = await get(`?estado=cerrados&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(res.status).toBe(200)
      vistos.push(...res.body.data.casos.map((c: any) => c.id))
      cursor = res.body.data.nextCursor
      paginas++
    } while (cursor && vistos.length < esperado.length)
    expect(paginas).toBeGreaterThanOrEqual(2) // el empate cruza una página
    expect(new Set(vistos).size).toBe(vistos.length) // ningún repetido
    expect(vistos.slice(0, esperado.length)).toEqual(esperado)
  })

  it('cerrados: a cursor without date → 400 (not a silent restart)', async () => {
    const sinFecha = Buffer.from(JSON.stringify({ k: null, id: 'cualquiera' })).toString('base64url')
    const res = await get(`?estado=cerrados&cursor=${sinFecha}`)
    expect(res.status).toBe(400)
    expect(res.body.message).toBe('El cursor no es válido')
  })

  it('total and vencidos count only open cases (and are the same on both tabs)', async () => {
    const vencido = await sembrar({ dueAt: new Date(Date.now() - 2 * DIA) })
    const antes = (await get('?estado=abiertos')).body.data
    expect((await cerrar(vencido.id, { tipo: 'DEVUELTO', texto: 'Devuelto al cliente', montoVisto: '100.00' })).status).toBe(200)
    const despuesAbiertos = (await get('?estado=abiertos')).body.data
    const despuesCerrados = (await get('?estado=cerrados')).body.data
    expect(despuesAbiertos.total).toBe(antes.total - 1)
    expect(despuesAbiertos.vencidos).toBe(antes.vencidos - 1)
    expect(despuesCerrados.total).toBe(despuesAbiertos.total)
    expect(despuesCerrados.vencidos).toBe(despuesAbiertos.vencidos)
  })

  it('totalDelEstado counts the requested tab (open vs closed), independent of the page', async () => {
    const abAntes = (await get('?estado=abiertos&limit=1')).body.data
    const ceAntes = (await get('?estado=cerrados&limit=1')).body.data
    const abierto = await sembrar()
    const cerrado1 = await sembrar()
    const cerrado2 = await sembrar()
    for (const f of [cerrado1, cerrado2]) {
      await prisma.moneyAnomaly.update({
        where: { id: f.id },
        data: { resolvedAt: new Date(), resolvedBy: superId, resolutionKind: 'EXPLICADO', resolution: 'Cerrado de prueba' },
      })
    }
    const ab = (await get('?estado=abiertos&limit=1')).body.data
    const ce = (await get('?estado=cerrados&limit=1')).body.data
    expect(ab.totalDelEstado).toBe(abAntes.totalDelEstado + 1)
    expect(ce.totalDelEstado).toBe(ceAntes.totalDelEstado + 2)
    // `total` y `vencidos` siguen siendo los de abiertos en las dos pestañas, con la página de 1 fila.
    expect(ab.totalDelEstado).toBe(ab.total)
    expect(ce.total).toBe(ab.total)
    expect(ce.vencidos).toBe(ab.vencidos)
    expect(abierto.id).toBeTruthy()
  })

  it('closes as EXPLICADO and stores the staff id', async () => {
    const c = await sembrar({ amount: new Prisma.Decimal('250.5') })
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: '  Era una prueba del negocio  ', montoVisto: '250.50' })
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data).toMatchObject({
      id: c.id,
      resolutionKind: 'EXPLICADO',
      resolution: 'Era una prueba del negocio',
      resolvedBy: superId,
      resolvedByName: 'Súper Casos',
      vencido: false,
      amount: '250.50',
    })
    const fila = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })
    expect(fila.resolvedBy).toBe(superId)
    expect(fila.resolvedAt).not.toBeNull()
    // Y aparece en Cerrados, con quién lo cerró.
    const cerrados = await get('?estado=cerrados&limit=50')
    expect(cerrados.body.data.casos.find((x: any) => x.id === c.id).resolvedByName).toBe('Súper Casos')
  })

  it('second close gets 409 naming the first closer', async () => {
    const c = await sembrar()
    expect((await cerrar(c.id, { tipo: 'DEVUELTO', texto: 'Devuelto al cliente', montoVisto: '100.00' })).status).toBe(200)
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Otro intento', montoVisto: '100.00' }, otroSuperToken)
    expect(res.status).toBe(409)
    expect(res.body.message).toMatch(/^Este caso ya lo cerró Súper Casos el /)
    expect(res.body.code).toBeUndefined()
    const fila = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })
    expect(fila.resolutionKind).toBe('DEVUELTO')
  })

  it('amount changed since the dialog → 409 CASE_CHANGED and stays open', async () => {
    const c = await sembrar({ amount: new Prisma.Decimal('100.00') })
    await prisma.moneyAnomaly.update({ where: { id: c.id }, data: { amount: new Prisma.Decimal('300.00') } })
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Con el monto viejo', montoVisto: '100.00' })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('CASE_CHANGED')
    expect(res.body.message).toBe('El caso cambió: ahora son $300.00. Revísalo antes de cerrarlo.')
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })).resolvedAt).toBeNull()
    // Con el monto actual sí cierra.
    expect((await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Con el monto nuevo', montoVisto: '300.00' })).status).toBe(200)
  })

  it('amount changed to null → 409 CASE_CHANGED says it has no amount', async () => {
    const c = await sembrar({ amount: new Prisma.Decimal('100.00') })
    await prisma.moneyAnomaly.update({ where: { id: c.id }, data: { amount: null } })
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Con el monto viejo', montoVisto: '100.00' })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('CASE_CHANGED')
    expect(res.body.message).toBe('El caso cambió: ahora no tiene monto. Revísalo antes de cerrarlo.')
  })

  it('negative amount closes with a negative montoVisto', async () => {
    const c = await sembrar({ amount: new Prisma.Decimal('-12.50') })
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Sin vale de inventario', montoVisto: '-12.50' })
    expect(res.status).toBe(200)
    expect(res.body.data.amount).toBe('-12.50')
  })

  it('case without amount closes with montoVisto null; unknown id → 404', async () => {
    const c = await sembrar({ amount: null })
    expect((await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Sin monto conocido', montoVisto: null })).status).toBe(200)
    expect((await cerrar('cnoexiste0000000000000000', { tipo: 'EXPLICADO', texto: 'No existe', montoVisto: null })).status).toBe(404)
  })

  it('close writes MONEY_CASE_CLOSED', async () => {
    const c = await sembrar()
    expect((await cerrar(c.id, { tipo: 'DEVUELTO', texto: 'Se devolvió completo', montoVisto: '100.00' })).status).toBe(200)
    let log = null
    for (let i = 0; i < 20 && !log; i++) {
      log = await prisma.activityLog.findFirst({ where: { action: 'MONEY_CASE_CLOSED', entityId: c.id } })
      if (!log) await new Promise(r => setTimeout(r, 100))
    }
    // A nivel de plataforma: sin venueId, para que la bitácora del DUEÑO no enseñe la nota interna ni al operador.
    expect(log).toMatchObject({ entity: 'MoneyAnomaly', staffId: superId, venueId: null })
    expect(log!.data).toMatchObject({ tipo: 'DEVUELTO', texto: 'Se devolvió completo', category: CATEGORY, casoVenueId: venueId })
    expect(await prisma.activityLog.count({ where: { action: 'MONEY_CASE_CLOSED', venueId } })).toBe(0)
  })

  it('texto shorter than 5 → 400', async () => {
    const c = await sembrar()
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: ' ok ', montoVisto: '100.00' })
    expect(res.status).toBe(400)
    expect(res.body.message).toMatch(/al menos 5/)
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })).resolvedAt).toBeNull()
  })

  it('limit 500 → clamped to 50', async () => {
    const res = await get('?estado=abiertos&limit=500')
    expect(res.status).toBe(200)
    expect(res.body.data.casos.length).toBeLessThanOrEqual(50)
    // Con más de 50 abiertos habría cursor; con menos, la página cabe entera: en los dos casos no hay error ni pasa de 50.
    const total = res.body.data.total
    expect(res.body.data.nextCursor !== null).toBe(total > 50)
    expect(mios(res.body.data.casos).length).toBeGreaterThan(0)
  })

  it('bad cursor → 400', async () => {
    expect((await get('?estado=abiertos&cursor=zzz')).status).toBe(400)
  })
  // Planes libres C2 (r8 #4): los casos de un abono SPEI se cierran en su flujo (aplicarlo, devolverlo, explicar el sobrante).
  it.each([
    ['SPEI_SIN_APLICAR', 'Este caso se cierra cuando el abono se aplica o se devuelve'],
    ['SPEI_DEVOLUCION', 'Este caso se cierra al guardar la evidencia de la devolución'],
    ['SPEI_SOBRANTE', 'Este caso se cierra al guardar la devolución del sobrante o su explicación'],
    // Codex C r3 #2 (Astra): los de captura equivocada se cierran al corregir la captura (B2).
    ['SPEI_IMPORTE_DISTINTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    ['SPEI_SALIDA_EN_OTRA_DEVOLUCION', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    ['SPEI_SENTIDO_EN_CONFLICTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
    // Codex C r4 #1: el mismo depósito usado para dos destinos.
    ['SPEI_DESTINO_EN_CONFLICTO', 'Este caso se cierra al corregir la captura en el registro de depósitos'],
  ])('(casos) el cierre genérico rechaza %s con CASO_SE_CIERRA_EN_SU_FLUJO y su texto; el caso sigue abierto', async (category, texto) => {
    const c = await sembrar({ category })
    const res = await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Lo cierro a mano', montoVisto: '100.00' })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'CASO_SE_CIERRA_EN_SU_FLUJO', message: texto })
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: c.id } })).resolvedAt).toBeNull()
  })

  it('(casos) una salida SPEI de más o sin revisar se cierra como hoy', async () => {
    for (const category of ['SPEI_SALIDA_DE_MAS', 'SPEI_SALIDA_SIN_REVISAR']) {
      const c = await sembrar({ category })
      expect((await cerrar(c.id, { tipo: 'EXPLICADO', texto: 'Cotejada con el estado de cuenta', montoVisto: '100.00' })).status).toBe(200)
    }
  })
})
