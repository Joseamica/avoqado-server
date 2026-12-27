import * as fs from 'fs'
import * as path from 'path'
import { VenueType } from '@prisma/client'
import {
  calificacionAlNacer,
  firmarPreguntas,
  leerPreguntas,
  motivosDeCalificacion,
  queSePregunta,
  type VentaPorCalificar,
} from '@/utils/calificacion'

const db = (type: VenueType | null) => ({ venue: { findUnique: jest.fn().mockResolvedValue(type ? { type } : null) } }) as any

describe('calificacionAlNacer: con qué nace «Pedir calificación» en un aparato nuevo', () => {
  it.each(['RESTAURANT', 'BAR', 'HOTEL_RESTAURANT', 'SALON', 'SPA'] as VenueType[])(
    '%s: nace prendida (la de fábrica, sin guardar nada)',
    async type => {
      expect(await calificacionAlNacer(db(type), 'v1')).toEqual({})
    },
  )

  it.each(['CAFE', 'FAST_FOOD', 'RETAIL_STORE', 'PHARMACY', 'CLINIC', 'FITNESS', 'HOTEL', 'OTHER'] as VenueType[])(
    '%s: nace apagada, y como excepción del aparato para que «Guardar y aplicar» de la organización no la prenda',
    async type => {
      expect(await calificacionAlNacer(db(type), 'v1')).toEqual({
        config: { settings: { showReviewScreen: false } },
        configOverrides: { showReviewScreen: false },
      })
    },
  )

  it('conserva lo demás que ya traía la configuración', async () => {
    const config = { purchaseOrder: { id: 'po1' }, settings: { showTipScreen: false } }
    expect(await calificacionAlNacer(db('RETAIL_STORE'), 'v1', config)).toEqual({
      config: { purchaseOrder: { id: 'po1' }, settings: { showTipScreen: false, showReviewScreen: false } },
      configOverrides: { showReviewScreen: false },
    })
  })

  it('si quien da de alta el aparato ya eligió, manda su elección', async () => {
    expect(await calificacionAlNacer(db('RETAIL_STORE'), 'v1', { settings: { showReviewScreen: true } })).toEqual({})
  })

  it('un negocio que no se encuentra no cambia nada', async () => {
    expect(await calificacionAlNacer(db(null), 'v1')).toEqual({})
  })

  // Un alta nueva que lo olvide dejaría a las tiendas pidiendo estrellas sin que nadie las prendiera.
  it('todo lugar de src/ que crea un aparato la usa', () => {
    const src = path.resolve(__dirname, '../../../src')
    const archivos = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name)
        return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
      })
    const altas = archivos(src).filter(f => /\bterminal\.(create|createMany|upsert)\(/.test(fs.readFileSync(f, 'utf8')))
    expect(altas.length).toBeGreaterThanOrEqual(6)
    expect(altas.filter(f => !fs.readFileSync(f, 'utf8').includes('calificacionAlNacer(')).map(f => path.relative(src, f))).toEqual([])
  })
})

describe('motivosDeCalificacion: las palabras son del giro', () => {
  it.each([
    ['RESTAURANT', 'Comida'],
    ['CAFE', 'Comida'],
    ['HOTEL_RESTAURANT', 'Comida'],
    ['NIGHTCLUB', 'Servicio'],
    ['SALON', 'Servicio'],
    ['CLINIC', 'Servicio'],
    ['CLOTHING', 'Producto'],
    ['PHARMACY', 'Producto'],
    ['OTHER', 'Servicio'],
  ] as [VenueType, string][])('%s → %s', (type, palabra) => {
    expect(motivosDeCalificacion(type)).toEqual(['Tiempo de espera', 'Atención', palabra, 'Otro'])
  })
})

// docs/audit/2026-12-27-calificacion-fase-2/mapa-de-flujos.md (hz:736a17d8:D1): el número es el de su fila.
describe('queSePregunta: sólo a quien tiene la pantalla enfrente, ya pagó y ya lo vivió', () => {
  const ahora = new Date('2026-12-27T18:00:00Z')
  const hace = (min: number) => new Date(ahora.getTime() - min * 60_000)
  const venta = (v: Partial<VentaPorCalificar> = {}): VentaPorCalificar => ({
    giro: 'RETAIL_STORE',
    origen: 'AVOQADO_ANDROID',
    tipo: 'DINE_IN',
    abierta: hace(1),
    enMesa: false,
    metodo: 'CREDIT_CARD',
    laCajaSeEncarga: false,
    renglones: [{ creditPackId: null, giftCardId: null }],
    cita: null,
    ...v,
  })
  const cita = (min: number, status = 'CHECKED_IN') => ({ status, startsAt: hace(min) }) as VentaPorCalificar['cita']

  it.each<[string, Partial<VentaPorCalificar>, string, string, string]>([
    //                                                                                     cliente      terminal     ticket
    ['1 · comida que se paga al pedir', { giro: 'CAFE' }, 'PRINCIPAL', 'PRINCIPAL', 'TODAS'],
    [
      '1 · comida para llevar, aunque haya esperado',
      { giro: 'CAFE', tipo: 'TAKEOUT', abierta: hace(40) },
      'PRINCIPAL',
      'PRINCIPAL',
      'TODAS',
    ],
    ['2 · ya comió y paga', { giro: 'RESTAURANT', abierta: hace(15) }, 'TODAS', 'PRINCIPAL', 'TODAS'],
    ['2 · 14 min todavía no', { giro: 'HOTEL_RESTAURANT', abierta: hace(14) }, 'PRINCIPAL', 'PRINCIPAL', 'TODAS'],
    ['3 · tienda', {}, 'TODAS', 'PRINCIPAL', 'TODAS'],
    ['4 y 5 · mesa', { giro: 'RESTAURANT', enMesa: true, abierta: hace(90) }, 'NADA', 'PRINCIPAL', 'TODAS'],
    [
      '5 · mesa que la caja manda a la terminal',
      { giro: 'BAR', enMesa: true, abierta: hace(90), laCajaSeEncarga: true },
      'NADA',
      'PRINCIPAL',
      'TODAS',
    ],
    ['6 · mesa en efectivo', { giro: 'RESTAURANT', enMesa: true, abierta: hace(90), metodo: 'CASH' }, 'NADA', 'NADA', 'TODAS'],
    ['7 · débito', { metodo: 'DEBIT_CARD' }, 'TODAS', 'PRINCIPAL', 'TODAS'],
    ['8 · otra forma de pago', { metodo: 'OTHER' }, 'TODAS', 'NADA', 'TODAS'],
    ['9 · la pantalla de la caja pregunta', { laCajaSeEncarga: true }, 'TODAS', 'NADA', 'TODAS'],
    ['12 · cita que empezó hace 15 min', { giro: 'SALON', cita: cita(15) }, 'TODAS', 'PRINCIPAL', 'TODAS'],
    ['12 · cita recién empezada', { giro: 'SALON', cita: cita(5) }, 'PRINCIPAL', 'PRINCIPAL', 'TODAS'],
    ['12 · cita terminada antes de su hora', { giro: 'SALON', cita: cita(-10, 'COMPLETED') }, 'TODAS', 'PRINCIPAL', 'TODAS'],
    ['13 · ya llegó, pero no empieza', { giro: 'SALON', cita: cita(-10) }, 'NADA', 'NADA', 'TODAS'],
    ['13 · anticipo', { giro: 'SALON', cita: cita(-2000, 'CONFIRMED') }, 'NADA', 'NADA', 'TODAS'],
    ['13 · cargo por no llegar', { giro: 'SALON', cita: cita(60, 'NO_SHOW') }, 'NADA', 'NADA', 'TODAS'],
    ['14 · sólo un paquete', { giro: 'FITNESS', renglones: [{ creditPackId: 'p', giftCardId: null }] }, 'NADA', 'NADA', 'TODAS'],
    ['14 · sólo una tarjeta de regalo', { renglones: [{ creditPackId: null, giftCardId: 'g' }] }, 'NADA', 'NADA', 'TODAS'],
    [
      '14 · paquete y además un producto',
      {
        renglones: [
          { creditPackId: 'p', giftCardId: null },
          { creditPackId: null, giftCardId: null },
        ],
      },
      'TODAS',
      'PRINCIPAL',
      'TODAS',
    ],
    ['7 · importe sin productos', { renglones: [] }, 'TODAS', 'PRINCIPAL', 'TODAS'],
    [
      '18 · pedido en línea que se paga al recoger',
      { giro: 'RESTAURANT', origen: 'WEB', tipo: 'PICKUP', abierta: hace(20) },
      'PRINCIPAL',
      'PRINCIPAL',
      'PRINCIPAL',
    ],
    [
      '18 · pedido en línea cobrado con la terminal desde la caja que ya pregunta',
      { giro: 'RESTAURANT', origen: 'WEB', tipo: 'PICKUP', laCajaSeEncarga: true },
      'PRINCIPAL',
      'NADA',
      'PRINCIPAL',
    ],
    [
      '18 · folio web cobrado en efectivo en la terminal: la tiene la cajera',
      { giro: 'RESTAURANT', origen: 'WEB', tipo: 'PICKUP', metodo: 'CASH' },
      'PRINCIPAL',
      'NADA',
      'PRINCIPAL',
    ],
    [
      '18 · folio web de sólo paquetes',
      { giro: 'FITNESS', origen: 'WEB', renglones: [{ creditPackId: 'p', giftCardId: null }] },
      'NADA',
      'NADA',
      'PRINCIPAL',
    ],
    [
      '19 · entrega propia: enfrente de la caja está el repartidor',
      { giro: 'RESTAURANT', tipo: 'DELIVERY', abierta: hace(60) },
      'NADA',
      'PRINCIPAL',
      'TODAS',
    ],
    [
      '19 · entrega cobrada con la terminal en la puerta',
      { giro: 'RETAIL_STORE', tipo: 'DELIVERY', laCajaSeEncarga: true },
      'NADA',
      'PRINCIPAL',
      'TODAS',
    ],
    ['18 · liga de pago', { origen: 'PAYMENT_LINK' }, 'PRINCIPAL', 'PRINCIPAL', 'PRINCIPAL'],
  ])('%s', (_fila, v, cliente, terminal, ticket) => {
    expect({
      cliente: queSePregunta('cliente', venta(v), ahora),
      terminal: queSePregunta('terminal', venta(v), ahora),
      ticket: queSePregunta(undefined, venta(v), ahora),
    }).toEqual({ cliente, terminal, ticket })
  })
})

describe('el comprobante de lo que se le mostró', () => {
  const visto = { principal: '¿El resultado?', extra: ['¿La atención?', '¿La puntualidad?'] }

  it('regresa los textos tal como salieron', () => {
    expect(leerPreguntas(firmarPreguntas('ticket-1', visto), 'ticket-1')).toEqual(visto)
    expect(leerPreguntas(firmarPreguntas('ticket-1', { principal: null, extra: [] }), 'ticket-1')).toEqual({ principal: null, extra: [] })
  })

  it('no vale el de otro ticket, uno alterado ni cualquier otra cosa', () => {
    const bueno = firmarPreguntas('ticket-1', visto)
    const [, firma] = bueno.split('.')
    const otro = Buffer.from(JSON.stringify(['ticket-1', 'Texto ajeno'])).toString('base64url')
    for (const malo of [`${otro}.${firma}`, `${bueno}x`, 'x', '.', '', undefined, 7]) expect(leerPreguntas(malo, 'ticket-1')).toBeNull()
    expect(leerPreguntas(bueno, 'ticket-2')).toBeNull()
  })
})
