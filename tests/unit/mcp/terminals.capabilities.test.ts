import { DeviceFormFactor, StaffRole, TerminalType } from '@prisma/client'

import { registerTerminalTools } from '@/mcp/tools/terminals'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { exigirCancelacionParaDevolverEnTerminal } from '@/services/giftCards/giftCardCancel.service'
import { GiftCardError } from '@/services/giftCards/giftCardErrors'
import { creditoAlDevolverEnCaja } from '@/services/online-ordering/salida/enEspera'
import AppError from '@/errors/AppError'

jest.mock('@/services/terminal-payment.service', () => ({
  terminalPaymentService: {
    requestRefundOnTerminal: jest.fn(),
  },
}))
// A2 del cierre (r1): la regla de la terminal para ventas de tarjetas de regalo; aquí se decide por prueba.
jest.mock('@/services/giftCards/giftCardCancel.service', () => ({
  exigirCancelacionParaDevolverEnTerminal: jest.fn(),
  sobresDeLaCuenta: jest.fn(async () => ['gc-1']),
}))
jest.mock('@/services/online-ordering/salida/enEspera', () => ({ creditoAlDevolverEnCaja: jest.fn(async () => null) }))

const NOW = new Date('2026-08-30T12:00:00.000Z')
const OBSERVED_AT = new Date('2026-08-30T11:00:00.000Z')

function captureListDevicesHandler() {
  let handler: ((input: Record<string, unknown>) => Promise<any>) | undefined
  const server = {
    tool: (name: string, _description: string, _schema: unknown, candidate: typeof handler) => {
      if (name === 'list_devices') handler = candidate
    },
  }

  registerTerminalTools(
    server as any,
    {
      allowedVenueIds: ['venue-1'],
      staffId: 'staff-1',
      perVenueAccess: new Map([['venue-1', { role: StaffRole.OWNER, corePermissions: ['tpv:read'] }]]),
    } as any,
  )

  if (!handler) throw new Error('list_devices handler was not registered')
  return handler
}

function captureRefundHandler() {
  let handler: ((input: Record<string, any>) => Promise<any>) | undefined
  const server = {
    tool: (name: string, _description: string, _schema: unknown, candidate: typeof handler) => {
      if (name === 'refund_card_on_terminal') handler = candidate
    },
  }
  const access = {
    userId: 'staff-1',
    venueId: 'venue-1',
    organizationId: 'org-1',
    role: StaffRole.SUPERADMIN,
    corePermissions: ['*:*'],
    whiteLabelEnabled: false,
    enabledFeatures: [],
    featureAccess: {},
    featureMetadata: {},
  }

  registerTerminalTools(
    server as any,
    {
      staffId: 'staff-1',
      activeOrg: 'org-1',
      allowedVenueIds: ['venue-1'],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([['venue-1', access]]),
    } as any,
  )

  if (!handler) throw new Error('refund_card_on_terminal handler was not registered')
  return handler
}

function parseBody(response: any) {
  return JSON.parse(response.content[0].text)
}

function eligibleCardPayment() {
  return {
    id: 'payment-1',
    venueId: 'venue-1',
    status: 'COMPLETED',
    method: 'CREDIT_CARD',
    source: 'TPV', // la cobró nuestra terminal (seDevuelveEnTerminal)
    amount: 125,
    tipAmount: 10,
    processorData: {},
  }
}

function targetDevice(type: TerminalType) {
  return {
    id: 'device-row-1',
    serialNumber: type === TerminalType.TPV_ANDROID ? 'AVQD-SERIAL-1' : 'DEVICE-SERIAL-1',
    type,
    customerDisplayPresent: null,
    customerDisplayInvertible: null,
    displayModeProtocolVersion: null,
    capabilitiesObservedAt: null,
  }
}

describe('MCP list_devices capability projection', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('uses the canonical capabilities while preserving authorized deviceUid and display state', async () => {
    const request = { requestId: 'request-1', desiredInverted: false, status: 'PENDING' }
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'pos-1',
        name: 'Sunmi mostrador',
        type: TerminalType.POS_ANDROID,
        status: 'ACTIVE',
        brand: 'SUNMI',
        model: 'T2S',
        modelIdentifier: null,
        formFactor: DeviceFormFactor.COUNTERTOP_POS,
        osVersion: '13',
        version: '3.2.0',
        serialNumber: 'SUNMI-1',
        deviceUid: 'authorized-device-uid',
        selfRegistered: true,
        firstSeenAt: new Date('2026-08-01T12:00:00.000Z'),
        lastHeartbeat: new Date('2026-08-30T11:59:00.000Z'),
        lastStaffId: null,
        customerDisplayPresent: true,
        customerDisplayInvertible: true,
        displayModeProtocolVersion: 1,
        capabilitiesObservedAt: OBSERVED_AT,
        customerDisplayInverted: true,
        customerDisplayRequest: request,
        customerDisplayRequestVersion: 5,
        venue: { name: 'Sucursal Centro' },
      },
    ])

    const response = await captureListDevicesHandler()({ venueId: 'venue-1' })
    const body = JSON.parse(response.content[0].text)

    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          deviceUid: true,
          customerDisplayPresent: true,
          customerDisplayInvertible: true,
          displayModeProtocolVersion: true,
          capabilitiesObservedAt: true,
          customerDisplayInverted: true,
          customerDisplayRequest: true,
          customerDisplayRequestVersion: true,
        }),
      }),
    )
    expect(body.devices[0]).toEqual(
      expect.objectContaining({
        deviceUid: 'authorized-device-uid',
        customerDisplayInverted: true,
        customerDisplayRequest: request,
        customerDisplayRequestVersion: 5,
        capabilities: {
          requiresActivation: false,
          canManagePaymentConfiguration: false,
          canAcceptTerminalPaymentRequests: false,
          customerDisplay: {
            presence: 'SUPPORTED',
            invertibility: 'SUPPORTED',
            canRequestInversion: true,
            observedAt: OBSERVED_AT.toISOString(),
            stale: false,
          },
          supportedRemoteCommands: [],
          // Qué ajustes puede cambiar este aparato desde su propia pantalla de Configuración.
          // Un POS Android sólo obedece las pantallas del cobro; el catálogo completo es de las
          // terminales de COBRO (`device-capabilities.service.ts`).
          configurableSettings: ['showReviewScreen', 'showTipScreen', 'tipSuggestions', 'screenLockEnabled', 'screenLockMinutes'],
        },
      }),
    )
  })

  // D3 (2-nov-2026): el MCP dice qué hace cada aparato en los vales, como el panel.
  it('dice que la PC de la cremería emite vales de Cremería y que su papel ya se eligió', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'pc-cremeria',
        name: 'PC de la cremería',
        type: TerminalType.POS_ANDROID,
        status: 'ACTIVE',
        formFactor: DeviceFormFactor.DESKTOP,
        deviceUid: 'device-cremeria',
        selfRegistered: true,
        firstSeenAt: new Date('2026-11-02T17:18:00.000Z'),
        lastHeartbeat: null,
        lastStaffId: null,
        canIssueAreaTickets: true,
        canCheckoutAreaTickets: false,
        canDeliverAreaTickets: false,
        areaRoleChosenAt: new Date('2026-11-02T20:52:00.000Z'),
        fulfillmentArea: { name: 'Cremería' },
        venue: { name: 'Tienda Centro' },
      },
    ])

    const response = await captureListDevicesHandler()({ venueId: 'venue-1' })
    const body = JSON.parse(response.content[0].text)

    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          canIssueAreaTickets: true,
          canCheckoutAreaTickets: true,
          canDeliverAreaTickets: true,
          areaRoleChosenAt: true,
          fulfillmentArea: { select: { name: true } },
        }),
      }),
    )
    expect(body.devices[0].vales).toEqual({ emite: true, cobra: false, entrega: false, area: 'Cremería', papelElegido: true })
  })

  it('un aparato que se dio de alta solo y nunca eligió su papel lo dice', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      {
        id: 'tablet-nueva',
        name: 'Tableta nueva',
        type: TerminalType.POS_ANDROID,
        status: 'ACTIVE',
        deviceUid: 'device-nueva',
        selfRegistered: true,
        canIssueAreaTickets: false,
        canCheckoutAreaTickets: false,
        canDeliverAreaTickets: false,
        areaRoleChosenAt: null,
        fulfillmentArea: null,
        venue: { name: 'Tienda Centro' },
      },
    ])

    const body = JSON.parse((await captureListDevicesHandler()({ venueId: 'venue-1' })).content[0].text)

    expect(body.devices[0].vales).toEqual({ emite: false, cobra: false, entrega: false, area: null, papelElegido: false })
  })
})

describe('MCP refund_card_on_terminal device action capability guard', () => {
  const requestRefundOnTerminal = terminalPaymentService.requestRefundOnTerminal as jest.Mock

  beforeEach(() => {
    prismaMock.payment.findFirst.mockResolvedValue(eligibleCardPayment())
    prismaMock.terminal.findFirst.mockResolvedValue(targetDevice(TerminalType.TPV_ANDROID))
    requestRefundOnTerminal.mockResolvedValue({ status: 'opened', requestId: 'refund-request-1' })
  })

  it('hz:f240839f:D1: la vista previa dice si lo pagado con su paquete regresa; sin paquete, ni lo menciona', async () => {
    const dice = async () =>
      parseBody(await captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1' })).message
    expect(await dice()).not.toContain('paquete')
    jest.mocked(creditoAlDevolverEnCaja).mockResolvedValueOnce('NO_REGRESA')
    expect(await dice()).toContain('Lo que pagó con su paquete NO regresa solo')
    expect(creditoAlDevolverEnCaja).toHaveBeenCalledWith(expect.anything(), { venueId: 'venue-1', paymentId: 'payment-1' })
  })

  it.each([
    {
      label: 'internal id',
      terminalId: 'device-row-1',
      expectedLookup: { id: 'device-row-1' },
    },
    {
      label: 'case-insensitive stored serial',
      terminalId: 'avqd-serial-1',
      expectedLookup: { serialNumber: { equals: 'avqd-serial-1', mode: 'insensitive' } },
    },
    {
      label: 'bare TPV Android serial normalized to AVQD-',
      terminalId: 'serial-1',
      expectedLookup: {
        type: TerminalType.TPV_ANDROID,
        serialNumber: { equals: 'AVQD-serial-1', mode: 'insensitive' },
      },
    },
  ])('resolves the target by $label inside the requested venue', async ({ terminalId, expectedLookup }) => {
    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId,
    })

    expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          venueId: { in: ['venue-1'] },
          OR: expect.arrayContaining([expectedLookup]),
        }),
        select: {
          id: true,
          name: true,
          serialNumber: true,
          type: true,
          customerDisplayPresent: true,
          customerDisplayInvertible: true,
          displayModeProtocolVersion: true,
          capabilitiesObservedAt: true,
          brand: true,
        },
      }),
    )
    expect(parseBody(response)).toMatchObject({ ok: false, requiresConfirmation: true })
  })

  it('returns the same not-found response for an absent or other-venue target without calling the low-level service', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue(null)

    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'device-from-another-venue',
      confirm: true,
    })

    expect(parseBody(response)).toEqual({
      ok: false,
      code: 'DEVICE_NOT_FOUND',
      error: 'No encontré ese dispositivo en tu local.',
    })
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('preserves payment eligibility rejection before looking up a target device', async () => {
    prismaMock.payment.findFirst.mockResolvedValue({
      ...eligibleCardPayment(),
      method: 'CASH',
    })

    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'device-row-1',
    })

    expect(parseBody(response)).toEqual({
      ok: false,
      reason: 'NOT_A_CARD_PAYMENT',
      error: 'La terminal sólo puede devolver cobros con tarjeta hechos en la terminal.',
    })
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it.each([
    TerminalType.TPV_IOS,
    TerminalType.POS_ANDROID,
    TerminalType.POS_IOS,
    TerminalType.POS_DESKTOP,
    TerminalType.KDS,
    TerminalType.PRINTER_RECEIPT,
    TerminalType.PRINTER_KITCHEN,
  ])('rejects unsupported %s before returning a confirmation preview', async type => {
    prismaMock.terminal.findFirst.mockResolvedValue(targetDevice(type))

    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'device-row-1',
    })
    const body = parseBody(response)

    expect(body).toMatchObject({ ok: false, code: 'DEVICE_ACTION_UNSUPPORTED' })
    expect(body).not.toHaveProperty('requiresConfirmation')
    expect(body).not.toHaveProperty('preview')
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('rejects an unsupported confirmed target before the low-level refund call', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue(targetDevice(TerminalType.POS_ANDROID))

    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'pos-row-1',
      confirm: true,
    })

    expect(parseBody(response)).toMatchObject({ ok: false, code: 'DEVICE_ACTION_UNSUPPORTED' })
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('preserves the TPV Android confirmation preview after target validation', async () => {
    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'serial-1',
      reason: 'Producto defectuoso',
    })

    expect(parseBody(response)).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      preview: {
        paymentId: 'payment-1',
        terminalId: 'serial-1',
        maxRefundable: 135,
        reason: 'Producto defectuoso',
      },
    })
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('preserves the caller-provided registry identity on confirmed TPV Android refunds', async () => {
    const response = await captureRefundHandler()({
      venueId: 'venue-1',
      paymentId: 'payment-1',
      terminalId: 'serial-1',
      reason: 'Producto defectuoso',
      confirm: true,
    })

    expect(requestRefundOnTerminal).toHaveBeenCalledWith({
      terminalId: 'serial-1',
      venueId: 'venue-1',
      paymentId: 'payment-1',
      requestedBy: 'staff-1',
      reason: 'Producto defectuoso',
    })
    expect(parseBody(response)).toMatchObject({ ok: true, status: 'opened', requestId: 'refund-request-1' })
  })

  // hz:15ec4b14:D7: «devuélvele $50» abría la terminal con el cobro completo.
  describe('con un importe', () => {
    const pedir = (extra: Record<string, unknown> = {}) =>
      captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1', amount: 50, ...extra }).then(
        parseBody,
      )

    it('la vista previa dice ese importe y al confirmar viaja en centavos', async () => {
      expect((await pedir()).message).toContain('de $50.00.')
      requestRefundOnTerminal.mockResolvedValue({ status: 'opened', requestId: 'r', maxRefundableCents: 13500, openedAmountCents: 5000 })
      expect((await pedir({ confirm: true })).message).toContain('la devolución, de $50.00.')
      expect(requestRefundOnTerminal).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5000 }))
    })

    it('🔴 si la terminal es de una versión vieja y no confirmó el importe, lo dice y no afirma que abrió', async () => {
      requestRefundOnTerminal.mockResolvedValue({ status: 'opened', requestId: 'r', maxRefundableCents: 13500 })
      const { message } = await pedir({ confirm: true })
      expect(message).toContain('no confirmó los $50.00')
      expect(message).toContain('encender «Reembolso parcial»')
      expect(message).not.toContain('ya tiene abierta')
      // Si justo es todo lo que queda, no hay nada que escribir: la vieja lo abre así, o no abrió nada.
      requestRefundOnTerminal.mockResolvedValue({ status: 'opened', requestId: 'r', maxRefundableCents: 5000 })
      const completo = (await pedir({ confirm: true })).message
      expect(completo).toContain('Si ahí se ve el cobro y el reembolso dice ese importe, se puede confirmar.')
      expect(completo).not.toMatch(/ya tiene abierta|Reembolso parcial/)
    })

    it('🔴 si la terminal no contestó, dice con qué importe se puede confirmar: una vieja pudo abrir con todo', async () => {
      requestRefundOnTerminal.mockResolvedValue({ status: 'timeout', requestId: 'r', errorMessage: 'La terminal no respondió.' })
      expect((await pedir({ confirm: true })).message).toContain('Si ahí está abierta, que la confirmen sólo si dice $50.00.')
      expect((await pedir({ amount: undefined, confirm: true })).message).not.toContain('sólo si dice')
    })

    it.each([
      ['más de lo que queda', { amount: 200 }, 'PAX', 'le quedan $135.00'],
      ['una parte en una terminal que sólo devuelve completo', {}, 'NEXGO', 'sólo reembolsa el cobro completo'],
    ])('🔴 %s: ni la vista previa lo promete', async (_caso, extra, brand, dice) => {
      prismaMock.terminal.findFirst.mockResolvedValue({ ...targetDevice(TerminalType.TPV_ANDROID), brand })
      const r = await pedir({ ...extra, confirm: true })
      expect(r.ok).toBe(false)
      expect(r.error).toContain(dice)
      expect(requestRefundOnTerminal).not.toHaveBeenCalled()
    })
  })
})

/**
 * `terminal_checkout_screens` — «¿esta tablet sigue pidiendo calificación?».
 *
 * 🔴 Lo que se fija aquí es la interpretación del dato, que es donde una lectura mentiría: un
 * ajuste AUSENTE en `Terminal.config.settings` significa «el default del servidor», que está
 * ENCENDIDO. Leerlo como apagado le diría a soporte que el negocio ya lo apagó cuando no lo hizo,
 * y la búsqueda del problema arrancaría en el lugar equivocado.
 */
describe('MCP terminal_checkout_screens', () => {
  function captureHandler() {
    let handler: ((input: Record<string, unknown>) => Promise<any>) | undefined
    const server = {
      tool: (name: string, _description: string, _schema: unknown, candidate: typeof handler) => {
        if (name === 'terminal_checkout_screens') handler = candidate
      },
    }
    registerTerminalTools(
      server as any,
      {
        allowedVenueIds: ['venue-1'],
        staffId: 'staff-1',
        perVenueAccess: new Map([['venue-1', { role: StaffRole.OWNER, corePermissions: ['tpv:read'] }]]),
      } as any,
    )
    if (!handler) throw new Error('terminal_checkout_screens handler was not registered')
    return handler
  }

  function device(overrides: Record<string, unknown> = {}) {
    return {
      id: 'pos-1',
      name: 'Tablet mostrador',
      type: TerminalType.POS_ANDROID,
      config: {},
      venue: { name: 'Sucursal Centro' },
      ...overrides,
    }
  }

  it('un ajuste ausente se reporta ENCENDIDO: es el default del servidor, no un apagado', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([device({ config: {} })] as any)

    const body = parseBody(await captureHandler()({ venueId: 'venue-1' }))

    expect(body.devices[0].asksForRating.enabled).toBe(true)
    expect(body.devices[0].asksForTip.enabled).toBe(true)
  })

  it('refleja lo que el negocio apagó, sin tocar el otro ajuste', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([device({ config: { settings: { showReviewScreen: false } } })] as any)

    const body = parseBody(await captureHandler()({ venueId: 'venue-1' }))

    expect(body.devices[0].asksForRating.enabled).toBe(false)
    expect(body.devices[0].asksForTip.enabled).toBe(true)
  })

  it('dice si ese aparato lo puede cambiar desde su propia pantalla, y eso depende del TIPO', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      device({ id: 'pos-1', type: TerminalType.POS_ANDROID }),
      device({ id: 'pax-1', type: TerminalType.TPV_ANDROID }),
      device({ id: 'kds-1', type: TerminalType.KDS }),
    ] as any)

    const body = parseBody(await captureHandler()({ venueId: 'venue-1' }))
    const byId = Object.fromEntries(body.devices.map((d: any) => [d.id, d]))

    expect(byId['pos-1'].asksForRating.configurable).toBe(true)
    // La PAX lo tiene en su catálogo (lo edita el dashboard), una pantalla de cocina no.
    expect(byId['pax-1'].asksForRating.configurable).toBe(true)
    expect(byId['kds-1'].asksForRating.configurable).toBe(false)
  })

  it('está acotada: nunca trae más de 100 aparatos y excluye los retirados', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([device()] as any)

    await captureHandler()({ venueId: 'venue-1' })

    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 100,
        where: expect.objectContaining({ status: { not: 'RETIRED' } }),
      }),
    )
  })
})

describe('🔴 A2 del cierre (r1): refund_card_on_terminal y las ventas de tarjetas de regalo', () => {
  const requestRefundOnTerminal = terminalPaymentService.requestRefundOnTerminal as jest.Mock
  const regla = exigirCancelacionParaDevolverEnTerminal as jest.Mock
  const SIN_INICIAR = new GiftCardError(
    'GIFT_CARD_CANCEL_NOT_STARTED',
    'Para devolver la venta de una tarjeta de regalo primero inicia su cancelación en Tarjetas de regalo › Cancelar venta.',
    409,
  )

  beforeEach(() => {
    regla.mockReset().mockResolvedValue(undefined)
    prismaMock.payment.findFirst.mockResolvedValue({ ...eligibleCardPayment(), orderId: 'order-gc' })
    prismaMock.terminal.findFirst.mockResolvedValue(targetDevice(TerminalType.TPV_ANDROID))
    requestRefundOnTerminal.mockResolvedValue({ status: 'opened', requestId: 'refund-request-1' })
  })

  it('la VISTA PREVIA evalúa la misma regla: no promete «ABRIRÁ» y dice el code', async () => {
    regla.mockRejectedValue(SIN_INICIAR)
    const body = parseBody(await captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1' }))
    expect(regla).toHaveBeenCalledWith('venue-1', 'order-gc')
    expect(body).toEqual({ ok: false, code: 'GIFT_CARD_CANCEL_NOT_STARTED', error: SIN_INICIAR.message })
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('🔴 con la cancelación en curso sólo se devuelve completo: una parte se rechaza desde la vista previa', async () => {
    regla.mockResolvedValue('IN_PROGRESS')
    prismaMock.giftCard.aggregate.mockResolvedValue({ _count: 1, _sum: { balance: 500 } })
    const pedir = (extra: object) =>
      captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1', ...extra }).then(parseBody)
    expect(await pedir({ amount: 50 })).toEqual({
      ok: false,
      code: 'GIFT_CARD_SALE_REFUND_MUST_BE_FULL',
      error: 'La venta de tarjetas se devuelve completa: reembolsa el cobro entero.',
    })
    expect(await pedir({})).toMatchObject({ ok: false, requiresConfirmation: true })
  })

  it('con la cancelación iniciada la vista previa sigue como siempre', async () => {
    const body = parseBody(await captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1' }))
    expect(body).toMatchObject({ ok: false, requiresConfirmation: true })
  })

  it('si el rechazo llega al confirmar (cambió entre la vista previa y el confirm), también devuelve el code', async () => {
    regla.mockResolvedValueOnce(undefined)
    requestRefundOnTerminal.mockRejectedValue(SIN_INICIAR)
    const body = parseBody(
      await captureRefundHandler()({ venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1', confirm: true }),
    )
    expect(body).toEqual({ ok: false, code: 'GIFT_CARD_CANCEL_NOT_STARTED', error: SIN_INICIAR.message })
  })
})

describe('S9 (I1 de S4): refund_card_on_terminal y «Sólo saldo a favor»', () => {
  const requestRefundOnTerminal = terminalPaymentService.requestRefundOnTerminal as jest.Mock
  const base = { venueId: 'venue-1', paymentId: 'payment-1', terminalId: 'device-row-1' }

  beforeEach(() => {
    ;(exigirCancelacionParaDevolverEnTerminal as jest.Mock).mockReset().mockResolvedValue(undefined)
    prismaMock.payment.findFirst.mockResolvedValue({ ...eligibleCardPayment(), orderId: 'order-1' })
    prismaMock.terminal.findFirst.mockResolvedValue(targetDevice(TerminalType.TPV_ANDROID))
    requestRefundOnTerminal.mockReset().mockResolvedValue({ status: 'opened', requestId: 'refund-request-1' })
  })

  it('con «sólo saldo» prendido y sin excepción, la vista previa rechaza con el code STORE_CREDIT_ONLY y no abre nada', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue({ storeCreditOnly: true })
    const body = parseBody(await captureRefundHandler()(base))
    expect(body).toMatchObject({ ok: false, code: 'STORE_CREDIT_ONLY' })
    expect(body.error).toContain('sólo como saldo a favor')
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('con DEFECTIVE la devolución se abre y la excepción viaja al servicio', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue({ storeCreditOnly: true })
    const body = parseBody(await captureRefundHandler()({ ...base, storeCreditOnlyException: 'DEFECTIVE', confirm: true }))
    expect(body).toMatchObject({ ok: true, status: 'opened' })
    expect(requestRefundOnTerminal).toHaveBeenCalledWith(expect.objectContaining({ storeCreditOnlyException: 'DEFECTIVE' }))
    // D1: la marca de «POS publicado que no sabe del interruptor» es sólo de la ruta del POS; Claude nunca la manda.
    expect(requestRefundOnTerminal.mock.calls[0][0]).not.toHaveProperty('posSinSoloSaldo')
  })

  it('D1: al confirmar sin excepción también rechaza STORE_CREDIT_ONLY y no abre nada (el MCP no se exime como un POS viejo)', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue({ storeCreditOnly: true })
    const body = parseBody(await captureRefundHandler()({ ...base, confirm: true }))
    expect(body).toMatchObject({ ok: false, code: 'STORE_CREDIT_ONLY' })
    expect(requestRefundOnTerminal).not.toHaveBeenCalled()
  })

  it('si el rechazo llega al confirmar (cambió el ajuste), el code STORE_CREDIT_ONLY también viaja', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    requestRefundOnTerminal.mockRejectedValue(
      new AppError('Este negocio devuelve sólo como saldo a favor.', 422, true, 'STORE_CREDIT_ONLY'),
    )
    const body = parseBody(await captureRefundHandler()({ ...base, confirm: true }))
    expect(body).toEqual({ ok: false, code: 'STORE_CREDIT_ONLY', error: 'Este negocio devuelve sólo como saldo a favor.' })
  })

  it('la vista previa dice qué excepción se invoca', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue({ storeCreditOnly: true })
    const body = parseBody(await captureRefundHandler()({ ...base, storeCreditOnlyException: 'DEFECTIVE' }))
    expect(body).toMatchObject({ requiresConfirmation: true, preview: { excepcionSoloSaldo: 'DEFECTIVE' } })
    expect(body.message).toContain('Sale a la tarjeta y no como saldo a favor porque el producto salió defectuoso.')
  })

  it('con el interruptor apagado la vista previa sigue como siempre', async () => {
    ;(prismaMock.venueSettings.findUnique as jest.Mock).mockResolvedValue({ storeCreditOnly: false })
    expect(parseBody(await captureRefundHandler()(base))).toMatchObject({ ok: false, requiresConfirmation: true })
  })
})
