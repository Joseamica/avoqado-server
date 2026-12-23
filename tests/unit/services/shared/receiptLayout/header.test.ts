import {
  renderAddress,
  renderBusinessName,
  renderFiscal,
  renderLogo,
  renderPhone,
  renderSeparator,
  renderText,
} from '@/services/shared/receiptLayout/blocks/header'
import { input } from './helpers'

const t = (text: string, align = 'center', bold = false, double = false) => ({ kind: 'text', text, align, bold, double })

describe('renderLogo', () => {
  it('con logo: imagen al 60 % (M), centrada, y un salto; sin logo: nada, ni hueco', () => {
    expect(renderLogo({ type: 'logo', size: 'M', align: 'center' }, input(), 48)).toEqual([
      { kind: 'image', ref: 'logo', widthPct: 60, align: 'center' },
      { kind: 'feed', lines: 1 },
    ])
    expect(renderLogo({ type: 'logo', size: 'L', align: 'center' }, input({}, { hasLogo: false }), 48)).toEqual([])
  })
  it('P1 la alineación que el negocio eligió llega a la línea: izquierda y derecha', () => {
    expect(renderLogo({ type: 'logo', size: 'S', align: 'right' }, input(), 32)[0]).toEqual({
      kind: 'image',
      ref: 'logo',
      widthPct: 40,
      align: 'right',
    })
    expect(renderLogo({ type: 'logo', size: 'S', align: 'left' }, input(), 32)[0]).toEqual({
      kind: 'image',
      ref: 'logo',
      widthPct: 40,
      align: 'left',
    })
  })
})

describe('renderBusinessName — la regla de printTitle', () => {
  it('cabe a doble ancho (14 × 2 ≤ 48) → una sola línea double', () => {
    expect(renderBusinessName({ type: 'businessName', align: 'center', emphasis: 'double' }, input(), 48)).toEqual([
      t('Testarudo Cafe', 'center', false, true),
    ])
  })
  it('🔴 18 caracteres no caben a doble ancho en 32 → cae a negritas entero, no se parte', () => {
    const r = renderBusinessName(
      { type: 'businessName', align: 'center', emphasis: 'double' },
      input({}, { name: 'Estética Amaena SA' }),
      32,
    )
    expect(r).toEqual([t('Estética Amaena SA', 'center', true, false)])
  })
})

describe('renderFiscal — el emisor resuelto por venta', () => {
  it('imprime razón social, RFC y CP', () => {
    expect(renderFiscal({ type: 'fiscal', align: 'center' }, input(), 48)).toEqual([
      t('TESTARUDO CAFE S.A.P.I. DE C.V.'),
      t('RFC: TCA2501231A6'),
      t('Lugar de expedición: CP 06600'),
    ])
  })
  it('🔴 sin emisor ni legacy no imprime NADA (ni "RFC:" vacíos)', () => {
    expect(renderFiscal({ type: 'fiscal', align: 'center' }, input({}, { fiscalEmisors: [], principalEmisorId: null }), 48)).toEqual([])
  })
  it('legacy: sin lugar de expedición', () => {
    const i = input({}, { fiscalEmisors: [], principalEmisorId: null, legacy: { legalName: 'VIEJO SA', rfc: 'VIE900101AAA' } })
    expect(renderFiscal({ type: 'fiscal', align: 'center' }, i, 48)).toEqual([t('VIEJO SA'), t('RFC: VIE900101AAA')])
  })
  it('pre-cuenta (sin tender) usa el emisor principal', () => {
    expect(renderFiscal({ type: 'fiscal', align: 'center' }, input({ tender: null }), 48)[1]).toEqual(t('RFC: TCA2501231A6'))
  })

  // D3 (hz:41d22374:D3): CFF 29-A fr. I pide el régimen en que tributa, debajo del RFC.
  const conRegimen = (regimenA: string | null, regimenB?: string | null) =>
    input(
      {},
      {
        fiscalEmisors: [
          {
            id: 'emA',
            legalName: 'EMISOR A SA',
            rfc: 'EAA010101AAA',
            lugarExpedicion: '06600',
            merchantAccountIds: ['maA'],
            regimenFiscal: regimenA,
          },
          {
            id: 'emB',
            legalName: 'EMISOR B',
            rfc: 'EBB020202BBB',
            lugarExpedicion: '06700',
            merchantAccountIds: ['maB'],
            regimenFiscal: regimenB,
          },
        ],
        principalEmisorId: 'emA',
      },
    )
  it('D3 con régimen: sale debajo del RFC, con clave y nombre', () => {
    expect(renderFiscal({ type: 'fiscal', align: 'center' }, conRegimen('601 General de Ley Personas Morales'), 48)).toEqual([
      t('EMISOR A SA'),
      t('RFC: EAA010101AAA'),
      t('Régimen: 601 General de Ley Personas Morales'),
      t('Lugar de expedición: CP 06600'),
    ])
  })
  it('D3 el régimen es el del MISMO emisor que cobró, no el del principal', () => {
    const i = conRegimen('601 General de Ley Personas Morales', '626 Régimen Simplificado de Confianza (RESICO)')
    const lines = renderFiscal(
      { type: 'fiscal', align: 'center' },
      { ...i, sale: { ...i.sale, tender: { ...i.sale.tender!, merchantAccountId: 'maB' } } },
      48,
    )
    const texto = lines.map(l => (l.kind === 'text' ? l.text : '')).join('|')
    expect(texto).toContain('RFC: EBB020202BBB')
    expect(texto).toContain('626 Régimen Simplificado')
    expect(texto).not.toContain('601')
  })
  it('D3 un régimen largo se parte al ancho, sin pasarse de 32', () => {
    const lines = renderFiscal(
      { type: 'fiscal', align: 'center' },
      conRegimen('612 Personas Físicas con Actividades Empresariales y Profesionales'),
      32,
    )
    for (const l of lines) if (l.kind === 'text') expect(l.text.length).toBeLessThanOrEqual(32)
    expect(lines.map(l => (l.kind === 'text' ? l.text : '')).join(' ')).toContain(
      'Régimen: 612 Personas Físicas con Actividades Empresariales y Profesionales',
    )
  })
  it('D3 P1 sin régimen (aparato con el dato de un servidor viejo) no sale «Régimen:» vacío', () => {
    const texto = renderFiscal({ type: 'fiscal', align: 'center' }, conRegimen(null), 48).map(l => (l.kind === 'text' ? l.text : ''))
    expect(texto.some(x => x.includes('Régimen'))).toBe(false)
  })
})

describe('renderAddress y renderPhone', () => {
  it('compone dirección, ciudad, estado y CP, y la envuelve al ancho', () => {
    expect(renderAddress({ type: 'address', align: 'center' }, input(), 32)).toEqual([
      t('Nápoles 47, Cuauhtémoc, Ciudad'),
      t('de México, CP 06600'),
    ])
    expect(
      renderAddress({ type: 'address', align: 'center' }, input({}, { address: null, city: null, state: null, zipCode: null }), 32),
    ).toEqual([])
  })
  it('teléfono con etiqueta; sin teléfono, nada', () => {
    expect(renderPhone({ type: 'phone', align: 'left' }, input(), 48)).toEqual([t('Tel: 55 1234 5678', 'left')])
    expect(renderPhone({ type: 'phone', align: 'left' }, input({}, { phone: null }), 48)).toEqual([])
  })
})

describe('renderText — texto libre', () => {
  it('envuelve cada renglón; en double envuelve a la mitad; vuelve a sanear', () => {
    const b = {
      type: 'text' as const,
      lines: ['Gracias por su compra vuelva pronto'],
      align: 'center' as const,
      emphasis: 'double' as const,
    }
    expect(renderText(b, input(), 32)).toEqual([
      t('Gracias por su', 'center', false, true),
      t('compra vuelva', 'center', false, true),
      t('pronto', 'center', false, true),
    ])
    const sucio = { type: 'text' as const, lines: ['Hola mundo 🙏'], align: 'left' as const, emphasis: 'normal' as const }
    expect(renderText(sucio, input(), 48)).toEqual([t('Hola mundo ?', 'left')])
  })
})

describe('renderSeparator', () => {
  it('line, double y blank', () => {
    expect(renderSeparator({ type: 'separator', style: 'line' }, input(), 32)).toEqual([t('-'.repeat(32), 'left')])
    expect(renderSeparator({ type: 'separator', style: 'double' }, input(), 32)).toEqual([t('='.repeat(32), 'left')])
    expect(renderSeparator({ type: 'separator', style: 'blank' }, input(), 32)).toEqual([{ kind: 'feed', lines: 1 }])
  })
})
