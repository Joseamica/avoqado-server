/**
 * «Para revisar» en el correo de la mañana (hz:fefe1a4f:D11): qué se lee y cómo queda el bloque. Cómo llega a cada persona,
 * en `tests/unit/jobs/nightly-sales-por-persona.test.ts`.
 */
import { FRONTEND_URL } from '@/config/env'
import emailService from '@/services/email.service'
import { avisoSinLectura, correoDeVariasSucursales } from '@/services/negocios/correoDeVariasSucursales'
import type { PanelDeNegocios } from '@/services/negocios/panelDeNegocios.service'
import { leerPorRevisar, type LoLeido } from '@/services/negocios/porRevisar'
import type { AvisoDeCaja } from '@/services/negocios/porRevisar/caja'
import { bloqueParaRevisar, leerParaElCorreo, type BloqueParaRevisar } from '@/services/negocios/porRevisar/correo'
import type { AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import type { Destinatario } from '@/services/notifications/resumenDiario'

jest.mock('@/services/negocios/porRevisar', () => ({
  ...jest.requireActual('@/services/negocios/porRevisar'),
  leerPorRevisar: jest.fn(),
}))
const leer = jest.mocked(leerPorRevisar)

const T = new Date('2026-12-31T13:02:00.000Z')
const sucursal = (id: string, o: Partial<SucursalDelPanel> = {}): SucursalDelPanel => ({
  id,
  name: `Sucursal ${id}`,
  slug: id,
  organizationId: 'o1',
  organizationName: 'Negocio',
  timezone: 'America/Mexico_City',
  currency: 'MXN',
  status: 'ACTIVE',
  ...o,
})
const [A, B] = [sucursal('a'), sucursal('b')]

const ventas = (type: AvisoDeVentas['type'], venueId = 'a', o: Partial<AvisoDeVentas> = {}): AvisoDeVentas => ({
  type,
  venueId,
  day: '2026-12-30',
  staffId: 's1',
  staffName: 'Luis P.',
  count: 5,
  amount: 900,
  ...(type === 'VOIDS' && { kinds: { cancelled: 5, voided: 0, comped: 0, discounted: 0 } }),
  ...o,
})
const caja = (type: AvisoDeCaja['type'], venueId = 'a', o: Partial<AvisoDeCaja> = {}): AvisoDeCaja => ({
  type,
  venueId,
  day: '2026-12-30',
  sessionId: `corte-${venueId}`,
  registerName: null,
  amount: -180,
  times: 3,
  ...o,
})
const leido = (avisos: LoLeido['avisos'] = [], sinLeer: Partial<LoLeido['sinLeer']> = {}): LoLeido => ({
  avisos,
  sinLeer: { sales: [], cash: [], stock: [], ...sinLeer },
  sinPlan: { sales: [], cash: [] },
})
const varios = (n: number) => Array.from({ length: n }, (_, i) => ventas('VOIDS', 'a', { amount: 5000 - i, staffId: `s${i}` }))
const bloque = (l: LoLeido, sucursales: SucursalDelPanel[], esDuenoDeTodas = true, puede: Destinatario['puede'] = () => true) =>
  bloqueParaRevisar(l, { sucursales, esDuenoDeTodas, puede, permisosSinLeer: false })

beforeEach(() => leer.mockReset().mockResolvedValue(leido()))

describe('leerParaElCorreo', () => {
  it('pide todas las sucursales en tandas de 500, con el reloj de la corrida', async () => {
    const todas = Array.from({ length: 501 }, (_, i) => sucursal(`v${i}`))
    leer.mockResolvedValueOnce(leido([ventas('VOIDS', 'v0')])).mockResolvedValueOnce(leido([caja('CASH_SHORT_AGAIN', 'v500')]))
    const todo = await leerParaElCorreo(todas, T)
    expect(leer.mock.calls).toEqual([
      [todas.slice(0, 500), T],
      [[todas[500]], T],
    ])
    expect(todo.avisos.map(a => a.venueId)).toEqual(['v0', 'v500'])
  })

  it('sólo deja los cuatro tipos del correo', async () => {
    leer.mockResolvedValue(
      leido([
        ventas('VOIDS'),
        ventas('REFUNDS'),
        caja('CASH_SHORT_AGAIN'),
        caja('CASH_SHORT_BY_FLOAT'),
        caja('CASH_DIFFERENCE'),
        caja('CASH_NOT_COUNTED'),
        { type: 'PRODUCTS_OUT', venueId: 'a', count: 3 },
        { type: 'SUPPLIES_OUT', venueId: 'a', count: 3 },
      ]),
    )
    expect((await leerParaElCorreo([A], T)).avisos.map(a => a.type)).toEqual([
      'VOIDS',
      'REFUNDS',
      'CASH_SHORT_AGAIN',
      'CASH_SHORT_BY_FLOAT',
    ])
  })

  it('al releer pide sólo las que faltaron, y no repite ni pierde lo que ya tenía', async () => {
    const antes = leido([ventas('VOIDS', 'a'), ventas('REFUNDS', 'b')], { cash: ['a'] })
    // A la segunda, la caja sí contesta y las ventas de esa misma sucursal, no: ya se tenían.
    leer.mockResolvedValue(leido([caja('CASH_SHORT_AGAIN', 'a')], { sales: ['a'] }))
    expect(await leerParaElCorreo([A, B], T, antes)).toEqual(
      leido([ventas('VOIDS', 'a'), ventas('REFUNDS', 'b'), caja('CASH_SHORT_AGAIN', 'a')]),
    )
    expect(leer.mock.calls).toEqual([[[A], T]])
  })

  it('al releer, lo que ya se había leído no sale dos veces, y lo que vuelve a fallar sigue sin leer', async () => {
    const antes = leido([ventas('VOIDS', 'a')], { cash: ['a', 'b'] })
    leer.mockResolvedValue(leido([ventas('VOIDS', 'a'), caja('CASH_SHORT_AGAIN', 'a')], { cash: ['b'] }))
    expect(await leerParaElCorreo([A, B], T, antes)).toEqual(leido([ventas('VOIDS', 'a'), caja('CASH_SHORT_AGAIN', 'a')], { cash: ['b'] }))
  })

  it('si no faltó nada del correo, no vuelve a leer: lo agotado no cuenta', async () => {
    const antes = leido([ventas('VOIDS', 'a')], { stock: ['a'] })
    expect((await leerParaElCorreo([A], T, antes)).avisos).toEqual(antes.avisos)
    expect(leer).not.toHaveBeenCalled()
  })
})

describe('bloqueParaRevisar', () => {
  it.each([
    ['dueño de varias, 3', 3, [A, B], true, 3, null],
    ['dueño de varias, 4', 4, [A, B], true, 3, 'Y 1 más en tu panel.'],
    ['dueño de varias, 7', 7, [A, B], true, 3, 'Y 4 más en tu panel.'],
    ['dueño de varias, 150: la cuenta es la de verdad', 150, [A, B], true, 3, 'Y 147 más en tu panel.'],
    ['una sola sucursal, 10', 10, [A], true, 10, null],
    ['una sola sucursal, 12', 12, [A], true, 10, 'Y 2 más.'],
    ['administra alguna de varias, 12', 12, [A, B], false, 10, 'Y 2 más.'],
  ])('%s', (_n, cuantos, sucursales, esDuenoDeTodas, salen, mas) => {
    const renglones = bloque(leido(varios(cuantos)), sucursales, esDuenoDeTodas).text.split('\n')
    expect(renglones.filter(r => r.startsWith('- '))).toHaveLength(salen)
    expect(renglones.find(r => r.startsWith('Y ')) ?? null).toBe(mas)
  })

  it('sin nada que decir, ni el título', () => {
    expect(bloque(leido([], { stock: ['a'], cash: ['otra'] }), [A])).toEqual({ hayAvisos: false, aMedias: false, html: '', text: '' })
  })

  it.each([
    [{ sales: ['a'] }, 'No pudimos revisar las cancelaciones ni los reembolsos de ayer.'],
    [{ cash: ['a'] }, 'No pudimos revisar la caja de ayer.'],
    [{ sales: ['a'], cash: ['a'], stock: ['a'] }, 'No pudimos revisar las cancelaciones, los reembolsos ni la caja de ayer.'],
  ])('sin leer %j, lo dice y no cuenta como aviso', (sinLeer, frase) => {
    const b = bloque(leido([], sinLeer), [A])
    expect(b).toMatchObject({ hayAvisos: false, aMedias: true, text: `Para revisar\n${frase}` })
    expect(b.html).toContain(frase)
  })

  it('un renglón por aviso con la liga donde se revisa, cuántos quedan y lo que no se pudo leer', () => {
    const l = leido([caja('CASH_SHORT_AGAIN'), ventas('REFUNDS', 'b', { staffId: null, staffName: null }), ...varios(2)], { cash: ['b'] })
    const actividad = (slug: string) => `${FRONTEND_URL}/venues/${slug}/settings/activity-log?dia=2026-12-30`
    const b = bloque(l, [A, B])
    expect(b.text).toBe(
      [
        'Para revisar',
        '- Sucursal a: La caja salió corta 3 veces en 14 días: $180 ayer.',
        `  ${FRONTEND_URL}/venues/a/shifts?sesion=corte-a`,
        '- Sucursal a: 5 ventas canceladas por $5,000 con la sesión de Luis P.',
        `  ${actividad('a')}&persona=s0`,
        '- Sucursal a: 5 ventas canceladas por $4,999 con la sesión de Luis P.',
        `  ${actividad('a')}&persona=s1`,
        'Y 1 más en tu panel.',
        'No pudimos revisar la caja de ayer.',
      ].join('\n'),
    )
    expect(b).toMatchObject({ hayAvisos: true, aMedias: true })
    // Con una sola sucursal no lleva su nombre; sin persona, la liga es la del día.
    expect(bloque(l, [B]).text).toMatch(/^Para revisar\n- 5 reembolsos por \$900/)
    expect(bloque(l, [B]).text).toContain(`\n  ${actividad('b')}\n`)
  })

  it('sin permiso de Actividad, el renglón va sin liga', () => {
    const sinActividad = bloque(leido([ventas('VOIDS'), ventas('REFUNDS')]), [A], false, permiso => permiso !== 'activity:read')
    expect(sinActividad.text).toBe(
      'Para revisar\n- 5 ventas canceladas por $900 en una misma sesión.\n- 5 reembolsos por $900 con la sesión de Luis P.',
    )
    expect(sinActividad.html).not.toContain('<a ')
  })

  it('los descuentos sí llevan liga sin permiso de Actividad: su página no lo pide', () => {
    const kinds = { cancelled: 0, voided: 0, comped: 2, discounted: 3 }
    const sinActividad = bloque(leido([ventas('VOIDS', 'a', { kinds })]), [A], false, permiso => permiso !== 'activity:read')
    expect(sinActividad.text.split('\n  ')[1]).toBe(`${FRONTEND_URL}/venues/a/reports/discounts`)
  })

  it('la caja lleva liga sólo si puede ver los turnos, que es lo que pide esa página', () => {
    const sinTurnos = bloque(leido([caja('CASH_SHORT_AGAIN')]), [A], false, permiso => permiso !== 'shifts:read')
    expect(sinTurnos.text).toBe('Para revisar\n- La caja salió corta 3 veces en 14 días: $180 ayer.')
  })

  it.each([
    ['una cancelada', { cancelled: 1 }, '/settings/activity-log?dia=2026-12-30&persona=s1'],
    ['un producto anulado', { voided: 1 }, '/settings/activity-log?dia=2026-12-30&persona=s1'],
    ['sólo descuentos y cortesías, que no salen en Actividad', {}, '/reports/discounts'],
  ])('a dónde lleva con %s', (_n, tipos, ruta) => {
    const kinds = { cancelled: 0, voided: 0, comped: 2, discounted: 3, ...tipos }
    expect(bloque(leido([ventas('VOIDS', 'a', { kinds })]), [A]).text.split('\n  ')[1]).toBe(`${FRONTEND_URL}/venues/a${ruta}`)
  })

  it('si no se leyeron sus permisos en alguna, dice que no se pudo revisar; lo suyo sale, y no pide otra lectura', () => {
    const l = leido([caja('CASH_SHORT_AGAIN', 'a'), caja('CASH_SHORT_AGAIN', 'b')])
    const persona = { esDuenoDeTodas: false, permisosSinLeer: true, puede: (_p: string, id: string) => id === 'a' }
    const frase = 'No pudimos revisar las cancelaciones, los reembolsos ni la caja de ayer.'
    expect(bloqueParaRevisar(l, { ...persona, sucursales: [A, B] })).toMatchObject({
      aMedias: false,
      text: `Para revisar\n- Sucursal a: La caja salió corta 3 veces en 14 días: $180 ayer.\n  ${FRONTEND_URL}/venues/a/shifts?sesion=corte-a\n${frase}`,
    })
    expect(bloqueParaRevisar(l, { ...persona, sucursales: [B] })).toMatchObject({ hayAvisos: false, text: `Para revisar\n${frase}` })
  })

  it('lo que viene de la base va escapado en el HTML y en las ligas, y tal cual en el texto', () => {
    const rara = sucursal('a', { name: '<b>Norte</b> & "Sur"', slug: 'norte"&x' })
    const l = leido([
      caja('CASH_SHORT_AGAIN', 'a', { registerName: '<i>Barra</i>', sessionId: 'c&1"' }),
      ventas('REFUNDS', 'a', { staffName: '<script>', staffId: 's&1' }),
    ])
    const { html, text } = bloque(l, [rara, B])
    expect(html).not.toMatch(/<b>|<i>|<script>/)
    expect(html).toContain('&lt;b&gt;Norte&lt;/b&gt; &amp; &quot;Sur&quot;: La caja')
    expect(html).toContain('con la sesión de &lt;script&gt;.')
    const panel = `${FRONTEND_URL}/venues/norte%22%26x`
    expect([...html.matchAll(/href="([^"]*)"/g)].map(([, liga]) => liga)).toEqual([
      `${panel}/shifts?sesion=c%261%22`,
      `${panel}/settings/activity-log?dia=2026-12-30&amp;persona=s%261`,
    ])
    expect(text).toContain('- <b>Norte</b> & "Sur": La caja')
  })

  it('no acusa a nadie: sin rojo', () => {
    expect(bloque(leido(varios(4), { cash: ['a'] }), [A, B]).html).not.toMatch(/#ef4444|#dc2626|red/i)
  })
})

describe('en las tres plantillas', () => {
  const ligas = { panel: 'https://panel.test', baja: 'https://baja.test', preferencias: 'https://avisos.test' }
  const cifras = { netSales: 100, grossSales: 100, discounts: 0, refunds: 0, unpaid: 0, transactions: 1, salesCount: 1, averageSale: 100 }
  const panel = {
    period: { from: '2026-12-30' },
    totals: [{ currency: 'MXN', current: cifras, compare: cifras }],
    venues: [{ venueId: 'a', name: 'Centro', currency: 'MXN', state: 'open', current: cifras, compare: cifras }],
  } as unknown as PanelDeNegocios
  const deUna = async (paraRevisar?: BloqueParaRevisar) => {
    const envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
    const datos = { venueName: 'Centro', venueTimezone: 'America/Mexico_City', reportDate: T, metrics: cifras, categoryBreakdown: [] }
    await emailService.sendSalesSummaryEmail('a@correo-de-prueba.mx', { ...datos, orderSources: [] } as never, 0, { paraRevisar })
    const [{ html, text }] = envio.mock.calls[0]
    envio.mockRestore()
    return { html: html!, text: text! }
  }

  it.each([
    ['una sucursal', deUna],
    ['varias', async (b?: BloqueParaRevisar) => correoDeVariasSucursales(panel, ligas, b)!],
    ['sin sus ventas', async (b?: BloqueParaRevisar) => avisoSinLectura([A], '2026-12-30', ligas, b)],
  ])('sin avisos el correo es el de siempre, y con avisos sólo se le agrega el bloque: %s', async (_n, plantilla) => {
    const deSiempre = await plantilla()
    expect(deSiempre.html + deSiempre.text).not.toContain('Para revisar')
    expect(await plantilla(bloque(leido(), [A]))).toEqual(deSiempre)
    const b = bloque(leido([caja('CASH_SHORT_AGAIN')]), [A])
    const conAviso = await plantilla(b)
    expect(conAviso.html.replace(b.html, '')).toBe(deSiempre.html)
    expect(conAviso.text.replace(b.text, '').replace(/\n{3,}/, '\n\n')).toBe(deSiempre.text)
  })
})
