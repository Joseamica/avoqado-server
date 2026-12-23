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
  cancelada: false,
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
  it('lo ya cerrado conserva la hora en que se cerró', () => {
    const f = { ...pedido('COMPLETED'), refundedAt: CERRADO }
    expect(paraElla(f, undefined, a('08:00'))).toEqual({ estado: 'COMPLETED', refundedAt: CERRADO })
  })
})
