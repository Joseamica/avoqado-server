/**
 * 🔴 D23 (`hz:e5ee98bc:D23`): la venta del cajón que escribe el SERVIDOR viaja con la llave del cobro que la originó.
 *
 * El servidor anota la venta en efectivo con `localId = srv-cash-sale:<paymentId>` (`shared/cashDrawerPosting.ts`); la copia que el
 * POS escribe al cobrar es `idDeLaVentaEnEfectivo(K)`, donde K es la llave con la que el aparato mandó ese cobro y que el servidor
 * guarda en `Payment.idempotencyKey`. Sin la llave en la respuesta, el POS adivinaba qué venta del servidor era su copia, por orden y
 * luego por importe: una copia escrita tarde contaba dos veces (F1) y la venta de OTRO aparato del mismo importe se llevaba la copia
 * de un cobro que seguía en la cola (F2). Con `paymentIdempotencyKey` el POS la reconoce por identidad.
 *
 * Campo nuevo y OPCIONAL: `null` cuando el pago no tiene llave; ausente en lo que no es una venta del servidor leída. Si la lectura de
 * pagos falla, la caja FALLA entera (Codex POS r5 #3): el campo ausente sólo puede querer decir «servidor viejo». Sólo /close, que ya
 * guardó el cierre, contesta sin el campo. Ningún campo existente cambia.
 */

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/shared/turnoDeCaja', () => ({
  acotarOpenedAt: jest.requireActual('@/services/shared/turnoDeCaja').acotarOpenedAt,
  abrirTurnoDeCaja: jest.fn().mockResolvedValue({ cashDrawerSessionId: 'session-1', shiftId: null, cajaCreada: true, shiftCreado: false }),
  cerrarTurnoDeCaja: jest.fn().mockResolvedValue({ shiftCerradoId: null }),
  turnoAbiertoDeLaCaja: jest.fn().mockResolvedValue(null),
  cajaDeLaFila: jest.fn().mockResolvedValue({ tipo: 'PRINCIPAL' }),
}))
jest.mock('@/services/shared/parejaDeCierre', () => ({ asegurarLaLiga: jest.fn().mockResolvedValue(false) }))

// Task 7: la red de seguridad (lo cobrado antes de abrir) lee pagos con SQL que este doble de la base no simula; se prueba aparte
// (`cajonQueAdoptaElCobro.test.ts` y la integración `variasCajas.red`). Aquí no adopta nada, como un negocio sin cobros antes de abrir.
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  adoptarLoDeAntesDeAbrir: jest.fn().mockResolvedValue(0),
  adoptarAntesDeFirmar: jest.fn().mockResolvedValue(0),
}))
// hz:de3ca3e4:D1 (plan v12 §6): la foto de «Métodos de pago» tiene su propia prueba (desgloseAlFirmar.test.ts); aquí sólo se cuenta.
jest.mock('@/services/shared/desgloseAlFirmar', () => ({
  ...jest.requireActual('@/services/shared/desgloseAlFirmar'),
  guardarFotoDelDesglose: jest.fn().mockResolvedValue(undefined),
}))
import { closeSession, getCurrentSession, getHistory, openSession } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'

const row = (over: Partial<Record<string, any>> & { id: string; type: string; amount: number }) => ({
  sessionId: 'session-1',
  note: null,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: null,
  localId: null,
  createdAt: new Date('2026-11-12T10:00:00.000Z'),
  ...over,
})

const sesion = (over: Partial<Record<string, any>> = {}) => ({
  id: 'session-1',
  venueId: VENUE,
  deviceName: 'D3',
  status: 'OPEN',
  shiftId: null,
  openedByStaffId: 'staff-1',
  openedByName: 'Cajero',
  openedAt: new Date('2026-11-12T08:00:00.000Z'),
  startingAmount: 1000,
  closedByStaffId: null,
  closedByName: null,
  closedAt: null,
  actualAmount: null,
  overShort: null,
  closingNote: null,
  events: [
    row({ id: 'srv-ev-open', type: 'OPEN', amount: 1000 }),
    // La que cobró ESTE aparato (llave K-d3) y la de otro aparato del mismo importe (llave K-n86).
    row({ id: 'srv-ev-d3', type: 'CASH_SALE', amount: 300, localId: 'srv-cash-sale:pay-d3' }),
    row({ id: 'srv-ev-n86', type: 'CASH_SALE', amount: 300, localId: 'srv-cash-sale:pay-n86' }),
    // Un cobro del dashboard sin llave.
    row({ id: 'srv-ev-dash', type: 'CASH_SALE', amount: 50, localId: 'srv-cash-sale:pay-dash' }),
    // Codex r2: un pago que ya no está en esta sucursal (el job de «SIM de Evento» de PlayTelecom mueve la orden y sus pagos).
    row({ id: 'srv-ev-movido', type: 'CASH_SALE', amount: 0, localId: 'srv-cash-sale:pay-movido' }),
    // Movimiento del cliente: su localId es la llave del aparato, no un pago.
    row({ id: 'srv-ev-payin', type: 'PAY_IN', amount: 100, localId: 'local-ev-payin' }),
    ...(over.events ?? []),
  ],
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'events')),
})

const PAGOS = [
  { id: 'pay-d3', idempotencyKey: 'K-d3' },
  { id: 'pay-n86', idempotencyKey: 'K-n86' },
  { id: 'pay-dash', idempotencyKey: null },
]

const porId = (events: any[]) => Object.fromEntries(events.map(e => [e.id, e]))

function sembrarPagos(findMany: jest.Mock = jest.fn().mockResolvedValue(PAGOS)) {
  ;(prismaMock as any).payment = { ...(prismaMock as any).payment, findMany }
  return findMany
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock as any).$transaction = jest.fn().mockImplementation(async (fn: any) => fn(prismaMock))
})

/** hz:de3ca3e4:D1 (plan v11 C): el historial lee «Llegó después» de las cerradas; aquí no llegó nada después. */
function nadaLlegoDespues() {
  ;(prismaMock as any).cashDrawerEvent = { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) }
  ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
}

describe('D23 · la venta del servidor trae la llave del cobro', () => {
  it('🔴 /current: cada venta que escribió el servidor sale con la llave de SU pago', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion()) }
    sembrarPagos()

    const s = await getCurrentSession(VENUE, true)
    const ev = porId(s!.events as any[])

    expect(ev['srv-ev-d3'].paymentIdempotencyKey).toBe('K-d3')
    expect(ev['srv-ev-n86'].paymentIdempotencyKey).toBe('K-n86')
  })

  it('el pago leído sin llave sale con null; lo que no es una venta leída sale SIN el campo («no lo sé»)', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion()) }
    sembrarPagos()

    const ev = porId((await getCurrentSession(VENUE, true))!.events as any[])

    expect(ev['srv-ev-dash']).toHaveProperty('paymentIdempotencyKey', null)
    // 🔴 Codex r2: el pago movido a otra sucursal NO se encontró. Un null le diría al POS «no es de ninguna copia tuya» y su copia
    // contaría dos veces; sin el campo, el POS adivina como antes.
    for (const id of ['srv-ev-movido', 'srv-ev-open', 'srv-ev-payin']) expect(ev[id]).not.toHaveProperty('paymentIdempotencyKey')
    // Ningún campo de antes cambia.
    expect(ev['srv-ev-d3']).toMatchObject({ id: 'srv-ev-d3', type: 'CASH_SALE', amount: 300, localId: 'srv-cash-sale:pay-d3' })
  })

  it('una sola lectura de pagos, acotada a la sucursal y con tope', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion()) }
    const findMany = sembrarPagos()

    await getCurrentSession(VENUE, true)

    expect(findMany).toHaveBeenCalledTimes(1)
    const args = findMany.mock.calls[0][0]
    expect(args.where.venueId).toBe(VENUE)
    expect([...args.where.id.in].sort()).toEqual(['pay-d3', 'pay-dash', 'pay-movido', 'pay-n86'])
    expect(args.take).toBe(4)
  })

  it('sin ventas del servidor no se lee ningún pago', async () => {
    ;(prismaMock as any).cashDrawerSession = {
      findFirst: jest.fn().mockResolvedValue({ ...sesion(), events: [row({ id: 'srv-ev-open', type: 'OPEN', amount: 1000 })] }),
    }
    const findMany = sembrarPagos()

    await getCurrentSession(VENUE, true)

    expect(findMany).not.toHaveBeenCalled()
  })

  // Codex POS r5 #3: sin el campo, el POS cree que habla con un servidor viejo y empareja por importe: tomaba la venta de $40 de otra
  // caja por su propio cobro en la cola y el cajón contaba $40 de $80. La respuesta falla entera y el POS conserva lo suyo.
  it('🔴 si la lectura de pagos falla, /current FALLA (nunca sale sin el campo ni con un null inventado)', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion()) }
    sembrarPagos(jest.fn().mockRejectedValue(new Error('se cayó la base')))

    await expect(getCurrentSession(VENUE, true)).rejects.toThrow('se cayó la base')
  })

  it('🔴 si la lectura de pagos falla, el historial también FALLA', async () => {
    ;(prismaMock as any).cashDrawerSession = {
      findMany: jest.fn().mockResolvedValue([sesion({ status: 'CLOSED' })]),
      count: jest.fn().mockResolvedValue(1),
    }
    sembrarPagos(jest.fn().mockRejectedValue(new Error('se cayó la base')))

    await expect(getHistory(VENUE, 1, 20)).rejects.toThrow('se cayó la base')
  })

  it('/close ya guardó el cierre: si la lectura de pagos falla, contesta la caja cerrada SIN el campo (no le dice al POS que no cerró)', async () => {
    const cerrada = sesion({ status: 'CLOSED', actualAmount: 1750, overShort: 0, closedAt: new Date('2026-11-12T20:00:00.000Z') })
    ;(prismaMock as any).cashDrawerSession = {
      findFirst: jest.fn().mockResolvedValue(sesion()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(cerrada),
    }
    ;(prismaMock as any).cashDrawerEvent = {
      findMany: jest.fn().mockResolvedValue(sesion().events),
      create: jest.fn().mockResolvedValue({}),
    }
    sembrarPagos(jest.fn().mockRejectedValue(new Error('se cayó la base')))

    const s = await closeSession({ venueId: VENUE, staffId: 'staff-1', staffName: 'Cajero', actualAmount: 1750 })

    expect(s.status).toBe('CLOSED')
    for (const ev of (s as any).events as any[]) expect(ev).not.toHaveProperty('paymentIdempotencyKey')
  })

  it('/open también la trae', async () => {
    ;(prismaMock as any).cashDrawerSession = { findUnique: jest.fn().mockResolvedValue(sesion()) }
    sembrarPagos()

    const s = await openSession({ venueId: VENUE, staffId: 'staff-1', staffName: 'Cajero', startingAmount: 1000 }, true)

    expect(porId(s.events as any[])['srv-ev-d3'].paymentIdempotencyKey).toBe('K-d3')
  })

  it('/close también la trae', async () => {
    const cerrada = sesion({ status: 'CLOSED', actualAmount: 1750, overShort: 0, closedAt: new Date('2026-11-12T20:00:00.000Z') })
    ;(prismaMock as any).cashDrawerSession = {
      findFirst: jest.fn().mockResolvedValue(sesion()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(cerrada),
    }
    ;(prismaMock as any).cashDrawerEvent = {
      findMany: jest.fn().mockResolvedValue(sesion().events),
      create: jest.fn().mockResolvedValue({}),
    }
    sembrarPagos()

    const s = await closeSession({ venueId: VENUE, staffId: 'staff-1', staffName: 'Cajero', actualAmount: 1750 })

    expect(porId((s as any).events as any[])['srv-ev-n86'].paymentIdempotencyKey).toBe('K-n86')
  })

  it('el historial la trae con UNA lectura para toda la página', async () => {
    const otra = sesion({
      id: 'session-0',
      status: 'CLOSED',
      events: [],
    })
    otra.events = [row({ id: 'srv-ev-ayer', type: 'CASH_SALE', amount: 80, sessionId: 'session-0', localId: 'srv-cash-sale:pay-ayer' })]
    ;(prismaMock as any).cashDrawerSession = {
      findMany: jest.fn().mockResolvedValue([sesion({ status: 'CLOSED' }), otra]),
      count: jest.fn().mockResolvedValue(2),
    }
    const findMany = sembrarPagos(jest.fn().mockResolvedValue([...PAGOS, { id: 'pay-ayer', idempotencyKey: 'K-ayer' }]))
    nadaLlegoDespues()

    const h = await getHistory(VENUE, 1, 20)

    expect(findMany).toHaveBeenCalledTimes(1)
    const [hoy, ayer] = h.sessions
    expect(porId(hoy.events as any[])['srv-ev-d3'].paymentIdempotencyKey).toBe('K-d3')
    expect(porId(ayer.events as any[])['srv-ev-ayer'].paymentIdempotencyKey).toBe('K-ayer')
  })
})

// hz:ddb06eb6:D2: la venta en efectivo cobrada sin internet decía en «Movimientos» la hora en que SUBIÓ. `createdAt` sigue siendo la
// llegada (la usan las reglas de dinero; founder, 16-nov) y la hora real viaja aparte, en la misma lectura de pagos.
describe('hora del cobro · cada venta del servidor dice a qué hora se cobró', () => {
  const LLEGADA = '2026-11-12T22:00:00.000Z'
  const evento = (id: string, over: Record<string, any> = {}) =>
    row({ id: `ev-${id}`, type: 'CASH_SALE', amount: 40, localId: `srv-cash-sale:${id}`, createdAt: new Date(LLEGADA), ...over })
  const conEventos = (events: any[]) => ({ ...sesion(), events })

  it('🔴 varias que subieron juntas: cada una con SU hora, y `createdAt` sigue siendo la de llegada', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(conEventos([evento('a'), evento('b')])) }
    sembrarPagos(
      jest.fn().mockResolvedValue([
        { id: 'b', idempotencyKey: 'K-b', horaDelCobro: new Date('2026-11-12T20:47:10.000Z') },
        { id: 'a', idempotencyKey: 'K-a', horaDelCobro: new Date('2026-11-12T20:30:05.000Z') },
      ]),
    )

    const ev = porId((await getCurrentSession(VENUE, true))!.events as any[])

    expect(ev['ev-a']).toMatchObject({ horaDelCobro: '2026-11-12T20:30:05.000Z', createdAt: LLEGADA, paymentIdempotencyKey: 'K-a' })
    expect(ev['ev-b']).toMatchObject({ horaDelCobro: '2026-11-12T20:47:10.000Z', createdAt: LLEGADA, paymentIdempotencyKey: 'K-b' })
  })

  it('hora desconocida (app vieja, panel, reloj descartado) ⇒ null; pago que no se encontró ⇒ sin el campo', async () => {
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(conEventos([evento('sin-hora'), evento('movido')])) }
    sembrarPagos(jest.fn().mockResolvedValue([{ id: 'sin-hora', idempotencyKey: null, horaDelCobro: null }]))

    const ev = porId((await getCurrentSession(VENUE, true))!.events as any[])

    expect(ev['ev-sin-hora']).toMatchObject({ horaDelCobro: null, createdAt: LLEGADA })
    expect(ev['ev-movido']).not.toHaveProperty('horaDelCobro')
  })

  it('reembolsos, entradas, retiros y apertura salen sin el campo', async () => {
    const otros = [
      row({ id: 'ev-open', type: 'OPEN', amount: 1000 }),
      row({ id: 'ev-in', type: 'PAY_IN', amount: 100, localId: 'local-in' }),
      row({ id: 'ev-out', type: 'PAY_OUT', amount: 20, localId: 'local-out' }),
      row({ id: 'ev-refund', type: 'PAY_OUT', amount: 40, localId: 'srv-refund:reemb' }),
    ]
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(conEventos([...otros, evento('a')])) }
    sembrarPagos(jest.fn().mockResolvedValue([{ id: 'a', idempotencyKey: 'K-a', horaDelCobro: new Date('2026-11-12T20:30:05.000Z') }]))

    const ev = porId((await getCurrentSession(VENUE, true))!.events as any[])

    for (const { id } of otros) expect(ev[id]).not.toHaveProperty('horaDelCobro')
  })

  it('60 ventas o 1: la misma única lectura de pagos', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`)
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(conEventos(ids.map(id => evento(id)))) }
    const findMany = sembrarPagos(
      jest.fn().mockResolvedValue(ids.map(id => ({ id, idempotencyKey: id, horaDelCobro: new Date('2026-11-12T20:30:05.000Z') }))),
    )

    const s = await getCurrentSession(VENUE, true)

    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany.mock.calls[0][0].select).toEqual({ id: true, idempotencyKey: true, horaDelCobro: true })
    expect((s!.events as any[]).every(e => e.horaDelCobro === '2026-11-12T20:30:05.000Z')).toBe(true)
  })
})

// hz:054be7fb:D1: 20 cajas cerradas juntaban 2,309 cobros en una sola lectura.
describe('muchos cobros · los pagos se leen de 1,000 en 1,000', () => {
  const ids = Array.from({ length: 2309 }, (_, i) => `p${i}`)
  const cajas = () => {
    ;(prismaMock as any).cashDrawerSession = {
      findMany: jest.fn().mockResolvedValue(
        [0, 1].map(n => ({
          ...sesion({ id: `session-${n}`, status: 'CLOSED' }),
          events: ids
            .filter((_, i) => i % 2 === n)
            .map(id => row({ id: `ev-${id}`, type: 'CASH_SALE', amount: 40, localId: `srv-cash-sale:${id}` })),
        })),
      ),
      count: jest.fn().mockResolvedValue(2),
    }
    nadaLlegoDespues()
  }
  const contesta = (args: any) =>
    Promise.resolve(args.where.id.in.map((id: string) => ({ id, idempotencyKey: `K-${id}`, horaDelCobro: null })))

  it('🔴 ninguna lectura pasa de 1,000 y cada venta sale con SU llave', async () => {
    cajas()
    const findMany = sembrarPagos(jest.fn().mockImplementation(contesta))

    const h = await getHistory(VENUE, 1, 20)

    const paginas = findMany.mock.calls.map(([a]) => a)
    expect(paginas.map(a => a.where.id.in.length)).toEqual([1000, 1000, 309])
    expect(paginas.every(a => a.where.venueId === VENUE && a.take === a.where.id.in.length)).toBe(true)
    expect(new Set(paginas.flatMap(a => a.where.id.in)).size).toBe(2309)
    const eventos = h.sessions.flatMap(s => s.events as any[])
    expect(eventos).toHaveLength(2309)
    expect(eventos.every(e => e.paymentIdempotencyKey === `K-${e.id.slice(3)}`)).toBe(true)
  })

  it('🔴 si falla la segunda página, el historial FALLA entero (nunca media lista sin llaves)', async () => {
    cajas()
    sembrarPagos(jest.fn().mockImplementationOnce(contesta).mockRejectedValue(new Error('se cayó la base')))

    await expect(getHistory(VENUE, 1, 20)).rejects.toThrow('se cayó la base')
  })
})

// Varias cajas (Task 13, aditivo): cada sesión dice de qué caja es, para que la tablet no guarde como de la principal una sesión de
// otra caja que le llega sólo por /history.
describe('varias cajas · la sesión trae su cashRegisterId', () => {
  it('/current y /history: el id de «Barra» en su sesión y null en la de la principal', async () => {
    sembrarPagos()
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion({ cashRegisterId: 'cbarra' })) }
    expect((await getCurrentSession(VENUE, true, { tipo: 'EXTRA', id: 'cbarra' }))!.cashRegisterId).toBe('cbarra')
    ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(sesion({ cashRegisterId: null })) }
    expect((await getCurrentSession(VENUE, true, { tipo: 'PRINCIPAL' }))!.cashRegisterId).toBeNull()
    ;(prismaMock as any).cashDrawerSession = {
      findMany: jest
        .fn()
        .mockResolvedValue([
          sesion({ id: 'session-barra', status: 'CLOSED', cashRegisterId: 'cbarra' }),
          sesion({ id: 'session-principal', status: 'CLOSED' }),
        ]),
      count: jest.fn().mockResolvedValue(2),
    }
    nadaLlegoDespues()
    const h = await getHistory(VENUE, 1, 20)
    expect(h.sessions.map(s => [s.id, s.cashRegisterId])).toEqual([
      ['session-barra', 'cbarra'],
      ['session-principal', null],
    ])
  })
})
