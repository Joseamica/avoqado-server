import * as fs from 'fs'
import * as path from 'path'
import { VenueType } from '@prisma/client'
import { calificacionAlNacer, motivosDeCalificacion } from '@/utils/calificacion'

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
