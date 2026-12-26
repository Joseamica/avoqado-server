import {
  NOMBRE_MEDIO_PAGADO_EN_LINEA,
  NOMBRE_MEDIO_PAGADO_EN_LINEA_ALTERNO,
  ensureReservationPrepaymentTender,
  isReservationPrepaymentTenderKind,
  resolveReservationPrepaymentTenderInTx,
} from '@/services/reservation/reservationPrepaymentTender'
import { resolveTenderForCharge, updateTenderType } from '@/services/dashboard/tenderType.dashboard.service'
import { resolveChainRefund, type ChainRefundRoot } from '@/services/exchanges/exchangeChainRefund'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'

describe('reservationPrepaymentTender: el medio de sistema «Pagado en línea» (hz:fa9494ad:D14)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.venueTenderType.findFirst.mockReset()
    // Los nombres ocupados por medios PROPIOS del negocio (una sola consulta con tope); por default, ninguno.
    prismaMock.venueTenderType.findMany.mockReset().mockResolvedValue([])
    prismaMock.venueTenderType.create.mockReset()
    prismaMock.venueTenderTypeRevision.findFirst.mockReset()
  })

  it('si ya existe, lo devuelve sin crear nada', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce({ id: 'tt-linea', revision: 1 })

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).resolves.toEqual({ id: 'tt-linea', revision: 1 })
    expect(prismaMock.venueTenderType.findFirst).toHaveBeenCalledWith({
      where: { venueId: VENUE, systemKind: 'RESERVATION_PREPAYMENT' },
      select: { id: true, revision: true },
    })
    expect(prismaMock.venueTenderType.create).not.toHaveBeenCalled()
  })

  it('lo crea oculto en el POS, fuera del cajón, sin propina, sin forma SAT y con su revisión 1 en la MISMA escritura', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null)
    prismaMock.venueTenderType.create.mockResolvedValue({ id: 'tt-linea', revision: 1 })

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).resolves.toEqual({ id: 'tt-linea', revision: 1 })
    const data = prismaMock.venueTenderType.create.mock.calls[0][0].data
    expect(data).toMatchObject({
      venueId: VENUE,
      name: NOMBRE_MEDIO_PAGADO_EN_LINEA,
      normalizedName: 'pagado en linea',
      baseMethod: 'OTHER',
      isSystem: true,
      systemKind: 'RESERVATION_PREPAYMENT',
      countsAsPhysicalCash: false,
      captureTip: false,
      showOnPos: false,
      // Sin forma SAT a propósito: una cuenta pagada en línea no se factura sola hasta la fase de factura (falla cerrada).
      satFormaPago: null,
      revision: 1,
    })
    expect(data.revisions.create).toMatchObject({
      revision: 1,
      name: NOMBRE_MEDIO_PAGADO_EN_LINEA,
      countsAsPhysicalCash: false,
      captureTip: false,
      commissionPercent: null,
      satFormaPago: null,
    })
  })

  it('si el negocio ya tiene un medio PROPIO llamado «Pagado en línea», el de sistema usa el nombre alterno', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null)
    prismaMock.venueTenderType.findMany.mockResolvedValue([{ normalizedName: 'pagado en linea' }])
    prismaMock.venueTenderType.create.mockResolvedValue({ id: 'tt-linea', revision: 1 })

    await ensureReservationPrepaymentTender(prismaMock, VENUE)
    expect(prismaMock.venueTenderType.create.mock.calls[0][0].data).toMatchObject({
      name: NOMBRE_MEDIO_PAGADO_EN_LINEA_ALTERNO,
      normalizedName: 'pagado en linea (avoqado)',
    })
  })

  it('🔴 si el negocio ya tiene medios propios con los DOS nombres, elige uno libre sin renombrar los suyos (c3 #7)', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null)
    prismaMock.venueTenderType.findMany.mockResolvedValue([
      { normalizedName: 'pagado en linea' },
      { normalizedName: 'pagado en linea (avoqado)' },
    ])
    prismaMock.venueTenderType.create.mockResolvedValue({ id: 'tt-linea', revision: 1 })

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).resolves.toEqual({ id: 'tt-linea', revision: 1 })
    const data = prismaMock.venueTenderType.create.mock.calls[0][0].data
    expect(data).toMatchObject({ name: 'Pagado en línea (Avoqado 2)', normalizedName: 'pagado en linea (avoqado 2)' })
    expect(data.revisions.create.name).toBe('Pagado en línea (Avoqado 2)')
    expect(prismaMock.venueTenderType.update).not.toHaveBeenCalled()
  })

  it('todos los nombres del tope ocupados ⇒ truena con un mensaje que dice qué hacer (no crea nada)', async () => {
    // Codex c4 #3: también la relectura del medio de sistema (antes de dar por agotados los nombres) contesta que no hay.
    prismaMock.venueTenderType.findFirst.mockResolvedValue(null)
    const consulta = () => prismaMock.venueTenderType.findMany.mock.calls[0][0]
    prismaMock.venueTenderType.findMany.mockImplementation((async (args: any) =>
      args.where.normalizedName.in.map((normalizedName: string) => ({ normalizedName }))) as never)

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).rejects.toThrow(/renombra/)
    expect(prismaMock.venueTenderType.create).not.toHaveBeenCalled()
    expect(consulta()).toMatchObject({ where: { venueId: VENUE }, take: consulta().where.normalizedName.in.length })
  })

  // hz:fa9494ad:D14 (Codex c4 #3): el negocio ocupa cinco de los seis nombres; dos llegadas a la vez. La primera crea el medio con el
  // único nombre libre; la segunda ya había buscado el medio (no estaba) y al leer los nombres ve los seis ocupados (uno es el medio
  // de sistema recién creado). Antes tronaba «renombra una» y la llegada quedaba sin cuenta.
  it('🔴 los seis nombres ocupados porque otra llegada acaba de crear el medio: devuelve ese medio, no truena', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'tt-ganador', revision: 1 })
    prismaMock.venueTenderType.findMany.mockImplementation((async (args: any) =>
      args.where.normalizedName.in.map((normalizedName: string) => ({ normalizedName }))) as never)

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).resolves.toEqual({ id: 'tt-ganador', revision: 1 })
    expect(prismaMock.venueTenderType.findFirst).toHaveBeenLastCalledWith({
      where: { venueId: VENUE, systemKind: 'RESERVATION_PREPAYMENT' },
      select: { id: true, revision: true },
    })
    expect(prismaMock.venueTenderType.create).not.toHaveBeenCalled()
  })

  it('dos llegadas que lo crean a la vez: la perdedora (P2002) devuelve el de la ganadora, nunca un 500', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'tt-ganador', revision: 1 })
    prismaMock.venueTenderType.create.mockRejectedValue({ code: 'P2002' })

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).resolves.toEqual({ id: 'tt-ganador', revision: 1 })
  })

  it('un error que no es de carrera se propaga', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue(null)
    prismaMock.venueTenderType.create.mockRejectedValue(new Error('sin conexión'))

    await expect(ensureReservationPrepaymentTender(prismaMock, VENUE)).rejects.toThrow('sin conexión')
  })

  it('dentro de la transacción se resuelve con su revisión vigente: no es cajón ni lo deposita Avoqado', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce({ id: 'tt-linea', baseMethod: 'OTHER', revision: 1 })
    prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValueOnce({
      revision: 1,
      name: 'Pagado en línea',
      countsAsPhysicalCash: false,
      captureTip: false,
      satFormaPago: null,
      commissionPercent: null,
    })

    await expect(resolveReservationPrepaymentTenderInTx(prismaMock, VENUE)).resolves.toEqual({
      tenderTypeId: 'tt-linea',
      tenderRevision: 1,
      method: 'OTHER',
      tenderLabel: 'Pagado en línea',
      tenderCountsAsCash: false,
      tenderCaptureTip: false,
      tenderSatFormaPago: null,
      tenderCommissionPercent: null,
      fundsFlow: 'EXTERNAL_RECORDED',
    })
  })

  it('si el medio no existe, truena: la cuenta NO nace sin su anticipo aplicado (la llegada queda y el siguiente toque la abre)', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce(null)

    await expect(resolveReservationPrepaymentTenderInTx(prismaMock, VENUE)).rejects.toThrow(/Pagado en línea/)
  })

  it('si le falta su revisión, también truena', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValueOnce({ id: 'tt-linea', baseMethod: 'OTHER', revision: 1 })
    prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValueOnce(null)

    await expect(resolveReservationPrepaymentTenderInTx(prismaMock, VENUE)).rejects.toThrow(/Pagado en línea/)
  })

  it('🔴 nadie lo escoge a mano como medio de cobro, ni en vivo ni desde la cola sin red, y el rechazo lo dice con sus palabras', async () => {
    const tender = { id: 'tt-linea', baseMethod: 'OTHER', active: true, showOnPos: false, revision: 1, name: 'Pagado en línea' }
    for (const mode of ['online', 'replay'] as const) {
      prismaMock.venueTenderType.findFirst.mockResolvedValueOnce({ ...tender, systemKind: 'RESERVATION_PREPAYMENT' })
      await expect(resolveTenderForCharge(VENUE, 'tt-linea', 1, prismaMock, mode)).rejects.toMatchObject({
        code: 'RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED',
        statusCode: 400,
        message: expect.stringMatching(/Pagado en línea/),
      })
    }
    expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
  })

  it.each([
    ['apagarlo', { active: false }],
    ['mostrarlo en el POS', { showOnPos: true }],
    ['renombrarlo', { name: 'Anticipos' }],
    ['ponerle forma SAT', { satFormaPago: '04' }],
  ])('🔴 el negocio no puede %s: lo administra Avoqado', async (_n, cambio) => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue({
      id: 'tt-linea',
      venueId: VENUE,
      isSystem: true,
      systemKind: 'RESERVATION_PREPAYMENT',
      revision: 1,
      name: 'Pagado en línea',
    })
    await expect(updateTenderType(VENUE, 'tt-linea', 1, cambio as never, 'staff-1')).rejects.toMatchObject({
      code: 'RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED',
      statusCode: 400,
      message: expect.stringMatching(/Pagado en línea/),
    })
  })

  it('🔴 un crédito de cambio que salió de un pago en línea no se devuelve por la cadena (cerraría una devolución sin tocar la tarjeta)', () => {
    const raiz = {
      id: 'pay-linea',
      method: 'OTHER',
      source: 'OTHER',
      externalSource: null,
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderTypeId: 'tt-linea',
      tenderCountsAsCash: false,
      tenderSatFormaPago: null,
      merchantAccountId: null,
      ecommerceMerchantId: null,
      cashMachineRef: null,
      tenderType: { systemKind: 'RESERVATION_PREPAYMENT' },
    } as unknown as ChainRefundRoot
    for (const destino of [undefined, 'STORE_CREDIT'] as const) {
      const resuelto = resolveChainRefund({ exchangeId: 'ex-1' }, raiz, destino)
      expect(resuelto).toMatchObject({
        kind: 'BLOCKED',
        error: {
          code: 'EXCHANGE_SETTLEMENT_UNAVAILABLE',
          statusCode: 422,
          details: { reason: 'RESERVATION_PREPAYMENT_ROOT' },
          message: expect.stringMatching(/con «Devolver depósito»/),
        },
      })
      // hz:0e9fdf20:D1: el que pidió el personal sí se devuelve desde la cita, sin deshacer nada.
      const delPersonal = { ...raiz, processorData: { depositRequestedAt: '2026-12-24T18:00:00.000Z' } } as ChainRefundRoot
      expect(resolveChainRefund({ exchangeId: 'ex-1' }, delPersonal, destino)).toMatchObject({
        kind: 'BLOCKED',
        error: { message: expect.stringMatching(/«Devolver anticipo»/) },
      })
    }
  })

  it('el predicado sólo reconoce su propio medio', () => {
    expect(isReservationPrepaymentTenderKind('RESERVATION_PREPAYMENT')).toBe(true)
    expect(isReservationPrepaymentTenderKind('GIFT_CARD')).toBe(false)
    expect(isReservationPrepaymentTenderKind(null)).toBe(false)
    expect(isReservationPrepaymentTenderKind(undefined)).toBe(false)
  })
})
