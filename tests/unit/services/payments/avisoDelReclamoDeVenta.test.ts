import { avisoDelReclamoDeVenta, etapaDelReclamo, type DatosDelAviso } from '@/services/payments/avisoDelReclamoDeVenta'

// hz:0e9fdf20:D7: lo que lee el DUEÑO cuando le reclaman al banco un paquete, una liga de pago o un pedido en línea.
const AHORA = new Date('2027-01-05T18:00:00Z')
type Saldo = NonNullable<DatosDelAviso['saldo']>
const CLASES: Saldo = { restantes: 5, ilimitado: false, unidad: 'clases', vence: new Date('2027-02-03T18:00:00Z') }
const aviso = (extra: Partial<DatosDelAviso> = {}) =>
  avisoDelReclamoDeVenta({
    etapa: 'CONSULTA',
    quien: 'Ana',
    venta: { tipo: 'PAQUETE', nombre: '8 clases' },
    importeCents: 120_000,
    moneda: 'MXN',
    cargoCents: 120_000,
    devueltoCents: 0,
    contestado: false,
    limite: new Date('2027-01-14T23:59:59Z'),
    saldo: CLASES,
    zona: 'America/Mexico_City',
    ahora: AHORA,
    ...extra,
  })
const CONTESTA = 'Contéstale al banco antes del 14 de enero: el enlace llegó al correo con el que activaste tus cobros en línea.'
const QUITAR =
  'Le quedan 5 clases: para quitárselas, busca «Ana» en Paquetes de Créditos › Compras (vence el 3 de febrero) y toca «Reembolsar». No le regreses dinero aunque esa ventana te lo pida: ya lo tiene. Lo que ya reservó sigue en pie.'
const LAS_USA = 'Le quedan 5 clases: puede seguir usándolas mientras el banco decide.'

describe('etapaDelReclamo', () => {
  it.each([
    ['warning_needs_response', 'CONSULTA'],
    ['warning_under_review', 'CONSULTA'],
    ['needs_response', 'RETIRADO'],
    ['under_review', 'RETIRADO'],
    ['won', 'GANADO'],
    ['lost', 'PERDIDO'],
    ['warning_closed', 'CONSULTA_CERRADA'],
    ['prevented', 'REVISAR'],
    ['appeal_needs_response', 'REVISAR'],
    ['algo_nuevo', 'REVISAR'],
  ])('%s es %s', (estado, etapa) => expect(etapaDelReclamo(estado)).toBe(etapa))
})

describe('avisoDelReclamoDeVenta: paquete', () => {
  it('consulta del banco', () =>
    expect(aviso()).toEqual({
      title: 'Reclamaron al banco los $1,200 del paquete «8 clases» de Ana',
      message: `Todavía no te quitan el dinero. ${CONTESTA} Si no contestas, lo más probable es que te lo quite. ${LAS_USA}`,
    }))

  it('el banco retiró el dinero', () =>
    expect(aviso({ etapa: 'RETIRADO' })).toEqual({
      title: 'El banco te retiró los $1,200 del paquete «8 clases» de Ana',
      message: `${CONTESTA} Si te da la razón, el dinero regresa. ${LAS_USA}`,
    }))

  it('perdido: cuántas le quedan, cuál compra es y dónde se quitan', () =>
    expect(aviso({ etapa: 'PERDIDO' })).toEqual({
      title: 'El banco le regresó al cliente los $1,200 del paquete «8 clases» de Ana',
      message: `Ese dinero ya no regresa. ${QUITAR}`,
    }))

  // Devolver durante la consulta es la salida normal si el DUEÑO le da la razón a la clienta, y con eso Stripe la cierra.
  it('🔴 ya devuelto completo y con clases por usar: dice dónde quitarlas, nunca «no tienes que hacer nada»', () => {
    const devueltoCents = 120_000
    expect(aviso({ etapa: 'CONSULTA_CERRADA', devueltoCents })?.message).toBe(`Ya le regresaste los $1,200. ${QUITAR}`)
    expect(aviso({ etapa: 'RETIRADO', devueltoCents })?.message).toBe(
      `${CONTESTA} Si te da la razón, el dinero regresa. Tú ya se lo habías devuelto: mándale al banco ese comprobante. ${QUITAR}`,
    )
    expect(aviso({ etapa: 'CONSULTA_CERRADA', devueltoCents, saldo: null })?.message).toBe(
      'Ya le regresaste los $1,200. No tienes que hacer nada.',
    )
    expect(aviso({ devueltoCents })?.message).toBe(
      `Tú ya se lo habías devuelto: mándale al banco ese comprobante. ${CONTESTA} Si no contestas, lo más probable es que te lo quite otra vez. ${QUITAR}`,
    )
    // Por tipo de cambio el banco puede reclamar unos pesos más de lo cobrado: sigue siendo «ya se lo devolviste todo».
    expect(aviso({ etapa: 'CONSULTA_CERRADA', devueltoCents, importeCents: 121_500 })?.message).toBe(
      `Ya le regresaste los $1,200. ${QUITAR}`,
    )
  })

  it('🔴 devolvió una parte y reclaman el resto: lo dice, y nunca «ya se lo devolviste» ni manda a quitar mientras el banco decide', () => {
    const resto = { devueltoCents: 70_000, importeCents: 50_000 }
    const YA = 'De los $1,200 que cobraste ya le devolviste $700.'
    expect(aviso(resto)?.message).toBe(
      `Todavía no te quitan el dinero. ${CONTESTA} Si no contestas, lo más probable es que te lo quite. ${YA} ${LAS_USA}`,
    )
    expect(aviso({ ...resto, etapa: 'RETIRADO' })?.message).toBe(`${CONTESTA} Si te da la razón, el dinero regresa. ${YA} ${LAS_USA}`)
    expect(aviso({ ...resto, etapa: 'CONSULTA_CERRADA' })?.message).toBe(`${YA} El resto se queda contigo.`)
    // Entre lo que devolvió y lo que perdió, la clienta ya tiene todo su dinero.
    expect(aviso({ ...resto, etapa: 'PERDIDO' })?.message).toBe(`Ese dinero ya no regresa. ${QUITAR}`)
  })

  it('🔴 perdió sólo una parte: nunca manda a «Reembolsar», que le quita todas; el DUEÑO decide cuántas', () => {
    const parte = { etapa: 'PERDIDO' as const, importeCents: 30_000 }
    const LLEVA = 'Ese dinero ya no regresa. En total le han regresado $300 de los $1,200 que pagó.'
    expect(aviso(parte)?.message).toBe(
      `${LLEVA} Le quedan 5 clases: si quieres descontarle algo, busca «Ana» en Paquetes de Créditos › Compras, abre su compra y toca «Ajustar Balance».`,
    )
    expect(aviso({ ...parte, devueltoCents: 20_000 })?.message).toContain('En total le han regresado $500 de los $1,200 que pagó.')
    expect(aviso({ ...parte, saldo: { ...CLASES, ilimitado: true } })?.message).toBe(
      `${LLEVA} Todavía puede usar su paquete: acuerda con el cliente cómo queda.`,
    )
    expect(aviso({ ...parte, saldo: null })?.message).toBe(
      'Ese dinero ya no regresa. Si ya recibió lo que compró, acuerda con el cliente cómo te lo paga.',
    )
  })

  it('ya contestado: no le pide contestar otra vez, aunque sea el primer aviso', () => {
    const CONTESTADO = 'Ya contestaste: el banco lo está revisando.'
    expect(aviso({ contestado: true })?.message).toBe(`Todavía no te quitan el dinero. ${CONTESTADO} ${LAS_USA}`)
    expect(aviso({ contestado: true, etapa: 'RETIRADO' })?.message).toBe(`${CONTESTADO} Si te da la razón, el dinero regresa. ${LAS_USA}`)
    for (const etapa of ['CONSULTA', 'RETIRADO'] as const)
      expect(aviso({ contestado: true, etapa, devueltoCents: 120_000 })?.message).not.toMatch(/mándale|Contéstale|Si no contestas/)
  })

  it('una sola clase, créditos, ilimitado o sin vencimiento: con su palabra', () => {
    const perdido = (saldo: Partial<Saldo>) => aviso({ etapa: 'PERDIDO', saldo: { ...CLASES, ...saldo } })?.message
    expect(aviso({ saldo: { ...CLASES, restantes: 1 } })?.message).toContain(
      'Le queda 1 clase: puede seguir usándola mientras el banco decide.',
    )
    expect(perdido({ restantes: 1 })).toContain('Le queda 1 clase: para quitársela, busca')
    expect(aviso({ saldo: { ...CLASES, unidad: 'créditos' } })?.message).toContain('Le quedan 5 créditos: puede seguir usándolos')
    expect(perdido({ unidad: 'créditos', restantes: 1 })).toContain('Le queda 1 crédito: para quitárselo, busca')
    expect(aviso({ saldo: { ...CLASES, ilimitado: true } })?.message).toContain('Puede seguir usando su paquete mientras el banco decide.')
    expect(perdido({ ilimitado: true })).toContain('Todavía puede usar su paquete: para quitárselo, busca')
    expect(perdido({ vence: null })).toContain('en Paquetes de Créditos › Compras y toca')
  })

  it('sin nada por usar: no habla de quitar', () => {
    for (const etapa of ['CONSULTA', 'RETIRADO', 'PERDIDO'] as const)
      expect(aviso({ etapa, saldo: null })?.message).not.toMatch(/queda|quitár|seguir usando/)
    expect(aviso({ etapa: 'PERDIDO', saldo: null })?.message).toBe(
      'Ese dinero ya no regresa. Si ya recibió lo que compró, acuerda con el cliente cómo te lo paga.',
    )
  })
})

describe('avisoDelReclamoDeVenta: lo demás', () => {
  it.each([
    [{ tipo: 'PEDIDO', nombre: '1024' }, 'del pedido en línea #1024 de Ana'],
    [{ tipo: 'PAGO', nombre: 'Anticipo pastel de boda' }, 'de «Anticipo pastel de boda» de Ana'],
    [{ tipo: 'PAGO', nombre: null }, 'de un pago en línea de Ana'],
  ] as const)('%o se nombra «%s»', (venta, texto) =>
    expect(aviso({ venta, saldo: null })?.title).toBe(`Reclamaron al banco los $1,200 ${texto}`),
  )

  it('ganado y consulta cerrada', () => {
    expect(aviso({ etapa: 'GANADO' })).toEqual({
      title: 'Recuperaste los $1,200 del paquete «8 clases» de Ana',
      message: 'El banco te dio la razón y el dinero regresa a tu cuenta.',
    })
    expect(aviso({ etapa: 'CONSULTA_CERRADA' })).toEqual({
      title: 'El banco cerró el reclamo del paquete «8 clases» de Ana',
      message: 'Te quedas con el dinero. No tienes que hacer nada.',
    })
  })

  it('un estado que no conocemos no se avisa', () => expect(aviso({ etapa: 'REVISAR' })).toBeNull())

  it.each([
    ['sin fecha', null],
    ['ya vencida', new Date('2027-01-05T17:59:59Z')],
  ])('%s: no inventa un plazo', (_, limite) =>
    expect(aviso({ limite })?.message).toContain(
      'Revisa si todavía se puede contestar: el enlace llegó al correo con el que activaste tus cobros en línea.',
    ),
  )

  it('la fecha límite sale en la hora del negocio, y una zona inválida no la rompe', () => {
    const limite = new Date('2027-01-15T03:00:00Z')
    expect(aviso({ limite })?.message).toContain('antes del 14 de enero')
    expect(aviso({ limite, zona: 'GMT-6' })?.message).toContain('antes del 14 de enero')
  })

  it('sin quién, centavos y otra moneda; nunca dice Stripe', () => {
    expect(aviso({ quien: null })?.title).toBe('Reclamaron al banco los $1,200 del paquete «8 clases»')
    expect(aviso({ quien: null, etapa: 'PERDIDO' })?.message).toContain('busca su compra en Paquetes de Créditos › Compras')
    expect(aviso({ importeCents: 49_950 })?.title).toContain('los $499.50 del')
    expect(aviso({ importeCents: 5_000, moneda: 'USD' })?.title).toContain('los $50 USD del')
    for (const etapa of ['CONSULTA', 'RETIRADO', 'PERDIDO', 'GANADO', 'CONSULTA_CERRADA'] as const)
      expect(JSON.stringify(aviso({ etapa }))).not.toMatch(/stripe/i)
  })
})
