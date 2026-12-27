import { avisoDelReclamoDeCita, reclamaTodo, type DatosDelAvisoDeCita } from '@/services/payments/avisoDelReclamoDeCita'
import { etapaDelReclamo } from '@/services/payments/avisoDelReclamoDeVenta'

// hz:0e9fdf20:D5: lo que lee el DUEÑO cuando le reclaman al banco lo que se pagó al reservar. $300 de una cita de $800.
type Etapa = DatosDelAvisoDeCita['etapa']
const aviso = (etapa: Etapa, extra: Partial<DatosDelAvisoDeCita> = {}) =>
  avisoDelReclamoDeCita({
    etapa,
    nombre: 'Ana',
    palabra: 'depósito',
    importeCents: 30_000,
    cargoCents: 30_000,
    devueltoCents: 0,
    moneda: 'MXN',
    contestado: false,
    limite: new Date('2027-01-14T23:59:59Z'),
    zona: 'America/Mexico_City',
    ahora: new Date('2027-01-05T18:00:00Z'),
    devolucion: null,
    descontadoCents: 0,
    yaEnSuCuenta: false,
    porVenir: false,
    porDecidir: false,
    retiradoPorOtro: false,
    ...extra,
  })
const mensaje = (etapa: Etapa, extra?: Partial<DatosDelAvisoDeCita>) => aviso(etapa, extra)?.message
const ETAPAS: Etapa[] = ['CONSULTA', 'RETIRADO', 'PERDIDO', 'GANADO', 'CONSULTA_CERRADA']

const CONTESTA = 'Contéstale al banco antes del 14 de enero: el enlace llegó al correo con el que activaste tus cobros en línea.'
const SIN_FECHA = 'Revisa si todavía se puede contestar: el enlace llegó al correo con el que activaste tus cobros en línea.'
const DEVUELVE =
  'Si prefieres regresárselos, usa «Devolver» en su cita; si ahí no te deja, hazlo desde tu cuenta de Stripe. Así se cierra el reclamo.'
const RETIRADO = `Ana reclamó ese pago. ${CONTESTA} Si te da la razón, el dinero regresa.`
const YA_DEVUELTO = 'Tú ya se lo habías devuelto: mándale al banco ese comprobante.'
const YA_PEDIDA = 'Ya se había pedido su devolución: no se lo regreses por otro lado.'
const NO_SALIO = 'La devolución que se había pedido no salió: revisa si ya se la regresaste por otra vía.'
const EN_SU_CUENTA = 'Su cuenta no cambia. Si todavía no le cobras, cóbrale esos $300 aparte.'
const POR_VENIR = 'Mientras tanto, cóbrale su cita completa: ese pago ya no se descuenta.'

describe('avisoDelReclamoDeCita', () => {
  it.each<[string, Etapa, string, string]>([
    [
      'consulta',
      'CONSULTA',
      'Ana reclamó a su banco los $300 de su depósito',
      `Todavía no te quitan el dinero. ${CONTESTA} Si no contestas, lo más probable es que te lo quite. ${DEVUELVE}`,
    ],
    ['retirado', 'RETIRADO', 'El banco te retiró los $300 del depósito de Ana', RETIRADO],
    [
      'perdido',
      'PERDIDO',
      'El banco le regresó los $300 a Ana',
      'Ese dinero ya no regresa. Si ya recibió su servicio y no se lo cobraste completo, acuerda con el cliente cómo te lo paga.',
    ],
    ['ganado', 'GANADO', 'Recuperaste los $300 del depósito de Ana', 'El banco te dio la razón y el dinero regresa a tu cuenta.'],
    ['consulta cerrada', 'CONSULTA_CERRADA', 'El banco cerró el reclamo de Ana', 'Te quedas con los $300. No tienes que hacer nada.'],
  ])('%s: título y mensaje', (_, etapa, title, message) => expect(aviso(etapa)).toEqual({ title, message }))

  it('un estado que no conocemos no se avisa', () => expect(aviso('REVISAR')).toBeNull())

  it('retirado: un solo renglón extra, en este orden: ya devuelto, devolución ya pedida, ya en su cuenta, por venir', () => {
    const todo = { devolucion: 'SUCCEEDED', yaEnSuCuenta: true, descontadoCents: 30_000, porVenir: true } as const
    expect(mensaje('RETIRADO', todo)).toBe(`${RETIRADO} ${YA_DEVUELTO}`)
    for (const devolucion of ['PENDING', 'FAILED'] as const)
      expect(mensaje('RETIRADO', { ...todo, devolucion })).toBe(`${RETIRADO} ${YA_PEDIDA}`)
    expect(mensaje('RETIRADO', { ...todo, devolucion: null })).toBe(`${RETIRADO} ${EN_SU_CUENTA}`)
    expect(mensaje('RETIRADO', { porVenir: true })).toBe(`${RETIRADO} ${POR_VENIR}`)
  })

  it('lo que se le cobra aparte es lo que su cuenta sí le descontó, y nunca más de lo que reclama', () => {
    const cobra = (cuanto: string) => `${RETIRADO} Su cuenta no cambia. Si todavía no le cobras, cóbrale esos ${cuanto} aparte.`
    expect(mensaje('RETIRADO', { yaEnSuCuenta: true, descontadoCents: 20_000 })).toBe(cobra('$200'))
    expect(mensaje('RETIRADO', { yaEnSuCuenta: true, descontadoCents: 30_000, importeCents: 27_000 })).toBe(cobra('$270'))
    // En otra moneda no se comparan: su cuenta siempre está en pesos.
    expect(mensaje('RETIRADO', { yaEnSuCuenta: true, descontadoCents: 30_000, importeCents: 1_700, moneda: 'USD' })).toBe(cobra('$300'))
  })

  it('devuelta en Stripe pero todavía en camino: todavía puede fallar, así que no dice «Tú ya se lo habías devuelto»', () => {
    const enCamino = { devueltoCents: 30_000, devolucion: 'PENDING' } as const
    expect(mensaje('CONSULTA', enCamino)).toBe(
      `Su devolución va en camino. ${CONTESTA} Si no contestas, lo más probable es que te lo quite.`,
    )
    expect(mensaje('RETIRADO', enCamino)).toBe(`${RETIRADO} ${YA_PEDIDA}`)
    expect(mensaje('PERDIDO', enCamino)).toBe('Ese dinero ya no regresa. Ya se había pedido su devolución: revisa si también la recibió.')
    expect(mensaje('CONSULTA_CERRADA', enCamino)).toBe('Por esta consulta no te quitan dinero. No tienes que hacer nada.')
  })

  it('ya devuelto se mide contra lo cobrado: cobró 1200, devolvió 700 y reclaman 500 → no dice «ya se lo habías devuelto»', () => {
    const resto = { cargoCents: 120_000, devueltoCents: 70_000, importeCents: 50_000, porVenir: true }
    expect(mensaje('RETIRADO', resto)).toBe(`${RETIRADO} ${POR_VENIR}`)
    expect(mensaje('CONSULTA', resto)).toContain('Todavía no te quitan el dinero.')
    expect(mensaje('CONSULTA_CERRADA', resto)).toBe('Por esta consulta no te quitan dinero. No tienes que hacer nada.')
    // Entre lo que devolvió y lo que perdió, el cliente ya tiene todo su dinero.
    expect(mensaje('PERDIDO', resto)).not.toContain('En total')
  })

  it('consulta de un pago ya devuelto: manda el comprobante, y nunca le dice que lo devuelva otra vez', () => {
    for (const devuelto of [{ devueltoCents: 30_000 }, { devolucion: 'SUCCEEDED' }] as const)
      expect(mensaje('CONSULTA', devuelto)).toBe(`${YA_DEVUELTO} ${CONTESTA} Si no contestas, lo más probable es que te lo quite otra vez.`)
  })

  it.each(['under_review', 'warning_under_review'])('%s: ya contestó, no se le pide contestar otra vez', estado => {
    const etapa = etapaDelReclamo(estado)
    const YA = 'Ya contestaste: el banco lo está revisando.'
    expect(mensaje(etapa, { contestado: true })).toBe(
      etapa === 'CONSULTA'
        ? `Todavía no te quitan el dinero. ${YA} ${DEVUELVE}`
        : `Ana reclamó ese pago. ${YA} Si te da la razón, el dinero regresa.`,
    )
    // La respuesta se manda una sola vez: el comprobante ya no se le puede agregar.
    const devuelto = mensaje(etapa, { contestado: true, devueltoCents: 30_000 })
    expect(devuelto).toContain('Tú ya se lo habías devuelto.')
    expect(devuelto).not.toMatch(/mándale|Contéstale|Si no contestas/)
  })

  it('perdido por una parte: devuelto + reclamado no llega a lo cobrado → dice cuánto', () => {
    const DICE = (cuanto: string) =>
      `Ese dinero ya no regresa. En total le han regresado ${cuanto} de los $300 que pagó. Si ya recibió su servicio y no se lo cobraste completo, acuerda con el cliente cómo te lo paga.`
    expect(aviso('PERDIDO', { importeCents: 10_000 })).toEqual({ title: 'El banco le regresó los $100 a Ana', message: DICE('$100') })
    expect(mensaje('PERDIDO', { importeCents: 10_000, devueltoCents: 5_000 })).toBe(DICE('$150'))
  })

  it('retirado por una parte: la cita no cambió, así que no dice «cóbrale su cita completa» ni «Ya se había pedido su devolución»', () => {
    const parte = { importeCents: 10_000, porVenir: true, yaEnSuCuenta: true, descontadoCents: 30_000 }
    for (const devolucion of [null, 'PENDING', 'FAILED'] as const) expect(mensaje('RETIRADO', { ...parte, devolucion })).toBe(RETIRADO)
    expect(mensaje('RETIRADO', { ...parte, devolucion: 'SUCCEEDED' })).toBe(`${RETIRADO} ${YA_DEVUELTO}`)
  })

  it('una devolución en camino que Stripe todavía no refleja: «Ya se había pedido», no «ya se lo habías devuelto»', () =>
    expect(mensaje('RETIRADO', { devolucion: 'PENDING', devueltoCents: 0 })).toBe(`${RETIRADO} ${YA_PEDIDA}`))

  it('consulta cerrada con el pago ya devuelto: «Ya le regresaste los $300»', () => {
    const YA = 'Ya le regresaste los $300: no tienes que hacer nada.'
    expect(mensaje('CONSULTA_CERRADA', { devueltoCents: 30_000 })).toBe(YA)
    expect(mensaje('CONSULTA_CERRADA', { devolucion: 'SUCCEEDED' })).toBe(YA)
    // Lo que se devolvió es lo cobrado, en pesos, aunque el banco lo reclame en otra moneda.
    expect(mensaje('CONSULTA_CERRADA', { devueltoCents: 30_000, importeCents: 1_700, moneda: 'USD' })).toBe(YA)
  })

  it.each([
    ['ya se le regresó una parte', { devueltoCents: 10_000 }, ' No tienes que hacer nada.'],
    ['nuestra devolución va en camino', { devolucion: 'PENDING' }, ' No tienes que hacer nada.'],
    // La ficha le pide devolvérselo por otra vía: sí tiene algo que hacer.
    ['nuestra devolución no salió', { devolucion: 'FAILED' }, ''],
    ['otro reclamo del mismo pago ya retiró dinero', { retiradoPorOtro: true }, ''],
  ] as const)('consulta cerrada y %s: no dice «Te quedas con los $300»', (_, extra, nada) =>
    expect(mensaje('CONSULTA_CERRADA', extra)).toBe(`Por esta consulta no te quitan dinero.${nada}`),
  )

  it('consulta cerrada, ya devuelto y con otro reclamo que ya retiró dinero: tampoco dice que no haga nada', () =>
    expect(mensaje('CONSULTA_CERRADA', { devolucion: 'SUCCEEDED', retiradoPorOtro: true })).toBe('Ya le regresaste los $300.'))

  it.each([
    ['es por una parte', { importeCents: 10_000 }],
    // «Devolver» regresa los $300 completos.
    ['es por casi todo', { importeCents: 27_000 }],
  ] as const)('consulta que %s: no le ofrece regresárselo', (_, extra) =>
    expect(mensaje('CONSULTA', extra)).toBe(
      `Todavía no te quitan el dinero. ${CONTESTA} Si no contestas, lo más probable es que te lo quite.`,
    ),
  )

  it('consulta de un pago que otro reclamo ya retiró: sólo pide contestar', () =>
    expect(mensaje('CONSULTA', { retiradoPorOtro: true })).toBe(CONTESTA))

  // Pudo regresársela por transferencia: ofrecerle «Devolver» se la haría pagar dos veces.
  it('consulta por todo con la devolución fallida: que revise si ya se la regresó, y no le ofrece devolverla', () =>
    expect(mensaje('CONSULTA', { devolucion: 'FAILED' })).toBe(
      `Todavía no te quitan el dinero. ${CONTESTA} Si no contestas, lo más probable es que te lo quite. ${NO_SALIO}`,
    ))

  it('perdido con su devolución pedida y sin confirmar: no habla de un servicio, pide revisar si también la recibió', () => {
    for (const devolucion of ['PENDING', 'FAILED'] as const)
      expect(mensaje('PERDIDO', { devolucion })).toBe(
        'Ese dinero ya no regresa. Ya se había pedido su devolución: revisa si también la recibió.',
      )
  })

  it('perdido y ya devuelto: lo recibió dos veces, y no se habla de su servicio', () => {
    for (const extra of [
      { devueltoCents: 30_000 },
      { devolucion: 'SUCCEEDED' },
      { devolucion: 'SUCCEEDED', importeCents: 10_000 },
    ] as const)
      expect(mensaje('PERDIDO', extra)).toBe('Ese dinero ya no regresa. Ya se lo habías devuelto: lo recibió dos veces.')
  })

  it('ganado: qué falta decidir, y si su devolución estaba en camino, sigue', () => {
    const GANO = 'El banco te dio la razón y el dinero regresa a tu cuenta.'
    expect(mensaje('GANADO', { porDecidir: true })).toBe(`${GANO} Abre su cita y decide qué se hace con él.`)
    // Ahí la ficha no sirve: «Devolver» regresaría los $300 completos, o ya no está.
    expect(mensaje('GANADO', { porDecidir: true, descontadoCents: 20_000 })).toBe(
      `${GANO} Su cuenta sólo le descontó $200 de los $300: revisa si le debes la diferencia. Si mientras tanto se lo cobraste aparte, regrésale justo eso.`,
    )
    expect(mensaje('GANADO', { porDecidir: true, devolucion: 'FAILED' })).toBe(`${GANO} ${NO_SALIO}`)
    // El aviso de «te retiró» le dijo que los cobrara aparte.
    expect(mensaje('GANADO', { porDecidir: true, descontadoCents: 30_000 })).toBe(
      `${GANO} Si mientras tanto se lo cobraste aparte, regrésale justo eso.`,
    )
    expect(mensaje('GANADO', { descontadoCents: 30_000 })).toBe(GANO)
    expect(mensaje('GANADO', { devolucion: 'PENDING' })).toBe(`${GANO} Seguimos con la devolución que ya se había pedido.`)
    for (const devolucion of ['FAILED', 'SUCCEEDED'] as const) expect(mensaje('GANADO', { devolucion })).toBe(GANO)
  })

  it('la fecha límite sale en la hora del negocio; vacía o ya vencida, el texto sin fecha', () => {
    // Las 21:00 del 14 en México ya son 15 en UTC.
    const limite = new Date('2027-01-15T03:00:00Z')
    for (const etapa of ['CONSULTA', 'RETIRADO'] as const) {
      expect(mensaje(etapa, { limite })).toContain(CONTESTA)
      for (const sinFecha of [null, new Date('2027-01-05T17:59:59Z')]) {
        expect(mensaje(etapa, { limite: sinFecha })).toContain(SIN_FECHA)
        expect(mensaje(etapa, { limite: sinFecha })).not.toContain('Contéstale')
      }
    }
  })

  it('sin nombre: «Un cliente»; lo pidió el personal: «anticipo»; al reservar: «depósito»', () => {
    expect(ETAPAS.map(e => aviso(e, { nombre: null, palabra: 'anticipo' })?.title)).toEqual([
      'Un cliente reclamó a su banco los $300 de su anticipo',
      'El banco te retiró los $300 del anticipo de un cliente',
      'El banco le regresó los $300 a un cliente',
      'Recuperaste los $300 del anticipo de un cliente',
      'El banco cerró el reclamo de un cliente',
    ])
    expect(mensaje('RETIRADO', { nombre: null })).toMatch(/^Un cliente reclamó ese pago\. /)
    expect(aviso('CONSULTA')?.title).toContain('depósito')
  })

  it('con centavos y en otra moneda; ésa cuenta como por todo', () => {
    expect(aviso('RETIRADO', { importeCents: 29_950 })?.title).toContain('los $299.50 del')
    const dolares = { importeCents: 1_700, moneda: 'USD', porVenir: true }
    expect(aviso('RETIRADO', dolares)).toEqual({
      title: 'El banco te retiró los $17 USD del depósito de Ana',
      message: `${RETIRADO} ${POR_VENIR}`,
    })
    expect(mensaje('PERDIDO', dolares)).not.toContain('En total')
  })

  it('ningún aviso dice Stripe, salvo «tu cuenta de Stripe» en la consulta', () => {
    for (const etapa of ETAPAS)
      for (const extra of [
        {},
        { devueltoCents: 30_000 },
        { devolucion: 'PENDING' },
        { importeCents: 10_000 },
        { porDecidir: true },
      ] as const) {
        const { title, message } = aviso(etapa, extra)!
        expect(`${title} ${etapa === 'CONSULTA' ? message.replace('tu cuenta de Stripe', '') : message}`).not.toMatch(/stripe/i)
      }
  })
})

describe('reclamaTodo', () => {
  it.each([
    ['todo', {}, true],
    ['90 % exacto (una comisión no lo hace «por una parte»)', { importeCents: 27_000 }, true],
    ['menos del 90 %', { importeCents: 26_999 }, false],
    ['menos del 90 %, y con lo ya devuelto llega', { importeCents: 20_000, devueltoCents: 7_000 }, true],
    ['en otra moneda no se compara con el cargo, que es en pesos', { importeCents: 1_700, moneda: 'USD' }, true],
  ])('%s', (_, extra, todo) =>
    expect(reclamaTodo({ importeCents: 30_000, cargoCents: 30_000, devueltoCents: 0, moneda: 'MXN', ...extra })).toBe(todo),
  )
})
