/**
 * 🔴 DINERO. Otorgar un sello es lo que el cliente cambia por producto gratis, así
 * que un sello de más es producto regalado y uno de menos es un cliente enojado.
 *
 * Las tres cosas que se prueban aquí y que duelen en producción:
 *
 * 1. **Un pago = exactamente un sello.** Un reintento de cobro no puede sellar dos
 *    veces. La garantía real es el índice único de la base; el código debe TRATAR
 *    su violación como "ya estaba sellado", no como error.
 * 2. **El tope diario se cuenta en el día del NEGOCIO**, no del servidor. En México
 *    con el servidor en UTC, el "día" se cortaría a las 6 de la tarde.
 * 3. **Cada sello lleva su autor.** Es lo que hace vendible esto frente al cartón:
 *    ahí el empleado sella de más a su amiga y nadie se entera.
 */
import { Prisma } from '@prisma/client'
import {
  getStampCardStatus,
  grantStamp,
  partesDeLaConfigEnTx,
  reverseStampForOrder,
  ventaCalificaParaSello,
} from '../../../../src/services/wallet/stampLedger.service'
import * as activityLog from '../../../../src/services/dashboard/activity-log.service'
import * as passUpdate from '../../../../src/services/wallet/notifyPassUpdated.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = { id: 'v1', timezone: 'America/Mexico_City' }

const CONFIG_SELLOS = {
  venueId: 'v1',
  stampsEnabled: true,
  stampsRequired: 7,
  maxStampsPerDay: 1,
  stampRewardType: 'FREE_PRODUCT',
  stampRewardValue: null,
  stampRewardProductId: null,
  stampRewardLabel: 'Un café gratis',
  active: true,
}

function mockConfig(over: Record<string, unknown> = {}) {
  prismaMock.venue.findUnique.mockResolvedValue(VENUE as any)
  prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ ...CONFIG_SELLOS, ...over } as any)
}

describe('grantStamp', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.stampEvent.findFirst.mockResolvedValue(null)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    // Fase 3 de sellos (S2): el tope cuenta también las llegadas (`visitasDelDia`); aquí no hay ninguna.
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    prismaMock.stampCard.findFirst.mockResolvedValue(null)
    prismaMock.stampCard.create.mockResolvedValue({ id: 'sc1', cycle: 1, stampsRequired: 7, stampsEarned: 0 } as any)
    prismaMock.stampEvent.create.mockResolvedValue({ id: 'se1' } as any)
    prismaMock.stampCard.update.mockResolvedValue({ id: 'sc1', stampsEarned: 1, stampsRequired: 7 } as any)
  })

  it('un negocio SIN sellos habilitados no sella nada', async () => {
    mockConfig({ stampsEnabled: false })

    const r = await grantStamp('v1', 'c1', 'o1')

    // No-op silencioso: la mayoría de los negocios usa puntos, no sellos, y
    // sellar de más ahí sería regalar producto que nadie prometió.
    expect(r.granted).toBe(false)
    expect(r.reason).toBe('STAMPS_DISABLED')
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
  })

  // hz:be99f328:D42 (founder, «A», 25-nov): el interruptor de PUNTOS (`active`) no apaga los sellos; sólo `stampsEnabled`.
  it('D42: con los puntos apagados (active=false) y los sellos prendidos, SÍ sella', async () => {
    mockConfig({ active: false })

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.granted).toBe(true)
    expect(prismaMock.stampEvent.create).toHaveBeenCalled()
  })

  it('D42: sin configuración de lealtad no sella (PROGRAM_INACTIVE)', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(null)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toEqual({ granted: false, reason: 'PROGRAM_INACTIVE' })
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
  })

  it('el primer sello abre la cartilla y la congela con la regla vigente', async () => {
    mockConfig({ stampsRequired: 7 })

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.granted).toBe(true)
    // 🔴 stampsRequired se copia A LA CARTILLA. Si el negocio cambia de "al 7" a
    // "al 10" mañana, quien ya juntó 6 sigue necesitando 7.
    expect(prismaMock.stampCard.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ stampsRequired: 7, cycle: 1 }) }),
    )
  })

  it('🔴 el MISMO cobro no sella dos veces', async () => {
    mockConfig()
    prismaMock.stampEvent.findFirst.mockResolvedValue({ id: 'ya', stampCardId: 'sc1' } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.granted).toBe(false)
    expect(r.reason).toBe('ALREADY_STAMPED')
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
  })

  it('🔴 una CARRERA contra el índice único se trata como ya sellado, no como error', async () => {
    mockConfig()
    // Dos cobros simultáneos pasan los dos el chequeo previo; la base rechaza el
    // segundo. Si eso se propaga como error, el cobro se ve fallido aunque el
    // dinero entró — que es peor que no sellar.
    // La forma REAL de este índice parcial (crudo, sin nombre en el esquema): la lista de columnas, como en turnoDeCaja.ts.
    // Desde las promos de lealtad (migración 20261112210000) el índice es (venueId, orderId, part).
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { modelName: 'StampEvent', target: ['venueId', 'orderId', 'part'] },
    })
    prismaMock.$transaction.mockRejectedValueOnce(p2002)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.granted).toBe(false)
    expect(r.reason).toBe('ALREADY_STAMPED')
  })

  it('🔴 el tope diario se cuenta en el día del NEGOCIO, no del servidor', async () => {
    mockConfig({ maxStampsPerDay: 1 })
    prismaMock.stampEvent.count.mockResolvedValue(1)

    const r = await grantStamp('v1', 'c1', 'o2')

    expect(r.granted).toBe(false)
    expect(r.reason).toBe('DAILY_LIMIT_REACHED')

    // La ventana tiene que venir de la zona del venue. Con el servidor en UTC —
    // como corre producción — un día "de servidor" se corta a las 6 de la tarde
    // en México y el cliente podría sellar dos veces la misma noche.
    const filtro = prismaMock.stampEvent.count.mock.calls[0][0] as any
    expect(filtro.where.createdAt.gte).toBeInstanceOf(Date)
    expect(filtro.where.createdAt.lte).toBeInstanceOf(Date)
    const horas = (filtro.where.createdAt.lte - filtro.where.createdAt.gte) / 3_600_000
    expect(horas).toBeGreaterThan(23)
    expect(horas).toBeLessThan(25)
  })

  it('un tope de 0 significa SIN tope, no "no sellar nunca"', async () => {
    mockConfig({ maxStampsPerDay: 0 })
    prismaMock.stampEvent.count.mockResolvedValue(99)

    const r = await grantStamp('v1', 'c1', 'o3')

    // Un negocio que pone 0 quiere decir "sin límite". Interpretarlo como
    // "cero sellos al día" apagaría el programa entero sin avisar.
    expect(r.granted).toBe(true)
  })

  it('🔴 registra QUIÉN puso el sello y en qué terminal', async () => {
    mockConfig()

    await grantStamp('v1', 'c1', 'o1', { staffVenueId: 'sv9', terminalId: 't3' })

    expect(prismaMock.stampEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdById: 'sv9', terminalId: 't3', type: 'EARN', venueId: 'v1', orderId: 'o1' }),
      }),
    )
  })

  it('reusa la cartilla en curso en vez de abrir una nueva cada vez', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst.mockResolvedValue({ id: 'sc7', cycle: 3, stampsRequired: 7, stampsEarned: 2 } as any)
    // El incremento lo hace la base; el mock devuelve el estado YA actualizado.
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    // Abrir una cartilla por cada compra dejaría al cliente eternamente en 1 de 7.
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
    expect(prismaMock.stampCard.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sc7' } }))
    expect(r.stampsEarned).toBe(3)
    expect(r.completed).toBe(false)
  })

  it('🔴 al completarse nace el premio Y arranca la cartilla siguiente', async () => {
    mockConfig({ stampsRequired: 7, stampRewardLabel: 'Un café gratis', stampRewardType: 'FREE_PRODUCT' })
    prismaMock.stampCard.findFirst
      .mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any) // la abierta
      .mockResolvedValueOnce(null) // no hay otra abierta
      .mockResolvedValueOnce({ cycle: 1 } as any) // la última que existe
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.create.mockResolvedValue({ id: 'rw1' } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.completed).toBe(true)
    expect(r.rewardId).toBe('rw1')

    // 🔴 El premio congela sus condiciones. Si el negocio cambia mañana "un café"
    // por "10% de descuento", quien ya lo ganó recibe lo que se le prometió.
    expect(prismaMock.stampReward.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          stampCardId: 'sc7',
          status: 'PENDING',
          rewardType: 'FREE_PRODUCT',
          rewardLabel: 'Un café gratis',
        }),
      }),
    )

    // 🔴 Y la siguiente cartilla arranca YA, no al canjear. Entre que se llena y
    // el cliente vuelve pueden pasar semanas: todo lo que compre mientras tanto
    // se tiraría a la basura. Es el hallazgo C7 de la auditoría.
    expect(prismaMock.stampCard.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ cycle: 2, stampsRequired: 7 }) }),
    )
  })

  // D1 (21-oct, Codex r2 de la tarjeta de sellos): una devolución reabre la cartilla llena y CANCELA su premio, pero la fila del
  // premio se queda (`StampReward.stampCardId @unique`). Crear otro al volver a llenarla chocaba: la compra perdía su sello y
  // todos sus reintentos también. Se reactiva el MISMO premio, como `refundStampRewardForOrderDiscount` al devolver un canje.
  it('🔴 cartilla reabierta por una devolución: al volver a llenarse REACTIVA su premio cancelado (no crea otro que choque)', async () => {
    mockConfig({ stampRewardLabel: '10 % de descuento', stampRewardType: 'PERCENTAGE' })
    prismaMock.stampCard.findFirst
      .mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any) // la abierta (reabierta)
      .mockResolvedValueOnce(null) // no hay otra abierta
      .mockResolvedValueOnce({ cycle: 1 } as any) // la última que existe
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.findUnique.mockResolvedValue({ id: 'rw-viejo', status: 'CANCELLED' } as any)
    prismaMock.stampReward.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`stampCardId`)', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['stampCardId'] },
      }),
    )
    prismaMock.stampReward.update.mockResolvedValue({ id: 'rw-viejo' } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toMatchObject({ granted: true, completed: true, rewardId: 'rw-viejo' })
    expect(prismaMock.stampReward.create).not.toHaveBeenCalled()
    // Vuelve a estar por cobrar, con las condiciones de HOY (se ganó hoy) y sin rastro de un canje.
    expect(prismaMock.stampReward.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rw-viejo' },
        data: expect.objectContaining({
          status: 'PENDING',
          rewardType: 'PERCENTAGE',
          rewardLabel: '10 % de descuento',
          redeemedAt: null,
          orderDiscountId: null,
        }),
      }),
    )
    // Y la cartilla siguiente arranca igual que siempre.
    expect(prismaMock.stampCard.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ cycle: 2 }) }))
  })

  it('🔴 D1 (Codex r1 #1): una cartilla VIEJA reabierta se llena otra vez cuando ya hay otras después: la siguiente se numera desde la última', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst
      .mockResolvedValueOnce({ id: 'sc1', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any) // la cartilla abierta (la 1, reabierta)
      .mockResolvedValueOnce(null) // no hay otra abierta
      .mockResolvedValueOnce({ cycle: 2 } as any) // la última que existe: la 2, llena con su premio pendiente
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.findUnique.mockResolvedValue({ id: 'rw1', status: 'CANCELLED' } as any)
    prismaMock.stampReward.update.mockResolvedValue({ id: 'rw1' } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toMatchObject({ granted: true, completed: true })
    expect(prismaMock.stampCard.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ cycle: 3 }) }))
  })

  it('🔴 D2: con dos cartillas abiertas (una reabierta por devolución) el sello va a la MÁS VIEJA', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst.mockResolvedValue({ id: 'sc1', cycle: 1, stampsRequired: 7, stampsEarned: 3 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 4, stampsRequired: 7 } as any)

    await grantStamp('v1', 'c1', 'o1')

    expect((prismaMock.stampCard.findFirst as jest.Mock).mock.calls[0][0]).toMatchObject({
      where: { venueId: 'v1', customerId: 'c1', completedAt: null },
      orderBy: { cycle: 'asc' },
    })
  })

  it('🔴 D2: al llenar una cartilla reabierta, si YA hay otra abierta no se crea una tercera', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst
      .mockResolvedValueOnce({ id: 'sc1', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any) // la reabierta
      .mockResolvedValueOnce({ id: 'sc2' } as any) // ya hay otra abierta: la que quedó cuando se reabrió la 1
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.findUnique.mockResolvedValue({ id: 'rw1', status: 'CANCELLED' } as any)
    prismaMock.stampReward.update.mockResolvedValue({ id: 'rw1' } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toMatchObject({ granted: true, completed: true })
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
  })

  it('la cartilla siguiente nace con la regla NUEVA, no con la vieja', async () => {
    // Al revés que la congelada: el ciclo que empieza usa la config de hoy.
    mockConfig({ stampsRequired: 10 })
    prismaMock.stampCard.findFirst
      .mockResolvedValueOnce({ id: 'sc7', cycle: 4, stampsRequired: 7, stampsEarned: 6 } as any)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ cycle: 4 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.create.mockResolvedValue({ id: 'rw1' } as any)

    await grantStamp('v1', 'c1', 'o1')

    expect(prismaMock.stampCard.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ cycle: 5, stampsRequired: 10 }) }),
    )
  })

  it('un sello que NO completa no crea premio ni cartilla nueva', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst.mockResolvedValue({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 2 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)

    await grantStamp('v1', 'c1', 'o1')

    expect(prismaMock.stampReward.create).not.toHaveBeenCalled()
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
  })

  it('🔴 el último sello marca la cartilla como completa', async () => {
    mockConfig()
    prismaMock.stampCard.findFirst.mockResolvedValue({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    // Es la señal que dispara el premio (Tarea 3). Sin ella el cliente junta los
    // siete sellos y no pasa nada.
    expect(r.completed).toBe(true)
  })

  // ── Auditoría A #3 (14-oct): carrera entre dos ventas DISTINTAS del mismo cliente ────────────────────────────
  it('🔴 el candado (negocio, cliente) es la PRIMERA sentencia de la transacción; el tope y la cartilla van detrás', async () => {
    mockConfig({ maxStampsPerDay: 1 })
    const orden: string[] = []
    prismaMock.$transaction.mockImplementationOnce((async (cb: any) => {
      orden.push('BEGIN')
      return cb(prismaMock)
    }) as never)
    prismaMock.$executeRaw
      .mockImplementationOnce((async () => {
        orden.push('candado')
        return 0
      }) as never)
      .mockImplementationOnce((async () => {
        orden.push('candado de la venta')
        return 0
      }) as never)
    // F2: el atajo de AFUERA (antes de BEGIN) no cuenta; dentro del candado la primera lectura es el sello de ESTA orden.
    prismaMock.stampEvent.findFirst.mockImplementation((async () => {
      if (orden.includes('BEGIN')) orden.push('propio')
      return null
    }) as never)
    // H4, tercera ola: y luego, si OTRO cliente ya recibió los puntos de esta venta.
    prismaMock.loyaltyTransaction.findFirst.mockImplementation((async () => {
      orden.push('puntos de otro')
      return null
    }) as never)
    prismaMock.stampEvent.count.mockImplementationOnce((async () => {
      orden.push('tope')
      return 0
    }) as never)
    prismaMock.stampCard.findFirst.mockImplementationOnce((async () => {
      orden.push('cartilla')
      return { id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 2 }
    }) as never)
    prismaMock.stampEvent.create.mockImplementationOnce((async () => {
      orden.push('sello')
      return { id: 'se1' }
    }) as never)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r.granted).toBe(true)
    expect(orden).toEqual(['BEGIN', 'candado', 'candado de la venta', 'propio', 'puntos de otro', 'tope', 'cartilla', 'sello'])
    const [plantilla, ...valores] = prismaMock.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]]
    expect(plantilla.join('?')).toContain('pg_advisory_xact_lock(hashtext(?), hashtext(?))')
    expect(valores).toEqual(['v1', 'c1'])
    // H4, tercera ola: el SEGUNDO candado es el de la VENTA, el mismo que toma la escritura de los puntos.
    const [plantilla2, ...valores2] = prismaMock.$executeRaw.mock.calls[1] as unknown as [TemplateStringsArray, ...unknown[]]
    expect(plantilla2.join('?')).toContain('pg_advisory_xact_lock(hashtext(?), hashtext(?))')
    expect(valores2).toEqual(['v1', 'o1'])
  })

  it('cuarta ola: la transacción del sello lleva el MISMO presupuesto explícito que la de los puntos (también espera el candado de la venta)', async () => {
    mockConfig()
    await grantStamp('v1', 'c1', 'o1')
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 15_000 })
  })

  it('🔴 H4 (tercera ola): OTRO cliente ya recibió los PUNTOS de esta venta ⇒ OTHER_CUSTOMER, sin sello', async () => {
    mockConfig()
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue({ customerId: 'ana' } as any)
    const r = await grantStamp('v1', 'c1', 'o1')
    expect(r).toEqual({ granted: false, reason: 'OTHER_CUSTOMER' })
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
    expect(prismaMock.loyaltyTransaction.findFirst).toHaveBeenCalledWith({
      where: { orderId: 'o1', type: 'EARN', customerId: { not: 'c1' }, customer: { venueId: 'v1' } },
      select: { customerId: true },
    })
  })

  // ── F2 (S3b minor #2, rulings del código 15-oct): la MISMA orden dos veces a la vez ──────────────────────────────────────
  it('🔴 F2: el sello de ESTA orden aparece DENTRO del candado (la otra llamada lo hizo mientras ésta esperaba): ALREADY_STAMPED, no un DAILY_LIMIT engañoso', async () => {
    mockConfig({ maxStampsPerDay: 1 })
    // Afuera no había sello (la otra aún no hacía commit); al entrar al candado, ya está. Y el tope del día ya está lleno
    // por ESE mismo sello: sin la relectura, la respuesta diría «ya recibió su sello de hoy», que es falso para esta venta.
    // Con un contador y no con «Once»: si la relectura faltara, un valor «Once» sobrante se colaría en la prueba siguiente.
    let lecturas = 0
    prismaMock.stampEvent.findFirst.mockImplementation((async () => (++lecturas === 1 ? null : { id: 'ya', stampCardId: 'sc9' })) as never)
    prismaMock.stampEvent.count.mockResolvedValue(1)

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toEqual({ granted: false, reason: 'ALREADY_STAMPED', stampCardId: 'sc9' })
    expect(prismaMock.stampEvent.count).not.toHaveBeenCalled()
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
    // La relectura es DENTRO del candado y busca el EARN de esta orden en este negocio.
    // Promos de lealtad (Task 6): una venta puede tener varias partes; «ya sellada» es su parte 0, la de siempre.
    expect(prismaMock.stampEvent.findFirst).toHaveBeenNthCalledWith(1, {
      where: { venueId: 'v1', orderId: 'o1', type: 'EARN', part: 0 },
      select: { id: true, stampCardId: true },
    })
    expect(prismaMock.stampEvent.findFirst).toHaveBeenNthCalledWith(2, {
      where: { venueId: 'v1', orderId: 'o1', type: 'EARN', part: 0 },
      select: { id: true, stampCardId: true },
    })
  })

  it('🔴 el tope del día cuenta VISITAS: sólo la parte 0 de cada venta (ruling 8)', async () => {
    mockConfig({ maxStampsPerDay: 2 })
    // Hoy: una venta ×2 que cruzó de tarjeta (partes 0 y 1). Por partes serían 2 = tope; por visitas es 1.
    prismaMock.stampEvent.count.mockImplementation((async ({ where }: any) => (where.part === 0 ? 1 : 2)) as never)
    expect(await grantStamp('v1', 'c1', 'o2')).toMatchObject({ granted: true })
  })

  it('el tope alcanzado DENTRO del candado: DAILY_LIMIT_REACHED, sin sello ni cartilla nueva', async () => {
    mockConfig({ maxStampsPerDay: 1 })
    prismaMock.stampEvent.count.mockResolvedValue(1)
    const r = await grantStamp('v1', 'c1', 'o2')
    expect(r).toEqual({ granted: false, reason: 'DAILY_LIMIT_REACHED' })
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>]>([
    ['por nombre en target', { target: 'StampEvent_venueId_orderId_part_earn_unique' }],
    ['por nombre en constraint', { constraint: 'StampEvent_venueId_orderId_part_earn_unique' }],
    ['por nombre en un arreglo de uno', { target: ['StampEvent_venueId_orderId_part_earn_unique'] }],
  ])('reconoce el índice nuevo como «ya sellado» (%s)', async (_n, meta) => {
    mockConfig()
    prismaMock.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta }),
    )
    expect(await grantStamp('v1', 'c1', 'o1')).toEqual({ granted: false, reason: 'ALREADY_STAMPED' })
  })

  it.each<[string, Record<string, unknown> | undefined]>([
    ['🔴 el premio (dos ventas completando la misma cartilla)', { modelName: 'StampReward', target: ['stampCardId'] }],
    ['🔴 la cartilla siguiente', { modelName: 'StampCard', target: ['customerId', 'venueId', 'cycle'] }],
    ['un P2002 sin descriptor (no se adivina)', undefined],
  ])('un P2002 de OTRO único (%s) NO es «ya sellado»: se relanza y el reconciliador reintenta', async (_n, meta) => {
    mockConfig()
    const otro = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta })
    prismaMock.$transaction.mockRejectedValueOnce(otro)
    await expect(grantStamp('v1', 'c1', 'o1')).rejects.toBe(otro)
  })
})

describe('getStampCardStatus', () => {
  // Sellos a mano (23-oct): el panel manda en su CAS el id de la tarjeta que vio. Es la abierta MÁS VIEJA, la misma que llena
  // `grantStamp` (D2) y la misma que ajusta `adjustStamps`; campo NUEVO, nada se quita.
  it('getStampCardStatus devuelve el stampCardId de la abierta más vieja, null sin tarjeta', async () => {
    prismaMock.stampCard.findFirst.mockReset() // sin colas «Once» de las pruebas de arriba
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(CONFIG_SELLOS as any)
    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampCard.findFirst.mockResolvedValueOnce({ id: 'sc3', stampsEarned: 2, stampsRequired: 7 } as any)

    expect(await getStampCardStatus('v1', 'c1')).toMatchObject({ stampCardId: 'sc3', stampsEarned: 2, stampsRequired: 7 })
    expect((prismaMock.stampCard.findFirst as jest.Mock).mock.calls[0][0]).toMatchObject({
      where: { venueId: 'v1', customerId: 'c1', completedAt: null },
      orderBy: { cycle: 'asc' },
      select: { id: true },
    })

    prismaMock.stampCard.findFirst.mockResolvedValueOnce(null)
    expect(await getStampCardStatus('v1', 'c1')).toMatchObject({ stampCardId: null, stampsEarned: 0, stampsRequired: 7 })
  })
})

describe('[repetirNoDuplica:reverseStampForOrder] reverseStampForOrder: la red por traba (40P01) publica sólo el intento ganador (R65 b)', () => {
  const traba = () => Object.assign(new Error('deadlock detected'), { code: '40P01' })

  beforeEach(() => {
    jest.clearAllMocks()
    // `stampCard`: la cartilla del sello releída bajo el candado (hz:95925cb6:D13: una junta pudo pasarla a otra ficha).
    prismaMock.stampEvent.findFirst.mockResolvedValue({
      id: 'se1',
      stampCardId: 'sc1',
      quantity: 1,
      stampCard: { id: 'sc1', customerId: 'c1' },
    } as any)
    prismaMock.stampCard.findUnique.mockImplementation((async (a: any) =>
      a?.select?.rewards
        ? { completedAt: null, rewards: [] }
        : { id: 'sc1', venueId: 'v1', customerId: 'c1', cycle: 1, stampsEarned: 2, completedAt: null }) as any)
    prismaMock.stampCard.findFirst.mockResolvedValue({ id: 'sc1', stampsEarned: 2 } as any)
    prismaMock.stampEvent.create.mockResolvedValue({ id: 'se2' } as any)
    prismaMock.stampCard.update.mockResolvedValue({ id: 'sc1' } as any)
    jest.spyOn(activityLog, 'logAction').mockReturnValue(undefined as any)
    jest.spyOn(passUpdate, 'notifyCustomerPassUpdated').mockResolvedValue(undefined as any)
    // Por ORDEN de llamada: la 1ª es la lectura bajo el candado de la venta; la 2ª es el primer intento de la reversa, cuyo cuerpo
    // corre completo y LUEGO Postgres lo aborta (la traba se detecta ya con trabajo hecho); la 3ª es el intento ganador.
    let llamada = 0
    prismaMock.$transaction.mockImplementation((async (cb: any) => {
      const r = await cb(prismaMock)
      if (++llamada === 2) throw traba()
      return r
    }) as any)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
  })

  it('el intento abortado ya había dicho «revertida»; el ganador no encuentra qué revertir ⇒ nada se publica', async () => {
    // yaRevertido (fuera) = 0, intento 1 (dentro) = 0 → escribe y aborta, intento 2 (dentro) = 1 → otra reversa ya existe.
    prismaMock.stampEvent.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(1)

    const r = await reverseStampForOrder('v1', 'o1')

    expect(r).toEqual({ reversed: false, stampCardId: 'sc1' })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    expect(activityLog.logAction).not.toHaveBeenCalled()
    expect(passUpdate.notifyCustomerPassUpdated).not.toHaveBeenCalled()
  })

  it('si el segundo intento es el que revierte, la bitácora y el aviso salen UNA sola vez', async () => {
    prismaMock.stampEvent.count.mockResolvedValue(0)

    const r = await reverseStampForOrder('v1', 'o1')

    expect(r).toEqual({ reversed: true, stampCardId: 'sc1' })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    expect(activityLog.logAction).toHaveBeenCalledTimes(1)
    expect(passUpdate.notifyCustomerPassUpdated).toHaveBeenCalledTimes(1)
  })
})

describe('reverseStampForOrder: sólo el único de la REVERSA es «ya revertida» (promos de lealtad, Task 6)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockReset()
    prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as never)
    prismaMock.stampEvent.findFirst.mockResolvedValue({ id: 'se1', stampCardId: 'sc1', quantity: 1 } as any)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    prismaMock.stampCard.findUnique.mockResolvedValue({ id: 'sc1', venueId: 'v1', customerId: 'c1', cycle: 1, stampsEarned: 2 } as any)
  })

  const p2002 = (meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta })

  it.each<[string, Record<string, unknown>]>([
    ['por nombre', { constraint: 'StampEvent_venueId_orderId_part_reversal_unique' }],
    ['por columnas de StampEvent', { modelName: 'StampEvent', target: ['venueId', 'orderId', 'part'] }],
  ])('el índice de la reversa (%s): otra reversa de la venta ganó ⇒ reversed false, sin error', async (_n, meta) => {
    prismaMock.$transaction.mockImplementationOnce(((cb: any) => cb(prismaMock)) as never).mockRejectedValueOnce(p2002(meta))
    expect(await reverseStampForOrder('v1', 'o1')).toEqual({ reversed: false, stampCardId: 'sc1' })
  })

  it.each<[string, Record<string, unknown> | undefined]>([
    ['otro modelo', { modelName: 'WalletPassOutbox', target: ['venueId', 'customerId'] }],
    ['sin descriptor (no se adivina)', undefined],
  ])('un P2002 de OTRO único (%s) se relanza', async (_n, meta) => {
    const otro = p2002(meta)
    prismaMock.$transaction.mockImplementationOnce(((cb: any) => cb(prismaMock)) as never).mockRejectedValueOnce(otro)
    await expect(reverseStampForOrder('v1', 'o1')).rejects.toBe(otro)
  })
})

// ── Tarjeta de sellos, fase 1 (spec 2026-12-02 §5.1-5.2): qué da sello y la parte que congela el premio ──────────────────────────
describe('qué da sello y la parte del premio', () => {
  const SIN_REGLA = { stampEarnProductIds: [], stampEarnCategoryIds: [], stampEarnCategoryProductIds: [] }
  const REGLA_CAFE = { stampEarnProductIds: [], stampEarnCategoryIds: ['cat-cafe'], stampEarnCategoryProductIds: ['latte'] }
  /** Un renglón como lo devuelve la lectura de la venta (neto ya calculado por la base). */
  const renglon = (productId: string, categoryIdActual: string, categoryName: string, neto = '30') => ({
    productId,
    categoryIdActual,
    categoryName,
    neto,
  })

  /** grantStamp hace dos lecturas crudas: la cadena del Cambio (aquí sin Cambios) y los renglones de la venta. */
  const esCadena = (sql: any) => Array.isArray(sql) && sql.join('?').includes('cadena-del-cambio')
  const renglonesDeLaVenta = (lineas: ReturnType<typeof renglon>[]) =>
    prismaMock.$queryRaw.mockImplementation(((sql: any) => Promise.resolve(esCadena(sql) ? [] : lineas)) as never)

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockReset()
    renglonesDeLaVenta([])
    prismaMock.stampEvent.findFirst.mockResolvedValue(null)
    prismaMock.loyaltyTransaction.findFirst.mockResolvedValue(null)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    // Fase 3 de sellos (S2): el tope cuenta también las llegadas (`visitasDelDia`); aquí no hay ninguna.
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    prismaMock.stampCard.findFirst.mockResolvedValue(null)
    prismaMock.stampCard.create.mockResolvedValue({ id: 'sc1', cycle: 1, stampsRequired: 7, stampsEarned: 0 } as any)
    prismaMock.stampEvent.create.mockResolvedValue({ id: 'se1' } as any)
    prismaMock.stampCard.update.mockResolvedValue({ id: 'sc1', stampsEarned: 1, stampsRequired: 7 } as any)
    prismaMock.stampReward.findUnique.mockResolvedValue(null)
    prismaMock.stampReward.create.mockResolvedValue({ id: 'rw1' } as any)
  })

  it('sin regla, toda venta califica y ni se leen los renglones', async () => {
    expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA)).toBe(true)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it.each<[string, ReturnType<typeof renglon>[], boolean]>([
    ['un renglón de la categoría', [renglon('pan', 'cat-pan', 'Pan'), renglon('americano', 'cat-cafe', 'Café')], true],
    ['un producto de la foto aunque hoy esté en otra categoría', [renglon('latte', 'cat-postres', 'Postres')], true],
    ['sólo pan', [renglon('pan', 'cat-pan', 'Pan')], false],
    ['el NOMBRE de la categoría no cuenta (sin comparar nombres)', [renglon('pan', 'cat-pan', 'Café')], false],
    ['un café regalado (neto 0) no cuenta', [renglon('americano', 'cat-cafe', 'Café', '0')], false],
  ])('con regla: %s ⇒ %p', async (_n, lineas, califica) => {
    prismaMock.$queryRaw.mockResolvedValueOnce(lineas as never)
    expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', REGLA_CAFE)).toBe(califica)
  })

  it('con regla de una categoría, una venta sólo de pan no sella', async () => {
    mockConfig({ ...REGLA_CAFE, maxStampsPerDay: 0 })
    renglonesDeLaVenta([renglon('pan', 'cat-pan', 'Pan')])

    const r = await grantStamp('v1', 'c1', 'o1')

    expect(r).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
    expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
    expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
  })

  it('precedencia: «no califica» gana al tope del día (que ni se cuenta)', async () => {
    mockConfig({ ...REGLA_CAFE, maxStampsPerDay: 1 })
    prismaMock.stampEvent.count.mockResolvedValue(1)
    renglonesDeLaVenta([renglon('pan', 'cat-pan', 'Pan')])

    expect(await grantStamp('v1', 'c1', 'o1')).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
    expect(prismaMock.stampEvent.count).not.toHaveBeenCalled()
  })

  describe('hz:797e1cc9:D3 · una venta en $0 no sella', () => {
    // Un café de $80 con «Descuento de la cuenta» de $80, una cortesía, o un premio o puntos que cubren todo: total − propina = 0.
    const venta = (total: number, tipAmount = 0, originSystem = 'AVOQADO') =>
      prismaMock.order.findFirst.mockResolvedValue({
        id: 'o1',
        loyaltySaleAt: null,
        loyaltyEligibleAt: null,
        total: new Prisma.Decimal(total),
        tipAmount: new Prisma.Decimal(tipAmount),
        originSystem,
        _count: { items: 0 },
      } as any)

    const leida = (total: number, tipAmount = 0) => ({
      id: 'o1',
      originSystem: 'AVOQADO',
      total: new Prisma.Decimal(total),
      tipAmount: new Prisma.Decimal(tipAmount),
    })

    it.each<[string, ReturnType<typeof leida> | null, boolean]>([
      ['en $0', leida(0), false],
      ['un centavo cobrado', leida(0.01), true],
      ['$80 cobrados', leida(80), true],
      ['sólo la propina', leida(20, 20), false],
      ['venta que no se pudo leer: como siempre', null, true],
    ])('con la venta ya leída (%s) ⇒ %p', async (_n, ventaLeida, califica) => {
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA, 0, ventaLeida)).toBe(califica)
      expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
    })

    it.each<[string, number, number, boolean]>([
      ['$80 cobrados', 80, 0, true],
      ['en $0', 0, 0, false],
      ['sólo la propina', 20, 20, false],
    ])('sin el monto, lo lee de la venta (%s) ⇒ %p', async (_n, total, propina, califica) => {
      venta(total, propina)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA)).toBe(califica)
      expect(prismaMock.order.findFirst.mock.calls[0][0]!.where).toEqual({ id: 'o1', venueId: 'v1' })
    })

    it('pedido de plataforma: lo cobrado sale de sus cobros, como los puntos (Codex r1 #1 y r2)', async () => {
      const cobros = (monto: number) =>
        prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: new Prisma.Decimal(monto) } } as any)
      // $10 de venta y $15 de propina, con el total guardado SIN propina ($10): sella.
      venta(10, 15, 'DELIVERY_PLATFORM')
      cobros(10)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA)).toBe(true)
      // Un descuento la dejó en $0 y la caja cobró $20 de propina: el total quedó en $20 CON propina, pero no se cobró venta.
      venta(20, 20, 'DELIVERY_PLATFORM')
      cobros(0)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA)).toBe(false)
      expect(prismaMock.payment.aggregate.mock.calls[0][0]!.where).toMatchObject({ orderId: 'o1', venueId: 'v1' })
    })

    it('con lista: una venta en $0 no sella aunque un renglón por peso deje fracciones de centavo (Codex r1 #2)', async () => {
      venta(0)
      prismaMock.$queryRaw.mockResolvedValue([renglon('latte', 'cat-cafe', 'Café', '0.00065')] as any)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', REGLA_CAFE)).toBe(false)
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })

    it('con lista y la venta cobrada: sigue mandando la lista', async () => {
      venta(80)
      prismaMock.$queryRaw.mockResolvedValue([renglon('latte', 'cat-cafe', 'Café', '80')] as any)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', REGLA_CAFE)).toBe(true)
    })

    it('la venta no existe: como siempre (no se niega un sello por no poder leerla)', async () => {
      prismaMock.order.findFirst.mockResolvedValue(null)
      expect(await ventaCalificaParaSello(prismaMock, 'v1', 'o1', SIN_REGLA)).toBe(true)
    })

    it('grantStamp: la venta en $0 no sella, aunque earnPoints le pase otro monto', async () => {
      mockConfig({ maxStampsPerDay: 0 })
      venta(0)

      expect(await grantStamp('v1', 'c1', 'o1', { amount: 80 })).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
      expect(prismaMock.stampEvent.create).not.toHaveBeenCalled()
      expect(prismaMock.stampCard.create).not.toHaveBeenCalled()
    })

    it('grantStamp: «no califica» gana al tope del día también en $0', async () => {
      mockConfig({ maxStampsPerDay: 1 })
      prismaMock.stampEvent.count.mockResolvedValue(1)
      venta(0)

      expect(await grantStamp('v1', 'c1', 'o1')).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
      expect(prismaMock.stampEvent.count).not.toHaveBeenCalled()
    })

    it('grantStamp: una venta que cobró sigue sellando UNA vez', async () => {
      mockConfig({ maxStampsPerDay: 0 })
      venta(80)

      expect(await grantStamp('v1', 'c1', 'o1')).toMatchObject({ granted: true, stampsAdded: 1 })
      expect(prismaMock.stampEvent.create).toHaveBeenCalledTimes(1)
    })
  })

  it('con regla y un café en la venta: sella UNA vez', async () => {
    mockConfig({ ...REGLA_CAFE, maxStampsPerDay: 0 })
    renglonesDeLaVenta([renglon('americano', 'cat-cafe', 'Café'), renglon('latte', 'cat-cafe', 'Café')])

    expect(await grantStamp('v1', 'c1', 'o1')).toMatchObject({ granted: true, stampsAdded: 1 })
    expect(prismaMock.stampEvent.create).toHaveBeenCalledTimes(1)
  })

  it('partesDeLaConfigEnTx: producto con su nombre; categoría con su nombre y su foto; nada si no es producto gratis', async () => {
    const base = { ...CONFIG_SELLOS, stampRewardCategoryId: null } as any
    prismaMock.product.findFirst.mockResolvedValueOnce({ name: 'Americano' } as any)
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...base, stampRewardProductId: 'americano' })).toEqual([
      { tipo: 'PRODUCTO', productId: 'americano', nombre: 'Americano' },
    ])
    // H1 (Codex código r1): sin filtrar archivados: el premio congela lo configurado aunque se haya archivado después.
    expect(prismaMock.product.findFirst.mock.calls[0][0]!.where).toEqual({ id: 'americano', venueId: 'v1' })

    prismaMock.menuCategory.findFirst.mockResolvedValueOnce({ name: 'Café' } as any)
    prismaMock.product.findMany.mockResolvedValueOnce([{ id: 'americano' }, { id: 'latte' }] as any)
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...base, stampRewardCategoryId: 'cat-cafe' })).toEqual([
      { tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Café', productIds: ['americano', 'latte'] },
    ])

    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...base, stampRewardType: 'PERCENTAGE', stampRewardProductId: 'x' })).toBeNull()
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', base)).toBeNull()
  })

  it('partesDeLaConfigEnTx: con producto Y categoría (una carrera) gana el producto', async () => {
    prismaMock.product.findFirst.mockResolvedValueOnce({ name: 'Americano' } as any)
    const config = { ...CONFIG_SELLOS, stampRewardProductId: 'americano', stampRewardCategoryId: 'cat-cafe' } as any
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', config)).toEqual([
      { tipo: 'PRODUCTO', productId: 'americano', nombre: 'Americano' },
    ])
    expect(prismaMock.menuCategory.findFirst).not.toHaveBeenCalled()
  })

  // Codex código r1 · H1: lo configurado nunca vuelve a «lo más caro». `parts: null` queda sólo para el premio genuinamente genérico.
  it('🔴 H1: el producto del premio se archivó después ⇒ el premio nace con ESE producto y su nombre', async () => {
    prismaMock.product.findFirst.mockResolvedValueOnce({ name: 'Café de olla' } as any)
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...CONFIG_SELLOS, stampRewardProductId: 'archivado' } as any)).toEqual([
      { tipo: 'PRODUCTO', productId: 'archivado', nombre: 'Café de olla' },
    ])
    expect(prismaMock.product.findFirst.mock.calls[0][0]!.where).toEqual({ id: 'archivado', venueId: 'v1' })
  })

  it('🔴 H1: la categoría del premio se borró ⇒ congela la categoría con lo que tenga al nacer, aunque quede vacía', async () => {
    prismaMock.menuCategory.findFirst.mockResolvedValueOnce({ name: 'Postres' } as any)
    prismaMock.product.findMany.mockResolvedValueOnce([] as any)
    const config = { ...CONFIG_SELLOS, stampRewardProductId: null, stampRewardCategoryId: 'borrada' } as any
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', config)).toEqual([
      { tipo: 'CATEGORIA', categoryId: 'borrada', nombre: 'Postres', productIds: [] },
    ])
    expect(prismaMock.menuCategory.findFirst.mock.calls[0][0]!.where).toEqual({ id: 'borrada', venueId: 'v1' })
  })

  it('H1: sin la fila (los productos sólo se archivan) el premio congela el id con la etiqueta del programa, nunca «lo más caro»', async () => {
    prismaMock.product.findFirst.mockResolvedValueOnce(null)
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...CONFIG_SELLOS, stampRewardProductId: 'sin-fila' } as any)).toEqual([
      { tipo: 'PRODUCTO', productId: 'sin-fila', nombre: 'Un café gratis' },
    ])
    prismaMock.menuCategory.findFirst.mockResolvedValueOnce(null)
    prismaMock.product.findMany.mockResolvedValueOnce([] as any)
    const config = { ...CONFIG_SELLOS, stampRewardProductId: null, stampRewardCategoryId: 'sin-fila' } as any
    expect(await partesDeLaConfigEnTx(prismaMock, 'v1', config)).toEqual([
      { tipo: 'CATEGORIA', categoryId: 'sin-fila', nombre: 'Un café gratis', productIds: [] },
    ])
  })

  describe('combo (hz:ca384958:D3)', () => {
    const combo = [
      { tipo: 'PRODUCTO', productId: 'pan' },
      { tipo: 'CATEGORIA', categoryId: 'cat-cafe' },
    ]
    const llenarCartilla = () => {
      prismaMock.stampCard.findFirst.mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any)
      prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    }

    it('nace con las dos partes del combo, en orden y con la foto de su categoría', async () => {
      mockConfig({ stampRewardType: 'FREE_PRODUCT', stampRewardParts: combo })
      llenarCartilla()
      prismaMock.product.findMany
        .mockResolvedValueOnce([{ id: 'pan', name: 'Pan' }] as any) // nombres de los productos
        .mockResolvedValueOnce([{ id: 'americano' }, { id: 'latte' }] as any) // foto de la categoría
      prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ id: 'cat-cafe', name: 'Cafés' }] as any)

      expect(await grantStamp('v1', 'c1', 'o1')).toMatchObject({ granted: true, completed: true })
      expect(prismaMock.stampReward.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            parts: [
              { tipo: 'PRODUCTO', productId: 'pan', nombre: 'Pan' },
              { tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Cafés', productIds: ['americano', 'latte'] },
            ],
          }),
        }),
      )
    })

    it('"2 de Cafés" congela dos partes iguales y lee la foto una sola vez', async () => {
      const dos = [
        { tipo: 'CATEGORIA', categoryId: 'cat-cafe' },
        { tipo: 'CATEGORIA', categoryId: 'cat-cafe' },
      ]
      prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ id: 'cat-cafe', name: 'Cafés' }] as any)
      prismaMock.product.findMany.mockResolvedValueOnce([{ id: 'americano' }] as any)
      const partes = await partesDeLaConfigEnTx(prismaMock, 'v1', { ...CONFIG_SELLOS, stampRewardParts: dos } as any)
      const una = { tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Cafés', productIds: ['americano'] }
      expect(partes).toEqual([una, una])
      expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1) // sólo la foto: no hay partes de producto
      expect(prismaMock.menuCategory.findMany).toHaveBeenCalledTimes(1)
    })

    it('con combo guardado pero otro tipo de premio, no hay partes', async () => {
      expect(
        await partesDeLaConfigEnTx(prismaMock, 'v1', { ...CONFIG_SELLOS, stampRewardType: 'PERCENTAGE', stampRewardParts: combo } as any),
      ).toBeNull()
    })

    it('un producto o categoría que ya no tiene fila se congela con la etiqueta del programa', async () => {
      prismaMock.product.findMany.mockResolvedValueOnce([] as any).mockResolvedValueOnce([] as any)
      prismaMock.menuCategory.findMany.mockResolvedValueOnce([] as any)
      expect(await partesDeLaConfigEnTx(prismaMock, 'v1', { ...CONFIG_SELLOS, stampRewardParts: combo } as any)).toEqual([
        { tipo: 'PRODUCTO', productId: 'pan', nombre: 'Un café gratis' },
        { tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Un café gratis', productIds: [] },
      ])
    })

    it('la reactivación de un premio cancelado congela el combo de hoy', async () => {
      mockConfig({ stampRewardType: 'FREE_PRODUCT', stampRewardParts: combo })
      llenarCartilla()
      prismaMock.stampReward.findUnique.mockResolvedValueOnce({ id: 'rw-viejo', status: 'CANCELLED' } as any)
      prismaMock.stampReward.update.mockResolvedValue({ id: 'rw-viejo' } as any)
      prismaMock.product.findMany.mockResolvedValueOnce([{ id: 'pan', name: 'Pan' }] as any).mockResolvedValueOnce([] as any)
      prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ id: 'cat-cafe', name: 'Cafés' }] as any)

      await grantStamp('v1', 'c1', 'o1')
      expect(prismaMock.stampReward.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'rw-viejo' },
          data: expect.objectContaining({
            parts: [
              { tipo: 'PRODUCTO', productId: 'pan', nombre: 'Pan' },
              { tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Cafés', productIds: [] },
            ],
          }),
        }),
      )
    })
  })

  it('el premio que nace congela su parte (producto con su nombre)', async () => {
    mockConfig({ stampRewardType: 'FREE_PRODUCT', stampRewardProductId: 'americano' })
    prismaMock.stampCard.findFirst.mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.product.findFirst.mockResolvedValueOnce({ name: 'Americano' } as any)

    expect(await grantStamp('v1', 'c1', 'o1')).toMatchObject({ granted: true, completed: true, rewardId: 'rw1' })
    expect(prismaMock.stampReward.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ parts: [{ tipo: 'PRODUCTO', productId: 'americano', nombre: 'Americano' }] }),
      }),
    )
  })

  it('sin producto ni categoría el premio nace sin parte (lo de siempre)', async () => {
    mockConfig({ stampRewardType: 'FREE_PRODUCT' })
    prismaMock.stampCard.findFirst.mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)

    await grantStamp('v1', 'c1', 'o1')

    expect(prismaMock.stampReward.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ parts: Prisma.JsonNull }) }),
    )
    expect(prismaMock.product.findFirst).not.toHaveBeenCalled()
  })

  it('al reactivar un premio cancelado también reescribe su parte', async () => {
    mockConfig({ stampRewardType: 'FREE_PRODUCT', stampRewardProductId: null, stampRewardCategoryId: 'cat-cafe' })
    prismaMock.stampCard.findFirst.mockResolvedValueOnce({ id: 'sc7', cycle: 1, stampsRequired: 7, stampsEarned: 6 } as any)
    prismaMock.stampCard.update.mockResolvedValue({ stampsEarned: 7, stampsRequired: 7 } as any)
    prismaMock.stampReward.findUnique.mockResolvedValue({ id: 'rw-viejo', status: 'CANCELLED' } as any)
    prismaMock.stampReward.update.mockResolvedValue({ id: 'rw-viejo' } as any)
    prismaMock.menuCategory.findFirst.mockResolvedValueOnce({ name: 'Café' } as any)
    prismaMock.product.findMany.mockResolvedValueOnce([{ id: 'americano' }] as any)

    expect(await grantStamp('v1', 'c1', 'o1')).toMatchObject({ granted: true, rewardId: 'rw-viejo' })
    expect(prismaMock.stampReward.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rw-viejo' },
        data: expect.objectContaining({
          status: 'PENDING',
          parts: [{ tipo: 'CATEGORIA', categoryId: 'cat-cafe', nombre: 'Café', productIds: ['americano'] }],
        }),
      }),
    )
  })
})
