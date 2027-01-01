/**
 * Encargos, bloque 1a-1: la página del cliente contra la app entera (rutas, límites, manejador de errores y log) y Postgres real.
 * Simulado: la firma de las fotos.
 */
const mockLineas: string[] = []
/** El logger de verdad, con sus dos formatos (texto en desarrollo, JSON en producción), escribiendo aquí. */
jest.mock('@/config/logger', () => {
  const winston = jest.requireActual('winston')
  const { Writable } = jest.requireActual('stream')
  const { contextFormat } = jest.requireActual('@/observability/logContext')
  delete process.env.SIMPLE_LOGGING
  process.env.LOG_DIR = jest
    .requireActual('fs')
    .mkdtempSync(jest.requireActual('path').join(jest.requireActual('os').tmpdir(), 'encargos-'))
  const real = jest.requireActual('@/config/logger')
  const { combine, timestamp, splat, json } = winston.format
  const deDesarrollo = real.default.transports.find((t: any) => t instanceof winston.transports.File).format
  real.default.clear()
  for (const format of [deDesarrollo, combine(contextFormat(), timestamp(), splat(), json())])
    real.default.add(
      new winston.transports.Stream({
        format,
        stream: new Writable({ write: (linea: Buffer, _: string, listo: () => void) => (mockLineas.push(String(linea)), listo()) }),
      }),
    )
  return real
})
const mockFirmar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  ...jest.requireActual('@/services/privateStorage.service'),
  signPrivatePreviewUrl: (...args: unknown[]) => mockFirmar(...args),
}))

import type { VenueStatus } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { aprobarPorLiga, cancelar, moverFecha, otraLiga } from '@/services/workOrders/cotizacion.service'
import type { BorradorInput } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos, pieza, reloj } from '../../__helpers__/encargos'

describe('Encargos: la página del cliente', () => {
  const { sucursal, ajustar, persona, cliente, foto, mandar, aprobar, limpiar } = escenarioDeEncargos()
  const antes = process.env.WORK_ORDERS_AVAILABLE
  const NOMBRE = 'Quien Aprueba'
  let venueId = ''
  let staffId = ''

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const crear = async (cambios: Partial<BorradorInput> = {}, en = venueId) =>
    crearEncargo(en, alta(await cliente(en), { draft: borrador(cambios) }), dueno())
  const encargo = (id: string) => prisma.workOrder.findUniqueOrThrow({ where: { id } })
  const guardar = async (id: string, cambios: Partial<BorradorInput> = {}) => {
    const { version, venueId: suya } = await encargo(id)
    return guardarBorrador(suya, id, { expectedVersion: version, draft: borrador(cambios) }, dueno())
  }
  const cancelarlo = async (id: string) =>
    cancelar(venueId, id, { expectedVersion: (await encargo(id)).version, reason: 'Motivo privado' }, dueno())
  const liga = async (id: string) => (await encargo(id)).publicToken
  /** Un encargo con su primera cotización ya mandada, y su liga. */
  const mandado = async (cambios: Partial<BorradorInput> = {}) => {
    const { id } = await crear(cambios)
    await mandar(id)
    return { id, token: await liga(id) }
  }
  const conPrecio = (unitPrice: number, title = 'Pieza') => ({
    pieces: [pieza({ title, lines: [{ concept: 'Trabajo', quantity: 1, unitPrice }] })],
  })

  let visita = 0
  const pedir = (metodo: 'get' | 'post', ruta: string) => {
    const url = `/api/v1/public/work-orders/${ruta}`
    const peticion = metodo === 'get' ? request(app).get(url) : request(app).post(url)
    return peticion.set('CF-Connecting-IP', `10.0.${visita >> 8}.${visita++ & 255}`)
  }
  const ver = (token: string) => pedir('get', token)
  const aprobarla = (token: string, quoteNumber: number, name: unknown = NOMBRE) =>
    pedir('post', `${token}/approve`).send({ quoteNumber, name })

  beforeAll(async () => {
    process.env.WORK_ORDERS_AVAILABLE = 'true'
    venueId = await sucursal()
    staffId = await persona(venueId)
  })
  beforeEach(() => mockFirmar.mockReset().mockResolvedValue('https://firma.example/foto'))
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })
  afterAll(async () => {
    if (antes === undefined) delete process.env.WORK_ORDERS_AVAILABLE
    else process.env.WORK_ORDERS_AVAILABLE = antes
    await limpiar()
  })

  it('la respuesta no trae costos, ganancia, teléfono ni correo del cliente, ids, notas ni datos no visibles', async () => {
    const suya = await sucursal()
    await ajustar(suya, {
      itemNoun: 'anillo',
      howToPay: 'Transferencia o efectivo',
      contactPhone: '5512345678',
      fields: [
        { label: 'Medidas', visibleToCustomer: false },
        { label: 'Color', visibleToCustomer: true },
      ],
    })
    await prisma.venue.update({ where: { id: suya }, data: { logo: 'https://logo.example/l.png' } })
    const customerId = await cliente(suya, {
      firstName: 'Clienta',
      lastName: 'Reservada',
      phone: '+525587654321',
      email: 'reservada@example.test',
    })
    const cotizacion = (cambios: Partial<BorradorInput> = {}) =>
      borrador({
        depositAmount: 100.5,
        promisedOn: '2099-12-31',
        promisedTime: '17:00',
        terms: 'Sin cambios después de aprobar',
        pieces: [
          pieza({
            title: 'Anillo de prueba',
            fields: [
              { key: 'medidas', label: 'Medidas', value: 'Talla secreta', visibleToCustomer: false },
              { key: 'color', label: 'Color', value: 'Dorado', visibleToCustomer: true },
            ],
            lines: [{ concept: 'Hechura', quantity: 1.5, unitPrice: 201.35 }],
            costs: {
              markupPercent: 937.5, // ni una hora ni un UUID lo pueden traer por casualidad
              lines: [{ concept: 'Material caro', quantity: 1, unit: 'pza', unitCost: 111.11, extraPercent: 9 }],
            },
          }),
        ],
        ...cambios,
      })
    const { id, draft } = await crearEncargo(suya, alta(customerId, { sellerStaffId: await persona(suya), draft: cotizacion() }), dueno())
    const [{ itemId, fields, lines, costs }] = draft!.pieces
    const photoIds = [await foto(itemId)]
    await guardar(id, cotizacion({ pieces: [{ itemId, title: 'Anillo de prueba', fields, lines, costs, photoIds }] }))
    await mandar(id)
    const token = await liga(id)
    expect((await aprobarla(token, 1)).status).toBe(200)

    const { body, text } = await ver(token)
    expect(body).toEqual({
      success: true,
      data: {
        business: {
          name: expect.any(String),
          logo: 'https://logo.example/l.png',
          contactPhone: '+525512345678',
          timezone: 'America/Mexico_City',
        },
        folio: 'E-0001',
        status: 'ACCEPTED',
        itemNoun: 'anillo',
        howToPay: 'Transferencia o efectivo',
        ready: false,
        taxIncluded: true,
        received: 0,
        forgiven: 0,
        remaining: 302.03,
        depositMissing: 100.5,
        dueOn: null,
        payments: [],
        promisedOn: '2099-12-31',
        promisedTime: '17:00',
        agreed: {
          number: 1,
          total: 302.03,
          promisedOn: '2099-12-31',
          promisedTime: '17:00',
          acceptedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
          acceptedByName: NOMBRE,
        },
        quote: {
          number: 1,
          approvable: false,
          expired: false,
          total: 302.03,
          depositAmount: 100.5,
          validUntil: '2099-12-31',
          promisedOn: '2099-12-31',
          promisedTime: '17:00',
          terms: 'Sin cambios después de aprobar',
          pieces: [
            {
              title: 'Anillo de prueba',
              fields: [{ label: 'Color', value: 'Dorado' }],
              lines: [{ concept: 'Hechura', quantity: 1.5, unitPrice: 201.35, amount: 302.03 }],
              total: 302.03,
              photos: ['https://firma.example/foto'],
            },
          ],
        },
      },
    })
    const guardado = await prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: { quotes: { include: { items: { include: { lines: true } } } }, items: { include: { files: true } } },
    })
    const privados = [
      ...JSON.stringify(guardado).matchAll(/"c[a-z0-9]{24}"/g),
      'Material caro',
      '111.11',
      '937.5',
      'Talla secreta',
      'Medidas',
      'medidas',
      '87654321',
      'reservada',
      'Clienta',
      'Persona Prueba',
      guardado.items[0].files[0].path,
      token,
    ].map(p => (typeof p === 'string' ? p : p[0].slice(1, -1)))
    expect(privados.length).toBeGreaterThan(20) // los ids sí se encontraron
    for (const privado of privados) expect(text).not.toContain(privado)
  })

  it('sin mandar, token viejo, mal formado, con % suelto y de un encargo inexistente: el MISMO 404, byte por byte', async () => {
    const sinMandar = await crear()
    const { id, token: viejo } = await mandado()
    await otraLiga(venueId, id, (await encargo(id)).version, dueno())
    const nueva = await liga(id)
    expect((await ver(nueva)).status).toBe(200)

    const buscar = jest.spyOn(prisma.workOrder, 'findUnique')
    /** Lo que se ve de cada respuesta, después de comprobar cuántas veces se buscó en la base. */
    const probar = async (busquedas: number, tokens: string[]) => {
      const vistas = []
      for (const token of tokens)
        for (const peticion of [
          () => ver(token),
          () => aprobarla(token, 1),
          () => aprobarla(token, 99),
          () => aprobarla(token, 1, ''), // ni un nombre en blanco ni un cuerpo vacío dicen si la liga existe
          () => pedir('post', `${token}/approve`).send({}),
        ]) {
          buscar.mockClear()
          const { status, text, headers } = await peticion()
          expect([token, buscar.mock.calls.length]).toEqual([token, busquedas])
          const deCadaUna = /^(date|x-correlation-id|ratelimit-.*)$/
          vistas.push({ status, text, headers: Object.entries(headers).filter(([h]) => !deCadaUna.test(h)) })
        }
      return vistas
    }
    const [primera, ...resto] = [
      ...(await probar(1, [await liga(sinMandar.id), viejo, 'x'.repeat(32)])), // el mismo trabajo para las tres
      ...(await probar(0, ['corto', `${nueva}x`, nueva.slice(1), `${nueva.slice(0, -1)}.`, `${nueva}%`, `${nueva}%0A`, '%E0%A4%A'])),
    ]
    expect(primera.status).toBe(404)
    expect(JSON.parse(primera.text)).toEqual({ message: 'No encontramos este encargo.', code: 'WORK_ORDER_NOT_FOUND' })
    for (const r of resto) expect(r).toEqual(primera)
    expect((await encargo(id)).status).toBe('QUOTED')
  })

  it('escondida, la liga que abría contesta ese mismo 404 sin buscar nada', async () => {
    const { id, token } = await mandado()
    const noExiste = await ver('x'.repeat(32))
    const buscar = jest.spyOn(prisma.workOrder, 'findUnique')
    process.env.WORK_ORDERS_AVAILABLE = 'false'
    try {
      for (const r of [await ver(token), await aprobarla(token, 1)]) expect([r.status, r.text]).toEqual([404, noExiste.text])
      expect(buscar).not.toHaveBeenCalled()
    } finally {
      process.env.WORK_ORDERS_AVAILABLE = 'true'
    }
    expect((await encargo(id)).status).toBe('QUOTED')
  })

  it('si el negocio apagó Encargos en sus ajustes, lo ya mandado se sigue viendo y aprobando', async () => {
    const suya = await sucursal()
    const { id } = await crear({}, suya)
    await mandar(id)
    const token = await liga(id)
    await ajustar(suya, { enabled: false })
    expect((await ver(token)).body.data.quote.approvable).toBe(true)
    expect((await aprobarla(token, 1)).body).toMatchObject({ approvedNumber: 1, data: { status: 'ACCEPTED' } })
  })

  it('aprobada 1 + mandada 2 + borrador 3: enseña lo acordado de la 1 y deja aprobar la 2', async () => {
    const { id, token } = await mandado({ ...conPrecio(100), promisedOn: '2099-12-31' })
    await aprobar(id)
    await guardar(id, { ...conPrecio(200, 'Segunda'), promisedOn: '2100-01-15', promisedTime: '09:30' })
    await mandar(id)
    // Con centavos: los milisegundos de una fecha podrían traer «333» por casualidad.
    await guardar(id, conPrecio(333.33, 'Tercera'))

    const { body, text } = await ver(token)
    expect(body.data).toMatchObject({
      status: 'ACCEPTED',
      promisedOn: '2099-12-31',
      promisedTime: null,
      agreed: { number: 1, total: 100, promisedOn: '2099-12-31', promisedTime: null, acceptedByName: null },
      quote: { number: 2, total: 200, approvable: true, promisedOn: '2100-01-15', promisedTime: '09:30', pieces: [{ title: 'Segunda' }] },
    })
    expect(text).not.toMatch(/Tercera|333\.33/)

    const r = await aprobarla(token, 2)
    expect(r.body).toMatchObject({
      success: true,
      approvedNumber: 2,
      data: { promisedOn: '2100-01-15', agreed: { number: 2, acceptedByName: NOMBRE }, quote: { number: 2, approvable: false } },
    })
    expect(r.text).not.toMatch(/Tercera|333\.33/)
  })

  it('aprobada 1 + borrador 2: enseña la 1, no aprobable, sin decir que hay un cambio', async () => {
    const { id, token } = await mandado()
    await aprobar(id)
    const sinCambio = (await ver(token)).text
    await guardar(id, conPrecio(999, 'Lo que viene'))
    expect((await ver(token)).text).toBe(sinCambio)
    expect(JSON.parse(sinCambio).data).toMatchObject({ agreed: { number: 1 }, quote: { number: 1, approvable: false, expired: false } })
    // Ni preguntando por ella: el borrador contesta lo mismo que un número que no existe.
    const [borradorMismo, noExiste] = [await aprobarla(token, 2), await aprobarla(token, 77)]
    expect([borradorMismo.status, borradorMismo.text]).toEqual([noExiste.status, noExiste.text])
    expect(borradorMismo.body.code).toBe('WORK_ORDER_QUOTE_CHANGED')
  })

  it('cancelado abre y dice CANCELLED, sin poder aprobar', async () => {
    const [sinAprobar, aprobado] = [await mandado(), await mandado()]
    await aprobarla(aprobado.token, 1)
    for (const { id, token } of [sinAprobar, aprobado]) {
      await cancelarlo(id)
      const r = await ver(token)
      expect(r.status).toBe(200)
      expect(r.body.data).toMatchObject({ status: 'CANCELLED', quote: { number: 1, approvable: false } })
      expect(r.text).not.toContain('Motivo privado')
    }
    // Si su aprobación había quedado, se lo dice.
    for (const [{ token }, approved] of [
      [sinAprobar, false],
      [aprobado, true],
    ] as const) {
      const r = await aprobarla(token, 1)
      expect(r.status).toBe(409)
      expect(r.body).toEqual({ message: expect.any(String), code: 'WORK_ORDER_CLOSED', details: { approved } })
    }
  })

  it('las fotos son sólo las de esa versión y salen firmadas', async () => {
    const { id, draft } = await crear()
    const { itemId } = draft!.pieces[0]
    const [una, dos, delBorrador] = [await foto(itemId), await foto(itemId), await foto(itemId)]
    await foto(itemId) // nadie la eligió
    await guardar(id, { pieces: [pieza({ itemId, photoIds: [dos, una] })] })
    await mandar(id)
    await guardar(id, { pieces: [pieza({ itemId, photoIds: [delBorrador] })] })
    const token = await liga(id)
    const rutas = new Map((await prisma.workOrderFile.findMany({ where: { itemId }, take: 4 })).map(f => [f.id, f.path]))
    const firma = (foto: string) => `https://firma.example/${rutas.get(foto)!.slice(-12)}`
    mockFirmar.mockClear().mockImplementation(async (path: string) => `https://firma.example/${path.slice(-12)}`)

    expect((await ver(token)).body.data.quote.pieces[0].photos).toEqual([firma(dos), firma(una)]) // en el orden en que se eligieron
    expect(mockFirmar.mock.calls.map(([path]) => path).sort()).toEqual([rutas.get(una), rutas.get(dos)].sort())
  })

  it.each(NON_OPERATIONAL_VENUE_STATUSES)(
    'con el negocio en %s la liga no se lee ni se aprueba, con el 404 de siempre; al reactivarlo vuelve a abrir',
    async status => {
      const { id, token } = await mandado()
      const { body: noAbre } = await ver('x'.repeat(32))
      const { status: antes } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
      const poner = (nuevo: VenueStatus) => prisma.venue.update({ where: { id: venueId }, data: { status: nuevo } })
      await poner(status)
      try {
        const [leida, aprobada] = [await ver(token), await aprobarla(token, 1)]
        expect([leida.status, leida.body, aprobada.status, aprobada.body]).toEqual([404, noAbre, 404, noAbre])
        // Si lo suspenden cuando la aprobación ya pasó por la puerta de la ruta, el servicio tampoco la deja.
        await expect(aprobarPorLiga(token, { quoteNumber: 1, name: NOMBRE }, { ip: '' })).rejects.toMatchObject({
          code: 'WORK_ORDER_NOT_FOUND',
        })
        expect((await encargo(id)).acceptedQuoteId).toBeNull()
      } finally {
        await poner(antes)
      }
      expect([(await ver(token)).status, (await aprobarla(token, 1)).status]).toEqual([200, 200])
    },
  )

  it('si falta una sola foto elegida contesta 503, nunca la cotización con menos; aprobar sí quedó y repetir lo confirma', async () => {
    const { id, draft } = await crear()
    const { itemId } = draft!.pieces[0]
    const [una, dos] = [await foto(itemId), await foto(itemId)]
    await guardar(id, { pieces: [pieza({ itemId, photoIds: [una, dos] })] })
    await mandar(id)
    const token = await liga(id)
    const { path } = await prisma.workOrderFile.findUniqueOrThrow({ where: { id: dos } })
    mockFirmar.mockImplementation(async (ruta: string) => {
      if (ruta === path) throw new Error('No se pudo firmar')
      return 'https://firma.example/una'
    })
    const incompleto = { message: 'No pudimos cargar todas las fotos de este encargo. Inténtalo de nuevo.' }
    const leido = await ver(token)
    expect([leido.status, leido.body]).toEqual([503, incompleto])

    // Se aprueba y luego se lee: el 503 no dice si quedó. Repetir la misma versión contesta que sí, sin aprobar dos veces.
    const sinSaber = await aprobarla(token, 1)
    expect([sinSaber.status, sinSaber.body]).toEqual([503, incompleto])
    const { acceptedAt } = await prisma.workOrderQuote.findFirstOrThrow({ where: { workOrderId: id } })
    expect(acceptedAt).not.toBeNull()
    mockFirmar.mockResolvedValue('https://firma.example/foto')
    const repetida = await aprobarla(token, 1)
    expect([repetida.status, repetida.body.approvedNumber]).toEqual([200, 1])
    expect(repetida.body.data.agreed.acceptedAt).toBe(acceptedAt!.toISOString())
    expect(repetida.body.data.quote.pieces[0].photos).toHaveLength(2)
  })

  it('aunque una versión trajera una foto de otro encargo, no se firma ni sale: es como si faltara', async () => {
    const [{ id, draft }, ajeno] = [await crear(), await crear()]
    const ajena = await foto(ajeno.draft!.pieces[0].itemId)
    const { itemId } = draft!.pieces[0]
    await mandar(id)
    await prisma.workOrderQuoteItem.updateMany({ where: { itemId }, data: { photoIds: [ajena] } })
    mockFirmar.mockClear()
    expect((await ver(await liga(id))).status).toBe(503)
    expect(mockFirmar).not.toHaveBeenCalled()
  })

  it('las piezas y sus renglones salen en su orden, no en el que se guardaron', async () => {
    const CINCO = ['0', '1', '2', '3', '4']
    const REVUELTOS = ['0', '2', '4', '1', '3'] // el 1 pasa al lugar 3, el 2 al 1…
    const lines = CINCO.map(concept => ({ concept, quantity: 1, unitPrice: 10 }))
    const { id, draft } = await crear({ pieces: CINCO.map(title => pieza({ title, lines })) })
    await mandar(id)
    for (const n of CINCO) {
      const data = { position: REVUELTOS.indexOf(n) }
      await prisma.workOrderQuoteItem.updateMany({ where: { title: n, quote: { workOrderId: id } }, data })
      await prisma.workOrderQuoteLine.updateMany({ where: { concept: n, quoteItem: { itemId: draft!.pieces[0].itemId } }, data })
    }
    const { pieces } = (await ver(await liga(id))).body.data.quote
    expect(pieces.map((p: { title: string }) => p.title)).toEqual(REVUELTOS)
    expect(pieces[0].lines.map((l: { concept: string }) => l.concept)).toEqual(REVUELTOS)
  })

  it('un dato de plantilla sale sólo si el negocio lo marcó; por default, ninguno', async () => {
    const suya = await sucursal() // «Medidas», como viene
    const conMedidas = (visibleToCustomer: boolean) => ({
      pieces: [pieza({ fields: [{ key: 'medidas', label: 'Medidas', value: '10 cm', visibleToCustomer }] })],
    })
    const { id } = await crear(conMedidas(false), suya)
    await mandar(id)
    const datos = async () => (await ver(await liga(id))).body.data.quote.pieces[0].fields
    expect(await datos()).toEqual([])

    // Marcarlo hoy no destapa lo que ya se mandó…
    const { fields } = await ajustar(suya, {})
    await ajustar(suya, { fields: fields.map(f => ({ ...f, visibleToCustomer: true })) })
    expect(await datos()).toEqual([])
    await guardar(id, conMedidas(true))
    await mandar(id)
    expect(await datos()).toEqual([{ label: 'Medidas', value: '10 cm' }])
    // …ni desmarcarlo se lo quita a quien ya lo vio.
    await ajustar(suya, { fields: fields.map(f => ({ ...f, visibleToCustomer: false })) })
    expect(await datos()).toEqual([{ label: 'Medidas', value: '10 cm' }])
  })

  it('aprobar contesta approvedNumber de la versión preguntada', async () => {
    const { id, token } = await mandado()
    expect((await aprobarla(token, 1)).body).toMatchObject({ approvedNumber: 1, data: { status: 'ACCEPTED', quote: { number: 1 } } })
    await guardar(id, conPrecio(250))
    await mandar(id)
    // Repite la 1, que ya quedó, cuando la vigente es la 2.
    const r = await aprobarla(token, 1)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({
      success: true,
      approvedNumber: 1,
      data: { agreed: { number: 1 }, quote: { number: 2, approvable: true } },
    })
  })

  it('dos toques a la vez aprueban una sola vez y los dos contestan bien; el paso dice la IP y ninguna persona', async () => {
    const { id, token } = await mandado()
    const dos = await Promise.all([aprobarla(token, 1), aprobarla(token, 1)])
    for (const r of dos)
      expect(r.body).toMatchObject({ success: true, approvedNumber: 1, data: { agreed: { number: 1, acceptedByName: NOMBRE } } })
    const pasos = await prisma.activityLog.findMany({ where: { venueId, entityId: id, action: 'WORK_ORDER_APPROVED' }, take: 5 })
    expect(pasos).toHaveLength(1)
    expect(pasos[0]).toMatchObject({ staffId: null, ipAddress: expect.stringMatching(/^10\.0\./) })
    expect(JSON.stringify(pasos)).not.toContain(token)
  })

  it('el nombre lo decide la misma regla que aprueba: en blanco, larguísimo o sin letras → 400 y no aprueba', async () => {
    const { id, token } = await mandado()
    for (const name of [undefined, null, '', '   ', '...', 'x'.repeat(81), 'Con\nsalto', 'Con\u0000nulo', 5]) {
      const r = await pedir('post', `${token}/approve`).send({ quoteNumber: 1, name })
      expect(r.status).toBe(400)
      expect(r.body.message).toBe('Escribe tu nombre para aprobar, con hasta 80 letras.')
    }
    for (const quoteNumber of [0, 1.5, '1', 2_147_483_648, null]) {
      const r = await pedir('post', `${token}/approve`).send({ quoteNumber, name: NOMBRE })
      expect(r.status).toBe(400)
    }
    expect((await aprobarla(token, 2_147_483_647)).body.code).toBe('WORK_ORDER_QUOTE_CHANGED')
    expect((await encargo(id)).status).toBe('QUOTED')
  })

  it('vence a la medianoche de la sucursal', async () => {
    const lejos = await sucursal('Pacific/Kiritimati') // ya es 11 de junio
    reloj('2026-06-10T12:00:00Z')
    const aqui = await mandado({ validUntil: '2026-06-11' })
    const { id } = await crear({ validUntil: '2026-06-11' }, lejos)
    await mandar(id)
    const alla = { id, token: await liga(id) }
    jest.setSystemTime(new Date('2026-06-11T12:00:00Z'))
    expect((await ver(aqui.token)).body.data.quote).toMatchObject({ validUntil: '2026-06-11', expired: false, approvable: true })
    expect((await ver(alla.token)).body.data.quote).toMatchObject({ validUntil: '2026-06-11', expired: true, approvable: false })
    expect((await aprobarla(alla.token, 1)).body.code).toBe('WORK_ORDER_QUOTE_EXPIRED')
  })

  /**
   * Lo que la página acepta, copiado de `src/lib/encargoPage.ts` (`parseEncargo`) de avoqado-checkout: si algo no cuadra, dice que no
   * cargó. Aquí además se exige que no venga ninguna llave de más.
   */
  const comoLaExigeLaPagina = (data: any) => {
    const llaves = (o: any, ...esperadas: string[]) => expect(Object.keys(o).sort()).toEqual(esperadas.sort())
    const texto = (v: unknown) => expect(typeof v).toBe('string')
    const numero = (v: unknown) => expect(Number.isFinite(v)).toBe(true)
    const siONo = (v: unknown) => expect(typeof v).toBe('boolean')
    const dia = (v: any) => {
      expect(v).toMatch(/^\d{4}-\d\d-\d\d$/)
      expect(new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10)).toBe(v)
    }
    const oNulo = (leer: (v: any) => void, v: unknown) => (v === null ? undefined : leer(v))
    const entrega = (o: any) => {
      oNulo(dia, o.promisedOn)
      oNulo(v => expect(v).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/), o.promisedTime)
    }
    const lista = (v: any, leer: (x: any) => void) => {
      expect(Array.isArray(v)).toBe(true)
      v.forEach(leer)
    }
    const dinero = ['received', 'forgiven', 'remaining', 'depositMissing']
    if (data.agreed && data.status === 'CANCELLED') dinero.push('kept', 'returned')
    llaves(
      data,
      ...['business', 'folio', 'status', 'itemNoun', 'howToPay', 'promisedOn', 'promisedTime', 'agreed', 'quote', 'ready', 'taxIncluded'],
      ...(data.agreed ? [...dinero, 'dueOn', 'payments'] : []),
    )
    siONo(data.ready)
    siONo(data.taxIncluded)
    if (data.agreed) {
      for (const k of dinero) numero(data[k])
      oNulo(dia, data.dueOn)
      lista(data.payments, p => {
        llaves(p, 'on', 'label', 'amount')
        dia(p.on)
        texto(p.label)
        numero(p.amount)
      })
    }
    expect(data).not.toHaveProperty('costsVisible') // eso habla del permiso de quien abre el panel
    llaves(data.business, 'name', 'logo', 'contactPhone', 'timezone')
    for (const v of [data.business.name, data.business.timezone, data.folio, data.itemNoun]) texto(v)
    for (const v of [data.business.logo, data.business.contactPhone, data.howToPay, data.quote.terms]) oNulo(texto, v)
    expect(['QUOTED', 'ACCEPTED', 'DELIVERED', 'CANCELLED']).toContain(data.status)
    entrega(data)
    oNulo(a => {
      llaves(a, 'number', 'total', 'promisedOn', 'promisedTime', 'acceptedAt', 'acceptedByName')
      numero(a.number)
      numero(a.total)
      entrega(a)
      expect(Date.parse(a.acceptedAt)).not.toBeNaN()
      oNulo(texto, a.acceptedByName)
    }, data.agreed)
    const q = data.quote
    llaves(q, 'number', 'approvable', 'expired', 'total', 'depositAmount', 'validUntil', 'promisedOn', 'promisedTime', 'terms', 'pieces')
    for (const v of [q.number, q.total, q.depositAmount]) numero(v)
    siONo(q.approvable)
    siONo(q.expired)
    dia(q.validUntil)
    entrega(q)
    lista(q.pieces, p => {
      llaves(p, 'title', 'fields', 'lines', 'total', 'photos')
      texto(p.title)
      numero(p.total)
      lista(p.fields, f => {
        llaves(f, 'label', 'value')
        texto(f.label)
        texto(f.value)
      })
      lista(p.lines, l => {
        llaves(l, 'concept', 'quantity', 'unitPrice', 'amount')
        texto(l.concept)
        for (const v of [l.quantity, l.unitPrice, l.amount]) numero(v)
      })
      lista(p.photos, texto)
    })
  }

  describe('en cada situación, la respuesta es la que la página sabe leer, y `approvable` dice lo mismo que pasa al aprobar', () => {
    const vencer = (id: string) =>
      prisma.workOrderQuote.updateMany({ where: { workOrderId: id }, data: { validUntil: new Date('2020-01-01T00:00:00Z') } })
    const cambiar = async (id: string) => {
      await guardar(id, conPrecio(200))
      await mandar(id)
    }
    const SITUACIONES: Array<[string, (id: string) => Promise<unknown>, object, string | null]> = [
      ['mandada', async () => {}, { status: 'QUOTED', agreed: null, quote: { number: 1, approvable: true, expired: false } }, null],
      ['vencida', vencer, { agreed: null, quote: { number: 1, approvable: false, expired: true } }, 'WORK_ORDER_QUOTE_EXPIRED'],
      ['mandada con borrador', id => guardar(id, conPrecio(9)), { agreed: null, quote: { number: 1, approvable: true } }, null],
      ['acordada', aprobar, { status: 'ACCEPTED', agreed: { number: 1 }, quote: { number: 1, approvable: false } }, 'YA'],
      [
        'acordada, con su vigencia ya pasada',
        async id => {
          await aprobar(id)
          await vencer(id)
        },
        { agreed: { number: 1 }, quote: { number: 1, approvable: false, expired: false } },
        'YA',
      ],
      [
        'acordada con la fecha movida',
        async id => {
          await aprobar(id)
          await moverFecha(
            venueId,
            id,
            { expectedVersion: (await encargo(id)).version, promisedOn: '2100-02-28', promisedTime: '08:00' },
            dueno(),
          )
        },
        {
          promisedOn: '2100-02-28',
          promisedTime: '08:00',
          agreed: { number: 1, promisedOn: null, promisedTime: null },
          quote: { promisedOn: null },
        },
        'YA',
      ],
      [
        'acordada con un cambio mandado',
        async id => {
          await aprobar(id)
          await cambiar(id)
        },
        { status: 'ACCEPTED', agreed: { number: 1 }, quote: { number: 2, approvable: true } },
        null,
      ],
      [
        'acordada con un borrador',
        async id => {
          await aprobar(id)
          await guardar(id, conPrecio(300))
        },
        { agreed: { number: 1 }, quote: { number: 1, approvable: false } },
        'YA',
      ],
      ['cancelada', cancelarlo, { status: 'CANCELLED', agreed: null, quote: { number: 1, approvable: false } }, 'WORK_ORDER_CLOSED'],
      [
        'entregada',
        async id => {
          await aprobar(id)
          await prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED' } })
        },
        { status: 'DELIVERED', agreed: { number: 1 }, quote: { number: 1, approvable: false } },
        'YA',
      ],
    ]
    it.each(SITUACIONES)('%s', async (_nombre, llegar, esperado, alAprobar) => {
      const { id, token } = await mandado()
      await llegar(id)
      const { status, body } = await ver(token)
      expect(status).toBe(200)
      comoLaExigeLaPagina(body.data)
      expect(body.data).toMatchObject(esperado)

      const { version } = await encargo(id)
      const r = await aprobarla(token, body.data.quote.number)
      if (alAprobar === null || alAprobar === 'YA') {
        expect(r.body).toMatchObject({ success: true, approvedNumber: body.data.quote.number })
        comoLaExigeLaPagina(r.body.data)
      } else expect(r.body.code).toBe(alAprobar)
      expect((await encargo(id)).version > version).toBe(body.data.quote.approvable) // sólo cambia algo si la página dejaba aprobar
    })
  })

  it('el token no sale en el log', async () => {
    const { id, token } = await mandado()
    /** El error de verdad de Prisma cuando truena una búsqueda: copia lo que se buscaba, con la llave. */
    const deLaBase = await prisma.workOrder.findUnique({ where: { publicToken: token, noExiste: 1 } as any }).catch((e: Error) => e)
    expect(String(deLaBase)).toContain(token)
    mockLineas.length = 0

    expect((await ver(token)).status).toBe(200)
    expect((await pedir('get', `${token}?token=${token}`)).status).toBe(200)
    expect((await ver(`${token}%`)).status).toBe(404)
    expect((await ver(`${token}x`)).status).toBe(404)
    expect((await pedir('get', `${token}/otra`)).status).toBe(404)
    expect((await pedir('post', `${token}/approve`).send({})).status).toBe(400)
    expect((await pedir('post', `${token}/approve`).set('Content-Type', 'application/json').send('{"roto')).status).toBe(400)
    expect((await aprobarla(token, 9)).status).toBe(409)

    // Truena al buscar la liga, al leer y al aprobar.
    const original = prisma.workOrder.findUnique.bind(prisma.workOrder)
    const tronando = async (en: number, pedirla: () => Promise<request.Response>) => {
      let van = 0
      const espia = jest
        .spyOn(prisma.workOrder, 'findUnique')
        .mockImplementation(((args: any) => (++van === en ? Promise.reject(deLaBase) : original(args))) as any)
      const desde = mockLineas.length
      expect((await pedirla()).status).toBe(500)
      espia.mockRestore()
      return mockLineas.slice(desde).filter(l => l.includes('Invalid `prisma'))
    }
    const alBuscar = await tronando(1, () => ver(token) as any)
    const alLeer = await tronando(2, () => ver(token) as any)
    const alAprobar = await tronando(2, () => aprobarla(token, 1) as any)
    expect((await aprobarla(token, 1)).status).toBe(200)

    expect(mockLineas.some(l => l.startsWith('{'))).toBe(true) // JSON, como en producción
    expect(mockLineas.some(l => /^\d{4}-/.test(l))).toBe(true) // texto, como en desarrollo
    for (const linea of mockLineas) expect(linea).not.toContain(token)
    expect(mockLineas.join('')).toContain('/api/v1/public/work-orders/[redactado]')
    // El error se entiende y, ya pasada la liga, dice de qué negocio es.
    for (const lineas of [alBuscar, alLeer, alAprobar]) {
      expect(lineas).toHaveLength(2)
      for (const l of lineas) expect(l).toContain('publicToken')
    }
    for (const l of [...alLeer, ...alAprobar]) expect(l).toContain(venueId)
    expect((await encargo(id)).status).toBe('ACCEPTED')
  })
})
