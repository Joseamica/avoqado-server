import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))
const sendEmail = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmail: (...a: any[]) => sendEmail(...a) } }))

/**
 * hz:79185340:D6 · el aviso nocturno «tu paquete está por vencer» con la vigencia desde la primera clase.
 *
 * El barrido encola de noche y el envío ocurre después: entre los dos la clienta pudo cancelar su primera clase (la compra vuelve a
 * «sin estrenar», sin fecha) o su fecha pudo irse más lejos. Un «vence pronto» que ya no es cierto no se manda. El renglón guarda el
 * id de la compra para revisarlo al enviar, junto al consentimiento. Un renglón de antes (sin id) se manda como siempre.
 */
describe('kioskOutreach · PACK_EXPIRING y la vigencia desde la primera clase (hz:79185340:D6)', () => {
  const now = new Date('2027-02-08T06:00:00Z')
  const DIA = 24 * 60 * 60 * 1000

  beforeEach(() => {
    jest.clearAllMocks()
    sendEmail.mockResolvedValue(true)
    prismaMock.kioskOutreachOutbox.create.mockResolvedValue({ id: 'ob-1' } as any)
    prismaMock.kioskOutreachOutbox.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'ob-1' }] as any)
  })

  const fila = (event: string, payload: Record<string, unknown>) => ({
    id: 'ob-1',
    dedupeKey: `${event}:cust-1:2027-02-08`,
    attempts: 1,
    event,
    paymentLinkUrl: 'https://book.avoqado.io/estudio?packs=1',
    payload,
    venueId: 'venue-1',
    venue: { name: 'Un estudio' },
    customer: { email: 'a@b.com', firstName: 'Ana', marketingConsent: true },
  })
  const compra = (over: Record<string, unknown> = {}) => ({
    id: 'compra-1',
    status: 'ACTIVE',
    expiresAt: new Date(now.getTime() + 3 * DIA),
    ...over,
  })
  const barrer = async (row: ReturnType<typeof fila>, compras: unknown[]) => {
    prismaMock.kioskOutreachOutbox.findMany.mockResolvedValue([row] as any)
    prismaMock.creditPackPurchase.findMany.mockResolvedValue(compras as any)
    const { sweepOnce } = await import('@/services/reservation/kioskOutreach.service')
    return sweepOnce({ now })
  }
  const omitida = (lastError: string) =>
    expect(prismaMock.kioskOutreachOutbox.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SKIPPED', lastError }) }),
    )

  it('el barrido guarda el id de la compra en el renglón', async () => {
    prismaMock.venue.findMany.mockResolvedValue([{ id: 'venue-1', slug: 'estudio' }] as any)
    prismaMock.creditPackPurchase.findMany.mockResolvedValue([
      {
        id: 'compra-1',
        customerId: 'cust-1',
        expiresAt: new Date(now.getTime() + 3 * DIA),
        creditPack: { name: 'Paquete' },
        itemBalances: [{ remainingQuantity: 9, unlimited: false }],
      },
    ] as any)

    const { enqueueNightlyOutreach } = await import('@/services/reservation/kioskOutreach.service')
    await enqueueNightlyOutreach({ now })

    expect(prismaMock.kioskOutreachOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ event: 'PACK_EXPIRING', payload: expect.objectContaining({ purchaseId: 'compra-1' }) }),
    })
  })

  it('🔴 la clase se canceló después de encolar (la compra volvió a «sin estrenar») → SKIPPED PACK_NOT_EXPIRING y sin correo', async () => {
    const out = await barrer(fila('PACK_EXPIRING', { packName: 'Paquete', purchaseId: 'compra-1' }), [compra({ expiresAt: null })])

    expect(sendEmail).not.toHaveBeenCalled()
    expect(out.sent).toBe(0)
    omitida('PACK_NOT_EXPIRING')
  })

  it('🔴 su fecha se movió más allá de la semana → SKIPPED PACK_NOT_EXPIRING y sin correo', async () => {
    await barrer(fila('PACK_EXPIRING', { packName: 'Paquete', purchaseId: 'compra-1' }), [
      compra({ expiresAt: new Date(now.getTime() + 20 * DIA) }),
    ])

    expect(sendEmail).not.toHaveBeenCalled()
    omitida('PACK_NOT_EXPIRING')
  })

  it('ya venció, se reembolsó o ya no existe → tampoco se manda', async () => {
    for (const compras of [
      [compra({ expiresAt: new Date(now.getTime() - DIA) })],
      [compra({ status: 'REFUNDED' })],
      [], // la compra ya no está
    ]) {
      jest.clearAllMocks()
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'ob-1' }] as any)
      prismaMock.kioskOutreachOutbox.updateMany.mockResolvedValue({ count: 1 } as any)
      await barrer(fila('PACK_EXPIRING', { packName: 'Paquete', purchaseId: 'compra-1' }), compras)
      expect(sendEmail).not.toHaveBeenCalled()
      omitida('PACK_NOT_EXPIRING')
    }
  })

  it('sigue venciendo pronto (aunque la fecha se haya movido dentro de la semana) → se manda', async () => {
    const out = await barrer(fila('PACK_EXPIRING', { packName: 'Paquete', purchaseId: 'compra-1' }), [
      compra({ expiresAt: new Date(now.getTime() + 5 * DIA) }),
    ])

    expect(out.sent).toBe(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(prismaMock.creditPackPurchase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['compra-1'] } }, take: 1 }),
    )
  })

  it('🔴 un renglón de antes (sin purchaseId) se manda como hoy, sin leer ninguna compra', async () => {
    const out = await barrer(fila('PACK_EXPIRING', { packName: 'Paquete', expiresAt: now }), [])

    expect(out.sent).toBe(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(prismaMock.creditPackPurchase.findMany).not.toHaveBeenCalled()
  })

  it('«pocas clases» (CREDITS_RUNNING_OUT) no se revisa: no habla de vencimiento', async () => {
    const out = await barrer(fila('CREDITS_RUNNING_OUT', { packName: 'Paquete', purchaseId: 'compra-1' }), [compra({ expiresAt: null })])

    expect(out.sent).toBe(1)
    expect(prismaMock.creditPackPurchase.findMany).not.toHaveBeenCalled()
  })

  // hz:05efe1a4:D3: el asunto usa la palabra de lo que trae el paquete.
  it.each([
    ['puras clases', { productTypes: ['CLASS'] }, 'Te quedan pocas clases de Paquete'],
    ['puras citas', { productTypes: ['APPOINTMENTS_SERVICE'] }, 'Te quedan pocos créditos de Paquete'],
    ['clases y citas', { productTypes: ['CLASS', 'APPOINTMENTS_SERVICE'] }, 'Te quedan pocos créditos de Paquete'],
    ['una fila de antes, sin los tipos', {}, 'Te quedan pocas clases de Paquete'],
  ])('«te quedan pocas…» con %s', async (_que, extra, subject) => {
    await barrer(fila('CREDITS_RUNNING_OUT', { packName: 'Paquete', ...extra }), [])

    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject }))
  })

  it('el barrido guarda los tipos de lo que cuenta: ni el Ilimitado ni sus clases', async () => {
    prismaMock.venue.findMany.mockResolvedValue([{ id: 'venue-1', slug: 'estudio' }] as any)
    prismaMock.creditPackPurchase.findMany.mockResolvedValue([
      {
        id: 'compra-1',
        customerId: 'cust-1',
        expiresAt: null,
        creditPack: { name: 'Paquete' },
        itemBalances: [
          { remainingQuantity: 99_999, unlimited: true, product: { type: 'CLASS' }, alsoCovers: [] },
          {
            remainingQuantity: 1,
            unlimited: false,
            product: { type: 'APPOINTMENTS_SERVICE' },
            alsoCovers: [{ productId: 'x', product: { name: 'X', type: 'EVENT' } }],
          },
        ],
      },
    ] as any)

    const { enqueueNightlyOutreach } = await import('@/services/reservation/kioskOutreach.service')
    await enqueueNightlyOutreach({ now })

    expect(prismaMock.kioskOutreachOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        event: 'CREDITS_RUNNING_OUT',
        payload: expect.objectContaining({ remaining: 1, productTypes: ['APPOINTMENTS_SERVICE', 'EVENT'] }),
      }),
    })
  })

  it('el consentimiento sigue ganando: con la baja la razón es la baja, no PACK_NOT_EXPIRING', async () => {
    const row = fila('PACK_EXPIRING', { packName: 'Paquete', purchaseId: 'compra-1' })
    row.customer.marketingConsent = false
    await barrer(row, [compra()])

    expect(sendEmail).not.toHaveBeenCalled()
    omitida('MARKETING_CONSENT_REVOKED')
  })
})
