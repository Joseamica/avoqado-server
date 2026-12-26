import { buildPaymentBreakdown } from '@/services/dashboard/shift.dashboard.service'

/**
 * El corte del dashboard colapsaba TODO a dos cubetas — `payment.method === 'CASH' ? 'CASH' : 'CARD'` —
 * así que el dueño no veía débito contra crédito aunque la base sí lo guarda por separado, y
 * transferencias / "otro" se pintaban como tarjeta.
 *
 * 🔴 El cambio de una línea (agrupar por el método real) NO era seguro: el denominador de los
 * porcentajes por marca era `paymentMethodMap.get('CARD')`. Al desaparecer esa llave el
 * denominador caía a 1 y una venta VISA de $1,000 se pintaba como 100000%. Ese es el test que
 * más importa aquí.
 */
const pago = (method: string, amount: number, tip = 0, cardBrand: string | null = null) => ({
  amount,
  tipAmount: tip,
  method,
  cardBrand,
  processorData: null,
})

describe('buildPaymentBreakdown — desglose del corte por método real', () => {
  it('separa débito y crédito en renglones distintos (lo que el dueño pidió ver)', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([
      pago('CREDIT_CARD', 300, 0, 'VISA'),
      pago('DEBIT_CARD', 200, 0, 'MASTERCARD'),
      pago('CASH', 100),
    ])

    const metodos = paymentMethodBreakdown.map(m => m.method)
    expect(metodos).toContain('CREDIT_CARD')
    expect(metodos).toContain('DEBIT_CARD')
    expect(metodos).toContain('CASH')
    expect(paymentMethodBreakdown.find(m => m.method === 'DEBIT_CARD')?.total).toBe(200)
  })

  it('🔴 el porcentaje por marca usa SÓLO tarjetas como denominador (no puede dar 100000%)', () => {
    const { cardBrandBreakdown } = buildPaymentBreakdown([pago('CREDIT_CARD', 1000, 0, 'VISA'), pago('CASH', 500)])

    const visa = cardBrandBreakdown.find(b => b.brand === 'VISA')
    expect(visa?.percentage).toBe(100)
  })

  it('reparte el porcentaje entre marcas de forma que sume 100', () => {
    const { cardBrandBreakdown } = buildPaymentBreakdown([pago('CREDIT_CARD', 750, 0, 'VISA'), pago('DEBIT_CARD', 250, 0, 'MASTERCARD')])

    expect(cardBrandBreakdown.find(b => b.brand === 'VISA')?.percentage).toBe(75)
    expect(cardBrandBreakdown.find(b => b.brand === 'MASTERCARD')?.percentage).toBe(25)
  })

  it('una transferencia NO es tarjeta: ni cuenta como tarjeta ni inventa una marca', () => {
    const { paymentMethodBreakdown, cardBrandBreakdown } = buildPaymentBreakdown([
      pago('BANK_TRANSFER', 400),
      pago('CREDIT_CARD', 600, 0, 'VISA'),
    ])

    expect(paymentMethodBreakdown.find(m => m.method === 'BANK_TRANSFER')?.kind).toBe('OTHER')
    // La transferencia no debe aparecer como marca 'OTHER' junto a VISA.
    expect(cardBrandBreakdown.map(b => b.brand)).toEqual(['VISA'])
    expect(cardBrandBreakdown[0].percentage).toBe(100)
  })

  it('cada renglón trae su kind, para que la UI no adivine por "todo lo que no es efectivo"', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([
      pago('CASH', 100),
      pago('DEBIT_CARD', 100, 0, 'VISA'),
      pago('BANK_TRANSFER', 100),
    ])

    const porMetodo = Object.fromEntries(paymentMethodBreakdown.map(m => [m.method, m.kind]))
    expect(porMetodo.CASH).toBe('CASH')
    expect(porMetodo.DEBIT_CARD).toBe('CARD')
    expect(porMetodo.BANK_TRANSFER).toBe('OTHER')
  })

  it('las propinas se reportan por método real, no revueltas', () => {
    const { paymentMethodBreakdown, totalTips } = buildPaymentBreakdown([pago('CASH', 100, 20), pago('CREDIT_CARD', 200, 30, 'VISA')])

    expect(paymentMethodBreakdown.find(m => m.method === 'CASH')?.tips).toBe(20)
    expect(paymentMethodBreakdown.find(m => m.method === 'CREDIT_CARD')?.tips).toBe(30)
    expect(totalTips).toBe(50)
  })

  it('trae etiqueta en español lista para pintar', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([pago('DEBIT_CARD', 100, 0, 'VISA')])

    expect(paymentMethodBreakdown[0].label).toBe('Tarjeta de débito')
  })

  it('sin pagos no truena ni divide entre cero', () => {
    const { paymentMethodBreakdown, cardBrandBreakdown, totalSales } = buildPaymentBreakdown([])

    expect(paymentMethodBreakdown).toEqual([])
    expect(cardBrandBreakdown).toEqual([])
    expect(totalSales).toBe(0)
  })

  describe('desglose por tipo de pago (el "expande Otros" de Square)', () => {
    it('separa Uber Eats de Terminal BBVA aunque ambos sean method=OTHER', () => {
      // Era el pedido original del founder: "cuánto vendí en Uber Eats o Rappi".
      // Sin esto los dos caían juntos en una sola bolsa "Otro".
      const { paymentMethodBreakdown } = buildPaymentBreakdown([
        { amount: 300, tipAmount: 0, method: 'OTHER', tenderLabel: 'Uber Eats' },
        { amount: 200, tipAmount: 0, method: 'OTHER', tenderLabel: 'Uber Eats' },
        { amount: 100, tipAmount: 0, method: 'OTHER', tenderLabel: 'Terminal BBVA' },
      ] as any)

      const otros = paymentMethodBreakdown.find(r => r.method === 'OTHER')!
      expect(otros.total).toBe(600)
      expect(otros.children).toEqual([
        { label: 'Uber Eats', total: 500, tips: 0, count: 2 },
        { label: 'Terminal BBVA', total: 100, tips: 0, count: 1 },
      ])
    })

    it('lo histórico cae a externalSource cuando no hay tender', () => {
      const { paymentMethodBreakdown } = buildPaymentBreakdown([
        { amount: 250, tipAmount: 0, method: 'OTHER', externalSource: 'Clip' },
      ] as any)

      expect(paymentMethodBreakdown[0].children).toEqual([{ label: 'Clip', total: 250, tips: 0, count: 1 }])
    })

    it('un pago sin etiqueta NO inventa children (efectivo se queda liso)', () => {
      const { paymentMethodBreakdown } = buildPaymentBreakdown([{ amount: 100, tipAmount: 10, method: 'CASH' }] as any)

      expect(paymentMethodBreakdown[0].children).toBeUndefined()
      expect(paymentMethodBreakdown[0].total).toBe(100)
    })

    it('regresión: los totales y filas de siempre NO cambian', () => {
      const { paymentMethodBreakdown, totalSales } = buildPaymentBreakdown([
        { amount: 100, tipAmount: 5, method: 'CASH' },
        { amount: 400, tipAmount: 0, method: 'OTHER', tenderLabel: 'Uber Eats' },
      ] as any)

      expect(totalSales).toBe(500)
      const otros = paymentMethodBreakdown.find(r => r.method === 'OTHER')!
      expect(otros).toMatchObject({ method: 'OTHER', kind: 'OTHER', total: 400, percentage: 80 })
    })
  })
})

describe('buildPaymentBreakdown — tarjetas de regalo (R3, Codex #5 del cierre)', () => {
  it('🔴 la carga de tarjetas no es venta del turno; su dinero sí está en el desglose por método y los % suman 100', () => {
    const r = buildPaymentBreakdown([
      { ...pago('CASH', 1000), order: { items: [{ id: 'oi-gc' }] } },
      { ...pago('CASH', 200), order: { items: [] } },
    ])
    expect(r.totalSales).toBe(200)
    expect(r.paymentMethodBreakdown).toEqual([expect.objectContaining({ method: 'CASH', total: 1200, percentage: 100 })])
  })
})

// hz:801a9cf9:D9: la tarjeta de otra terminal salía con el texto que guarda la app, y un reembolso sin nombre bajaba el total del método
// pero ningún renglón. Que `getShiftById` pase antes por `conNombreDelCobro` lo prueba `nombreDelReembolso.integration.test.ts`.
describe('buildPaymentBreakdown — el nombre de cada forma de pago y sus reembolsos (hz:801a9cf9:D9)', () => {
  const OTRA_TERMINAL = 'Tarjeta (terminal externa)'
  const renglones = (pagos: Record<string, unknown>[], method: string) =>
    buildPaymentBreakdown(pagos.map(p => ({ tipAmount: 0, ...p })) as any).paymentMethodBreakdown.find(r => r.method === method)!

  it('🔴 la tarjeta de otra terminal se llama como en la caja, y su reembolso baja ESE renglón', () => {
    const otro = renglones(
      [
        { amount: 300, method: 'OTHER', externalSource: OTRA_TERMINAL },
        // Como lo deja `conNombreDelCobro`.
        { amount: -100, method: 'OTHER', tenderLabel: 'Tarjeta (otra terminal)' },
        { amount: 80, method: 'OTHER', tenderLabel: 'Uber Eats' },
      ],
      'OTHER',
    )
    expect(otro.total).toBe(280)
    expect(otro.children).toEqual([
      { label: 'Tarjeta (otra terminal)', total: 200, tips: 0, count: 2 },
      { label: 'Uber Eats', total: 80, tips: 0, count: 1 },
    ])
  })

  it.each([
    ['BANK_TRANSFER', 'Transferencia', 'Transferencia'],
    ['OTHER', 'Otro', 'Otro'],
    ['OTHER', undefined, 'Otro'],
  ])('🔴 %s sin catálogo (%s): el reembolso sin nombre baja el renglón «%s»', (method, externalSource, label) => {
    const fila = renglones(
      [
        { amount: 500, tipAmount: 50, method, externalSource },
        { amount: -200, tipAmount: -20, method },
      ],
      method,
    )
    expect(fila).toMatchObject({ total: 300, tips: 30, children: [{ label, total: 300, tips: 30, count: 2 }] })
  })

  // Codex r2 #1 y #2: el reembolso trae el `externalSource` de su cobro (`conNombreDelCobro`), así que los dos se nombran igual.
  it('🔴 una cartera digital con el código de una app: el cobro y su reembolso caen en UN renglón, con el nombre de la caja', () => {
    const cartera = renglones(
      [
        { amount: 100, method: 'DIGITAL_WALLET', externalSource: 'RAPPI' },
        { amount: -40, method: 'DIGITAL_WALLET', externalSource: 'RAPPI' },
      ],
      'DIGITAL_WALLET',
    )
    expect(cartera.children).toEqual([{ label: 'Rappi', total: 60, tips: 0, count: 2 }])
  })

  it('🔴 una marca interna (`DASHBOARD_MANUAL`) nunca es el nombre de un renglón', () => {
    const otro = renglones([{ amount: -40, method: 'OTHER', externalSource: 'DASHBOARD_MANUAL' }], 'OTHER')
    expect(otro.children).toEqual([{ label: 'Otro', total: -40, tips: 0, count: 1 }])
  })

  // Codex r3: la regla del corte sólo nombra lo que no es efectivo ni tarjeta, y un proveedor puede llamarse como sea.
  it('🔴 «constructor» es un texto libre como cualquier otro', () => {
    const otro = renglones([{ amount: 100, method: 'OTHER', externalSource: 'constructor' }], 'OTHER')
    expect(otro.children).toEqual([{ label: 'constructor', total: 100, tips: 0, count: 1 }])
  })

  it.each(['CASH', 'CREDIT_CARD', 'DEBIT_CARD'])(
    '🔴 %s conserva el texto de su cobro tal cual: no junta «UBER_EATS» con «Uber Eats»',
    method => {
      const fila = renglones(
        [
          { amount: 100, method, externalSource: 'UBER_EATS' },
          { amount: 40, method, externalSource: 'Uber Eats' },
        ],
        method,
      )
      expect(fila.children).toEqual([
        { label: 'UBER_EATS', total: 100, tips: 0, count: 1 },
        { label: 'Uber Eats', total: 40, tips: 0, count: 1 },
      ])
    },
  )

  it('🔴 un cobro con texto libre: los renglones siguen sumando el total de su método', () => {
    const otro = renglones(
      [
        { amount: 250, method: 'OTHER', externalSource: 'Clip' },
        { amount: -50, method: 'OTHER' },
      ],
      'OTHER',
    )
    expect(otro.children).toEqual([
      { label: 'Clip', total: 250, tips: 0, count: 1 },
      { label: 'Otro', total: -50, tips: 0, count: 1 },
    ])
    expect(otro.children!.reduce((s, h) => s + h.total, 0)).toBe(otro.total)
  })

  it.each(['CASH', 'CREDIT_CARD', 'DEBIT_CARD'])('%s no cambia: su reembolso sin nombre no inventa renglones', method => {
    const fila = renglones(
      [
        { amount: 100, method },
        { amount: -40, method },
      ],
      method,
    )
    expect(fila.total).toBe(60)
    expect(fila.children).toBeUndefined()
  })
})

// hz:801a9cf9:D10: la lista de marcas era una sola para todas las tarjetas, y el panel la pintaba igual bajo Crédito y bajo Débito
// («Débito $35» con «VISA $724» debajo).
describe('buildPaymentBreakdown — los renglones de cada método suman SU método (hz:801a9cf9:D10)', () => {
  const suma = (hijos: Array<{ total: number }>) => hijos.reduce((s, h) => s + h.total, 0)

  it('🔴 cada tarjeta trae sus propias marcas, con su % contra ESE método', () => {
    const { paymentMethodBreakdown, cardBrandBreakdown } = buildPaymentBreakdown([
      pago('CREDIT_CARD', 700, 0, 'VISA'),
      pago('CREDIT_CARD', 300, 0, 'MASTERCARD'),
      pago('DEBIT_CARD', 30, 0, 'VISA'),
      pago('DEBIT_CARD', 10),
      pago('DEBIT_CARD', -5, 0, 'VISA'),
      pago('CASH', 50),
    ])
    const fila = (m: string) => paymentMethodBreakdown.find(r => r.method === m)!

    expect(fila('CREDIT_CARD').cardBrands).toEqual([
      { brand: 'VISA', total: 700, count: 1, percentage: 70 },
      { brand: 'MASTERCARD', total: 300, count: 1, percentage: 30 },
    ])
    expect(fila('DEBIT_CARD').cardBrands).toEqual([
      { brand: 'VISA', total: 25, count: 2, percentage: 71.4 },
      { brand: 'OTHER', total: 10, count: 1, percentage: 28.6 },
    ])
    for (const m of ['CREDIT_CARD', 'DEBIT_CARD']) expect(suma(fila(m).cardBrands!)).toBe(fila(m).total)
    expect(fila('CASH').cardBrands).toBeUndefined()
    // La lista junta que leen los clientes de hoy no cambia.
    expect(cardBrandBreakdown.find(b => b.brand === 'VISA')).toEqual({ brand: 'VISA', total: 725, count: 3, percentage: 70 })
  })

  it('🔴 una tarjeta cobrada y devuelta entera con otra marca: 0 %, nunca 10000 %', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([pago('DEBIT_CARD', 100, 0, 'VISA'), pago('DEBIT_CARD', -100)])
    expect(paymentMethodBreakdown[0].cardBrands!.map(b => b.percentage)).toEqual([0, 0])
  })

  it('🔴 el % de una marca sale del total SIN redondear: la lista junta da lo mismo que antes', () => {
    const { paymentMethodBreakdown, cardBrandBreakdown } = buildPaymentBreakdown([
      pago('CREDIT_CARD', 36.4, 0, 'VISA'),
      pago('CREDIT_CARD', 46.8, 0, 'MASTERCARD'),
    ])
    const visa = (filas: Array<{ brand: string; percentage: number }>) => filas.find(b => b.brand === 'VISA')!.percentage
    expect(visa(cardBrandBreakdown)).toBe(Number(((36.4 / (36.4 + 46.8)) * 100).toFixed(1)))
    expect(visa(paymentMethodBreakdown[0].cardBrands!)).toBe(visa(cardBrandBreakdown))
  })

  it('un sobrante de centavos de la suma cuenta como 0', () => {
    const { cardBrandBreakdown } = buildPaymentBreakdown([
      pago('DEBIT_CARD', 0.1, 0, 'VISA'),
      pago('DEBIT_CARD', 0.2, 0, 'VISA'),
      pago('DEBIT_CARD', -0.3, 0, 'MASTERCARD'),
    ])
    expect(cardBrandBreakdown.map(b => b.percentage)).toEqual([0, 0])
  })

  it('🔴 una tarjeta sin nombre no agrega renglón: la tarjeta se parte por marca', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([
      { amount: 100, tipAmount: 0, method: 'CREDIT_CARD', externalSource: 'Clip' },
      pago('CREDIT_CARD', 40, 0, 'VISA'),
    ])
    expect(paymentMethodBreakdown[0].children).toEqual([{ label: 'Clip', total: 100, tips: 0, count: 1 }])
  })

  it('🔴 efectivo con nombre y efectivo sin nombre: el que no tiene va a «Efectivo», y suman el método', () => {
    const { paymentMethodBreakdown } = buildPaymentBreakdown([
      { amount: 100, tipAmount: 10, method: 'CASH', externalSource: 'Bazar' },
      { amount: -40, tipAmount: 0, method: 'CASH' },
    ])
    expect(paymentMethodBreakdown[0]).toMatchObject({
      total: 60,
      children: [
        { label: 'Bazar', total: 100, tips: 10, count: 1 },
        { label: 'Efectivo', total: -40, tips: 0, count: 1 },
      ],
    })
  })
})
