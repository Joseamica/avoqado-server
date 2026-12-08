import { buildPaymentBreakdown, conElEfectivoDeLaFoto } from '@/services/dashboard/shift.dashboard.service'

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

describe('conElEfectivoDeLaFoto — turno con su gaveta firmada (hz:de3ca3e4:D1, plan v12 §6)', () => {
  const foto = (metodos: Array<{ method: string; destino: 'GAVETA' | 'MAQUINA' | 'OTRO'; total: number; tips: number }>) => ({
    version: 1 as const,
    firmadoEn: '2026-12-08T10:00:00.000Z',
    metodos,
  })

  it('con hijos (máquina): Gaveta y máquina salen de la foto, el renglón Efectivo los suma; tarjeta, conteos y % siguen vivos', () => {
    const lugares = new Map([
      ['Gaveta', { total: 150, tips: 10, count: 3 }],
      ['Efectivo · máquina', { total: 80, tips: 0, count: 1 }],
    ])
    const vivo = buildPaymentBreakdown(
      [pago('CASH', 100, 10), pago('CASH', 50), pago('CASH', 80), pago('CREDIT_CARD', 500, 0, 'VISA')],
      lugares,
    )
    // Al firmar la gaveta tenía $100 (+$10 de propina); llegó después una venta de $50 que el corte no ve.
    const filas = conElEfectivoDeLaFoto(
      vivo.paymentMethodBreakdown,
      foto([
        { method: 'CASH', destino: 'GAVETA', total: 110, tips: 10 },
        { method: 'CASH', destino: 'MAQUINA', total: 80, tips: 0 },
        { method: 'CREDIT_CARD', destino: 'OTRO', total: 999, tips: 0 },
      ]),
      lugares,
    )
    const efectivo = filas.find(f => f.method === 'CASH')!
    expect(efectivo).toMatchObject({
      total: 180,
      tips: 10,
      count: 3,
      percentage: vivo.paymentMethodBreakdown.find(f => f.method === 'CASH')!.percentage,
    })
    expect(efectivo.children).toEqual([
      { label: 'Gaveta', total: 100, tips: 10, count: 3 },
      { label: 'Efectivo · máquina', total: 80, tips: 0, count: 1 },
    ])
    expect(filas.find(f => f.method === 'CREDIT_CARD')).toEqual(vivo.paymentMethodBreakdown.find(f => f.method === 'CREDIT_CARD'))
    // Misma forma de respuesta: mismas llaves por renglón.
    expect(filas.map(f => Object.keys(f).sort())).toEqual(
      [...vivo.paymentMethodBreakdown].sort((a, b) => b.total - a.total).map(f => Object.keys(f).sort()),
    )
  })

  it('sin máquina: el renglón Efectivo sigue sin hijos y su total sale de la foto (+ lo vivo que no es gaveta)', () => {
    const lugares = new Map([
      ['Gaveta', { total: 150, tips: 0, count: 2 }],
      ['Efectivo · máquina', { total: 0, tips: 0, count: 0 }],
      ['Rappi', { total: 30, tips: 0, count: 1 }],
    ])
    const vivo = buildPaymentBreakdown([pago('CASH', 100), pago('CASH', 50), pago('CASH', 30)])
    const [efectivo] = conElEfectivoDeLaFoto(
      vivo.paymentMethodBreakdown,
      foto([{ method: 'CASH', destino: 'GAVETA', total: 100, tips: 0 }]),
      lugares,
    )
    expect(efectivo).toEqual({ ...vivo.paymentMethodBreakdown[0], total: 130 })
    expect(efectivo.children).toBeUndefined()
  })
})
