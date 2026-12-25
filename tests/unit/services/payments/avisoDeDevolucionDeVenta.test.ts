import { avisoDeDevolucionDeVenta, type DatosDeLaDevolucion } from '@/services/payments/avisoDeDevolucionDeVenta'

// hz:866db0a4:D1: lo que lee el DUEÑO cuando un paquete o una liga de pago se reembolsó desde el Stripe del negocio, no en Avoqado.
type Saldo = NonNullable<DatosDeLaDevolucion['saldo']>
const CLASES: Saldo = { restantes: 5, ilimitado: false, unidad: 'clases', vence: new Date('2027-02-03T18:00:00Z') }
const aviso = (extra: Partial<DatosDeLaDevolucion> = {}) =>
  avisoDeDevolucionDeVenta({
    quien: 'Ana',
    venta: { tipo: 'PAQUETE', nombre: '8 clases' },
    moneda: 'MXN',
    cargoCents: 120_000,
    devueltoCents: 120_000,
    rechazadoCents: 0,
    porRegistrarCents: 0,
    saldo: CLASES,
    zona: 'America/Mexico_City',
    ...extra,
  })
const liga = (extra: Partial<DatosDeLaDevolucion> = {}) =>
  aviso({ venta: { tipo: 'PAGO', nombre: 'Anticipo pastel de boda' }, saldo: null, porRegistrarCents: 120_000, ...extra })

describe('avisoDeDevolucionDeVenta', () => {
  it('🔴 paquete completo: cuánto, cuántas clases siguen vivas y dónde se quitan', () =>
    expect(aviso()).toEqual({
      title: 'Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana',
      message:
        'Le quedan 5 clases: para quitárselas, busca «Ana» en Paquetes de Créditos › Compras (vence el 3 de febrero) y toca «Reembolsar». No le regreses dinero aunque esa ventana te lo pida: ya salió de tu Stripe. Lo que ya reservó sigue en pie.',
    }))

  it('🔴 sólo una parte: nunca manda a «Reembolsar», que le quita todas; el DUEÑO decide cuántas', () => {
    expect(aviso({ devueltoCents: 30_000 })).toEqual({
      title: 'Se reembolsaron en Stripe $300 del paquete «8 clases» de Ana',
      message:
        'Van $300 reembolsados de los $1,200 que pagó. Le quedan 5 clases: si quieres descontarle algo, busca «Ana» en Paquetes de Créditos › Compras, abre su compra y toca «Ajustar Balance».',
    })
  })

  it('ilimitado: completo dice cómo quitarlo; en parte no se puede ajustar', () => {
    const saldo = { ...CLASES, ilimitado: true }
    expect(aviso({ saldo })!.message).toContain('Todavía puede usar su paquete: para quitárselo, busca «Ana»')
    expect(aviso({ saldo, devueltoCents: 30_000 })!.message).toBe(
      'Van $300 reembolsados de los $1,200 que pagó. Todavía puede usar su paquete: acuerda con el cliente cómo queda.',
    )
  })

  it('sin nada por usar: no manda a quitar nada, y recuerda lo reservado', () => {
    expect(aviso({ saldo: null })!.message).toBe('Ya no le queda nada por usar de ese paquete. Lo que ya reservó sigue en pie.')
    expect(aviso({ saldo: null, devueltoCents: 30_000 })!.message).toBe(
      'Van $300 reembolsados de los $1,200 que pagó. Ya no le queda nada por usar de ese paquete. Lo que ya reservó sigue en pie.',
    )
  })

  // Sin «$» ni coma: el panel lee «1,200» como $1.20 (hz:866db0a4:D3).
  it('🔴 liga de pago: la venta sigue completa en Avoqado; dice cómo anotarlo, con el importe como se teclea', () => {
    const ANOTA = (importe: string) =>
      `En Avoqado la venta sigue igual. Para que tus reportes descuenten el reembolso, abre el pago en Ventas › Transacciones, toca ⋯ › «Emitir reembolso» › «Reembolsos por importe» y escribe ${importe}. Ahí sólo se anota: no le regresa dinero otra vez.`
    expect(liga()).toEqual({
      title: 'Se reembolsaron en Stripe los $1,200 de «Anticipo pastel de boda» de Ana',
      message: ANOTA('1200'),
    })
    expect(liga({ devueltoCents: 50_000, porRegistrarCents: 20_000 })!.message).toBe(
      `Van $500 reembolsados de los $1,200 que pagó. ${ANOTA('200')}`,
    )
    expect(liga({ porRegistrarCents: 1_200_050 })!.message).toBe(ANOTA('12000.50'))
  })

  it('una liga que ya está anotada en Avoqado no deja el aviso sin texto', () =>
    expect(liga({ porRegistrarCents: 0 })!.message).toBe('Ya está anotado en Avoqado: no tienes que hacer nada.'))

  it('🔴 Stripe no pudo entregarlo: nunca dice que ya se reembolsó', () => {
    const texto = aviso({ devueltoCents: 0, rechazadoCents: 120_000 })
    expect(texto).toEqual({
      title: 'No se completó el reembolso de $1,200 del paquete «8 clases» de Ana',
      message: 'Stripe no pudo entregárselo al cliente y el dinero regresó a tu cuenta de Stripe. Devuélveselo de otra forma.',
    })
  })

  it('otra moneda, centavos y sin saber de quién es', () => {
    expect(liga({ quien: null, moneda: 'USD', cargoCents: 5_050, devueltoCents: 5_050 })!.title).toBe(
      'Se reembolsaron en Stripe los $50.50 USD de «Anticipo pastel de boda»',
    )
    expect(aviso({ quien: null })!.message).toContain('busca su compra en Paquetes de Créditos › Compras')
  })
})
