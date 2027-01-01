import { avisoSinLectura, correoDeVariasSucursales } from '@/services/negocios/correoDeVariasSucursales'
import { TOPE_DE_SUCURSALES, type Cifras, type PanelDeNegocios, type RenglonDeSucursal } from '@/services/negocios/panelDeNegocios.service'

const LIGAS = {
  panel: 'https://panel.test/my-businesses',
  baja: 'https://panel.test/baja?token=a&categoria=SALES',
  preferencias: 'https://panel.test/preferencias',
}

const cifras = (netSales: number, mas: Partial<Cifras> = {}): Cifras => ({
  netSales,
  grossSales: netSales,
  discounts: 0,
  refunds: 0,
  unpaid: 0,
  transactions: netSales ? 1 : 0,
  salesCount: netSales ? 1 : 0,
  salesAmount: netSales,
  averageSale: netSales,
  collected: netSales,
  ...mas,
})

/** `null` en `ayer` = no se pudo leer. */
const sucursal = (name: string, ayer: number | null, antes = 0, mas: Partial<RenglonDeSucursal> = {}): RenglonDeSucursal => ({
  venueId: `id-${name}`,
  slug: name.toLowerCase(),
  name,
  organizationId: 'org',
  currency: 'MXN',
  timezone: 'America/Mexico_City',
  state: 'open',
  current: ayer === null ? null : cifras(ayer),
  compare: ayer === null ? null : cifras(antes),
  ...mas,
})

/** Los totales se suman aparte, como en `armarPanel`: así la prueba compara dos cuentas y no una consigo misma. */
function panelDe(venues: RenglonDeSucursal[], mas: Partial<PanelDeNegocios> = {}): PanelDeNegocios {
  const suma = (lado: 'current' | 'compare', deLaMoneda: RenglonDeSucursal[]) =>
    cifras(deLaMoneda.reduce((s, v) => s + Math.round(v[lado]!.netSales * 100), 0) / 100)
  return {
    asOf: '2026-12-31T13:02:00.000Z',
    period: {
      kind: 'yesterday',
      from: '2026-12-30',
      to: '2026-12-30',
      untilSameTime: false,
      compareFrom: '2026-12-23',
      compareTo: '2026-12-23',
      compareMode: 'same_weekday',
      timezone: 'America/Mexico_City',
    },
    totals: [...new Set(venues.map(v => v.currency))].map(currency => {
      const leidas = venues.filter(v => v.currency === currency && v.current)
      return { currency, current: leidas.length ? suma('current', leidas) : null, compare: leidas.length ? suma('compare', leidas) : null }
    }),
    series: [],
    organizations: [{ id: 'org', name: 'Negocio' }],
    venues,
    venuesTotal: venues.length,
    truncated: false,
    incomplete: venues.filter(v => !v.current).map(v => v.venueId),
    topProducts: null,
    ...mas,
  }
}

const correo = (venues: RenglonDeSucursal[], mas?: Partial<PanelDeNegocios>) => {
  const listo = correoDeVariasSucursales(panelDe(venues, mas), LIGAS)
  if (!listo) throw new Error('Debía salir un correo')
  for (const salida of Object.values(listo)) expect(salida).not.toMatch(/NaN|undefined|Infinity|null/)
  return listo
}

const sinEtiquetas = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
/** Los renglones de las tablas, sin el encabezado: [nombre, venta neta, cambio]. */
const renglones = (html: string) =>
  [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
    .map(([, fila]) => [...fila.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, celda]) => sinEtiquetas(celda)))
    .filter(celdas => celdas.length > 0)
const enCentavos = (dinero: string) => Math.round(Number(dinero.replace(/[^\d.-]/g, '')) * 100)
/** El número grande de cada moneda, como sale en el texto plano. */
const totales = (text: string) => [...text.matchAll(/^Ventas netas(?: \([A-Z]{3}\))?: (.+)$/gm)].map(([, dinero]) => dinero)

describe('correoDeVariasSucursales', () => {
  it('3 sucursales: de mayor a menor, con su cambio, y los renglones suman el número grande al centavo', () => {
    const { subject, html, text } = correo([sucursal('Centro', 100.1, 160), sucursal('Norte', 1200.2, 1000), sucursal('Sur', 0.7, 0)])

    expect(subject).toBe('Miércoles, 30 dic - Ventas de tus 3 sucursales')
    expect(renglones(html)).toEqual([
      ['Norte', '$1,200.20', '+20.0%'],
      ['Centro', '$100.10', '-37.4%'],
      ['Sur', '$0.70', 'n/a'],
    ])
    expect(totales(text)).toEqual(['$1,301.00'])
    expect(renglones(html).reduce((s, [, venta]) => s + enCentavos(venta), 0)).toBe(130100)
    expect(sinEtiquetas(html)).toContain('Ventas netas $1,301.00 +12.2% vs el mismo día de la semana pasada')
  })

  it('12 sucursales: las 10 primeras y «Otras 2 sucursales» con su suma', () => {
    const { subject, html, text } = correo(Array.from({ length: 12 }, (_, i) => sucursal(`Sucursal ${i + 1}`, (i + 1) * 10.1, 10)))
    const filas = renglones(html)

    expect(subject).toContain('Ventas de tus 12 sucursales')
    expect(filas).toHaveLength(11)
    expect(filas[0][0]).toBe('Sucursal 12')
    expect(filas[9][0]).toBe('Sucursal 3')
    expect(filas[10]).toEqual(['Otras 2 sucursales', '$30.30', '+51.5%'])
    expect(filas.reduce((s, [, venta]) => s + enCentavos(venta), 0)).toBe(enCentavos(totales(text)[0]))
  })

  it('11 sucursales: la que sobra se dice en singular; con 10 no sobra ninguna', () => {
    const de = (n: number) => renglones(correo(Array.from({ length: n }, (_, i) => sucursal(`S${i}`, 100 - i))).html)
    expect(de(11)[10].slice(0, 2)).toEqual(['Otra sucursal', '$90.00'])
    expect(de(10)).toHaveLength(10)
  })

  it('sucursales sin leer: el aviso va en el HTML y en el texto, y su renglón nunca dice $0', () => {
    const { html, text } = correo([sucursal('Centro', 500, 400), sucursal('Norte', null), sucursal('Sur', null)])
    const aviso = 'No pudimos leer las ventas de Norte y Sur. El total no las incluye: revísalas en tu panel.'

    expect(sinEtiquetas(html)).toContain(aviso)
    expect(text).toContain(aviso)
    expect(renglones(html).map(([nombre, venta]) => [nombre, venta])).toEqual([
      ['Centro', '$500.00'],
      ['Norte', 'Sin leer'],
      ['Sur', 'Sin leer'],
    ])
    expect(text).toContain('- Norte: Sin leer')
    expect(`${html}${text}`).not.toContain('$0.00')
  })

  it('la que no se leyó no se esconde en «Otras»: conserva su renglón aunque haya más de 10', () => {
    const { html } = correo([...Array.from({ length: 12 }, (_, i) => sucursal(`S${i}`, 100 - i)), sucursal('Norte', null)])
    expect(
      renglones(html)
        .slice(-2)
        .map(([nombre]) => nombre),
    ).toEqual(['Otras 2 sucursales', 'Norte'])
  })

  it('muchas sin leer: el aviso y la tabla nombran 10 y cuentan las demás', () => {
    const { html, text } = correo([sucursal('Centro', 500), ...Array.from({ length: 15 }, (_, i) => sucursal(`S${i}`, null))])
    expect(text).toContain('S8, S9 y 5 más. El total')
    expect(renglones(html)).toHaveLength(12)
    expect(renglones(html)[11].slice(0, 2)).toEqual(['Otras 5 sucursales', 'Sin leer'])
  })

  it('dos monedas: una tabla y un total por moneda, sin sumarlas', () => {
    const { html, text } = correo([
      sucursal('Centro', 1000),
      sucursal('Norte', 50, 40, { currency: 'USD' }),
      sucursal('Sur', 200),
      sucursal('Oriente', 25, 20, { currency: 'USD' }),
    ])
    expect(totales(text).map(enCentavos)).toEqual([120000, 7500])
    expect(totales(text)[1]).toContain('USD')
    expect(html.match(/<table/g)).toHaveLength(2)
    // Cada total dice su moneda, en los dos cuerpos: «$1,200.00» solo no dice de cuál es.
    for (const salida of [sinEtiquetas(html), text]) {
      expect(salida).toMatch(/Ventas netas \(MXN\):? \$1,200\.00/)
      expect(salida).toMatch(/Ventas netas \(USD\):? USD/)
    }
    expect(renglones(html).map(([nombre]) => nombre)).toEqual(['Centro', 'Sur', 'Norte', 'Oriente'])
  })

  it('una moneda de la que no se leyó ninguna sucursal: su total dice «Sin leer»', () => {
    const { text } = correo([sucursal('Centro', 1000), sucursal('Norte', null, 0, { currency: 'USD' })])
    expect(totales(text)).toEqual(['$1,000.00', 'Sin leer'])
    expect(text).toContain('Ventas netas (USD): Sin leer')
  })

  it('una sola moneda en el correo: no se dice cuál, aunque una sucursal que no sale tenga otra', () => {
    const { html, text } = correo([sucursal('Centro', 1000), sucursal('Norte', 0, 0, { currency: 'USD', state: 'closed' })])
    expect(`${html}${text}`).not.toMatch(/MXN|USD/)
  })

  it('nadie vendió ni reembolsó: no hay correo, aunque la semana pasada sí o quede algo sin cobrar', () => {
    const conDeuda = sucursal('Norte', 0, 0, { current: cifras(0, { unpaid: 80 }) })
    expect(correoDeVariasSucursales(panelDe([sucursal('Centro', 0, 900), conDeuda]), LIGAS)).toBeNull()
    expect(correoDeVariasSucursales(panelDe([]), LIGAS)).toBeNull()
  })

  it('nadie vendió pero una quedó sin leer: sí sale', () => {
    const { html } = correo([sucursal('Centro', 0), sucursal('Norte', null)])
    expect(renglones(html)).toEqual([
      ['Centro', 'Sin ventas', 'n/a'],
      ['Norte', 'Sin leer', 'n/a'],
    ])
  })

  it('venta y reembolso que se anulan, o sólo un reembolso: sí hubo movimiento, y se dice el importe', () => {
    const { html, text } = correo([
      sucursal('Centro', 0, 0, { current: cifras(0, { grossSales: 90, refunds: 90 }) }),
      sucursal('Norte', -50, 100, { current: cifras(-50, { grossSales: 0, refunds: 50 }) }),
      sucursal('Sur', 0, 70),
    ])
    expect(renglones(html)).toEqual([
      ['Centro', '$0.00', 'n/a'],
      ['Sur', 'Sin ventas', '-100.0%'],
      ['Norte', '-$50.00', '-150.0%'],
    ])
    expect(totales(text)).toEqual(['-$50.00'])
  })

  it('la semana pasada en negativo no sirve para comparar: «n/a»', () => {
    const { html } = correo([sucursal('Centro', 100, -50), sucursal('Norte', 100, 100.02)])
    expect(renglones(html).map(([, , cambio]) => cambio)).toEqual(['n/a', '+0.0%'])
  })

  it('cerradas, suspendidas y las que nunca han vendido: sólo si ayer se movieron o no se leyeron', () => {
    const { subject, html } = correo([
      sucursal('Centro', 100),
      sucursal('Norte', 0, 300, { state: 'closed' }),
      sucursal('Sur', 0, 0, { state: 'suspended' }),
      sucursal('Oriente', 0, 0, { state: 'never_sold' }),
      sucursal('Poniente', 40, 0, { state: 'closed' }),
      sucursal('Bosque', null, 0, { state: 'suspended' }),
    ])
    expect(renglones(html).map(([nombre]) => nombre)).toEqual(['Centro', 'Poniente', 'Bosque'])
    expect(subject).toContain('tus 3 sucursales')
  })

  it('una sola con algo que decir: el asunto la nombra', () => {
    const { subject } = correo([sucursal('Centro', 100), sucursal('Norte', 0, 0, { state: 'suspended' })])
    expect(subject).toBe('Miércoles, 30 dic - Ventas de Centro')
  })

  it('lista recortada: lo dice en los dos cuerpos', () => {
    const { html, text } = correo([sucursal('Centro', 100), sucursal('Norte', 50)], { truncated: true })
    for (const salida of [html, text]) expect(salida).toContain(`Este correo suma tus primeras ${TOPE_DE_SUCURSALES} sucursales.`)
    expect(correo([sucursal('Centro', 100), sucursal('Norte', 50)]).text).not.toContain('primeras')
  })

  it('el nombre va escapado en el HTML, también en el aviso, y tal cual en el texto', () => {
    const nombre = '<b>Norte</b> & «Sur»'
    const { html, text } = correo([sucursal(nombre, 100), sucursal(`${nombre} 2`, null)])
    expect(html).not.toContain('<b>Norte')
    expect(html.match(/&lt;b&gt;Norte&lt;\/b&gt; &amp; «Sur»/g)).toHaveLength(3)
    expect(text).toContain(`- ${nombre}: $100.00`)
  })

  it('el texto plano trae las mismas cifras que el HTML', () => {
    const { html, text } = correo([
      sucursal('Centro', 1234.56, 1000),
      sucursal('Norte', 0, 10),
      sucursal('Sur', 99.99),
      sucursal('Este', null),
    ])
    const enTexto = [...text.matchAll(/^- (.+?): (.+) \((.+)\)$/gm)].map(([, ...celdas]) => celdas)
    expect(enTexto).toHaveLength(4)
    expect(enTexto).toEqual(renglones(html))
    expect(sinEtiquetas(html)).toContain(`Ventas netas ${totales(text)[0]}`)
  })

  it('el botón, la baja y las preferencias llevan a su liga en los dos cuerpos', () => {
    const { html, text } = correo([sucursal('Centro', 100), sucursal('Norte', 50)])
    expect(html).toMatch(/href="https:\/\/panel\.test\/my-businesses"[^>]*>\s*Ver mis negocios/)
    expect(html).toMatch(/href="https:\/\/panel\.test\/baja\?token=a&amp;categoria=SALES"[^>]*>Ya no quiero este correo/)
    expect(html).toMatch(/href="https:\/\/panel\.test\/preferencias"[^>]*>Preferencias de avisos/)
    expect(text).toContain(`Ver mis negocios: ${LIGAS.panel}`)
    expect(text).toContain(`Ya no quiero este correo: ${LIGAS.baja}`)
    expect(text).toContain(`Preferencias de avisos: ${LIGAS.preferencias}`)
    for (const salida of [html, text]) expect(salida).toContain('Te llega porque eres el dueño o porque lo prendiste.')
  })
})

describe('avisoSinLectura', () => {
  it('lo dice sin ninguna cifra, con el mismo botón y pie', () => {
    const { subject, html, text } = avisoSinLectura([{ name: 'Centro' }, { name: 'Norte' }], '2026-12-30', LIGAS)
    expect(subject).toBe('Miércoles, 30 dic - Ventas de tus 2 sucursales')
    for (const salida of [html, text]) {
      expect(salida).toContain('No pudimos leer tus ventas de ayer. Míralas en tu panel.')
      expect(salida).toContain('Ver mis negocios')
      expect(salida).toContain('Ya no quiero este correo')
      expect(salida).toContain('Preferencias de avisos')
      expect(salida).not.toMatch(/\$|n\/a|Ventas netas|NaN|undefined/)
    }
  })

  it('con una sucursal, la nombra y escapa', () => {
    const { subject, html } = avisoSinLectura([{ name: 'Norte & Sur' }], '2026-12-30', LIGAS)
    expect(subject).toBe('Miércoles, 30 dic - Ventas de Norte & Sur')
    expect(html).toContain('Ventas de Norte &amp; Sur')
  })
})
