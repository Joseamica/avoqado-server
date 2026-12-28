/**
 * Correos de los 30 días de prueba (hz:7ec64f51:D3): qué correo toca hoy según lo que le falta al negocio, y sus textos aprobados.
 */
import { correoQueToca, type Hechos } from '@/services/onboarding/correosDeLaPrueba.service'
import { armarCorreo, type Correo, type DatosDelCorreo } from '@/services/onboarding/correosDeLaPrueba.textos'

const DIA = 86_400_000
/** Mediodía de CDMX (UTC-6). */
const ALTA = new Date('2027-01-05T18:00:00Z')
const enElDia = (n: number) => new Date(ALTA.getTime() + n * DIA)

const NINGUNO = { ine: false, constancia: false, domicilio: false, caratula: false, acta: false, poder: false }
const CUATRO = { ...NINGUNO, ine: true, constancia: true, domicilio: true, caratula: true }

const hechos = (h: Partial<Hechos> = {}): Hechos => ({
  venueId: 'v1',
  nombre: 'Negocio de prueba',
  slug: 'negocio-de-prueba',
  giro: 'SALON',
  zona: 'America/Mexico_City',
  esEmpresa: false,
  alta: ALTA,
  kycStatus: 'NOT_SUBMITTED',
  aprobadoEn: null,
  documentos: NINGUNO,
  cuentaLista: null,
  terminalActivaDesde: null,
  conTerminal: false,
  cobroConTarjeta: false,
  conVentas: false,
  iaConectada: false,
  etapas: [],
  ...h,
})
const toca = (dia: number, h: Partial<Hechos> = {}) => correoQueToca(hechos(h), enElDia(dia))

describe('documentos', () => {
  it.each<[number, Correo | null]>([
    [0, null],
    [1, '2'],
    [2, '2'],
    [3, '3C'],
    [6, '3C'],
    [7, '4'],
    [13, '4'],
    [14, '4B'],
    [20, '4B'],
    [21, null],
  ])('día %i sin ningún documento → %s', (dia, correo) => expect(toca(dia)).toBe(correo))

  it('del 3 sale una sola versión: 3A si falta alguno, 3B si están todos y no los envió', () => {
    expect(toca(3, { documentos: { ...CUATRO, caratula: false } })).toBe('3A')
    expect(toca(3, { documentos: CUATRO })).toBe('3B')
    // Una empresa necesita también su acta y su poder.
    expect(toca(3, { documentos: CUATRO, esEmpresa: true })).toBe('3A')
    expect(toca(3, { documentos: { ...CUATRO, acta: true, poder: true }, esEmpresa: true })).toBe('3B')
    // Subió uno después de recibir el 3C: ya no le toca otro 3.
    expect(toca(4, { documentos: { ...NINGUNO, ine: true }, etapas: ['3'] })).toBeNull()
  })

  it('una etapa que ya salió no se repite, y una atrasada no sale de golpe: el día 7 toca el 4 aunque nunca salieran el 2 ni el 3', () => {
    expect(toca(2, { etapas: ['2'] })).toBeNull()
    expect(toca(8, { etapas: [] })).toBe('4')
    expect(toca(8, { etapas: ['4'] })).toBeNull()
  })

  it.each(['PENDING_REVIEW', 'IN_REVIEW', 'REJECTED', 'VERIFIED'] as const)('en cuanto los envía se detiene (%s)', kycStatus => {
    for (const dia of [1, 3, 7, 14]) expect(toca(dia, { kycStatus })).toBeNull()
  })

  it('quien ya cobra en línea no recibe el 4 ni el 4B («no cobras con tarjeta» sería falso)', () => {
    for (const dia of [7, 14]) expect(toca(dia, { cobroConTarjeta: true })).toBeNull()
    expect(toca(3, { cobroConTarjeta: true })).toBe('3C')
  })

  it('no le pide documentos a quien ya puede cobrar', () => {
    for (const dia of [1, 3, 7, 14]) expect(toca(dia, { cuentaLista: ALTA })).toBeNull()
  })
})

describe('terminal', () => {
  const aprobado = { kycStatus: 'VERIFIED' as const, aprobadoEn: enElDia(5) }
  it.each<[number, Correo | null]>([
    [7, null],
    [8, '7B'],
    [14, '7B'],
    [15, '7C'],
    [21, '7C'],
    [22, null],
  ])('aprobado el día 5, día %i → %s', (dia, correo) => expect(toca(dia, aprobado)).toBe(correo))

  it('se detiene si ya la compró o ya tiene una', () => {
    expect(toca(8, { ...aprobado, conTerminal: true })).toBeNull()
    expect(toca(15, { ...aprobado, conTerminal: true })).toBeNull()
  })
  it('ninguno se repite', () => {
    expect(toca(9, { ...aprobado, etapas: ['7B'] })).toBeNull()
    expect(toca(16, { ...aprobado, etapas: ['7C'] })).toBeNull()
  })
})

describe('primer cobro con tarjeta', () => {
  const lista = {
    kycStatus: 'VERIFIED' as const,
    aprobadoEn: enElDia(2),
    conTerminal: true,
    terminalActivaDesde: enElDia(6),
    cuentaLista: enElDia(4),
  }
  it.each<[number, Correo | null]>([
    [7, null],
    [8, '8'],
    [14, '8'],
    [15, null],
  ])('terminal activa el día 6 con su cuenta lista, día %i → %s', (dia, correo) => expect(toca(dia, lista)).toBe(correo))

  it('cuenta desde lo ÚLTIMO que quedó listo: la terminal o la cuenta de cobros', () => {
    expect(toca(8, { ...lista, cuentaLista: enElDia(7) })).toBeNull()
    expect(toca(9, { ...lista, cuentaLista: enElDia(7) })).toBe('8')
  })
  it('sin terminal activa, sin cuenta lista, ya cobró o ya salió: no sale', () => {
    expect(toca(8, { ...lista, terminalActivaDesde: null })).toBeNull()
    expect(toca(8, { ...lista, cuentaLista: null })).toBeNull()
    expect(toca(8, { ...lista, cobroConTarjeta: true })).toBeNull()
    expect(toca(8, { ...lista, etapas: ['8'] })).toBeNull()
  })
})

describe('IA', () => {
  const vende = { kycStatus: 'PENDING_REVIEW' as const, conVentas: true }
  it('desde el día 10, con ventas y sin conectarla, una sola vez', () => {
    expect(toca(9, vende)).toBeNull()
    expect(toca(10, vende)).toBe('9')
    expect(toca(25, vende)).toBe('9')
    expect(toca(10, { ...vende, conVentas: false })).toBeNull()
    expect(toca(10, { ...vende, iaConectada: true })).toBeNull()
    expect(toca(11, { ...vende, etapas: ['9'] })).toBeNull()
  })
  it('cede el día a los demás', () => {
    expect(toca(14, { conVentas: true })).toBe('4B')
    expect(toca(15, { conVentas: true, etapas: ['4B'] })).toBe('9')
  })
})

describe('los días son del calendario del negocio', () => {
  // Alta a las 23:30 del 5 en CDMX = 05:30 UTC del 6.
  const alta = new Date('2027-01-06T05:30:00Z')
  it('a la hora y media de su alta ya es el día siguiente; en UTC sería el mismo día', () => {
    expect(correoQueToca(hechos({ alta }), new Date('2027-01-06T07:00:00Z'))).toBe('2')
    expect(correoQueToca(hechos({ alta, zona: 'UTC' }), new Date('2027-01-06T07:00:00Z'))).toBeNull()
  })
  it('una zona mal escrita no lanza: usa la de siempre', () => {
    expect(correoQueToca(hechos({ alta, zona: 'Marte/Olimpo' }), new Date('2027-01-06T07:00:00Z'))).toBe('2')
  })
})

// ── Textos ──
const datos = (d: Partial<DatosDelCorreo> = {}): DatosDelCorreo => ({
  nombre: 'Mariana',
  negocio: 'Negocio de prueba',
  panel: 'https://panel.test/venues/negocio-de-prueba',
  subir: 'https://panel.test/documentos/liga#token=clave',
  giro: 'SALON',
  esEmpresa: false,
  documentos: NINGUNO,
  diasDesdeElAlta: 14,
  diasDePrueba: 16,
  finDeLaPrueba: '22 de enero',
  baja: 'https://api.test/baja?token=abc',
  ...d,
})
const TODOS: Correo[] = ['2', '3A', '3B', '3C', '4', '4B', '7B', '7C', '8', '9']

describe('textos', () => {
  it.each(TODOS)('%s: asunto corto y sin emoji, logo dos veces, pie legal, texto plano y nunca «KYC»', correo => {
    const c = armarCorreo(correo, datos({ documentos: correo === '3A' ? { ...CUATRO, caratula: false } : NINGUNO }))
    expect(c.subject.length).toBeLessThanOrEqual(60)
    expect(c.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(c.html.match(/https:\/\/avoqado\.io\/isotipo\.svg/g)!.length).toBeGreaterThanOrEqual(2)
    expect(c.html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(c.html).toContain('Recibiste este correo porque diste de alta Negocio de prueba en Avoqado.')
    expect(c.text).toContain('Hola, Mariana:')
    expect(c.html + c.text + c.subject).not.toMatch(/KYC|undefined|null|\*\*/)
    if (correo === '9') expect(c.html).not.toContain('background-color:#000000')
    else expect(c.html).toContain('background-color:#000000')
  })

  it('3A nombra lo que falta', () => {
    const uno = armarCorreo('3A', datos({ documentos: { ...CUATRO, caratula: false } }))
    expect(uno.subject).toBe('Sólo te falta la carátula de tu banco')
    expect(uno.text).toContain('Ya guardamos 3 de los 4 documentos de Negocio de prueba. Sólo falta uno:')
    expect(uno.text).toContain('Carátula de tu estado de cuenta, con tu nombre y tu CLABE visibles')
    expect(uno.text).toContain('La usamos para saber a qué cuenta depositarte.')

    const dos = armarCorreo('3A', datos({ documentos: { ...CUATRO, ine: false, caratula: false } }))
    expect(dos.subject).toBe('Sólo te faltan tu INE y la carátula de tu banco')
    expect(dos.text).toContain('Ya guardamos 2 de los 4 documentos de Negocio de prueba. Sólo faltan 2:')

    const tres = armarCorreo('3A', datos({ documentos: { ...NINGUNO, ine: true } }))
    expect(tres.subject).toBe('Sólo te faltan 3 documentos')
    expect(tres.html).toContain('Ya tenemos el otro documento.')
  })

  it('una empresa tiene 6 documentos y se nombran el acta y el poder', () => {
    const empresa = { esEmpresa: true }
    expect(armarCorreo('2', datos(empresa)).text).toMatch(/Acta constitutiva[\s\S]*Poder de quien firma/)
    expect(armarCorreo('2', datos()).text).not.toContain('Acta')
    const a = armarCorreo('3A', datos({ ...empresa, documentos: { ...CUATRO, acta: true } }))
    expect(a.subject).toBe('Sólo te falta el poder de quien firma')
    expect(a.text).toContain('5 de los 6 documentos')
    const c = armarCorreo('3C', datos(empresa)).text
    expect(c).toContain('No tienes que juntar los 6 documentos hoy.')
    expect(c).toContain('la carátula de tu banco, el acta constitutiva y el poder de quien firma.')
    expect(c).toContain('Con los 6 podemos revisar tu cuenta')
  })

  it('sin saber si es una empresa, no le dice que 4 son todos (el alta corta no lo pregunta)', () => {
    const agrega = /Si tu negocio es una empresa .* el acta constitutiva y el poder de quien firma\./
    for (const correo of ['2', '3A', '3B', '3C'] as Correo[]) {
      const documentos = correo === '3B' ? CUATRO : { ...NINGUNO, ine: true }
      expect(armarCorreo(correo, datos({ esEmpresa: null, documentos })).text).toMatch(agrega)
      expect(armarCorreo(correo, datos({ documentos })).text).not.toMatch(agrega)
      expect(armarCorreo(correo, datos({ esEmpresa: true, documentos })).text).not.toMatch(agrega)
    }
  })

  it('4: con todo arriba dice que falta enviarlo; y no invita a mandar documentos por WhatsApp', () => {
    expect(armarCorreo('4', datos()).text).toContain('porque faltan sus documentos.')
    const c = armarCorreo('4', datos({ documentos: CUATRO }))
    expect(c.text).toContain('sus documentos están guardados, pero falta que toques «Enviar a Revisión».')
    expect(c.text).not.toContain('faltan sus documentos')
    // Sin saber si es una empresa, esos 4 podrían no ser todos.
    expect(c.text).not.toContain('empresa')
    expect(armarCorreo('4', datos({ documentos: CUATRO, esEmpresa: null })).text).toMatch(
      /Si tu negocio es una empresa .* antes agrega el acta constitutiva y el poder de quien firma\./,
    )
    expect(c.html).toContain('no nos mandes tus documentos por WhatsApp ni por correo')
    expect(c.html).toContain('súbelos aquí')
  })

  it.each(['2', '3A', '3B', '3C', '4', '4B'] as const)('%s lleva a la liga privada, no al panel (hz:7ec64f51:D4)', correo => {
    const { html, text } = armarCorreo(correo, datos({ documentos: { ...CUATRO, caratula: correo === '3B' } }))
    expect(html).toContain('href="https://panel.test/documentos/liga#token=clave"')
    expect(text).toContain('https://panel.test/documentos/liga#token=clave')
    expect(html).not.toMatch(/settings\/local\/documents|activar-cobros/)
  })

  it('4B lleva los días y la fecha de SU prueba', () => {
    const c = armarCorreo('4B', datos({ diasDesdeElAlta: 15, diasDePrueba: 9, finDeLaPrueba: '29 de enero' }))
    expect(c.subject).toBe('Te quedan 9 días de prueba y no cobras con tarjeta')
    expect(c.text).toContain('lleva 15 días en Avoqado')
    expect(c.text).toContain('Tu prueba gratis termina el 29 de enero.')
    expect(armarCorreo('4B', datos({ diasDePrueba: 1 })).subject).toBe('Te queda 1 día de prueba y no cobras con tarjeta')
  })

  it.each([
    ['SALON', 'cita'],
    ['RESTAURANT', 'cuenta'],
    ['CLOTHING', 'venta'],
    ['FITNESS', 'venta'],
    ['NIGHTCLUB', 'venta'],
    ['OTHER', 'venta'],
  ] as const)('8 en %s habla de su %s', (giro, palabra) => {
    const c = armarCorreo('8', datos({ giro }))
    expect(c.text).toContain(`Pruébala con tu siguiente ${palabra}:`)
    expect(c.html).toContain(`Úsala con tu siguiente ${palabra}.`)
    expect(c.html).toContain('href="https://avoqado.io/help/guias/activar-avoqado-en-la-terminal"')
  })

  it('9 sólo habla de citas donde hay citas', () => {
    for (const giro of ['SALON', 'CLINIC'] as const) expect(armarCorreo('9', datos({ giro })).text).toContain('¿Qué citas tengo mañana?')
    for (const giro of ['CLOTHING', 'RESTAURANT', 'HOTEL', 'OTHER'] as const) {
      const c = armarCorreo('9', datos({ giro })).text
      expect(c).toContain('¿Qué fue lo que más se vendió esta semana?')
      expect(c).not.toContain('cita')
    }
  })

  it('9 lleva los dos videos con su imagen y la liga de baja', () => {
    const c = armarCorreo('9', datos())
    for (const id of ['xYIjY46msiw', '86Yc9vJyFas']) {
      expect(c.html).toContain(`href="https://youtu.be/${id}"`)
      expect(c.html).toContain(`https://i.ytimg.com/vi/${id}/`)
    }
    expect(c.html).toMatch(/▶ <strong>Conéctalo con Claude<\/strong> · 1:05/)
    expect(c.html).toContain('href="https://api.test/baja?token=abc"')
    expect(c.text).toContain('https://api.test/baja?token=abc')
    // Los demás son avisos de su cuenta: sin baja.
    for (const otro of TODOS.filter(t => t !== '9')) expect(armarCorreo(otro, datos()).html).not.toContain('api.test/baja')
  })

  it('los de documentos, terminal y primer cobro llevan su video, arriba del botón', () => {
    for (const [ids, correos] of [
      ['wngzJOtP1zw', ['2', '3A', '3B', '3C']],
      ['d00_qdepldY', ['7B']],
      ['cuK4dfVcVZ0', ['8']],
    ] as const) {
      for (const correo of correos) {
        const c = armarCorreo(correo, datos({ documentos: { ...NINGUNO, ine: true } }))
        expect(c.html).toContain(`href="https://youtu.be/${ids}"`)
        expect(c.html).toContain(`https://i.ytimg.com/vi/${ids}/`)
        expect(c.html.indexOf(`youtu.be/${ids}`)).toBeLessThan(c.html.indexOf('background-color:#000000'))
        expect(c.text).toContain(`https://youtu.be/${ids}`)
      }
    }
  })

  it('escapa lo que escribió el usuario', () => {
    for (const correo of TODOS) {
      const c = armarCorreo(correo, datos({ nombre: '<b>Ana</b>', negocio: '<script>alert(1)</script> & "Cía"' }))
      expect(c.html).not.toContain('<script>')
      expect(c.html).not.toContain('<b>Ana')
      expect(c.html).toContain('&lt;script&gt;')
    }
  })

  it('sin nombre saluda sin hueco', () => expect(armarCorreo('2', datos({ nombre: '' })).text).toMatch(/^Hola:/))
})
