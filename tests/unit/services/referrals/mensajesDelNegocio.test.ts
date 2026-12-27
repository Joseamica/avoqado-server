/**
 * hz:5f9d6fb6:D1 · El mensaje de bienvenida y el de subida de nivel que escribe el negocio salen en sus correos. El correo se arma de
 * verdad; sólo se simula al proveedor.
 */
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'r1' }, error: null })
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...a: unknown[]) => mockSend(...a) } })) }))

import { validarMensajes } from '@/services/referrals/referralMessages'

let sendReferralWelcomeEmail: typeof import('@/services/email.service').sendReferralWelcomeEmail
let sendReferralTierUpEmail: typeof import('@/services/email.service').sendReferralTierUpEmail
beforeAll(async () => {
  process.env.RESEND_API_KEY = 're_test_referidos' // el proveedor se arma al cargar el módulo
  ;({ sendReferralWelcomeEmail, sendReferralTierUpEmail } = await import('@/services/email.service'))
})

const bienvenida = {
  to: 'ana@clientes.mx',
  customerName: 'Ana <b>',
  venueName: 'Estética Luz',
  referralCode: 'LUZ-ANA-1',
  newCustomerDiscountPercent: 10,
  cardPng: Buffer.from('png'),
}
const nivel = {
  to: 'ana@clientes.mx',
  customerName: 'Ana',
  venueName: 'Estética Luz',
  tier: 'TIER_2' as const,
  tierLabel: 'Nivel 2',
  referralCount: 5,
  rewardPercent: 15,
  couponCode: 'LUZ-TIER2-9',
  validDays: 90,
  cardPng: Buffer.from('png'),
}
const html = () => mockSend.mock.calls[0][0].html as string
const DE_SIEMPRE = 'Ya eres parte de Estética Luz.'
const DE_SIEMPRE_NIVEL = 'refiriste a 5 personas'

beforeEach(() => mockSend.mockClear())

describe('correo de bienvenida', () => {
  it('lleva el mensaje del negocio con sus datos, y el código y el botón siguen saliendo', async () => {
    await sendReferralWelcomeEmail({
      ...bienvenida,
      mensaje: 'Hola {{nombre}}, trae tu identificación a {{ negocio }}.\nTu código: {{codigo}} <a href="https://otro.mx">aquí</a>',
    })
    expect(html()).toContain(
      'Hola Ana &lt;b&gt;, trae tu identificación a Estética Luz.<br>Tu código: LUZ-ANA-1 &lt;a href=&quot;https://otro.mx&quot;&gt;aquí&lt;/a&gt;',
    )
    expect(html()).not.toContain(DE_SIEMPRE)
    expect(html()).toContain('>LUZ-ANA-1</div>')
    expect(html()).toContain('https://wa.me/?text=')
  })

  it.each([undefined, null, '', '  \n '])('sin mensaje (%j) sale el de siempre', async mensaje => {
    await sendReferralWelcomeEmail({ ...bienvenida, mensaje })
    expect(html()).toContain(DE_SIEMPRE)
  })

  it('uno guardado antes con un dato que no existe no le enseña llaves al cliente: sale el de siempre', async () => {
    await sendReferralWelcomeEmail({ ...bienvenida, mensaje: 'Hola {{customerName}}' })
    expect(html()).toContain(DE_SIEMPRE)
    expect(html()).not.toContain('{{')
  })
})

describe('correo de subida de nivel', () => {
  it('lleva el mensaje del negocio con sus datos, y el cupón y su vigencia siguen saliendo', async () => {
    await sendReferralTierUpEmail({
      ...nivel,
      mensaje: '{{nombre}}: {{nivel}}, {{referidos}} personas, {{premio}} con {{cupon}} por {{dias}} días en {{negocio}}',
    })
    expect(html()).toContain('Ana: Nivel 2, 5 personas, 15% con LUZ-TIER2-9 por 90 días en Estética Luz')
    expect(html()).not.toContain(DE_SIEMPRE_NIVEL)
    expect(html()).toContain('>LUZ-TIER2-9</div>')
    expect(html()).toContain('15% de descuento · válido 90 días')
  })

  it('sin mensaje sale el de siempre', async () => {
    await sendReferralTierUpEmail(nivel)
    expect(html()).toContain(DE_SIEMPRE_NIVEL)
  })
})

describe('validarMensajes', () => {
  it('rechaza un dato que no existe y dice cuáles sí', () => {
    expect(() => validarMensajes({ welcomeMessageTemplate: 'Hola {{customerName}}' })).toThrow(
      'El mensaje de bienvenida usa {{customerName}}, que no existe. Puedes usar {{nombre}}, {{negocio}}, {{codigo}}.',
    )
    expect(() => validarMensajes({ tierUpMessageTemplate: 'Tu código {{codigo}} {{constructor}}' })).toThrow(
      'El mensaje de subida de nivel usa {{codigo}}, {{constructor}}, que no existen.',
    )
  })

  it('rechaza uno de más de 1,000 letras; acepta vacío (vuelve al de siempre) y sin mandar', () => {
    expect(() => validarMensajes({ welcomeMessageTemplate: 'a'.repeat(1001) })).toThrow('1,000')
    expect(() => validarMensajes({ welcomeMessageTemplate: '', tierUpMessageTemplate: undefined })).not.toThrow()
    expect(() => validarMensajes({ welcomeMessageTemplate: 'a'.repeat(1000), tierUpMessageTemplate: '{{cupon}}' })).not.toThrow()
    // Letras como las ve quien escribe: un emoji es una, y una «é» pegada con el acento aparte también.
    expect(() => validarMensajes({ welcomeMessageTemplate: '🎁'.repeat(500) + 'e\u0301'.repeat(500) })).not.toThrow()
  })
})
