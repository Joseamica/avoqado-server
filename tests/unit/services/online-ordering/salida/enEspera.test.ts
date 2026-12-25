/** Shake al salir (hz:a5bfc2b4:D1), Bloque 2: ¿en qué va un pedido de salida que todavía no sale a la barra? Sólo la regla, sin base. */
import type { OnlineOrderStatus, PaymentStatus } from '@prisma/client'
import { enEspera, paraElla } from '@/services/online-ordering/salida/enEspera'
import type { EsperaDeSalida } from '@/services/online-ordering/salida/tocaPreparar'

/** Martes 22-dic-2026 a esa hora en la Ciudad de México. */
const a = (hora: string) => new Date(`2026-12-22T${hora}:00-06:00`)
/** Su clase va de 8:00 a 9:00 y se prepara a las 8:45. */
const espera = (extra: Partial<EsperaDeSalida> = {}): EsperaDeSalida => ({
  sale: a('08:45'),
  hoy: { clase: 'Yoga', empieza: a('08:00'), salida: a('09:00') } as EsperaDeSalida['hoy'],
  hora: '09:00',
  avisos: [],
  devuelta: false,
  conCambio: false,
  cancelada: false,
  pagoAntes: false,
  ultimaDevolucion: null,
  ...extra,
})
const pedido = (status: OnlineOrderStatus, extra: { arrivedAt?: Date; paymentStatus?: PaymentStatus } = {}) => ({
  status,
  arrivedAt: null,
  paymentStatus: 'PAID' as PaymentStatus,
  ...extra,
})
const SALIDA = { hora: a('09:00').toISOString(), clase: 'Yoga', sale: a('08:45').toISOString() }

describe('enEspera', () => {
  it.each<[string, ReturnType<typeof pedido>, EsperaDeSalida | undefined, string, ReturnType<typeof enEspera>]>([
    ['espera su hora', pedido('AWAITING_ARRIVAL'), espera(), '07:55', { salida: SALIDA }],
    ['ya es su hora y la pasada todavía no lo suelta', pedido('AWAITING_ARRIVAL'), espera(), '08:46', { salida: SALIDA }],
    [
      'espera y le cancelaron la clase: la hora que tenía',
      pedido('AWAITING_ARRIVAL'),
      espera({ cancelada: true }),
      '07:55',
      { salida: SALIDA },
    ],
    [
      'espera y su cuenta se volvió a abrir: manda su estado',
      pedido('AWAITING_ARRIVAL', { paymentStatus: 'PARTIAL' }),
      espera(),
      '07:55',
      { salida: SALIDA },
    ],
    [
      'espera y su reserva ya no existe: sale en la siguiente pasada',
      pedido('AWAITING_ARRIVAL'),
      espera({ sale: null, hoy: undefined }),
      '07:55',
      {},
    ],
    [
      'espera y se devolvió completa',
      pedido('AWAITING_ARRIVAL', { paymentStatus: 'REFUNDED' }),
      espera({ devuelta: true }),
      '07:55',
      { devuelto: true },
    ],
    ['pagado y sin aceptar: no le toca', pedido('PENDING_ACCEPTANCE'), espera(), '07:55', { salida: SALIDA }],
    ['pagado y sin aceptar: ya le toca', pedido('PENDING_ACCEPTANCE'), espera(), '08:45', {}],
    [
      'pagado y sin aceptar, con la clase cancelada: ella está en la barra',
      pedido('PENDING_ACCEPTANCE'),
      espera({ cancelada: true }),
      '07:55',
      {},
    ],
    [
      'pagado y sin aceptar, y la clase se canceló después de que pagó: la hora que tenía',
      pedido('PENDING_ACCEPTANCE'),
      espera({ cancelada: true, pagoAntes: true }),
      '07:55',
      { salida: SALIDA },
    ],
    [
      'pagado, devuelto completo y sin aceptar',
      pedido('PENDING_ACCEPTANCE', { paymentStatus: 'REFUNDED' }),
      espera({ devuelta: true }),
      '08:50',
      { devuelto: true },
    ],
    ['sin pagar', pedido('PENDING_ACCEPTANCE', { paymentStatus: 'PENDING' }), espera(), '07:55', {}],
    ['con un abono', pedido('PENDING_ACCEPTANCE', { paymentStatus: 'PARTIAL' }), espera(), '07:55', {}],
    ['ya salió a la barra', pedido('ACCEPTED', { arrivedAt: a('08:45') }), espera(), '08:50', {}],
    ['ya salió y se devolvió completa', pedido('READY', { arrivedAt: a('08:45') }), espera({ devuelta: true }), '08:50', {}],
    ['ya había salido una vez', pedido('PENDING_ACCEPTANCE', { arrivedAt: a('07:50') }), espera(), '07:55', {}],
    ['no es de salida', pedido('AWAITING_ARRIVAL'), undefined, '07:55', {}],
  ])('%s', (_caso, f, e, hora, sale) => {
    expect(enEspera(f, e, a(hora))).toEqual(sale)
  })
})

describe('paraElla: lo que lee la clienta', () => {
  const SU_CLASE = { hora: SALIDA.hora, clase: SALIDA.clase }
  const CERRADO = new Date('2026-12-22T15:00:00Z')
  it.each<[string, ReturnType<typeof pedido> & { refundedAt?: Date }, EsperaDeSalida | undefined, ReturnType<typeof paraElla>]>([
    ['espera', pedido('AWAITING_ARRIVAL'), espera(), { estado: 'AWAITING_ARRIVAL', refundedAt: null, salida: SALIDA, enEspera: true }],
    [
      'pagado y sin aceptar: todavía no le toca',
      pedido('PENDING_ACCEPTANCE'),
      espera(),
      { estado: 'PENDING_ACCEPTANCE', refundedAt: null, salida: SALIDA, enEspera: true },
    ],
    [
      'pagado y sin aceptar: ya le toca',
      pedido('PENDING_ACCEPTANCE'),
      espera({ sale: a('08:00') }),
      { estado: 'PENDING_ACCEPTANCE', refundedAt: null, salida: SU_CLASE },
    ],
    [
      'espera y su reserva ya no existe: no hay hora que decir',
      pedido('AWAITING_ARRIVAL'),
      espera({ sale: null, hoy: undefined }),
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, enEspera: true },
    ],
    [
      'espera y su cuenta se volvió a abrir: ya no está pagada',
      pedido('AWAITING_ARRIVAL', { paymentStatus: 'PARTIAL' }),
      espera(),
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, salida: SALIDA },
    ],
    [
      'espera y su clase se canceló: por qué, aunque además le devolvieran una parte',
      pedido('AWAITING_ARRIVAL'),
      espera({ cancelada: true, avisos: ['CLASE_CANCELADA', 'CON_DEVOLUCION'] }),
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, salida: { ...SALIDA, motivo: 'CLASE_CANCELADA' }, enEspera: true },
    ],
    [
      'espera y termina con la barra cerrada',
      pedido('AWAITING_ARRIVAL'),
      espera({ avisos: ['BARRA_CERRADA'] }),
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, salida: { ...SALIDA, motivo: 'BARRA_CERRADA' }, enEspera: true },
    ],
    [
      'una devolución en parte no es un motivo para ella',
      pedido('AWAITING_ARRIVAL'),
      espera({ avisos: ['CON_DEVOLUCION'] }),
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, salida: SALIDA, enEspera: true },
    ],
    [
      'devuelto completo: ya como lo deja el cierre',
      pedido('AWAITING_ARRIVAL'),
      espera({ devuelta: true }),
      { estado: 'COMPLETED', refundedAt: a('08:00'), salida: SU_CLASE },
    ],
    [
      'devuelto completo y sin clase: igual, sin su hora',
      pedido('AWAITING_ARRIVAL'),
      espera({ devuelta: true, cancelada: true }),
      { estado: 'COMPLETED', refundedAt: a('08:00') },
    ],
    [
      'devuelto completo y sin aceptar: tampoco espera',
      pedido('PENDING_ACCEPTANCE'),
      espera({ devuelta: true }),
      { estado: 'COMPLETED', refundedAt: a('08:00'), salida: SU_CLASE },
    ],
    [
      'ya salió a la barra: sólo su clase, sin motivo',
      pedido('ACCEPTED', { arrivedAt: a('07:59') }),
      espera({ avisos: ['BARRA_CERRADA'] }),
      { estado: 'ACCEPTED', refundedAt: null, salida: SU_CLASE },
    ],
    [
      'ya salió y su clase se canceló',
      pedido('READY', { arrivedAt: a('07:59') }),
      espera({ cancelada: true }),
      { estado: 'READY', refundedAt: null },
    ],
    [
      'espera sin ser de salida (hz:be9ff982:D1), ya pagado',
      pedido('AWAITING_ARRIVAL'),
      undefined,
      { estado: 'AWAITING_ARRIVAL', refundedAt: null, enEspera: true },
    ],
    [
      'espera sin ser de salida y su tarjeta todavía no se cobra',
      pedido('AWAITING_ARRIVAL', { paymentStatus: 'PENDING' }),
      undefined,
      { estado: 'AWAITING_ARRIVAL', refundedAt: null },
    ],
    [
      'espera sin ser de salida y se devolvió',
      { ...pedido('COMPLETED'), refundedAt: CERRADO },
      undefined,
      { estado: 'COMPLETED', refundedAt: CERRADO },
    ],
    ['uno normal, pagado y sin aceptar', pedido('PENDING_ACCEPTANCE'), undefined, { estado: 'PENDING_ACCEPTANCE', refundedAt: null }],
    ['uno normal, en preparación', pedido('ACCEPTED'), undefined, { estado: 'ACCEPTED', refundedAt: null }],
  ])('%s', (_caso, f, e, ve) => {
    expect(paraElla({ refundedAt: null, ...f }, e, a('08:00'))).toEqual(ve)
  })

  const SE_DEVOLVIO = a('08:52')
  it.each<[OnlineOrderStatus, Date | undefined]>([
    ['PENDING_ACCEPTANCE', undefined],
    ['AWAITING_ARRIVAL', undefined],
    ['ACCEPTED', a('08:45')],
    ['READY', a('08:45')],
    ['COMPLETED', a('08:45')],
  ])('devuelto completo (%s): lo mismo mientras espera que ya soltado, con la hora de esa devolución', (status, arrivedAt) => {
    const f = { ...pedido(status, { arrivedAt }), refundedAt: null }
    const e = { devuelta: true, ultimaDevolucion: SE_DEVOLVIO }
    const DEVUELTO = { estado: 'COMPLETED', refundedAt: SE_DEVOLVIO }
    expect(paraElla(f, espera(e), a('09:10'))).toEqual({ ...DEVUELTO, salida: SU_CLASE })
    expect(paraElla(f, espera({ ...e, cancelada: true }), a('09:10'))).toEqual(DEVUELTO)
    expect(paraElla(f, espera({ devuelta: true }), a('09:10'))).toEqual({ estado: 'COMPLETED', refundedAt: a('09:10'), salida: SU_CLASE })
    expect(paraElla({ ...f, refundedAt: CERRADO }, espera({ devuelta: true }), a('09:10'))).toMatchObject({ refundedAt: CERRADO })
  })

  it.each<OnlineOrderStatus>(['EXPIRED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_STAFF', 'REJECTED'])(
    'ya cerrado (%s): aunque se haya devuelto o haya algo que revisar, como siempre',
    status => {
      const f = { ...pedido(status, { arrivedAt: a('08:45') }), refundedAt: null }
      for (const extra of [{ devuelta: true, ultimaDevolucion: SE_DEVOLVIO }, { avisos: ['BARRA_CERRADA' as const] }])
        expect(paraElla(f, espera(extra), a('09:10'))).toEqual({ estado: status, refundedAt: null, salida: SU_CLASE })
    },
  )

  describe.each([
    ['su clase se canceló', { cancelada: true, avisos: ['CLASE_CANCELADA', 'CON_DEVOLUCION'] }, 'CLASE_CANCELADA', {}],
    ['termina con la barra cerrada', { avisos: ['BARRA_CERRADA'] }, 'BARRA_CERRADA', { salida: SU_CLASE }],
  ] as Array<[string, Partial<EsperaDeSalida>, string, object]>)('ya soltado, y %s', (_caso, extra, motivo, deSiempre) => {
    const ve = (status: OnlineOrderStatus, arrivedAt: Date | null, paymentStatus: PaymentStatus = 'PAID') =>
      paraElla({ status, arrivedAt, paymentStatus, refundedAt: null }, espera(extra), a('09:10'))

    it('a su hora o después: la barra lo confirma con ella antes de prepararlo, así que sigue leyendo su aviso y que espera', () => {
      const SU_AVISO = { estado: 'ACCEPTED', refundedAt: null, salida: { ...SALIDA, motivo } }
      for (const hora of ['08:45', '09:05']) expect(ve('ACCEPTED', a(hora))).toEqual({ ...SU_AVISO, enEspera: true })
      expect(ve('ACCEPTED', a('08:45'), 'PARTIAL')).toEqual(SU_AVISO) // se volvió a abrir: ya no está pagada
    })

    it('antes de su hora (ella está ahí), ya listo o ya entregado: como siempre', () => {
      const unSegundoAntes = new Date(a('08:45').getTime() - 1000)
      expect(ve('ACCEPTED', unSegundoAntes)).toEqual({ estado: 'ACCEPTED', refundedAt: null, ...deSiempre })
      for (const status of ['READY', 'COMPLETED'] as const)
        expect(ve(status, a('08:45'))).toEqual({ estado: status, refundedAt: null, ...deSiempre })
    })
  })

  it.each<[string, Partial<EsperaDeSalida>, object]>([
    ['nada que revisar', {}, { salida: SU_CLASE }],
    ['devuelto en parte', { avisos: ['CON_DEVOLUCION'], ultimaDevolucion: SE_DEVOLVIO }, { salida: SU_CLASE }],
    ['su reserva ya no existe', { sale: null, hoy: undefined }, {}],
  ])('ya soltado a su hora, %s: como siempre', (_caso, extra, ve) => {
    for (const status of ['ACCEPTED', 'READY', 'COMPLETED'] as const) {
      const f = { ...pedido(status, { arrivedAt: a('08:45') }), refundedAt: null }
      expect(paraElla(f, espera(extra), a('09:10'))).toEqual({ estado: status, refundedAt: null, ...ve })
    }
  })

  // La venta original de un «Cambio» queda en cero sin que le hayan regresado dinero: se llevó otra bebida.
  it.each<OnlineOrderStatus>(['ACCEPTED', 'READY', 'COMPLETED'])(
    'ya soltado (%s) y con un «Cambio»: como siempre, no «Devuelto»',
    status => {
      const f = { ...pedido(status, { arrivedAt: a('08:45') }), refundedAt: null }
      const e = espera({ devuelta: true, conCambio: true, ultimaDevolucion: SE_DEVOLVIO })
      expect(paraElla(f, e, a('09:10'))).toEqual({ estado: status, refundedAt: null, salida: SU_CLASE })
    },
  )

  it('lo ya cerrado conserva la hora en que se cerró', () => {
    const f = { ...pedido('COMPLETED'), refundedAt: CERRADO }
    expect(paraElla(f, undefined, a('08:00'))).toEqual({ estado: 'COMPLETED', refundedAt: CERRADO })
  })
})
