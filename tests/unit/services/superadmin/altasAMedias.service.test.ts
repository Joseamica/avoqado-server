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
  prismaMock.planOfferVersion.findMany.mockReset().mockResolvedValue([])
  prismaMock.planOfferVersion.findFirst.mockReset().mockResolvedValue(null)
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
    prismaMock.planOfferVersion.findMany.mockResolvedValue([{ number: 3, publishedAt: new Date('2026-11-20T00:00:00Z') }])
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

  it('un rechazo permanente cierra el renglón con 99 intentos y sin contenido', async () => {
    send.mockResolvedValue({ ok: false, transient: false, errorCode: 'validation_error' })
    destinatarios = ['ana@ejemplo.test']
    await runAvisoAltasAMedias(T0)
    expect(avisos[0]).toMatchObject({ status: 'FALLO', attempts: 99, content: {} })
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

  it('un FALLO permanente no se retoma', async () => {
    avisos = [leftover({ status: 'FALLO', attempts: 99, content: {}, createdAt: at(-30) })]
    await runAvisoAltasAMedias(TARDE)
    expect(send).not.toHaveBeenCalled()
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

  it('a 23 h 50 min de su primer envío no se manda (la llave de Resend vence a las 24 h) y el renglón se cierra', async () => {
    const ahora = new Date(T0.getTime() + 23 * HORA + 50 * MIN)
    avisos = [leftover({ status: 'FALLO', attempts: 3, createdAt: T0, reservedAt: T0 })]
    await runAvisoAltasAMedias(ahora)
    expect(send).toHaveBeenCalledTimes(1)
    await expect(send.mock.results[0].value).resolves.toMatchObject({ ok: false, errorCode: expect.any(String) })
    expect(avisos[0]).toMatchObject({ status: 'FALLO', attempts: 99, content: {} })
  })
})

// ── Quién puede mandar ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('modo', () => {
  const nadaLeido = () => {
    expect(prismaMock.avisoAltasAMedias.findMany).not.toHaveBeenCalled()
    expect(prismaMock.avisoAltasAMedias.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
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
