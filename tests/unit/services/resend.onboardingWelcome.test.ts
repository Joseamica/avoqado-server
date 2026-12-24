/**
 * Tests for `sendOnboardingWelcomeEmail` — the welcome message to the venue
 * owner after they finish onboarding. Before this email existed, customers
 * completed signup and got zero acknowledgement from us — the dashboard
 * loaded with no data and no idea what was next. The welcome bridges that
 * gap until the team contacts them manually.
 */

// A test file with no top-level import/export is a SCRIPT, not a module, so its
// top-level `const`s land in the global scope and collide across files — two
// suites both declaring `mockSend` broke the typecheck, not the tests. This
// keeps the file a module even when it needs no imports.
export {}
const mockWelcomeSend = jest.fn()

jest.mock('resend', () => ({
  __esModule: true,
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockWelcomeSend },
  })),
}))

describe('sendOnboardingWelcomeEmail', () => {
  const buildData = (overrides: Partial<any> = {}) => ({
    venueId: 'venue-1',
    ownerEmail: 'gibrangonzalez0303@gmail.com',
    ownerFirstName: 'Gibran bernardo',
    venueName: 'AUTO DETAILING MEXA',
    venueSlug: 'auto-detailing-mexa',
    hasKycDocuments: false,
    ...overrides,
  })

  beforeEach(() => {
    jest.resetModules()
    mockWelcomeSend.mockReset()
    // Vacía, no `delete`: al cargar Prisma se relee el `.env` y revive una llave borrada; una vacía no la pisa.
    process.env.RESEND_API_KEY = ''
    delete process.env.ONBOARDING_NOTIFICATIONS_EMAIL
    delete process.env.FRONTEND_URL
  })

  it('returns false and skips sending when RESEND_API_KEY is not configured', async () => {
    const mod = await import('../../../src/services/resend.service')
    const result = await mod.sendOnboardingWelcomeEmail(buildData())
    expect(result).toBe(false)
    expect(mockWelcomeSend).not.toHaveBeenCalled()
  })

  it('sends the welcome to the owner with a personalized greeting', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-1' }, error: null })
    const mod = await import('../../../src/services/resend.service')

    const result = await mod.sendOnboardingWelcomeEmail(buildData())

    expect(result).toBe(true)
    expect(mockWelcomeSend).toHaveBeenCalledTimes(1)
    const args = mockWelcomeSend.mock.calls[0][0]
    expect(args.to).toBe('gibrangonzalez0303@gmail.com')
    expect(args.subject).toBe('Te faltan 4 documentos para cobrar con tarjeta')
    // HTML greets the owner by first name only.
    expect(args.html).toContain('Hola, Gibran:')
    expect(args.html).toContain('AUTO DETAILING MEXA')
  })

  it('pide los 4 documentos y lleva a «Activar mis cobros»; si ya los mandó, no los pide (hz:7ec64f51:D1)', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-2' }, error: null })
    const mod = await import('../../../src/services/resend.service')

    await mod.sendOnboardingWelcomeEmail(buildData({ hasKycDocuments: false }))
    for (const cuerpo of [mockWelcomeSend.mock.calls[0][0].html, mockWelcomeSend.mock.calls[0][0].text]) {
      expect(cuerpo).toMatch(/\/venues\/[^/]+\/activar-cobros/)
      for (const doc of ['Identificación oficial', 'Constancia de Situación Fiscal', 'Comprobante de domicilio', 'Carátula de tu estado'])
        expect(cuerpo).toContain(doc)
      expect(cuerpo).toContain('https://youtu.be/')
      expect(cuerpo).not.toMatch(/KYC|undefined/)
    }

    mockWelcomeSend.mockClear()

    await mod.sendOnboardingWelcomeEmail(buildData({ hasKycDocuments: true }))
    expect(mockWelcomeSend.mock.calls[0][0].subject).toBe('Ya tienes tu cuenta en Avoqado')
    expect(mockWelcomeSend.mock.calls[0][0].text).toContain('Recibimos tus documentos')
    expect(mockWelcomeSend.mock.calls[0][0].text).not.toMatch(/activar-cobros|nos faltan/)
  })

  it('si el correo es el de un dueño activo, «Activar mis cobros» abre su liga privada; ya enviados, no lleva ninguna (hz:7ec64f51:D4)', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-4' }, error: null })
    const mod = await import('../../../src/services/resend.service')
    const prisma = (await import('../../../src/utils/prismaClient')).default as any
    prisma.staffVenue.findFirst.mockResolvedValue({ staffId: 'dueno' })

    await mod.sendOnboardingWelcomeEmail(buildData())
    await mod.sendOnboardingWelcomeEmail(buildData({ hasKycDocuments: true }))
    const [sin, con] = mockWelcomeSend.mock.calls.map(c => c[0].text)
    expect(sin).toMatch(/\/documentos\/[\w-]+#token=[a-f0-9]{64}/)
    expect(sin).not.toContain('activar-cobros')
    expect(con).not.toContain('/documentos/')
  })

  it('sets replyTo to the onboarding alias so customer replies reach the team', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-3' }, error: null })
    const mod = await import('../../../src/services/resend.service')

    await mod.sendOnboardingWelcomeEmail(buildData())

    expect(mockWelcomeSend.mock.calls[0][0].replyTo).toBe('onboarding@avoqado.io')
  })

  it('honors ONBOARDING_NOTIFICATIONS_EMAIL env override for replyTo', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    process.env.ONBOARDING_NOTIFICATIONS_EMAIL = 'leads@avoqado.io'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-4' }, error: null })
    const mod = await import('../../../src/services/resend.service')

    await mod.sendOnboardingWelcomeEmail(buildData())

    expect(mockWelcomeSend.mock.calls[0][0].replyTo).toBe('leads@avoqado.io')
  })

  it('falls back to a generic greeting when ownerFirstName is empty', async () => {
    process.env.RESEND_API_KEY = 're_test_key'
    mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-5' }, error: null })
    const mod = await import('../../../src/services/resend.service')

    await mod.sendOnboardingWelcomeEmail(buildData({ ownerFirstName: '' }))

    expect(mockWelcomeSend.mock.calls[0][0].html).toContain('Hola:')
  })

  // -------------------------------------------------------------------------
  // EMAIL_STANDARDS.md compliance — same checks as the digest, applied here.
  // -------------------------------------------------------------------------
  describe('Avoqado email-design compliance', () => {
    beforeEach(() => {
      process.env.RESEND_API_KEY = 're_test_key'
      mockWelcomeSend.mockResolvedValue({ data: { id: 'welcome-design' }, error: null })
    })

    it('subject does not contain emoji', async () => {
      const mod = await import('../../../src/services/resend.service')
      await mod.sendOnboardingWelcomeEmail(buildData())
      const subject: string = mockWelcomeSend.mock.calls[0][0].subject
      expect(subject).not.toMatch(/\p{Extended_Pictographic}/u)
    })

    it('HTML embeds the Avoqado isotipo twice (header + footer)', async () => {
      const mod = await import('../../../src/services/resend.service')
      await mod.sendOnboardingWelcomeEmail(buildData())
      const html: string = mockWelcomeSend.mock.calls[0][0].html
      const matches = html.match(/avoqado\.io\/isotipo\.svg/g) || []
      expect(matches.length).toBeGreaterThanOrEqual(2)
    })

    it('primary CTA uses black background (#000000)', async () => {
      const mod = await import('../../../src/services/resend.service')
      await mod.sendOnboardingWelcomeEmail(buildData())
      const html: string = mockWelcomeSend.mock.calls[0][0].html
      expect(html).toMatch(/background-color:\s*#000000/i)
      expect(html).not.toMatch(/linear-gradient/i)
    })

    it('footer carries the legal-entity line', async () => {
      const mod = await import('../../../src/services/resend.service')
      await mod.sendOnboardingWelcomeEmail(buildData())
      const html: string = mockWelcomeSend.mock.calls[0][0].html
      expect(html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    })

    it('plain-text body includes the greeting', async () => {
      const mod = await import('../../../src/services/resend.service')
      await mod.sendOnboardingWelcomeEmail(buildData())
      const text: string = mockWelcomeSend.mock.calls[0][0].text
      expect(text).toContain('Hola, Gibran:')
    })
  })
})
