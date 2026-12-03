import emailService from '@/services/email.service'
import { ANUNCIOS_CON_OFERTA, ligaDeWhatsApp } from '@/services/billing/anunciosConOferta'

describe('anuncios con oferta', () => {
  it('la liga de WhatsApp lleva src y el mensaje codificado', () => {
    const u = new URL(ligaDeWhatsApp(ANUNCIOS_CON_OFERTA['pro-599']))
    expect(u.searchParams.get('src')).toBe('correo_fin_prueba_pro599')
    expect(u.searchParams.get('text')).toContain('anuncio pro-599')
    expect(u.searchParams.has('intent')).toBe(false)
  })

  it('el correo «tu prueba termina» trae el bloque sólo con ofertaAnuncio', async () => {
    const spy = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
    const base = { locale: 'es' as const, venueName: 'Bar', trialEndsAt: new Date(), billingUrl: 'https://x.test/b' }
    await emailService.sendPlanTrialEndsFreeEmail('a@x.com', base)
    await emailService.sendPlanTrialEndsFreeEmail('a@x.com', {
      ...base,
      ofertaAnuncio: { pregunta: 'PREGUNTA', botonLabel: 'Escribir por WhatsApp', url: 'https://avoqado.io/wa?src=a' },
    })
    expect(spy.mock.calls[0][0].html).not.toContain('PREGUNTA')
    expect(spy.mock.calls[1][0].html).toContain('PREGUNTA')
    expect(spy.mock.calls[1][0].html).toContain('https://avoqado.io/wa?src=a')
    expect(spy.mock.calls[1][0].text).toContain('https://avoqado.io/wa?src=a')
    spy.mockRestore()
  })
})
