/**
 * hz:c222f6db:D1 · Qué pasa con cada renglón del Excel de clientas. `decidir` es pura: aquí se arma a mano lo que habría en la base. Lo que toca
 * Postgres (candados, repetir, dos a la vez) va en `tests/integration/customers/importarClientas.integration.test.ts`.
 */
import { decidir, type Estado, type RenglonPedido } from '@/services/customers/importar/revisarRenglones'
import { esImportada } from '@/services/customers/importar/marcaDeImportada'

const TZ = 'America/Mexico_City'
const AHORA = new Date('2026-12-22T18:00:00Z') // mediodía del 22 de diciembre en México

const clase = (extra: object = {}) => ({
  name: 'Yoga',
  type: 'CLASS',
  allowCreditRedemption: true,
  active: true,
  deletedAt: null,
  ...extra,
})
const paquete = (id: string, name: string, item: object = {}, extra: object = {}) => ({
  id,
  venueId: 'v1',
  name,
  price: 100,
  active: true,
  validityDays: 30,
  validityStartsOnFirstClass: false,
  maxPerCustomer: null,
  items: [{ id: `${id}-i`, productId: 'yoga', quantity: 8, unlimited: false, product: clase(), alsoCovers: [], ...item }],
  ...extra,
})
const OCHO = paquete('p8', '8 CLASES')
const ILIMITADO = paquete('pi', 'Membresía Ilimitada', { quantity: 99999, unlimited: true })
const ILIMITADO_1A = paquete('pf', 'Primer mes', { quantity: 99999, unlimited: true }, { validityStartsOnFirstClass: true })
const OCHO_1A = paquete('p8f', '8 desde la primera', {}, { validityStartsOnFirstClass: true })

const estado = (extra: Partial<Estado> = {}): Estado =>
  ({
    timezone: TZ,
    ahora: AHORA,
    vende: true,
    fichas: [],
    paquetes: [OCHO, ILIMITADO, ILIMITADO_1A, OCHO_1A],
    compras: [],
    llavesUsadas: new Set<string>(),
    ...extra,
  }) as Estado
const ficha = (id: string, firstName: string, lastName: string | null, phone: string | null, email: string | null = null) => ({
  id,
  firstName,
  lastName,
  phone,
  email,
})

let fila = 1
const r = (extra: Partial<RenglonPedido> = {}): RenglonPedido => ({
  fila: ++fila,
  nombre: 'Ana',
  apellidos: 'López',
  telefono: '5512345678',
  ...extra,
})
const ocho = (extra: Partial<RenglonPedido> = {}) => r({ paquete: '8 CLASES', fechaDeCompra: '2026-12-15', quedan: '5', ...extra })
const uno = (renglon: RenglonPedido, e = estado()) => decidir([renglon], e)[0]
const codigos = (d: { avisos: { codigo: string }[] }) => d.avisos.map(a => a.codigo)

describe('fechas y vencimiento', () => {
  it.each(['9/12/2026', '09-12-2026', '09.12.26', '2026-12-09'])('%s es 9 de diciembre y con 30 días sirve todo el 8 de enero', fecha => {
    const d = uno(r({ paquete: 'membresia  ilimitada', fechaDeCompra: fecha }))
    expect(d.estado).toBe('LISTA')
    expect(d.paquete).toMatchObject({
      nombre: 'Membresía Ilimitada',
      compradoEl: '2026-12-09',
      venceEl: '2027-01-08',
      ilimitado: true,
      quedan: null,
    })
    expect(d.compra!.purchasedAt.toISOString()).toBe('2026-12-09T18:00:00.000Z')
    expect(d.compra!.expiresAt!.toISOString()).toBe('2027-01-09T05:59:59.999Z')
    expect(d.compra!.remaining).toBeNull()
  })

  it('«Vence el» manda sobre los días del paquete y la fecha queda fija', () => {
    const d = uno(r({ paquete: 'Primer mes', fechaDeCompra: '15/12/2026', vence: '31/01/2027' }))
    expect(d.estado).toBe('LISTA')
    expect(d.paquete).toMatchObject({ venceEl: '2027-01-31', desdeLaPrimera: false })
    expect(d.compra!.daysFromFirstClass).toBeNull()
  })

  it.each([
    ['31/02/2026', /31\/02\/2026/],
    ['12/22/2026', /12\/22\/2026/],
    ['ayer', /ayer/],
    ['23/12/2026', /todavía no llega/],
    ['21/12/2021', /5 años/],
    [undefined, /Falta la fecha de compra/],
  ])('fecha de compra %s: error que lo dice', (fecha, texto) => {
    expect(uno(ocho({ fechaDeCompra: fecha as string })).error).toMatch(texto)
  })

  it('vence antes de comprarse, o a más de 5 años: error', () => {
    expect(uno(ocho({ vence: '14/12/2026' })).error).toMatch(/antes de la compra/)
    expect(uno(ocho({ vence: '23/12/2031' })).error).toMatch(/5 años/)
  })

  it('ya venció: entra la clienta y el paquete no; el que vence hoy todavía entra', () => {
    const vencido = uno(ocho({ fechaDeCompra: '21/11/2026' }))
    expect(vencido).toMatchObject({ estado: 'LISTA', clienta: 'NUEVA', sinPaquete: 'VENCIDO', compra: null })
    expect(uno(ocho({ fechaDeCompra: '22/11/2026' })).sinPaquete).toBeUndefined()
  })

  it('un paquete sin días no vence', () => {
    const sinDias = paquete('ps', 'Sin fin', {}, { validityDays: null })
    expect(uno(ocho({ paquete: 'Sin fin' }), estado({ paquetes: [sinDias] as never })).compra!.expiresAt).toBeNull()
  })

  it('un Ilimitado sin días pide «Vence el»: nunca nace eterno', () => {
    const eterno = paquete('pe', 'Eterno', { unlimited: true }, { validityDays: null })
    const e = estado({ paquetes: [eterno] as never })
    expect(uno(r({ paquete: 'Eterno', fechaDeCompra: '15/12/2026' }), e).error).toMatch(/cuándo vence/)
    expect(uno(r({ paquete: 'Eterno', fechaDeCompra: '15/12/2026', vence: '31/01/2027' }), e).estado).toBe('LISTA')
  })
})

describe('las clases que le quedan', () => {
  it('le quedan 5 de 8', () => {
    const d = uno(ocho({ paquete: '8 clases' }))
    expect(d.paquete).toMatchObject({ quedan: 5, de: 8, ilimitado: false })
    expect(d.compra!.remaining).toBe(5)
  })
  it('vacío, 9 de 8, negativo o con decimales: error', () => {
    expect(uno(ocho({ quedan: undefined })).error).toMatch(/cuántas clases le quedan/)
    for (const quedan of ['9', '-1', '2.5', 'cinco']) expect(uno(ocho({ quedan })).error).toMatch(/de 0 a 8/)
  })
  it('un Ilimitado con número: error', () => {
    expect(uno(r({ paquete: 'Membresía Ilimitada', fechaDeCompra: '15/12/2026', quedan: '5' })).error).toMatch(/ilimitado/i)
  })
  it('quedan 0: entra la clienta sin paquete, sin pedir vencimiento aunque cuente desde la primera clase', () => {
    for (const p of ['8 CLASES', '8 desde la primera'])
      expect(uno(ocho({ paquete: p, quedan: '0' }))).toMatchObject({ estado: 'LISTA', sinPaquete: 'SIN_CLASES', compra: null })
  })
  it('cuentas separadas por clase: error que dice qué hacer', () => {
    const dos = paquete('p2', 'Combo')
    dos.items.push({ ...dos.items[0], id: 'x', productId: 'masaje' })
    expect(uno(ocho({ paquete: 'Combo' }), estado({ paquetes: [dos] as never })).error).toMatch(
      /todavía no se puede importar.*deja vacías las columnas del paquete/,
    )
    // Y ese consejo sirve: sin las columnas del paquete, la persona entra.
    expect(uno(r({}), estado({ paquetes: [dos] as never })).estado).toBe('LISTA')
  })
  it('varios ilimitados en un paquete sí entran', () => {
    const dos = paquete('p2', 'Todo', { unlimited: true })
    dos.items.push({ ...dos.items[0], id: 'x', productId: 'masaje' })
    expect(uno(r({ paquete: 'Todo', fechaDeCompra: '15/12/2026' }), estado({ paquetes: [dos] as never })).estado).toBe('LISTA')
  })
})

describe('desde la primera clase', () => {
  it('completo y sin fecha: nace sin estrenar', () => {
    const d = uno(ocho({ paquete: '8 desde la primera', quedan: '8' }))
    expect(d.estado).toBe('LISTA')
    expect(d.compra).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    expect(d.paquete).toMatchObject({ venceEl: null, desdeLaPrimera: true })
  })
  it('ya usó clases y no dice cuándo vence: error', () => {
    expect(uno(ocho({ paquete: '8 desde la primera' })).error).toMatch(/Ya usó clases/)
  })
  it('ilimitado y sin fecha: se pregunta si ya empezó', () => {
    const d = uno(r({ paquete: 'Primer mes', fechaDeCompra: '15/12/2026' }))
    expect(d.estado).toBe('POR_REVISAR')
    expect(codigos(d)).toEqual(['SIN_ESTRENAR'])
  })
})

// hz:05efe1a4:D2: un paquete también sirve para citas; el de puras clases lee lo de siempre.
describe('la palabra de lo que trae el paquete', () => {
  const facial = clase({ name: 'Facial', type: 'APPOINTMENTS_SERVICE' })
  const conFacial = { alsoCovers: [{ productId: 'facial', product: facial }] }
  const con = (item: object, extra: object = {}) => estado({ paquetes: [paquete('p', 'P', item, extra)] as never })
  const p = (extra: object = {}) => r({ paquete: 'P', fechaDeCompra: '2026-12-15', ...extra })
  const primera = { validityStartsOnFirstClass: true }

  it.each([
    ['clases', {}, 'clase', 'cuántas clases', 'clases', 'vacías las clases', 'por clase'],
    ['citas', { product: facial }, 'cita', 'cuántos créditos', 'créditos', 'vacíos los créditos', 'por producto'],
    [
      'una clase y una cita en el mismo renglón',
      conFacial,
      'clase o cita',
      'cuántos créditos',
      'créditos',
      'vacíos los créditos',
      'por producto',
    ],
  ])('%s', (_caso, item, reserva, cuantas, unidad, vacias, cuentas) => {
    const ilimitado = { ...item, unlimited: true }
    expect(uno(p(), con(item)).error).toBe(`Escribe ${cuantas} le quedan (de 0 a 8)`)
    expect(uno(p({ quedan: '5' }), con(item, primera)).error).toBe(`Ya usó ${unidad}: escribe cuándo vence`)
    expect(uno(p({ quedan: '5' }), con(ilimitado)).error).toBe(`Es ilimitado: deja ${vacias} que le quedan`)
    expect(uno(p(), con(ilimitado, primera)).avisos[0].texto).toBe(
      `¿Todavía no toma su primera ${reserva}? Si ya empezó, escribe cuándo vence`,
    )
    const dos = paquete('p', 'P', item)
    dos.items.push({ ...dos.items[0], id: 'x', productId: 'otro' })
    expect(uno(p(), estado({ paquetes: [dos] as never })).error).toContain(`lleva cuentas separadas ${cuentas} y todavía`)
  })

  it('un paquete que hoy no se puede usar lo dice con su palabra, y la respuesta lleva los tipos', () => {
    const apagado = { product: { ...facial, allowCreditRedemption: false } }
    const d = uno(p({ quedan: '5' }), con(apagado))
    expect(d.avisos).toEqual([{ codigo: 'NO_SE_PUEDE_USAR', texto: 'Hoy ninguna cita acepta este paquete: no podría reservar con él' }])
    expect(d.paquete!.productTypes).toEqual(['APPOINTMENTS_SERVICE'])
  })
})

describe('de quién es', () => {
  it.each(['+5215512345678', '55 1234-5678', '(55) 12345678', '+52 55 1234 5678'])('%s es la misma persona', telefono => {
    const d = uno(ocho({ telefono }), estado({ fichas: [ficha('c1', 'Ana', 'López', '5512345678')] }))
    expect(d).toMatchObject({ estado: 'LISTA', clienta: 'EXISTE', customerId: 'c1', persona: '+525512345678' })
  })
  it('sin nombre, sin teléfono o con un correo mal escrito: error', () => {
    expect(uno(ocho({ nombre: ' ' })).error).toMatch(/Falta el nombre/)
    expect(uno(ocho({ telefono: '12345' })).error).toMatch(/12345/)
    expect(uno(ocho({ correo: 'ana@' })).error).toMatch(/ana@/)
  })
  it('una celda larguísima es error de SU renglón', () => {
    expect(uno(ocho({ apellidos: 'x'.repeat(121) })).error).toMatch(/120/)
  })
  it('el teléfono ya es de otra persona: error con su nombre', () => {
    expect(uno(ocho(), estado({ fichas: [ficha('c1', 'Luisa', 'Pérez', '5512345678')] })).error).toMatch(/Luisa Pérez/)
    expect(uno(ocho(), estado({ fichas: [ficha('c1', 'Ana', 'Gómez', '5512345678')] })).error).toMatch(/Ana Gómez/)
  })
  it('se parece pero no es igual (dos hermanas, un nombre incompleto, otro correo): se pregunta', () => {
    const e = (f: ReturnType<typeof ficha>) => estado({ fichas: [f] })
    expect(codigos(uno(ocho({ nombre: 'Ana Sofía' }), e(ficha('c1', 'Ana María', 'López', '5512345678'))))).toEqual(['OTROS_DATOS'])
    expect(codigos(uno(ocho(), e(ficha('c1', 'Ana', null, '5512345678'))))).toEqual(['OTROS_DATOS'])
    expect(codigos(uno(ocho({ correo: 'a@x.com' }), e(ficha('c1', 'ANA', 'Lopez', '5512345678', 'b@x.com'))))).toEqual(['OTROS_DATOS'])
    expect(codigos(uno(ocho(), e(ficha('c1', 'Ana López', null, '5512345678'))))).toEqual([])
  })
  it('dos fichas con ese teléfono: error', () => {
    const e = estado({ fichas: [ficha('c1', 'Ana', 'López', '5512345678'), ficha('c2', 'Ana', 'López', '+525512345678')] })
    expect(uno(ocho(), e).error).toMatch(/dos fichas/)
  })
  it('el correo es de una ficha con otro teléfono, o sin teléfono: error', () => {
    for (const phone of ['5587654321', null])
      expect(uno(ocho({ correo: 'ANA@x.com' }), estado({ fichas: [ficha('c1', 'Ana', 'López', phone, 'ana@x.com')] })).error).toMatch(
        /Ese correo/,
      )
  })
  it('otra ficha con el mismo nombre y otro teléfono: se pregunta', () => {
    const d = uno(ocho(), estado({ fichas: [ficha('c1', 'ANA', 'Lopez', '5587654321')] }))
    expect(d).toMatchObject({ estado: 'POR_REVISAR', clienta: 'NUEVA', customerId: null })
    expect(codigos(d)).toEqual(['MISMO_NOMBRE'])
  })
})

describe('entre renglones del mismo archivo', () => {
  it('dos paquetes distintos de una persona nueva: los dos listos y de la misma persona', () => {
    const [a, b] = decidir([ocho(), r({ paquete: 'Membresía Ilimitada', fechaDeCompra: '15/12/2026' })], estado())
    expect([a.estado, b.estado]).toEqual(['LISTA', 'LISTA'])
    expect(a.persona).toBe(b.persona)
  })
  it('el mismo paquete comprado dos días distintos: los dos listos', () => {
    expect(decidir([ocho(), ocho({ fechaDeCompra: '20/12/2026', quedan: '8' })], estado()).map(d => d.estado)).toEqual(['LISTA', 'LISTA'])
  })
  it('dos renglones iguales: entra el primero y el segundo es error que dice cuál', () => {
    const primero = ocho()
    const [a, b] = decidir([primero, ocho({ telefono: '55 1234 5678', fechaDeCompra: '15/12/2026' })], estado())
    expect(a.estado).toBe('LISTA')
    expect(b.error).toMatch(new RegExp(`renglón ${primero.fila}`))
  })
  it('mismo teléfono con otro nombre u otro correo, o mismo correo con otro teléfono: error en los dos', () => {
    for (const par of [
      [ocho(), ocho({ nombre: 'Eva', quedan: '4' })],
      [ocho({ correo: 'a@x.com' }), ocho({ correo: 'b@x.com', quedan: '4' })],
      [ocho({ correo: 'a@x.com' }), ocho({ correo: 'A@x.com', telefono: '5587654321', nombre: 'Eva' })],
    ])
      expect(decidir(par, estado()).map(d => d.estado)).toEqual(['ERROR', 'ERROR'])
  })
  it('mismo nombre con otro teléfono: los dos se preguntan', () => {
    expect(decidir([ocho(), ocho({ telefono: '5587654321' })], estado()).map(codigos)).toEqual([['MISMO_NOMBRE'], ['MISMO_NOMBRE']])
  })
  it('más de 20 renglones de una persona: error', () => {
    const muchos = Array.from({ length: 21 }, (_, i) => ocho({ fechaDeCompra: `${i + 1}/12/2026` }))
    expect(decidir(muchos, estado()).every(d => d.estado === 'ERROR')).toBe(true)
  })
})

describe('el paquete', () => {
  it('no existe, hay dos con ese nombre, o hay fecha sin paquete: error', () => {
    expect(uno(ocho({ paquete: '9 CLASES' })).error).toMatch(/9 CLASES/)
    expect(uno(ocho(), estado({ paquetes: [OCHO, { ...OCHO, id: 'otro' }] as never })).error).toMatch(/dos paquetes/)
    expect(uno(ocho({ paquete: undefined })).error).toMatch(/Falta el paquete/)
  })
  it('uno apagado sí entra; uno cuyas clases ya no se pueden usar se pregunta', () => {
    expect(uno(ocho(), estado({ paquetes: [{ ...OCHO, active: false }] as never })).estado).toBe('LISTA')
    const sinUso = paquete('p8', '8 CLASES', { product: clase({ allowCreditRedemption: false }) })
    expect(codigos(uno(ocho(), estado({ paquetes: [sinUso] as never })))).toEqual(['NO_SE_PUEDE_USAR'])
  })
  it('trae nota: se pregunta con la nota a la vista, también si el paquete ya venció', () => {
    const d = uno(ocho({ nota: 'Es de 10, puse el más parecido' }))
    expect(d.avisos).toEqual([{ codigo: 'NOTA', texto: 'Es de 10, puse el más parecido' }])
    expect(codigos(uno(ocho({ fechaDeCompra: '1/10/2026', nota: 'le extendimos' })))).toEqual(['NOTA'])
  })
})

describe('un paquete para varias clases (hz:cf6cbc51:D5)', () => {
  /** La huella de Ana si su paquete sirve para Yoga y además para esas. */
  const huella = (...otras: string[]) => {
    const alsoCovers = otras.map(productId => ({ productId, product: clase() }))
    return uno(ocho(), estado({ paquetes: [paquete('p8', '8 CLASES', { alsoCovers })] as never })).huella
  }

  it('un paquete normal conserva la huella que tenía antes: una vista previa abierta al publicar sigue guardando', () =>
    expect(huella()).toBe('d23e95c9443ec9a45a510a5af31e1e9ad020dfaf30af26361fe8dfefc476733d'))

  it('agregar o quitar una clase cambia la huella; el orden en que las devuelve la base, no', () => {
    expect(huella('yin', 'vinyasa')).toBe(huella('vinyasa', 'yin'))
    expect(new Set([huella(), huella('yin'), huella('yin', 'vinyasa')]).size).toBe(3)
  })
})

describe('lo que ya entró', () => {
  const ana = ficha('c1', 'Ana', 'López', '5512345678')
  const compra = {
    id: 'k1',
    creditPackId: 'p8',
    customerId: 'c1',
    expiresAt: new Date('2027-01-15T05:59:59.999Z'),
    paquete: '8 CLASES',
    vigente: true,
    importada: true,
  }

  it('una llave que ya existe es YA_ESTABA aunque no quede ficha ni paquete', () => {
    const { llave } = uno(ocho())
    expect(llave).toMatch(/^importado:[0-9a-f]{40}$/)
    const d = uno(ocho({ nota: 'x' }), estado({ paquetes: [], llavesUsadas: new Set([llave!]) }))
    expect(d).toMatchObject({ estado: 'YA_ESTABA', avisos: [], compra: null })
  })
  it('la llave no cambia por cómo se escribió; sí por el día, las clases o el vencimiento', () => {
    const base = uno(ocho()).llave
    expect(
      uno(
        ocho({
          telefono: '+52 1 55 1234 5678',
          paquete: ' 8  clases',
          fechaDeCompra: '15/12/2026',
          nombre: ' ANA',
          apellidos: 'lopez',
          quedan: '05',
        }),
      ).llave,
    ).toBe(base)
    for (const otro of [{ fechaDeCompra: '14/12/2026' }, { quedan: '4' }, { vence: '31/01/2027' }])
      expect(uno(ocho(otro)).llave).not.toBe(base)
  })
  it('el paquete de otra persona con el mismo teléfono no pasa por «ya estaba»', () => {
    const llavesUsadas = new Set([uno(ocho()).llave!])
    const d = uno(ocho({ nombre: 'Sofía' }), estado({ fichas: [ana], llavesUsadas }))
    expect(d.error).toMatch(/ya es de «Ana López»/)
  })
  it('dos iguales y el archivo se vuelve a subir: la segunda sigue siendo error', () => {
    const llavesUsadas = new Set([uno(ocho()).llave!])
    expect(decidir([ocho(), ocho()], estado({ fichas: [ana], llavesUsadas })).map(d => d.estado)).toEqual(['YA_ESTABA', 'ERROR'])
  })
  it('corregir el paquete, o algo ya agotado o devuelto: se pregunta', () => {
    const importada = { ...compra, vigente: false, importada: true, expiresAt: null }
    const e = estado({ fichas: [ana], compras: [importada] })
    for (const renglon of [ocho(), r({ paquete: 'Membresía Ilimitada', fechaDeCompra: '15/12/2026' })])
      expect(uno(renglon, e).avisos).toEqual([{ codigo: 'YA_TIENE_PAQUETE', texto: 'Ya se le importó 8 CLASES. ¿Le das otro?' }])
  })
  it('un paquete agotado que se vendió aquí no estorba', () => {
    const vendida = { ...compra, vigente: false, importada: false }
    expect(uno(ocho(), estado({ fichas: [ana], compras: [vendida] })).estado).toBe('LISTA')
  })
  it('vencido o sin clases, y la clienta ya está: YA_ESTABA y dice por qué no entró el paquete', () => {
    const e = estado({ fichas: [ana] })
    expect(uno(ocho({ fechaDeCompra: '1/10/2026', nota: 'x' }), e)).toMatchObject({
      estado: 'YA_ESTABA',
      sinPaquete: 'VENCIDO',
      avisos: [{ codigo: 'NOTA', texto: 'x' }], // la nota se sigue viendo (código r1 #1)
    })
    expect(uno(ocho({ quedan: '0' }), e)).toMatchObject({ estado: 'YA_ESTABA', sinPaquete: 'SIN_CLASES' })
  })
  it('le corrigen el teléfono y el bueno ya tenía ficha: pregunta por la otra ficha con su nombre (código r1 #2)', () => {
    const e = estado({ fichas: [ana, ficha('c9', 'Ana', 'López', '+525500000009')] })
    expect(uno(ocho(), e).avisos).toEqual([
      {
        codigo: 'MISMO_NOMBRE',
        texto: 'Hay otra ficha de «Ana López», con el teléfono +525500000009. Acéptalo sólo si este paquete no está ya en ésa',
      },
    ])
  })
  it('su ficha nació en línea y no tiene nombre: se pregunta, no es error (código r1 #3)', () => {
    const sinNombre = { ...ficha('c1', '', null, '5512345678', 'ana@correo.mx'), firstName: null }
    expect(uno(ocho(), estado({ fichas: [sinNombre] as never }))).toMatchObject({
      estado: 'POR_REVISAR',
      customerId: 'c1',
      avisos: [{ codigo: 'OTROS_DATOS', texto: 'Su ficha no tiene nombre (ana@correo.mx). ¿Es la misma persona?' }],
    })
  })
  it('el correo es de una ficha sin teléfono: dice qué hacer', () => {
    const e = estado({ fichas: [ficha('c1', 'Ana', 'López', null, 'ana@correo.mx')] })
    expect(uno(ocho({ correo: 'ana@correo.mx' }), e).error).toBe(
      'Ese correo es de «Ana López», que no tiene teléfono: agrégaselo en su ficha y vuelve a revisar',
    )
  })
  it.each([
    [null, /^El correo ana@correo.mx ya está en una ficha sin nombre ni teléfono/],
    ['+525500000009', /^El correo ana@correo.mx ya está en una ficha sin nombre, que tiene otro teléfono/],
  ])('el correo es de una ficha sin nombre (teléfono %s): dice cuál, sin comillas vacías (código r2 #3)', (telefono, texto) => {
    const sinNombre = { ...ficha('c1', '', null, telefono, 'ana@correo.mx'), firstName: null }
    expect(uno(ocho({ correo: 'ana@correo.mx' }), estado({ fichas: [sinNombre] as never })).error).toMatch(texto)
  })
  it.each([null, 'Ana'])(
    'la persona ya tiene ficha con su teléfono y su correo está en otra (nombre: %s): la salida es quitar el correo del renglón (código r3 #2)',
    nombre => {
      const otra = { ...ficha('c9', 'Ana', 'López', null, 'ana@correo.mx'), firstName: nombre }
      const e = estado({ fichas: [ana, otra] as never })
      expect(uno(ocho({ correo: 'ana@correo.mx' }), e).error).toBe(
        'El correo ana@correo.mx está en otra ficha de Clientes. Borra el correo de este renglón y vuelve a subir el archivo',
      )
      expect(uno(ocho(), e).error).toBeUndefined()
    },
  )
  it('una tocaya nueva en el mismo archivo: se pregunta en las dos desde la vista previa (código r2 #4)', () => {
    const e = estado({ fichas: [ana] })
    expect(decidir([ocho({ telefono: '5587654321' }), ocho()], e).map(codigos)).toEqual([['MISMO_NOMBRE'], ['MISMO_NOMBRE']])
  })
  it('«Vence el» que no se entiende no pasa por «ya estaba» (código r1 #4)', () => {
    const llavesUsadas = new Set([uno(ocho()).llave!])
    expect(uno(ocho({ vence: '31 de enero' }), estado({ fichas: [ana], llavesUsadas })).error).toMatch(/31 de enero/)
  })
  it('dos homónimas nuevas: la huella es la misma con el archivo completo que con una sola', () => {
    const [a, b] = [ocho(), ocho({ telefono: '5587654321' })]
    expect(decidir([a, b], estado()).map(d => d.huella)).toEqual([uno(a).huella, uno(b).huella])
  })
  it('si alguien edita la ficha que se enseñó en el aviso, cambia la huella', () => {
    const con = (apellidos: string) =>
      uno(ocho({ nombre: 'Ana Sofía' }), estado({ fichas: [ficha('c1', 'Ana', apellidos, '5512345678')] })).huella
    expect(con('López Ruiz')).not.toBe(con('López Paz'))
  })
  it('sucursal con las ventas apagadas: error desde la vista previa, y sin paquete sí entra', () => {
    expect(uno(ocho(), estado({ vende: false })).error).toMatch(/no está habilitada para registrar ventas/)
    expect(uno(r(), estado({ vende: false })).estado).toBe('LISTA')
  })
  it('corregir las clases de una que ya entró: se pregunta, no se duplica sola', () => {
    const d = uno(ocho({ quedan: '4' }), estado({ fichas: [ana], compras: [compra] }))
    expect(codigos(d)).toEqual(['YA_TIENE_PAQUETE'])
    expect(d.avisos[0].texto).toBe('Ya tiene 8 CLASES, vence el 14/01/2027')
  })
  it('si cambia la compra que motivó el aviso, cambia la huella', () => {
    const con = (extra: object) => uno(ocho({ quedan: '4' }), estado({ fichas: [ana], compras: [{ ...compra, ...extra }] })).huella
    expect(con({})).toBe(con({}))
    expect(con({ id: 'k2' })).not.toBe(con({}))
  })
  it('la huella cambia si cambian los días, el contenido del paquete o la ficha', () => {
    const base = uno(ocho()).huella
    expect(uno(ocho(), estado({ paquetes: [{ ...OCHO, validityDays: 60 }] as never })).huella).not.toBe(base)
    expect(uno(ocho(), estado({ paquetes: [paquete('p8', '8 CLASES', { productId: 'otra' })] as never })).huella).not.toBe(base)
    expect(uno(ocho(), estado({ fichas: [ana] })).huella).not.toBe(base)
  })
  it('sólo la clienta, sin paquete: nueva entra, la que ya existe YA_ESTABA', () => {
    expect(uno(r())).toMatchObject({ estado: 'LISTA', clienta: 'NUEVA', paquete: null, llave: null })
    expect(uno(r(), estado({ fichas: [ana] })).estado).toBe('YA_ESTABA')
  })
})

it('esImportada mira el prefijo de la llave', () => {
  expect([null, 'abc', 'importado:1'].map(deliveryKey => esImportada({ deliveryKey }))).toEqual([false, false, true])
})
