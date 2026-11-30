/**
 * Planes editables B3 (Task 3): el aviso interno de cada mañana con quienes se registraron ayer y no terminaron el alta.
 *
 * Prisma y el correo son dobles: el SQL de la lista lo decide Postgres (la integración lo prueba) y aquí se afirma qué se arma con
 * cada renglón, cuándo se aparta el día, a quién se manda, con qué llave, y qué se retoma. La tabla del aviso es un doble en
 * memoria que EJECUTA los filtros que el servicio le manda (un operador que no conoce lanza). El reloj es fijo y el día sale de CDMX.
 * El doble del correo pregunta `antesDeMandar` justo antes de «mandar», como `sendEmailWithResult`.
 */
import crypto from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import emailService from '@/services/email.service'
import { altasAMediasDelDia, runAvisoAltasAMedias, whatsappDe } from '@/services/superadmin/altasAMedias.service'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmailWithResult: jest.fn() } }))

const send = emailService.sendEmailWithResult as jest.Mock
const MIN = 60_000
const HORA = 60 * MIN
/** Lunes 30-nov-2026, 08:00:09 en CDMX (UTC−6): la primera vuelta que puede mandar. */
const T0 = new Date('2026-11-30T14:00:09Z')
const HOY = '2026-11-30'
const AYER = '2026-11-29'
const at = (minutos: number) => new Date(T0.getTime() + minutos * MIN)
const huella = (correo: string) => crypto.createHash('sha256').update(correo.toLowerCase()).digest('hex').slice(0, 16)

const ENV = ['NODE_ENV', 'RENDER_SERVICE_NAME', 'ALTAS_A_MEDIAS_SANDBOX', 'ALTAS_A_MEDIAS_SANDBOX_TO', 'SUPERADMIN_URL'] as const
const original = Object.fromEntries(ENV.map(k => [k, process.env[k]]))
const setEnv = (k: (typeof ENV)[number], v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v))
const servicioReal = () => {
  setEnv('NODE_ENV', 'production')
  setEnv('RENDER_SERVICE_NAME', 'avoqado-server')
}
const modoPrueba = (buzon = 'pruebas@ejemplo.test') => {
  setEnv('ALTAS_A_MEDIAS_SANDBOX', 'true')
  setEnv('ALTAS_A_MEDIAS_SANDBOX_TO', buzon)
}

// ── Doble de AvisoAltasAMedias ──────────────────────────────────────────────────────────────────────────────────────────

interface Aviso {
  day: string
  correo: string
  modo: string
  status: string
  attempts: number
  reservedAt: Date
  createdAt: Date
  content: unknown
}
let avisos: Aviso[]
/** Lo que hace otro proceso justo antes del compare-and-set de una retoma. */
let antesDelCas: ((fila: Aviso) => void) | null
let orden: string[]
let destinatarios: string[]
let destinatariosAntesDelCandado: string[] | null

function cumple(fila: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([campo, cond]) => {
    if (campo === 'OR') return (cond as Array<Record<string, unknown>>).some(alt => cumple(fila, alt))
    const valor = fila[campo]
    if (cond instanceof Date) return valor instanceof Date && valor.getTime() === cond.getTime()
    if (cond && typeof cond === 'object') {
      const op = cond as { in?: unknown[]; lt?: number | Date; gt?: number | Date }
      const llaves = Object.keys(op)
      if (llaves.length !== 1) throw new Error(`operador no soportado en ${campo}`)
      if (op.in) return op.in.includes(valor)
      if (op.lt !== undefined) return (valor as number | Date) < op.lt
      if (op.gt !== undefined) return (valor as number | Date) > op.gt
      throw new Error(`operador no soportado en ${campo}`)
    }
    return valor === cond
  })
}

// ── Renglones de la lista (lo que devolvería el SQL) ────────────────────────────────────────────────────────────────────

const fila = (over: Record<string, unknown> = {}) => ({
  organizationId: 'corgaltasamedias000000001',
  createdAt: new Date('2026-11-29T18:30:00Z'),
  orgName: 'Nuevo Negocio',
  wizardVersion: 2,
  v2SetupData: null,
  step1_userInfo: null,
  step3_businessInfo: null,
  planActivationStatus: 'NONE',
  acquisitionSource: 'landing_oferta',
  acquisitionUtm: null,
  firstName: 'Ana',
  lastName: 'Prueba',
  duenoEmail: 'dueno@ejemplo.test',
  duenoPhone: '5511112222',
  crmId: null,
  crmGiro: null,
  total: 1,
  ...over,
})
let filas: Array<ReturnType<typeof fila>>

/** Las versiones publicadas; el doble respeta `publishedAt` (lt/lte/gt/gte), `number.in`, el orden y `take`, como Postgres. */
let versiones: Array<{ number: number; publishedAt: Date }>
const deLasVersiones = (where: any = {}, orderBy: any = {}) => {
  const f = where.publishedAt ?? {}
  return versiones
    .filter(v => f.lt === undefined || v.publishedAt < f.lt)
    .filter(v => f.lte === undefined || v.publishedAt <= f.lte)
    .filter(v => f.gt === undefined || v.publishedAt > f.gt)
    .filter(v => f.gte === undefined || v.publishedAt >= f.gte)
    .filter(v => !where.number?.in || where.number.in.includes(v.number))
    .sort((a, b) => (orderBy.number === 'asc' ? 1 : -1) * (a.number - b.number))
}

beforeEach(() => {
  for (const k of ENV) setEnv(k, undefined)
  setEnv('NODE_ENV', 'test')
  setEnv('SUPERADMIN_URL', 'https://superadmin.test')
  avisos = []
  antesDelCas = null
  orden = []
  destinatarios = ['ana@ejemplo.test', 'beto@ejemplo.test']
  destinatariosAntesDelCandado = null
  filas = [fila()]
  send.mockReset().mockImplementation(async (opts: { antesDeMandar?: () => string | null }) => {
    const frenado = opts.antesDeMandar?.()
    if (frenado) return { ok: false, transient: true, errorCode: frenado }
    return { ok: true, transient: false }
  })

  prismaMock.$transaction.mockClear()
  prismaMock.$executeRaw.mockReset().mockImplementation(async () => {
    orden.push('candado')
    return 0
  })
  prismaMock.$queryRaw.mockReset().mockImplementation(async () => {
    orden.push('lista')
    return filas
  })
  prismaMock.crmTeam.findUnique.mockReset().mockResolvedValue(null)
  versiones = []
  prismaMock.planOfferVersion.findMany.mockReset().mockImplementation(async ({ where, orderBy, take }: any) => {
    if (take === undefined) throw new Error('findMany sin take')
    return deLasVersiones(where, orderBy).slice(0, take)
  })
  prismaMock.planOfferVersion.findFirst
    .mockReset()
    .mockImplementation(async ({ where, orderBy }: any) => deLasVersiones(where, orderBy)[0] ?? null)
  prismaMock.platformSettings.findUnique.mockReset().mockImplementation(async () => {
    orden.push('destinatarios')
    const candadoTomado = orden.includes('candado')
    return { avisosDelAltaCorreos: !candadoTomado && destinatariosAntesDelCandado ? destinatariosAntesDelCandado : destinatarios }
  })

  prismaMock.avisoAltasAMedias.findFirst.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const hit = avisos.find(a => cumple({ ...a }, where))
    return hit ? { ...hit } : null
  })
  prismaMock.avisoAltasAMedias.findMany
    .mockReset()
    .mockImplementation(async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
      if (take === undefined) throw new Error('findMany sin take')
      return avisos
        .filter(a => cumple({ ...a }, where))
        .slice(0, take)
        .map(a => ({ ...a }))
    })
  prismaMock.avisoAltasAMedias.createMany.mockReset().mockImplementation(async ({ data }: { data: Array<Partial<Aviso>> }) => {
    orden.push('apartar')
    for (const d of data) {
      if (avisos.some(a => a.day === d.day && a.correo === d.correo)) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })
      }
      avisos.push({ attempts: 0, ...d } as Aviso)
    }
    return { count: data.length }
  })
  prismaMock.avisoAltasAMedias.updateMany
    .mockReset()
    .mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (data.status === 'APARTADO' && antesDelCas) for (const a of avisos.filter(x => x.correo === where.correo)) antesDelCas(a)
      const hit = avisos.filter(a => cumple({ ...a }, where))
      for (const a of hit) {
        const { attempts, ...resto } = data as { attempts?: number | { increment: number } }
        Object.assign(a, resto)
        if (attempts !== undefined) a.attempts = typeof attempts === 'number' ? attempts : a.attempts + attempts.increment
      }
      return { count: hit.length }
    })
})

afterEach(() => {
  for (const k of ENV) setEnv(k, original[k])
})

const enviados = () => send.mock.calls.map(([opts]) => opts)
const leftover = (over: Partial<Aviso> = {}): Aviso => ({
  day: HOY,
  correo: 'ana@ejemplo.test',
  modo: 'REAL',
  status: 'APARTADO',
  attempts: 0,
  reservedAt: at(-11),
  createdAt: at(-11),
  content: { subject: 'Guardado', html: '<p>guardado</p>', text: 'guardado' },
  ...over,
})

// ── Lo que dice cada renglón ────────────────────────────────────────────────────────────────────────────────────────────

describe('altasAMediasDelDia: lo que dice cada renglón', () => {
  const unaAlta = async (over: Record<string, unknown>) => {
    filas = [fila(over)]
    const { altas } = await altasAMediasDelDia(AYER)
    return altas[0]
  }

  describe('paso en palabras (sólo del asistente)', () => {
    it.each([
      ['el plan quedó activo', { planActivationStatus: 'ACTIVE' }, 'Eligió plan, falta terminar'],
      ['el banco rechazó el plan', { planActivationStatus: 'DECLINED' }, 'No terminó el pago del plan'],
      [
        'guardó un plan',
        { v2SetupData: { step2: { businessName: 'Café' }, step3: {}, step6: { plan: { tier: 'PRO' } } } },
        'Llegó a los planes',
      ],
      ['eligió el giro', { v2SetupData: { step2: { businessName: 'Café' }, step3: { businessType: 'CAFE' } } }, 'Eligió el giro'],
      ['puso el nombre', { v2SetupData: { step2: { businessName: 'Café' } } }, 'Puso el nombre del negocio'],
      ['nada guardado', {}, 'Sólo creó la cuenta'],
    ])('%s', async (_caso, over, paso) => {
      expect((await unaAlta(over)).paso).toBe(paso)
    })

    it('el giro del formulario comercial no cuenta como paso: con el asistente en cero, «Sólo creó la cuenta» y el giro del CRM', async () => {
      const alta = await unaAlta({ crmId: 'ccrmaltasamedias00000001', crmGiro: 'Cafetería' })
      expect(alta.paso).toBe('Sólo creó la cuenta')
      expect(alta.giro).toBe('Cafetería')
    })

    it('asistente v1 con `venueType` y sin `type`: «Eligió el giro»', async () => {
      const alta = await unaAlta({ wizardVersion: 1, step3_businessInfo: { name: 'Barbería', venueType: 'SALON' } })
      expect(alta.paso).toBe('Eligió el giro')
      expect(alta.giro).toBe('SALON')
    })
  })

  describe('WhatsApp', () => {
    it.each([
      ['5512345678', 'https://wa.me/525512345678'],
      ['+52 55 1234 5678', 'https://wa.me/525512345678'],
      ['', null],
      [null, null],
    ])('%p → %p', (telefono, liga) => {
      expect(whatsappDe(telefono)).toBe(liga)
    })
  })

  it('asistente v2: negocio, teléfono del paso 2 (o del 4), giro, origen con su campaña, versión y ficha del CRM', async () => {
    versiones = [{ number: 3, publishedAt: new Date('2026-11-20T00:00:00Z') }]
    const alta = await unaAlta({
      v2SetupData: {
        step2: { businessName: '  Café Luna ', phone: '' },
        step3: { businessType: 'CAFE' },
        step4: { phone: '55 3333 4444' },
      },
      acquisitionUtm: { utm_campaign: 'pos-22' },
      crmId: 'ccrmaltasamedias00000002',
    })
    expect(alta).toEqual({
      organizationId: 'corgaltasamedias000000001',
      registradoEn: '2026-11-29T18:30:00.000Z',
      nombre: 'Ana Prueba',
      negocio: 'Café Luna',
      giro: 'CAFE',
      telefono: '55 3333 4444',
      whatsapp: 'https://wa.me/525533334444',
      correo: 'dueno@ejemplo.test',
      paso: 'Eligió el giro',
      version: 3,
      origen: 'landing_oferta · pos-22',
      fichaCrm: 'https://superadmin.test/crm/embudo/ccrmaltasamedias00000002',
    })
  })

  it('asistente v1: negocio y teléfono de su paso 3, si no el del paso 1; sin nombre guardado, el de la organización', async () => {
    const conPaso3 = await unaAlta({ wizardVersion: 1, step3_businessInfo: { name: 'Taller', phone: '5544445555' } })
    expect(conPaso3).toMatchObject({ negocio: 'Taller', telefono: '5544445555', paso: 'Puso el nombre del negocio' })
    const conPaso1 = await unaAlta({ wizardVersion: 1, orgName: 'Tienda Sol', step1_userInfo: { phone: '5566667777' } })
    expect(conPaso1).toMatchObject({ negocio: 'Tienda Sol', telefono: '5566667777' })
  })

  it('sin teléfono del asistente, el del dueño; «Nuevo Negocio» no es un nombre', async () => {
    const alta = await unaAlta({})
    expect(alta).toMatchObject({ negocio: null, telefono: '5511112222', whatsapp: 'https://wa.me/525511112222' })
  })

  it('sin dueño activo (aunque la organización traiga correo y teléfono), el renglón sale con el negocio y sin contacto', async () => {
    const alta = await unaAlta({
      orgName: 'Florería',
      firstName: null,
      lastName: null,
      duenoEmail: null,
      duenoPhone: null,
      // Lo que traería la organización: el servicio no lo lee.
      email: 'org@ejemplo.test',
      phone: '5599998888',
    })
    expect(alta).toMatchObject({ negocio: 'Florería', nombre: null, correo: null, telefono: null, whatsapp: null })
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql).sql
    expect(sql).not.toMatch(/o\."phone"/)
    expect(sql).not.toMatch(/o\."email"\s+AS/)
  })

  it('sin dueño activo tampoco sale el teléfono que escribió en el asistente: nombre, correo, teléfono y WhatsApp en null (r3 #9)', async () => {
    const alta = await unaAlta({
      v2SetupData: { step2: { businessName: 'Florería', phone: '5512340000' } },
      firstName: null,
      lastName: null,
      duenoEmail: null,
      duenoPhone: null,
    })
    expect(alta).toMatchObject({ negocio: 'Florería', nombre: null, correo: null, telefono: null, whatsapp: null })
  })

  describe('la versión de cada renglón sale del MISMO conjunto que la tabla «Versiones»', () => {
    it('v1 sembrada el 24 y v2 publicada el 29: un registro del 15 cae en los 30 días de la v1', async () => {
      versiones = [
        { number: 1, publishedAt: new Date('2026-11-24T18:00:00Z') },
        { number: 2, publishedAt: new Date('2026-11-29T18:00:00Z') },
      ]
      filas = [fila({ createdAt: new Date('2026-11-15T18:00:00Z') })]
      const { altas } = await altasAMediasDelDia('2026-11-15', T0)
      expect(altas[0].version).toBe(1)
    })

    it('25 publicaciones en un día: el registro de esa mañana lleva la versión que regía entonces', async () => {
      versiones = [
        { number: 5, publishedAt: new Date('2026-11-28T18:00:00Z') },
        ...Array.from({ length: 25 }, (_, i) => ({ number: 6 + i, publishedAt: new Date(Date.UTC(2026, 10, 29, 18, 10 * i)) })),
      ]
      filas = [fila({ createdAt: new Date('2026-11-29T14:00:00Z') })] // 08:00 de CDMX, antes de la primera del día
      const { altas } = await altasAMediasDelDia(AYER, T0)
      expect(altas[0].version).toBe(5)
    })

    it('con 1,001 versiones publicadas, un alta de los 30 días de la v1 sigue llevando la v1 (no hay tope de versiones)', async () => {
      const v2 = Date.UTC(2020, 0, 20)
      versiones = Array.from({ length: 1001 }, (_, i) => ({
        number: i + 1,
        publishedAt: new Date(i === 0 ? Date.UTC(2020, 0, 15) : v2 + (i - 1) * 3_600_000),
      }))
      filas = [fila({ createdAt: new Date('2020-01-05T18:00:00Z') })]
      const { altas } = await altasAMediasDelDia('2020-01-05', T0)
      expect(altas[0].version).toBe(1)
      // Sólo lee las versiones que delimitan el día (más la v1 y la v2), nunca las 1,001.
      const leidas = prismaMock.planOfferVersion.findMany.mock.results
      const cuantas = (await Promise.all(leidas.map((r: { value: Promise<unknown[]> }) => r.value))).reduce(
        (n: number, l: unknown[]) => n + l.length,
        0,
      )
      expect(cuantas).toBeLessThanOrEqual(4)
    })

    it('el día de una publicación: antes de ella, la anterior; después, la nueva', async () => {
      versiones = [
        { number: 1, publishedAt: new Date('2026-10-01T00:00:00Z') },
        { number: 2, publishedAt: new Date('2026-10-02T00:00:00Z') },
        { number: 3, publishedAt: new Date('2026-11-29T20:00:00Z') }, // 14:00 de CDMX
        { number: 4, publishedAt: new Date('2026-12-03T00:00:00Z') },
      ]
      filas = [fila({ createdAt: new Date('2026-11-29T15:00:00Z') }), fila({ createdAt: new Date('2026-11-29T21:00:00Z') })]
      const { altas } = await altasAMediasDelDia(AYER, T0)
      expect(altas.map(a => a.version)).toEqual([2, 3])
    })

    it('con la v1 sola, sus 30 días se cuentan desde el «ahora» de la vuelta, no desde el reloj del proceso', async () => {
      servicioReal()
      versiones = [{ number: 1, publishedAt: new Date('2001-01-01T00:00:00Z') }]
      filas = [fila({ createdAt: new Date('2001-05-10T18:00:00Z') })]
      await runAvisoAltasAMedias(new Date('2001-05-11T14:30:00Z')) // en la mañana de CDMX
      expect(enviados()[0].text).toContain('oferta v1')
    })
  })

  it('UNA lectura: los del día de CDMX, con el total de la ventana y tope de 50; sin renglones, total 0', async () => {
    filas = [fila({ total: 73 })]
    expect((await altasAMediasDelDia(AYER)).total).toBe(73)
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    const consulta = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
    expect(consulta.sql).toMatch(/COUNT\(\*\) OVER\(\)/)
    expect(consulta.sql).toMatch(/LIMIT 50/)
    const fechas = consulta.values.filter((v): v is Date => v instanceof Date).map(d => d.toISOString())
    expect(fechas).toEqual(expect.arrayContaining(['2026-11-29T06:00:00.000Z', '2026-11-30T06:00:00.000Z']))

    filas = []
    expect(await altasAMediasDelDia(AYER)).toEqual({ altas: [], total: 0 })
  })
})

// ── La vuelta ───────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('la vuelta de la mañana', () => {
  beforeEach(servicioReal)

  it('sin altas a medias no aparta nada', async () => {
    filas = []
    await runAvisoAltasAMedias(T0)
    expect(prismaMock.avisoAltasAMedias.createMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('la lista se vació justo antes de apartar: la relectura DENTRO de la transacción, tras el candado, la ve vacía y no sale nada', async () => {
    destinatariosAntesDelCandado = ['ana@ejemplo.test']
    destinatarios = []
    await runAvisoAltasAMedias(T0)
    expect(orden).toEqual(['lista', 'candado', 'destinatarios'])
    expect(avisos).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })

  it('a las 07:59 no manda (ni lee la lista)', async () => {
    await runAvisoAltasAMedias(at(-1))
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('a las 08:00 aparta los dos en UNA transacción con el candado del día y manda dos correos iguales, cada uno con su llave', async () => {
    await runAvisoAltasAMedias(T0)

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    const candado = prismaMock.$executeRaw.mock.calls[0][0] as Prisma.Sql
    expect(candado.sql).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/)
    expect(candado.values).toEqual([`altas-a-medias:${HOY}`])
    expect(orden).toEqual(['lista', 'candado', 'destinatarios', 'apartar'])
    expect(prismaMock.avisoAltasAMedias.createMany).toHaveBeenCalledTimes(1)
    expect(avisos.map(a => [a.day, a.correo, a.modo])).toEqual([
      [HOY, 'ana@ejemplo.test', 'REAL'],
      [HOY, 'beto@ejemplo.test', 'REAL'],
    ])

    const [a, b] = enviados()
    expect(enviados()).toHaveLength(2)
    expect(a.to).toBe('ana@ejemplo.test')
    expect(b.to).toBe('beto@ejemplo.test')
    expect(a.idempotencyKey).toBe(`altas-a-medias:${HOY}:${huella('ana@ejemplo.test')}`)
    expect(b.idempotencyKey).toBe(`altas-a-medias:${HOY}:${huella('beto@ejemplo.test')}`)
    expect(a.idempotencyKey).toMatch(/^altas-a-medias:2026-11-30:[0-9a-f]{16}$/)
    expect([b.subject, b.html, b.text]).toEqual([a.subject, a.html, a.text])

    // El estándar de correos: sin emoji, isotipo arriba y abajo, botón negro, texto.
    expect(a.subject.length).toBeLessThanOrEqual(60)
    expect(a.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(a.html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
    expect(a.html).toContain('background-color:#000000')
    expect(a.text.length).toBeGreaterThan(0)
  })

  it('todo con escapeHtml: un nombre con etiquetas no se cuela en el HTML', async () => {
    filas = [fila({ v2SetupData: { step2: { businessName: '<script>x</script>' } } })]
    await runAvisoAltasAMedias(T0)
    expect(enviados()[0].html).not.toContain('<script>x</script>')
    expect(enviados()[0].html).toContain('&lt;script&gt;')
  })

  it('«Escribirle por WhatsApp», «Ver su ficha en el CRM» y «y N más»', async () => {
    filas = [fila({ crmId: 'ccrmaltasamedias00000003', total: 53 })]
    await runAvisoAltasAMedias(T0)
    const { html, text } = enviados()[0]
    expect(html).toContain('href="https://wa.me/525511112222"')
    expect(html).toContain('Escribirle por WhatsApp')
    expect(html).toContain('href="https://superadmin.test/crm/embudo/ccrmaltasamedias00000003"')
    expect(html).toContain('Ver su ficha en el CRM')
    expect(html).toContain('y 52 más')
    expect(text).toContain('y 52 más')
  })

  it('a las 12:00 ya no aparta', async () => {
    await runAvisoAltasAMedias(at(4 * 60))
    expect(prismaMock.avisoAltasAMedias.createMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('con cualquier renglón de hoy, no aparta otra vez', async () => {
    avisos = [leftover({ status: 'ENVIADO', content: {} })]
    await runAvisoAltasAMedias(at(30))
    expect(prismaMock.avisoAltasAMedias.createMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('la llave cabe en 256 aunque el correo mida 235', async () => {
    const largo = `${'a'.repeat(222)}@ejemplo.test`
    expect(largo).toHaveLength(235)
    destinatarios = [largo]
    await runAvisoAltasAMedias(T0)
    const llave = enviados()[0].idempotencyKey as string
    expect(llave.length).toBeLessThanOrEqual(256)
    expect(llave).toBe(`altas-a-medias:${HOY}:${huella(largo)}`)
  })

  it('tras ENVIADO el contenido se vacía', async () => {
    await runAvisoAltasAMedias(T0)
    expect(avisos.map(a => [a.status, a.content])).toEqual([
      ['ENVIADO', {}],
      ['ENVIADO', {}],
    ])
  })

  it('un rechazo permanente cierra el renglón (CERRADO) y sin contenido', async () => {
    send.mockResolvedValue({ ok: false, transient: false, errorCode: 'validation_error' })
    destinatarios = ['ana@ejemplo.test']
    await runAvisoAltasAMedias(T0)
    expect(avisos[0]).toMatchObject({ status: 'CERRADO', content: {} })
  })
})

// ── La hora de la vuelta ────────────────────────────────────────────────────────────────────────────────────────────────

describe('la hora: la vuelta decide al EMPEZAR y lo guardado lleva la hora real de la escritura', () => {
  beforeEach(servicioReal)
  let reloj: number
  let spy: jest.SpyInstance
  beforeEach(() => {
    reloj = 1_000_000_000
    spy = jest.spyOn(Date, 'now').mockImplementation(() => reloj)
  })
  afterEach(() => spy.mockRestore())

  /** La lectura de la retoma tarda `minutos` (reintentos, una base lenta). */
  const retomaQueTarda = (minutos: number) =>
    prismaMock.avisoAltasAMedias.findMany.mockImplementationOnce(async () => {
      reloj += minutos * MIN
      return []
    })
  const horasGuardadas = () => avisos.map(a => [a.createdAt.toISOString(), a.reservedAt.toISOString(), a.status])
  const dos = (cuando: Date) => [
    [cuando.toISOString(), cuando.toISOString(), 'ENVIADO'],
    [cuando.toISOString(), cuando.toISOString(), 'ENVIADO'],
  ]

  it('arranca a las 11:59:59 y escribe a las 12:00:01 (la lista y los destinatarios tardan): SÍ aparta, con 12:00:01', async () => {
    prismaMock.$queryRaw.mockImplementationOnce(async () => {
      reloj += 1_000
      return filas
    })
    prismaMock.platformSettings.findUnique.mockImplementationOnce(async () => {
      reloj += 1_000
      return { avisosDelAltaCorreos: destinatarios }
    })
    const inicio = new Date(T0.getTime() + 239 * MIN + 50_000) // 11:59:59 de CDMX
    await runAvisoAltasAMedias(inicio)
    expect(horasGuardadas()).toEqual(dos(new Date(inicio.getTime() + 2_000)))
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('una retoma de 14 min desde las 11:50 no le quita el día: aparta con la hora real de la escritura (12:04)', async () => {
    retomaQueTarda(14)
    await runAvisoAltasAMedias(at(3 * 60 + 50))
    expect(horasGuardadas()).toEqual(dos(at(3 * 60 + 64)))
  })

  it('la espera del candado cuenta en la hora guardada', async () => {
    prismaMock.$executeRaw.mockImplementationOnce(async () => {
      reloj += 3 * MIN // otra vuelta tenía el candado
      orden.push('candado')
      return 0
    })
    await runAvisoAltasAMedias(T0)
    expect(horasGuardadas()).toEqual(dos(at(3)))
  })

  it('a las 08:00 con una retoma de 5 min: lo guardado lleva 08:05, no la hora de arranque', async () => {
    retomaQueTarda(5)
    await runAvisoAltasAMedias(T0)
    expect(horasGuardadas()).toEqual(dos(at(5)))
  })

  it('la retoma no mira la etiqueta del día: apartado el martes 01:00 con etiqueta del lunes, el miércoles 00:04 se retoma (23 h 04 min)', async () => {
    // El lunes la vuelta arranca a las 11:49 (decide el día: lunes) y la lista tarda hasta el martes a la 01:00, cuando escribe.
    prismaMock.$queryRaw.mockImplementationOnce(async () => {
      reloj += 13 * HORA + 11 * MIN
      return filas
    })
    send.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'timeout' })
    send.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'timeout' })
    const lunes1149 = new Date('2026-11-30T17:49:00Z')
    await runAvisoAltasAMedias(lunes1149)
    const martes0100 = new Date('2026-12-01T07:00:00Z')
    expect(avisos.map(a => [a.day, a.status, a.createdAt.toISOString()])).toEqual([
      [HOY, 'FALLO', martes0100.toISOString()],
      [HOY, 'FALLO', martes0100.toISOString()],
    ])

    // El miércoles a las 00:04 la llave sigue viva (23 h 04 min): se retoma y sale, en vez de que el barrido la cierre sin envío.
    send.mockClear()
    reloj += 23 * HORA + 4 * MIN
    await runAvisoAltasAMedias(new Date('2026-12-02T06:04:00Z'))
    expect(send).toHaveBeenCalledTimes(2)
    expect(avisos.map(a => a.status)).toEqual(['ENVIADO', 'ENVIADO'])
  })

  it('arranca a las 12:00:00: no abre envío nuevo, pero sí retoma lo pendiente', async () => {
    const mediodia = new Date(T0.getTime() + 240 * MIN - 9_000)
    avisos = [leftover({ createdAt: T0, reservedAt: new Date(mediodia.getTime() - 30 * MIN) })]
    await runAvisoAltasAMedias(mediodia)
    expect(prismaMock.avisoAltasAMedias.createMany).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
    expect(avisos[0].status).toBe('ENVIADO')
  })
})

// ── El barrido de lo viejo ──────────────────────────────────────────────────────────────────────────────────────────────

describe('el barrido de lo de más de 24 h', () => {
  beforeEach(servicioReal)
  const TARDE = at(8 * 60)
  const hace = (horas: number) => new Date(TARDE.getTime() - horas * HORA)

  it('al empezar la vuelta, lo de más de 24 h que todavía guarda el correo se cierra y se vacía, sin mandar nada', async () => {
    avisos = [
      leftover({ day: AYER, createdAt: hace(25), reservedAt: hace(25) }),
      leftover({
        day: '2026-11-20',
        correo: 'beto@ejemplo.test',
        status: 'FALLO',
        attempts: 2,
        createdAt: hace(200),
        reservedAt: hace(199),
      }),
      leftover({
        day: '2026-11-20',
        correo: 'carla@ejemplo.test',
        status: 'ENVIADO',
        content: {},
        createdAt: hace(200),
        reservedAt: hace(200),
      }),
    ]
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
    expect(avisos.map(a => [a.correo, a.status, a.content])).toEqual([
      ['ana@ejemplo.test', 'CERRADO', {}],
      ['beto@ejemplo.test', 'CERRADO', {}],
      ['carla@ejemplo.test', 'ENVIADO', {}],
    ])
  })

  it('lo de menos de 24 h no lo toca el barrido: lo termina la retoma', async () => {
    avisos = [leftover({ day: AYER, status: 'FALLO', attempts: 1, createdAt: hace(23), reservedAt: hace(23) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).toHaveBeenCalledTimes(1)
    expect(avisos[0].status).toBe('ENVIADO')
  })
})

// ── La retoma ───────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('la retoma (a cualquier hora)', () => {
  beforeEach(servicioReal)
  /** 16:00 de CDMX: fuera de la ventana; sólo se retoma. */
  const TARDE = at(8 * 60)

  it('un APARTADO de 11 min y un FALLO transitorio con 5 intentos se reenvían con el MISMO contenido y la MISMA llave', async () => {
    avisos = [
      leftover({ reservedAt: new Date(TARDE.getTime() - 11 * MIN), createdAt: at(-30) }),
      leftover({ correo: 'beto@ejemplo.test', status: 'FALLO', attempts: 5, reservedAt: at(10), createdAt: at(-30) }),
    ]
    await runAvisoAltasAMedias(TARDE)
    expect(enviados().map(e => [e.to, e.idempotencyKey, e.subject, e.html, e.text])).toEqual([
      ['ana@ejemplo.test', `altas-a-medias:${HOY}:${huella('ana@ejemplo.test')}`, 'Guardado', '<p>guardado</p>', 'guardado'],
      ['beto@ejemplo.test', `altas-a-medias:${HOY}:${huella('beto@ejemplo.test')}`, 'Guardado', '<p>guardado</p>', 'guardado'],
    ])
    expect(avisos.map(a => a.status)).toEqual(['ENVIADO', 'ENVIADO'])
    expect(prismaMock.avisoAltasAMedias.createMany).not.toHaveBeenCalled()
  })

  it('un 409 «concurrent_idempotent_requests» es transitorio: suma un intento y conserva el contenido', async () => {
    send.mockResolvedValue({ ok: false, transient: false, errorCode: 'concurrent_idempotent_requests' })
    avisos = [leftover({ status: 'FALLO', attempts: 5, createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(avisos[0]).toMatchObject({ status: 'FALLO', attempts: 6 })
    expect(avisos[0].content).toMatchObject({ subject: 'Guardado' })
  })

  it('un renglón CERRADO no se retoma', async () => {
    avisos = [leftover({ status: 'CERRADO', attempts: 3, createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
  })

  it('un FALLO transitorio se retoma tenga los intentos que tenga (lo cierra el tiempo, no un contador)', async () => {
    avisos = [leftover({ status: 'FALLO', attempts: 120, createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).toHaveBeenCalledTimes(1)
    expect(avisos[0].status).toBe('ENVIADO')
  })

  it('si otro proceso ganó el compare-and-set, no se manda', async () => {
    avisos = [leftover({ createdAt: at(-30) })]
    antesDelCas = a => (a.reservedAt = at(5))
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
  })

  it('un renglón REAL no se retoma en modo de prueba', async () => {
    setEnv('NODE_ENV', 'test')
    modoPrueba()
    avisos = [leftover({ modo: 'REAL', createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
  })

  it('en modo de prueba, un renglón de otro buzón no se retoma', async () => {
    setEnv('NODE_ENV', 'test')
    modoPrueba('pruebas@ejemplo.test')
    avisos = [leftover({ modo: 'PRUEBA', correo: 'otro@ejemplo.test', createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
  })

  it('a 23 h 50 min de su primer envío ni se llama a Resend (la llave vence a las 24 h): el renglón se cierra y se vacía', async () => {
    const ahora = new Date(T0.getTime() + 23 * HORA + 50 * MIN)
    avisos = [leftover({ status: 'FALLO', attempts: 3, createdAt: T0, reservedAt: T0 })]
    await runAvisoAltasAMedias(ahora)
    expect(send).not.toHaveBeenCalled()
    expect(avisos[0]).toMatchObject({ status: 'CERRADO', content: {} })
  })
})

// ── Quién puede mandar ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('modo', () => {
  const nadaLeido = () => {
    expect(prismaMock.avisoAltasAMedias.findMany).not.toHaveBeenCalled()
    expect(prismaMock.avisoAltasAMedias.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.avisoAltasAMedias.updateMany).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  }

  it('un servidor local sin la bandera no lee nada', async () => {
    await runAvisoAltasAMedias(T0)
    nadaLeido()
  })

  it('con la bandera pero sin el buzón de prueba no lee nada', async () => {
    setEnv('ALTAS_A_MEDIAS_SANDBOX', 'true')
    await runAvisoAltasAMedias(T0)
    nadaLeido()
  })

  it('con las dos, manda SÓLO al buzón de prueba, con «[PRUEBA] » y su propia llave', async () => {
    modoPrueba('Pruebas@Ejemplo.test')
    filas = [fila({ total: 123456 })]
    await runAvisoAltasAMedias(T0)
    expect(prismaMock.platformSettings.findUnique).not.toHaveBeenCalled()
    expect(enviados()).toHaveLength(1)
    const [e] = enviados()
    expect(e.to).toBe('pruebas@ejemplo.test')
    expect(e.subject.startsWith('[PRUEBA] ')).toBe(true)
    expect(e.subject.length).toBeLessThanOrEqual(60)
    expect(e.idempotencyKey).toBe(`altas-a-medias-prueba:${HOY}:${huella('pruebas@ejemplo.test')}`)
    expect(avisos.map(a => [a.correo, a.modo])).toEqual([['pruebas@ejemplo.test', 'PRUEBA']])
  })

  it('en producción, pero no en el servicio real, no manda', async () => {
    setEnv('NODE_ENV', 'production')
    await runAvisoAltasAMedias(T0)
    nadaLeido()
  })

  it('el servicio real con la bandera lanza, antes de leer nada', async () => {
    servicioReal()
    modoPrueba()
    await expect(runAvisoAltasAMedias(T0)).rejects.toThrow(/ALTAS_A_MEDIAS_SANDBOX/)
    nadaLeido()
  })
})
