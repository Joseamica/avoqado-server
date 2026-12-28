// Tienda híbrida T7 (R7): en «Nadie» basta el nombre; el teléfono sólo es obligatorio con tarjeta en línea.
import { createOrderSchema } from '@/schemas/public/onlineOrdering.schema'

const pedido = (body: Record<string, unknown> = {}, customer: Record<string, unknown> = { name: 'María', phone: '5543453965' }) => ({
  params: { venueSlug: 'flautas' },
  body: { items: [{ productId: 'p1', quantity: 1 }], paymentMode: 'PAY_AT_PICKUP', expectedTotal: '206.00', customer, ...body },
})

describe('createOrderSchema (público)', () => {
  it('al pagar en caja el teléfono es OPCIONAL: basta el nombre', () => {
    expect(createOrderSchema.safeParse(pedido({}, { name: 'María' })).success).toBe(true)
  })

  it('D661 (r1 #12): con tarjeta en línea el teléfono también es OPCIONAL en el esquema; «Mi equipo» lo exige en el servicio y «Nadie» usa el de la sesión', () => {
    expect(createOrderSchema.safeParse(pedido({ paymentMode: 'CARD_ONLINE' }, { name: 'María' })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ paymentMode: 'CARD_ONLINE' })).success).toBe(true)
    // Un teléfono que sí viene se sigue validando también con tarjeta.
    expect(createOrderSchema.safeParse(pedido({ paymentMode: 'CARD_ONLINE' }, { name: 'María', phone: '123' })).success).toBe(false)
  })

  it('un teléfono que sí viene se sigue validando', () => {
    expect(createOrderSchema.safeParse(pedido({}, { name: 'María', phone: '123' })).success).toBe(false)
  })

  it('channel es opcional y sólo QR o LINK', () => {
    expect(createOrderSchema.safeParse(pedido({ channel: 'QR' })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ channel: 'LINK' })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ channel: 'WHATSAPP' })).success).toBe(false)
  })

  it('S11: beneficios es opcional, con la MISMA forma que al cotizar (en español), y el cupón sale sin bytes de control', () => {
    expect(createOrderSchema.safeParse(pedido({ beneficios: { premioId: 'r1', puntos: 50, cupon: 'DIEZ' } })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ beneficios: {} })).success).toBe(true)
    const puntos = createOrderSchema.safeParse(pedido({ beneficios: { puntos: 1.5 } }))
    expect(puntos.success).toBe(false)
    if (!puntos.success) expect(puntos.error.issues[0].message).toBe('Los puntos deben ser un número entero')
    const cupon = createOrderSchema.safeParse(pedido({ beneficios: { cupon: 'DI\u001bEZ' } }))
    expect(cupon.success && (cupon.data.body as { beneficios: { cupon: string } }).beneficios.cupon).toBe('DIEZ')
  })

  it('pedir sin caja prendida: modalidad y ventana vista son aditivas; AL_LLEGAR con tarjeta exige la ventana que vio (hz:be9ff982:D1)', () => {
    const vista = { abrimosVisto: '2026-12-03T15:00:00.000Z', valeHastaVisto: '2026-12-04T03:00:00.000Z' }
    expect(createOrderSchema.safeParse(pedido({ modalidad: 'AL_LLEGAR', ...vista })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ modalidad: 'AL_LLEGAR', ...vista, abrimosVisto: null })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ modalidad: 'AHORA' })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ modalidad: 'AHORA', paymentMode: 'CARD_ONLINE' })).success).toBe(true)
    expect(createOrderSchema.safeParse(pedido({ modalidad: 'AL_LLEGAR', paymentMode: 'CARD_ONLINE', ...vista })).success).toBe(true)
    const tarjeta = createOrderSchema.safeParse(
      pedido({ modalidad: 'AL_LLEGAR', paymentMode: 'CARD_ONLINE', abrimosVisto: vista.abrimosVisto }),
    )
    expect(tarjeta.success).toBe(false)
    if (!tarjeta.success)
      expect(tarjeta.error.issues[0]).toMatchObject({
        path: ['body', 'paymentMode'],
        message: 'Para que se prepare al llegar, se paga en caja',
      })
    const rara = createOrderSchema.safeParse(pedido({ modalidad: 'MAÑANA' }))
    expect(!rara.success && rara.error.issues[0].message).toBe('Modalidad inválida')
    const hora = createOrderSchema.safeParse(pedido({ modalidad: 'AL_LLEGAR', valeHastaVisto: 'mañana' }))
    expect(!hora.success && hora.error.issues[0].message).toBe('Hora inválida')
  })

  it('Shake al salir (hz:a5bfc2b4:D1): la salida va completa, sólo «al llegar» y se paga en la barra', () => {
    const salida = { modalidad: 'AL_LLEGAR', salidaCodigo: 'RES-AB12CD', salidaVista: '2026-12-22T15:00:00.000Z' }
    const mensaje = (o: Record<string, unknown>) => {
      const r = createOrderSchema.safeParse(pedido({ ...salida, ...o }))
      return r.success ? null : r.error.issues[0].message
    }
    expect(mensaje({})).toBeNull()
    expect(createOrderSchema.parse(pedido(salida)).body).toMatchObject(salida)
    const seEligeAlLlegar = 'Lo que pides para tu salida se paga en la barra al llegar'
    expect(mensaje({ modalidad: 'AHORA' })).toBe(seEligeAlLlegar)
    expect(mensaje({ modalidad: undefined })).toBe(seEligeAlLlegar)
    expect(mensaje({ paymentMode: 'CARD_ONLINE' })).not.toBeNull()
    expect(mensaje({ modalidad: undefined, paymentMode: 'CARD_ONLINE' })).toBe(seEligeAlLlegar)
    expect(mensaje({ salidaVista: undefined })).toBe('Falta la salida que viste')
    expect(mensaje({ salidaCodigo: undefined })).toBe('Falta la reserva de tu salida')
    expect(mensaje({ salidaCodigo: 'X'.repeat(41) })).toBe('Reserva inválida')
    expect(mensaje({ salidaVista: 'a las 9' })).toBe('Hora inválida')
  })
})
