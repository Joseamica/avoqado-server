/**
 * Planes editables B3 (Task 2): la tabla «Versiones» del SERVIDOR con Prisma simulado. Lo que se prueba aquí es lo que NO depende
 * del SQL (eso lo prueba la integración contra Postgres): el paginado de 10 en 10 con su total, qué versiones salen (sólo las
 * publicadas), las ventanas de cada página (la última de la página termina en la primera de la página anterior), la v1 semilla
 * recortada, quién publicó, la oferta que se veía, una versión sin filas en ceros y la ruta que rechaza una página mal escrita.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

// B4: el estado común se lee EN LOTE (`estadosDelPlanPorLote`), dentro de la misma transacción del informe.
const mockLote = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  estadosDelPlanPorLote: (...a: unknown[]) => mockLote(...a),
}))
import logger from '@/config/logger'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import { PAGE_SIZE, resultadoDeHoySql, estadoDeLasCandidatas, versionesConResultados } from '@/services/billing/planOfferVersionsReport'
import { LecturaIncompletaError } from '@/services/planesLibres/planQueManda'
import { versiones as rutaDeVersiones } from '@/controllers/superadmin/planOffer.controller'

/** El lote que devuelve el estado común: por sucursal su obligación, y las ilegibles aparte. */
const lote =
  (porSucursal: Record<string, unknown>, ilegibles: string[] = []) =>
  async (ids: string[]) => ({
    estados: new Map(ids.filter(id => !ilegibles.includes(id)).map(id => [id, porSucursal[id] ?? { obligacion: null }])),
    ilegibles: new Set(ids.filter(id => ilegibles.includes(id))),
  })

/** Las dos consultas SQL del informe: las candidatas (por cursor, con su tope; sus ids empiezan con «suc») y los conteos. */
const esDeCandidatas = (q: Prisma.Sql) => q.sql.includes('v."conContratosNuevos" = true')
const hay = (candidatas: string[], conteos: unknown[] = []) =>
  prismaMock.$queryRaw.mockImplementation((async (q: Prisma.Sql) => {
    if (!esDeCandidatas(q)) return conteos
    const cursor = String(q.values.filter(v => typeof v === 'string' && v.startsWith('suc')).pop() ?? '')
    return candidatas
      .filter(id => id > cursor)
      .slice(0, Number(q.values[q.values.length - 1]))
      .map(id => ({ id }))
  }) as never)
const consultas = (deCandidatas: boolean) =>
  (prismaMock.$queryRaw.mock.calls as unknown as Prisma.Sql[][]).map(([q]) => q).filter(q => esDeCandidatas(q) === deCandidatas)

const NOW = new Date('2026-12-20T12:00:00.000Z')
const DIA = 86_400_000
const BASE = Date.UTC(2026, 10, 27, 10, 0, 0)

interface VersionFalsa {
  id: string
  number: number | null
  status: 'PREPARING' | 'PUBLISHED' | 'SUPERSEDED' | 'DISCARDED'
  publishedAt: Date | null
  publishedById: string | null
  definition: unknown
}

let todas: VersionFalsa[]
const publicada = (number: number): Date => new Date(BASE + (number - 1) * DIA)

/** Lo que la consulta filtra con su `where`: el estado, el número (no nulo y mayor que) y la fecha de publicación. */
function cumple(v: VersionFalsa, where: any = {}): boolean {
  if (where.status?.in && !where.status.in.includes(v.status)) return false
  if (where.number && 'not' in where.number && where.number.not === null && v.number === null) return false
  if (where.number?.gt !== undefined && !(v.number !== null && v.number > where.number.gt)) return false
  if (where.number?.equals !== undefined && v.number !== where.number.equals) return false
  if (where.publishedAt && 'not' in where.publishedAt && where.publishedAt.not === null && v.publishedAt === null) return false
  return true
}
const ordenar = (lista: VersionFalsa[], orderBy: any) => {
  const dir = (Array.isArray(orderBy) ? orderBy[0] : orderBy)?.number === 'asc' ? 1 : -1
  return [...lista].sort((a, b) => dir * ((a.number ?? 0) - (b.number ?? 0)))
}

beforeEach(() => {
  jest.clearAllMocks()
  // 12 publicadas (la 12 vigente) y, a propósito con número, una en preparación y una descartada que nunca deben salir.
  todas = Array.from({ length: 12 }, (_, i) => ({
    id: `v${i + 1}`,
    number: i + 1,
    status: i + 1 === 12 ? ('PUBLISHED' as const) : ('SUPERSEDED' as const),
    publishedAt: publicada(i + 1),
    publishedById: i === 0 ? 'staff-semilla' : 'staff-editor',
    definition: definicionDePrueba({ netos: { 'PRO:monthly': 79900 + i * 100 } }),
  }))
  todas.push(
    { id: 'prep', number: 13, status: 'PREPARING', publishedAt: null, publishedById: null, definition: definicionDePrueba() },
    { id: 'desc', number: 14, status: 'DISCARDED', publishedAt: publicada(14), publishedById: 'x', definition: definicionDePrueba() },
  )
  prismaMock.planOfferVersion.count.mockImplementation(async ({ where }: any) => todas.filter(v => cumple(v, where)).length)
  prismaMock.planOfferVersion.findMany.mockImplementation(async ({ where, orderBy, skip = 0, take }: any) =>
    ordenar(
      todas.filter(v => cumple(v, where)),
      orderBy,
    ).slice(skip, take === undefined ? undefined : skip + take),
  )
  prismaMock.planOfferVersion.findFirst.mockImplementation(
    async ({ where, orderBy }: any) =>
      ordenar(
        todas.filter(v => cumple(v, where)),
        orderBy,
      )[0] ?? null,
  )
  prismaMock.planOfferPointer.findUnique.mockResolvedValue({ currentVersion: { number: 12 } })
  prismaMock.crmTeam.findUnique.mockResolvedValue(null)
  mockLote.mockReset().mockImplementation(lote({}))
  prismaMock.staff.findMany.mockImplementation(async ({ where }: any) =>
    [
      { id: 'staff-semilla', firstName: 'Ana', lastName: 'Semilla' },
      { id: 'staff-editor', firstName: 'Beto', lastName: 'Editor' },
    ].filter(s => where.id.in.includes(s.id)),
  )
  hay([])
})

describe('versionesConResultados', () => {
  it('página 1: las 10 más nuevas (12…3), el total de las publicadas, la vigente y en una transacción RepeatableRead', async () => {
    const r = await versionesConResultados({ page: 1, now: NOW })
    expect(r.versiones.map(v => v.number)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
    expect(r).toMatchObject({ total: 12, page: 1, pageSize: PAGE_SIZE })
    expect(PAGE_SIZE).toBe(10)
    expect(r.versiones.filter(v => v.vigente).map(v => v.number)).toEqual([12])
    const v12 = r.versiones[0]
    expect(v12).toMatchObject({ desde: publicada(12).toISOString(), hasta: null, recortada: false, publicadaPor: 'Beto Editor' })
    // La 3 termina donde empieza la 4.
    expect(r.versiones[9]).toMatchObject({ number: 3, desde: publicada(3).toISOString(), hasta: publicada(4).toISOString() })
    // B4 H5: con presupuesto de duración (20 s, y 5 s para empezar).
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 20_000,
      maxWait: 5_000,
    })
    expect([consultas(true).length, consultas(false).length]).toEqual([1, 1])
  })

  it('página 2: la 2 termina en la 3 (de la página anterior) y la v1 semilla va recortada a 30 días, con quien la sembró', async () => {
    const r = await versionesConResultados({ page: 2, now: NOW })
    expect(r.versiones.map(v => v.number)).toEqual([2, 1])
    expect(r).toMatchObject({ total: 12, page: 2, pageSize: 10 })
    expect(r.versiones[0]).toMatchObject({ number: 2, hasta: publicada(3).toISOString(), recortada: false, vigente: false })
    expect(r.versiones[1]).toMatchObject({
      number: 1,
      desde: new Date(publicada(2).getTime() - 30 * DIA).toISOString(),
      hasta: publicada(2).toISOString(),
      recortada: true,
      publicadaPor: 'Ana Semilla',
    })
  })

  it('las versiones en preparación o descartadas no salen ni cuentan en el total', async () => {
    const [p1, p2] = [await versionesConResultados({ page: 1, now: NOW }), await versionesConResultados({ page: 2, now: NOW })]
    const numeros = [...p1.versiones, ...p2.versiones].map(v => v.number)
    expect(numeros).not.toContain(13)
    expect(numeros).not.toContain(14)
    expect(p1.total).toBe(12)
  })

  it('cada versión trae sus conteos; la que no trae filas sale en ceros', async () => {
    hay(
      [],
      [
        { number: 5, resultado: 'PAGA_PRO', n: 2 },
        { number: 5, resultado: 'ALTA', n: 3 },
        { number: 5, resultado: 'COBRO_RECHAZADO', n: 1 },
      ],
    )
    const r = await versionesConResultados({ page: 1, now: NOW })
    const v5 = r.versiones.find(v => v.number === 5)!
    expect(v5).toMatchObject({
      registros: 6,
      pagan: { total: 2, pro: 2, premium: 0 },
      seQuedaronEnElAlta: 3,
      cobroRechazado: 1,
      pagaDeCada100: 33,
    })
    expect(r.versiones.find(v => v.number === 6)).toMatchObject({
      registros: 0,
      enPrueba: 0,
      pagan: { total: 0, pro: 0, premium: 0 },
      enPausa: 0,
      cobroRechazado: 0,
      indeterminadas: 0,
      seQuedaronEnElAlta: 0,
      pagaDeCada100: null,
    })
  })

  it('B4 T3: el registro contable, las candidatas y los conteos se leen en la MISMA transacción (nada antes de ella)', async () => {
    const ordenDeLlamadas: string[] = []
    prismaMock.$transaction.mockImplementationOnce(async (cb: any) => {
      ordenDeLlamadas.push('abre')
      const r = await cb(prismaMock)
      ordenDeLlamadas.push('cierra')
      return r
    })
    prismaMock.crmTeam.findUnique.mockImplementationOnce((async () => (ordenDeLlamadas.push('registro'), null)) as never)
    prismaMock.$queryRaw.mockImplementation(
      (async (q: Prisma.Sql) => (ordenDeLlamadas.push(esDeCandidatas(q) ? 'candidatas' : 'conteos'), [])) as never,
    )
    await versionesConResultados({ page: 1, now: NOW })
    expect(ordenDeLlamadas).toEqual(['abre', 'registro', 'candidatas', 'conteos', 'cierra'])
  })

  it.each([
    ['la transacción no cabe en su tiempo', { code: 'P2028' }],
    ['no hay conexión libre', { code: 'P2024' }],
    ['la base no contesta', { code: 'P1001' }],
    // Codex código r3 H2: una consulta anterior abortó la transacción; la que sigue contesta 25P02.
    ['la transacción ya venía abortada', { code: 'P2010', meta: { code: '25P02' } }],
  ])('B4 H5: si %s (%j), 503 «intenta de nuevo»; nunca un conteo parcial', async (_, falla) => {
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(new Error('falla'), falla))
    await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toMatchObject({ statusCode: 503, code: 'VERSIONES_TARDARON' })
  })

  it('un error de la consulta misma (una columna que no existe) sale tal cual: reintentar no lo arregla', async () => {
    const error = Object.assign(new Error('column does not exist'), { code: 'P2010', meta: { code: '42703' } })
    prismaMock.$transaction.mockRejectedValueOnce(error)
    await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toBe(error)
  })

  it('B4 (plan v5): si el estado común no se pudo leer para nadie, 503 «intenta de nuevo» sin contar; otro error sale tal cual', async () => {
    hay(['suc1'])
    mockLote.mockRejectedValueOnce(new LecturaIncompletaError(['suc1']))
    await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toMatchObject({ statusCode: 503, code: 'VERSIONES_TARDARON' })
    expect(consultas(false)).toHaveLength(0)
    mockLote.mockRejectedValueOnce(new Error('bug'))
    await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toThrow('bug')
  })

  it('Codex código r1 #7 y r2 #3: las candidatas son las sucursales reales de las MISMAS organizaciones que se cuentan (ventanas y registro)', async () => {
    await versionesConResultados({ page: 1, now: NOW })
    const [candidatas] = consultas(true)
    const [conteo] = consultas(false)
    const deLasOrganizaciones = /FROM \(VALUES[\s\S]*?w\."hasta"\)/
    expect(candidatas.sql.match(deLasOrganizaciones)?.[0]).toBeTruthy()
    expect(candidatas.sql.match(deLasOrganizaciones)?.[0]).toBe(conteo.sql.match(deLasOrganizaciones)?.[0])
    for (const parte of ['"OnboardingProgress"', '"CrmHiddenClient"', 'v."demoExpiresAt" IS NULL']) expect(candidatas.sql).toContain(parte)
  })

  it('B4 H1: una sucursal ilegible llega al SQL como INDETERMINADA (y la lista de rechazadas no la incluye)', async () => {
    hay(['suc1', 'suc2'])
    mockLote.mockImplementation(lote({ suc1: { obligacion: { estado: 'FALLO' } } }, ['suc2']))
    await versionesConResultados({ page: 1, now: NOW })
    const [{ values }] = consultas(false)
    expect(values).toContainEqual(['suc1'])
    expect(values).toContainEqual(['suc2'])
  })

  it('la oferta que se veía: nombres, en venta, tarjeta, días de prueba y el mensual sin IVA de cada plan', async () => {
    const r = await versionesConResultados({ page: 1, now: NOW })
    const v4 = r.versiones.find(v => v.number === 4)!
    expect(v4.oferta).toMatchObject({
      FREE: { displayName: 'Gratis' },
      PRO: { displayName: 'Pro', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 80200 },
      PREMIUM: { displayName: 'Premium', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 169900 },
    })
  })

  it('P4 (planes libres): una v2 lista TODOS sus planes, en su orden y con su estado; Gratis sin precio; los de siempre se quedan', async () => {
    const def = definicionV2DePrueba()
    def.planes.find(p => p.id === 'PRO')!.estado = 'OCULTO'
    todas.find(v => v.number === 4)!.definition = def
    const v4 = (await versionesConResultados({ page: 1, now: NOW })).versiones.find(v => v.number === 4)!
    expect(v4.oferta!.planes).toEqual([
      {
        id: 'FREE',
        displayName: 'Gratis',
        rango: 0,
        estado: 'EN_VENTA',
        usuarios: 2,
        monthlyNetCents: null,
        requiresCard: null,
        trialDays: null,
      },
      {
        id: 'BASICO_2',
        displayName: 'Básico',
        rango: 1,
        estado: 'EN_VENTA',
        usuarios: 3,
        monthlyNetCents: 49900,
        requiresCard: false,
        trialDays: 30,
      },
      expect.objectContaining({ id: 'PRO', estado: 'OCULTO', usuarios: null, requiresCard: true }),
      expect.objectContaining({ id: 'PREMIUM', estado: 'EN_VENTA' }),
    ])
    // La pantalla de hoy sigue leyendo Pro y Premium (un Pro oculto no está a la venta).
    expect(v4.oferta!.PRO.onSale).toBe(false)
  })

  it('P4: los conteos traen cada plan pagado por su id', async () => {
    hay(
      [],
      [
        { number: 12, resultado: 'PAGA_PLAN:BASICO_2', n: 2 },
        { number: 12, resultado: 'PAGA_PRO', n: 1 },
      ],
    )
    const v12 = (await versionesConResultados({ page: 1, now: NOW })).versiones.find(v => v.number === 12)!
    expect(v12.pagan).toEqual({ total: 3, pro: 1, premium: 0, porPlan: { BASICO_2: 2, PRO: 1 } })
  })

  it('una versión PASADA que no se puede leer NO tumba la tabla: sale con `oferta: null` y sus conteos, y la alerta no dice que no se vende', async () => {
    todas.find(v => v.number === 5)!.definition = { roto: true }
    hay([], [{ number: 5, resultado: 'ALTA', n: 2 }])
    const r = await versionesConResultados({ page: 1, now: NOW })
    const v5 = r.versiones.find(v => v.number === 5)!
    expect(v5).toMatchObject({ oferta: null, registros: 2, seQuedaronEnElAlta: 2, desde: publicada(5).toISOString() })
    expect(r.versiones.find(v => v.number === 4)!.oferta).not.toBeNull()
    const mensajes = (logger.error as jest.Mock).mock.calls.map(c => String(c[0]))
    expect(mensajes).toHaveLength(1)
    expect(mensajes[0]).not.toMatch(/NO se vende/)
  })

  it('si la que no se puede leer es la VIGENTE, la alerta sí dice que no se vende', async () => {
    todas.find(v => v.number === 12)!.definition = { roto: true }
    await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
    const mensajes = (logger.error as jest.Mock).mock.calls.map(c => String(c[0]))
    expect(mensajes.some(m => /NO se vende/.test(m))).toBe(true)
  })

  it('una página después de la última: vacía, con el total, y sin consultar los conteos', async () => {
    const r = await versionesConResultados({ page: 3, now: NOW })
    expect(r).toEqual({ versiones: [], total: 12, page: 3, pageSize: 10 })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('GET /versions (controlador)', () => {
  /** El manejador termina con `res.json` o con `next(error)`: espera a cualquiera de los dos. */
  function llamar(query: Record<string, unknown>) {
    return new Promise<{ json?: any; error?: any }>(resolve => {
      const res = { json: (json: any) => resolve({ json }) } as any
      rutaDeVersiones({ query } as any, res, (error?: unknown) => resolve({ error }))
    })
  }

  it.each(['0', 'x', '-1', '1.5'])('page=%s → 400 PLAN_OFFER_INVALID, sin leer nada', async page => {
    const { error } = await llamar({ page })
    expect(error).toMatchObject({ statusCode: 400, code: 'PLAN_OFFER_INVALID' })
    expect(prismaMock.planOfferVersion.findMany).not.toHaveBeenCalled()
  })

  it('sin page → la página 1, en la envoltura { success, data }', async () => {
    const { json } = await llamar({})
    expect(json.success).toBe(true)
    expect(json.data).toMatchObject({ page: 1, total: 12, pageSize: 10 })
    expect(json.data.versiones).toHaveLength(10)
  })
})

describe('Codex b2-s1 r2 #5: el cobro v2 rechazado sale del estado común, no del aviso solo', () => {
  /** Las organizaciones que cuenta el informe (aquí, todas). */
  const REGISTROS = { de: Prisma.sql`"Organization" o`, donde: Prisma.sql`TRUE` }
  beforeEach(() => mockLote.mockReset().mockImplementation(lote({})))

  it('cuenta FALLO y REVISAR, no un rechazo ya resuelto; una ilegible va aparte', async () => {
    hay(['suc1', 'suc2', 'suc3', 'suc4'])
    mockLote.mockImplementation(
      lote(
        {
          suc1: { obligacion: { estado: 'FALLO' } },
          suc2: { obligacion: { estado: 'REVISAR' } },
          // Guardó otra tarjeta tras el rechazo: lo que se le cobra está al día.
          suc3: { obligacion: { estado: 'AL_DIA' } },
        },
        ['suc4'],
      ),
    )
    expect(await estadoDeLasCandidatas(NOW, REGISTROS)).toEqual({ rechazadas: ['suc1', 'suc2'], ilegibles: ['suc4'] })
    // UNA lectura del lote para todas, con el mismo `db`.
    expect(mockLote.mock.calls).toEqual([[['suc1', 'suc2', 'suc3', 'suc4'], NOW, expect.anything()]])
  })

  it('Codex código r2 #3 (plan v5): una falla general se propaga; no la convierte en «N ilegibles» ni en «sin cobro rechazado»', async () => {
    hay(['suc1', 'suc2'])
    mockLote.mockRejectedValue(new LecturaIncompletaError(['suc1', 'suc2']))
    await expect(estadoDeLasCandidatas(NOW, REGISTROS)).rejects.toMatchObject({ statusCode: 503 })
  })

  it('Codex código r1 #3 (ronda 2): SIN preselección por avisos ni apuntes recientes: toda sucursal marcada pasa por el estado común', async () => {
    await estadoDeLasCandidatas(NOW, REGISTROS)
    expect(consultas(true)[0].sql).not.toMatch(/AvisoDelPlan|CobroAlVencer/)
  })

  it('B4 H5 (501 candidatas): de 200 en 200 por cursor, cada tanda se decide antes de leer la siguiente, y ninguna se tira', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `suc${String(i).padStart(4, '0')}`)
    hay(ids)
    const orden: string[] = []
    const lee = prismaMock.$queryRaw.getMockImplementation() as (q: Prisma.Sql) => unknown
    prismaMock.$queryRaw.mockImplementation(((q: Prisma.Sql) => (orden.push('lee'), lee(q))) as never)
    mockLote.mockImplementation(async (tanda: string[]) => {
      orden.push(`decide ${tanda.length}`)
      return { estados: new Map(tanda.map(id => [id, { obligacion: { estado: 'FALLO' } }])), ilegibles: new Set() }
    })
    expect((await estadoDeLasCandidatas(NOW, REGISTROS)).rechazadas).toEqual(ids)
    expect(orden).toEqual(['lee', 'decide 200', 'lee', 'decide 200', 'lee', 'decide 101'])
  })

  it('sin candidatas no hay a quién marcar, y el SQL no marca a nadie', async () => {
    expect(await estadoDeLasCandidatas(NOW, REGISTROS)).toEqual({ rechazadas: [], ilegibles: [] })
    expect(resultadoDeHoySql(NOW).sql).toContain('FALSE')
    expect(resultadoDeHoySql(NOW, undefined, ['v1']).values).toContainEqual(['v1'])
  })

  it('B4: una organización con una sucursal ilegible y sin otra que pague es INDETERMINADA (antes de pausa, rechazo, prueba, alta y resto)', () => {
    const sql = resultadoDeHoySql(NOW, undefined, [], ['ilegible_1'])
    expect(sql.values).toContainEqual(['ilegible_1'])
    const texto = sql.sql
    expect(texto.indexOf("THEN 'INDETERMINADA'")).toBeGreaterThan(-1)
    expect(texto.indexOf("THEN 'INDETERMINADA'")).toBeLessThan(texto.indexOf("THEN 'PAUSA'"))
  })
})
