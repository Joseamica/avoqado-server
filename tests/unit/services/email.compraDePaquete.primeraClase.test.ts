import emailService from '../../../src/services/email.service'

// hz:79185340:D6 · «Contar los días desde la primera clase reservada». La compra sin estrenar no tiene fecha: el correo no puede decir
// «Sin fecha de vencimiento» (sería mentira: sus días corren desde su primera clase). Con fecha, o sin días guardados, dice lo de siempre.
const sendSpy = jest.spyOn(emailService as any, 'sendEmail').mockResolvedValue(true)
beforeEach(() => sendSpy.mockClear())

async function cuerpos(extra: {
  validUntilIso: string | null
  daysFromFirstClass?: number | null
  reserva?: 'clase' | 'cita' | 'clase o cita'
}) {
  await emailService.sendCreditPackPurchaseEmail('mama@example.com', {
    customerName: 'Ana',
    venueName: 'Un negocio',
    venueSlug: 'un-negocio',
    packName: 'Paquete 20',
    itemLines: ['20 sesiones de Yoga'],
    amountPaid: 1250,
    currency: 'MXN',
    purchaseRef: 'A1B2C3D4',
    timeZone: 'America/Mexico_City',
    reserva: 'clase',
    ...extra,
  })
  return sendSpy.mock.calls[0][0] as { html: string; text: string }
}

describe('sendCreditPackPurchaseEmail · vigencia desde la primera clase (hz:79185340:D6)', () => {
  it('🔴 sin estrenar: «Empieza en tu primera clase · 30 días», nunca «Sin fecha de vencimiento»', async () => {
    const { html, text } = await cuerpos({ validUntilIso: null, daysFromFirstClass: 30 })
    for (const cuerpo of [html, text]) {
      expect(cuerpo).toContain('Empieza en tu primera clase · 30 días')
      expect(cuerpo).not.toContain('Sin fecha de vencimiento')
    }
  })

  // hz:05efe1a4:D2: el paquete también sirve para citas (facial, masaje, consulta).
  it.each([
    ['cita', 'Empieza en tu primera cita · 30 días'],
    ['clase o cita', 'Empieza en tu primera clase o cita · 30 días'],
    [undefined, 'Empieza en tu primera clase o cita · 30 días'],
  ] as const)('lo que se reserva es «%s»: «%s»', async (reserva, texto) => {
    const { html, text } = await cuerpos({ validUntilIso: null, daysFromFirstClass: 30, reserva })
    for (const cuerpo of [html, text]) expect(cuerpo).toContain(texto)
  })

  it('con un solo día: «1 día»', async () => {
    const { text } = await cuerpos({ validUntilIso: null, daysFromFirstClass: 1 })
    expect(text).toContain('Empieza en tu primera clase · 1 día')
    expect(text).not.toContain('1 días')
  })

  it('ya estrenada (con su fecha): la fecha de siempre, no «Empieza en…»', async () => {
    const { text } = await cuerpos({ validUntilIso: '2027-02-15T05:59:59.999Z', daysFromFirstClass: 30 })
    expect(text).toContain('Válido hasta 14 de febrero de 2027')
    expect(text).not.toContain('Empieza en tu primera clase')
  })

  it('compra normal sin fecha (sin días guardados): «Sin fecha de vencimiento», como hoy', async () => {
    for (const daysFromFirstClass of [undefined, null]) {
      sendSpy.mockClear()
      const { text } = await cuerpos({ validUntilIso: null, daysFromFirstClass })
      expect(text).toContain('Sin fecha de vencimiento')
      expect(text).not.toContain('Empieza en tu primera clase')
    }
  })
})
