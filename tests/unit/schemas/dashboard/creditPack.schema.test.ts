import {
  adjustBodySchema,
  createCreditPackSchema,
  updateCreditPackSchema,
  retirePackInFolioSchema,
  publicCheckoutSchema,
  purchasesQuerySchema,
  transactionsQuerySchema,
  CREDIT_PACK_BADGE_ICONS,
} from '../../../../src/schemas/dashboard/creditPack.schema'

// «A la venta» del DASHBOARD manda PATCH {active}. Zod descartaba `active` en silencio
// (200 sin guardar). El body que llega al servicio debe conservarlo.
describe('updateCreditPackSchema.active', () => {
  const parse = (body: unknown) => updateCreditPackSchema.parse({ params: { packId: 'p1' }, body }).body

  it.each([false, true])('conserva active=%s', active => {
    expect(parse({ active })).toEqual({ active })
  })

  it('rechaza un active que no es booleano', () => {
    expect(() => parse({ active: 'no' })).toThrow()
  })
})

// hz:00e03653:D11: el alta del POS también manda `active`; aquí zod lo tiraba y el paquete «apagado» nacía a la venta.
describe('createCreditPackSchema.active', () => {
  const alta = (extra: object) =>
    createCreditPackSchema.parse({ body: { name: 'Pack', price: 600, items: [{ productId: 'p1', quantity: 1 }], ...extra } }).body

  it.each([false, true])('conserva active=%s', active => {
    expect(alta({ active }).active).toBe(active)
  })

  it('sin el campo no lo agrega (el panel no lo manda y el paquete nace a la venta)', () => {
    expect('active' in alta({})).toBe(false)
  })

  it('rechaza un active que no es booleano', () => {
    expect(() => alta({ active: 'no' })).toThrow()
  })
})

// D679: un renglón Ilimitado no trae cantidad (la pone el servidor); uno normal sin cantidad lo rechaza el servicio.
describe('renglón Ilimitado (D679)', () => {
  const alta = (items: unknown) =>
    createCreditPackSchema.parse({ body: { name: 'Ilimitado', price: 2500, validityDays: 30, items } }).body.items

  it('acepta renglón con unlimited sin quantity', () => {
    expect(alta([{ productId: 'p1', unlimited: true }])).toEqual([{ productId: 'p1', unlimited: true }])
    expect(
      updateCreditPackSchema.parse({ params: { packId: 'x' }, body: { items: [{ productId: 'p1', unlimited: true }] } }).body.items,
    ).toEqual([{ productId: 'p1', unlimited: true }])
  })

  it('una cantidad de 0 sigue siendo inválida, con su texto', () => {
    expect(() => alta([{ productId: 'p1', quantity: 0 }])).toThrow('La cantidad debe ser mayor a 0')
  })

  it('unlimited que no es booleano se rechaza', () => {
    expect(() => alta([{ productId: 'p1', unlimited: 'si' }])).toThrow()
  })
})

// hz:cf6cbc51:D5: un renglón para varias clases. Sin declarar la llave, Zod la borraba; y ausente (la tablet vieja) no es lo mismo que `[]`.
describe('renglón para varias clases (alsoProductIds)', () => {
  const deAlta = (items: unknown) => createCreditPackSchema.parse({ body: { name: 'Paquete', price: 100, items } }).body.items
  const deCambio = (items: unknown) => updateCreditPackSchema.parse({ params: { packId: 'p1' }, body: { items } }).body.items

  it.each([
    ['crear', deAlta],
    ['editar', deCambio],
  ])('%s: la lista llega completa, la vacía se queda y la ausente no aparece', (_que, leer) => {
    const items = [
      { productId: 'hatha', quantity: 8, alsoProductIds: ['yin', 'vinyasa'] },
      { productId: 'masaje', quantity: 1, alsoProductIds: [] },
      { productId: 'facial', quantity: 1 },
    ]
    expect(leer(items)).toStrictEqual(items)
    expect(() => leer([{ productId: 'hatha', quantity: 8, alsoProductIds: [''] }])).toThrow('El producto es requerido')
    expect(() => leer([{ productId: 'hatha', quantity: 8, alsoProductIds: 'yin' }])).toThrow()
  })
})

// hz:433063d4:D18: el alta de un paquete no tiene tope de servicios; lo que se vende se tiene que poder retirar y devolver.
describe('las clases que vio la hoja (clasesVistas)', () => {
  const retirar = (n: number) =>
    retirePackInFolioSchema.safeParse({
      body: {
        idempotencyKey: 'llave-de-prueba',
        clasesVistas: Array.from({ length: n }, (_, i) => ({ productId: `p${i}`, restantes: 1 })),
        movimientosVistos: 0,
        faltanteVistoCents: null,
      },
    }).success

  it('un paquete de más de 500 servicios pasa; el tope es 10,000', () => {
    expect([501, 10_000, 10_001].map(retirar)).toEqual([true, true, false])
  })
})

// Destacado del paquete: etiqueta (1–40) e ícono de una lista fija.
describe('destacado del paquete (badgeText / badgeIcon)', () => {
  const items = [{ productId: 'p1', quantity: 10 }]
  const alta = (extra: Record<string, unknown>) =>
    createCreditPackSchema.parse({ body: { name: 'Paquete', price: 100, items, ...extra } }).body
  const cambio = (body: Record<string, unknown>) => updateCreditPackSchema.parse({ params: { packId: 'p1' }, body }).body

  it('la lista de íconos es la acordada', () => {
    expect([...CREDIT_PACK_BADGE_ICONS]).toEqual(['star', 'tag', 'flame', 'heart', 'sparkles', 'trophy'])
  })

  it('acepta texto e ícono', () => {
    expect(alta({ badgeText: 'Más popular', badgeIcon: 'star' })).toMatchObject({ badgeText: 'Más popular', badgeIcon: 'star' })
  })

  it('rechaza más de 40 caracteres', () => {
    expect(() => alta({ badgeText: 'x'.repeat(41) })).toThrow('La etiqueta es de máximo 40 caracteres')
  })

  it('rechaza un ícono que no está en la lista', () => {
    expect(() => alta({ badgeText: 'Hola', badgeIcon: 'rocket' })).toThrow('Ícono no válido')
  })

  it('rechaza un ícono sin texto', () => {
    expect(() => alta({ badgeIcon: 'star' })).toThrow('Escribe la etiqueta del destacado')
    expect(() => alta({ badgeText: '   ', badgeIcon: 'star' })).toThrow('Escribe la etiqueta del destacado')
  })

  it('un texto vacío queda null', () => {
    expect(alta({ badgeText: '' }).badgeText).toBeNull()
    expect(alta({ badgeText: '   ' }).badgeText).toBeNull()
  })

  it('el cambio acepta quitar el destacado con null', () => {
    expect(cambio({ badgeText: null, badgeIcon: null })).toEqual({ badgeText: null, badgeIcon: null })
  })

  it('un cambio sin esas llaves no las agrega', () => {
    expect(cambio({ name: 'Otro' })).toEqual({ name: 'Otro' })
  })
})

// hz:79185340:D6: el interruptor «Contar los días desde la primera clase reservada» y lo que la página enseñó antes de cobrar.
describe('vigencia desde la primera clase (hz:79185340:D6)', () => {
  const alta = (extra: Record<string, unknown>) =>
    createCreditPackSchema.parse({ body: { name: '10 clases', price: 1000, items: [{ productId: 'p1', quantity: 10 }], ...extra } }).body
  const cambio = (body: Record<string, unknown>) => updateCreditPackSchema.parse({ params: { packId: 'p1' }, body }).body

  it('el alta y el cambio conservan el interruptor', () => {
    expect(alta({ validityDays: 30, validityStartsOnFirstClass: true })).toMatchObject({ validityStartsOnFirstClass: true })
    expect(cambio({ validityStartsOnFirstClass: false })).toEqual({ validityStartsOnFirstClass: false })
  })

  it('sin el campo no lo agrega (un cliente viejo no lo cambia)', () => {
    expect(cambio({ name: 'Otro' })).toEqual({ name: 'Otro' })
    expect(alta({ validityDays: 30 })).not.toHaveProperty('validityStartsOnFirstClass')
  })

  it('un interruptor que no es sí o no se rechaza, en español', () => {
    expect(() => cambio({ validityStartsOnFirstClass: 'si' })).toThrow('La vigencia desde la primera clase o cita debe ser sí o no')
  })

  describe('lo que la página enseñó (shown)', () => {
    const comprar = (shown: unknown) =>
      publicCheckoutSchema.parse({
        params: { venueSlug: 'estudio', packId: 'p1' },
        body: { phone: '+525511111111', successUrl: 'https://x/ok', cancelUrl: 'https://x/no', shown },
      }).body

    it('lo acepta completo y también sin startsOnFirstClass (widget anterior)', () => {
      expect(comprar({ priceCents: 100000, validityDays: 30, startsOnFirstClass: true }).shown).toEqual({
        priceCents: 100000,
        validityDays: 30,
        startsOnFirstClass: true,
      })
      expect(comprar({ priceCents: 100000, validityDays: null }).shown).toEqual({ priceCents: 100000, validityDays: null })
      // hz:cf6cbc51:D5: la versión que venía en la lista llega completa al cotejo.
      const conVersion = { priceCents: 100000, validityDays: 30, version: '6f72ae448a36eb36' }
      expect(comprar(conVersion).shown).toEqual(conVersion)
      expect(comprar(undefined).shown).toBeUndefined()
    })

    it.each([
      ['startsOnFirstClass que no es sí o no', { priceCents: 100000, validityDays: 30, startsOnFirstClass: 'si' }],
      ['sin precio', { validityDays: 30 }],
      ['precio con decimales', { priceCents: 1000.5, validityDays: 30 }],
      ['no es un objeto', 'basura'],
      ['version que no es texto', { priceCents: 100000, validityDays: 30, version: 7 }],
      ['version larguísima', { priceCents: 100000, validityDays: 30, version: 'x'.repeat(65) }],
    ])('mal formado (%s) → se rechaza', (_que, shown) => {
      expect(() => comprar(shown)).toThrow()
    })
  })
})

describe('ajustar un saldo a mano: la cantidad (hz:16b4e757:D3)', () => {
  const ajustar = (quantity: number) => adjustBodySchema.safeParse({ body: { quantity, reason: 'Cortesía' } })

  it.each([1, -1, 99_999, -99_999])('%s se acepta', quantity => {
    expect(ajustar(quantity).success).toBe(true)
  })

  // Contestaba 500 (no cabe en la columna), y un 500 no dice si el ajuste entró: el panel lo dejaría «sin confirmar» sin poder terminarlo.
  it.each([100_000, -100_000, 2_147_483_647, 7_501_234_567_890])('%s se rechaza y dice por qué', quantity => {
    expect(ajustar(quantity).error?.issues[0].message).toBe('La cantidad no puede pasar de 99,999')
  })
})

// hz:c417f868:D1: varios estados separados por coma; uno solo (el panel de antes) sigue sirviendo igual.
describe('purchasesQuerySchema', () => {
  const parse = (query: unknown) => purchasesQuerySchema.parse({ query }).query

  it.each([
    ['ACTIVE', ['ACTIVE']],
    ['ACTIVE,EXPIRED', ['ACTIVE', 'EXPIRED']],
    [undefined, undefined],
  ])('status=%s', (status, esperado) => {
    expect(parse({ status }).status).toEqual(esperado)
  })

  it.each(['OTRO', 'ACTIVE,OTRO', 'ACTIVE,', ''])('rechaza status=«%s»', status => {
    expect(() => parse({ status })).toThrow()
  })

  it('deja pasar la búsqueda y sigue topando la página en 100', () => {
    expect(parse({ search: 'ana' })).toEqual({ search: 'ana', page: 1, limit: 20 })
    expect(() => parse({ limit: 200 })).toThrow()
  })
})

// hz:bc31488e:D1: lo mismo en Transacciones, con los tipos de movimiento.
describe('transactionsQuerySchema', () => {
  const parse = (query: unknown) => transactionsQuerySchema.parse({ query }).query

  it.each([
    ['REDEEM', ['REDEEM']],
    ['REDEEM,ADJUST', ['REDEEM', 'ADJUST']],
    [undefined, undefined],
  ])('type=%s', (type, esperado) => {
    expect(parse({ type }).type).toEqual(esperado)
  })

  it.each(['OTRO', 'REDEEM,OTRO', 'REDEEM,', ''])('rechaza type=«%s»', type => {
    expect(() => parse({ type })).toThrow()
  })

  it('deja pasar la búsqueda y sigue topando la página en 100', () => {
    expect(parse({ search: 'ana' })).toEqual({ search: 'ana', page: 1, limit: 20 })
    expect(() => parse({ limit: 200 })).toThrow()
  })
})

// hz:0f02ba7c:D10: una dirección de regreso que no sirve se cambia por la página general; nunca impide la compra.
it.each([[{}], [{ successUrl: '/gracias', cancelUrl: '' }], [{ successUrl: null, cancelUrl: 7 }]])(
  'la compra pasa con las direcciones de regreso %j',
  regreso => {
    const pedido = { params: { venueSlug: 'estudio', packId: 'p1' }, body: { phone: '+525511111111', ...regreso } }
    expect(publicCheckoutSchema.safeParse(pedido).success).toBe(true)
  },
)
