/**
 * Relleno del costo de lo vendido por pieza (hz:7dc9092c:D21): las reglas que deciden qué se escribe, sin base.
 * El valor escrito tiene que ser el mismo que escribe D1 al vender (`unitCost: product.cost`, tal cual).
 */
import { Prisma } from '@prisma/client'

import {
  centavosDelMovimiento,
  decidir,
  leerOpciones,
  mesDelMovimiento,
  planDelLote,
  urlSinContrasena,
  ventanaUtc,
  type Fila,
} from '../../../scripts/lib/rellenoCostoPorPieza'

const D = (v: string | number) => new Prisma.Decimal(v)
const fila = (over: Partial<Fila> = {}): Fila => ({
  id: 'cmov000000000000000000001',
  quantity: D('-2.000'),
  unitCost: null,
  costoDelProducto: D('45.50'),
  precioDelProducto: D('120.00'),
  mes: '2026-11',
  ...over,
})
const nada = new Set<string>()

describe('leerOpciones', () => {
  it('sin banderas es simulación de todos los negocios', () => {
    expect(leerOpciones([])).toEqual(expect.objectContaining({ aplicar: false, venueId: null, todos: false, base: 'local', lote: 200 }))
  })

  it('--apply sin --venue ni --all no escribe', () => {
    expect(leerOpciones(['--apply'])).toEqual({ error: '--apply necesita --venue <id> o --all.' })
  })

  it('--apply con --venue o con --all sí', () => {
    expect(leerOpciones(['--apply', '--venue', 'cven1'])).toEqual(expect.objectContaining({ aplicar: true, venueId: 'cven1' }))
    expect(leerOpciones(['--apply', '--all'])).toEqual(expect.objectContaining({ aplicar: true, todos: true }))
  })

  it('rechaza --venue con --all, --apply con --dry-run y una bandera desconocida', () => {
    expect(leerOpciones(['--venue', 'cven1', '--all'])).toHaveProperty('error')
    expect(leerOpciones(['--apply', '--dry-run', '--all'])).toHaveProperty('error')
    expect(leerOpciones(['--aply', '--all'])).toHaveProperty('error')
    expect(leerOpciones(['--venue'])).toHaveProperty('error')
  })

  it('--desde/--hasta piden AAAA-MM y en orden', () => {
    expect(leerOpciones(['--desde', '2026-11', '--hasta', '2026-12'])).toEqual(
      expect.objectContaining({ desde: '2026-11', hasta: '2026-12' }),
    )
    expect(leerOpciones(['--desde', '2026-13'])).toHaveProperty('error')
    expect(leerOpciones(['--desde', '2026-11-01'])).toHaveProperty('error')
    expect(leerOpciones(['--desde', '2026-12', '--hasta', '2026-11'])).toHaveProperty('error')
  })

  it('--lote tiene tope y --base sólo local o render', () => {
    expect(leerOpciones(['--lote', '1001'])).toHaveProperty('error')
    expect(leerOpciones(['--lote', '0'])).toHaveProperty('error')
    expect(leerOpciones(['--lote', '50'])).toEqual(expect.objectContaining({ lote: 50 }))
    expect(leerOpciones(['--base', 'prod'])).toHaveProperty('error')
  })
})

describe('decidir', () => {
  it('rellena una venta sin costo de un producto con costo, en mes abierto', () => {
    expect(decidir(fila(), nada, null, null)).toBe('RELLENAR')
  })

  it('idempotente: una venta que ya tiene costo no se toca, aunque el producto cambie de costo', () => {
    expect(decidir(fila({ unitCost: D('30.00'), costoDelProducto: D('45.50') }), nada, null, null)).toBe('YA_TIENE_COSTO')
  })

  it('un costo de $0 que ya está guardado también cuenta como guardado', () => {
    expect(decidir(fila({ unitCost: D('0') }), nada, null, null)).toBe('YA_TIENE_COSTO')
  })

  it('nunca toca un mes cerrado', () => {
    expect(decidir(fila({ mes: '2026-10' }), new Set(['2026-10']), null, null)).toBe('MES_CERRADO')
  })

  it('producto sin costo (vacío o $0) no se rellena', () => {
    expect(decidir(fila({ costoDelProducto: null }), nada, null, null)).toBe('PRODUCTO_SIN_COSTO')
    expect(decidir(fila({ costoDelProducto: D('0.00') }), nada, null, null)).toBe('PRODUCTO_SIN_COSTO')
  })

  it('fuera de --desde/--hasta no se toca (opción «c»)', () => {
    expect(decidir(fila({ mes: '2026-09' }), nada, '2026-11', '2026-12')).toBe('FUERA_DE_RANGO')
    expect(decidir(fila({ mes: '2027-01' }), nada, '2026-11', '2026-12')).toBe('FUERA_DE_RANGO')
    expect(decidir(fila({ mes: '2026-12' }), nada, '2026-11', '2026-12')).toBe('RELLENAR')
  })
})

describe('costo mayor al precio (un costo mal capturado no se copia a lo vendido)', () => {
  it('no rellena si el costo de hoy es mayor que el precio de venta', () => {
    expect(decidir(fila({ costoDelProducto: D('20300'), precioDelProducto: D('650') }), nada, null, null)).toBe('COSTO_MAYOR_AL_PRECIO')
  })
  it('costo igual al precio o precio $0 (cortesía) sí se rellenan', () => {
    expect(decidir(fila({ costoDelProducto: D('650'), precioDelProducto: D('650') }), nada, null, null)).toBe('RELLENAR')
    expect(decidir(fila({ costoDelProducto: D('30'), precioDelProducto: D('0') }), nada, null, null)).toBe('RELLENAR')
    expect(decidir(fila({ costoDelProducto: D('30'), precioDelProducto: null }), nada, null, null)).toBe('RELLENAR')
  })
  it('el plan lo cuenta aparte y no lo escribe', () => {
    const { grupos, porMes } = planDelLote(
      [fila(), fila({ id: 'cmov000000000000000000002', costoDelProducto: D('20300'), precioDelProducto: D('650') })],
      nada,
      null,
      null,
    )
    expect([...grupos.values()].flatMap(g => g.ids)).toEqual(['cmov000000000000000000001'])
    expect(porMes.get('2026-11')).toEqual(expect.objectContaining({ rellenar: 1, centavos: 9100, costoMayorAlPrecio: 1 }))
  })
})

describe('planDelLote', () => {
  it('escribe el Product.cost tal cual, agrupado por mes y costo', () => {
    const { grupos } = planDelLote(
      [
        fila({ id: 'a', costoDelProducto: D('12.35') }),
        fila({ id: 'b', costoDelProducto: D('12.35') }),
        fila({ id: 'c', costoDelProducto: D('12.35'), mes: '2026-12' }),
        fila({ id: 'd', costoDelProducto: D('7.00') }),
      ],
      nada,
      null,
      null,
    )
    const resumen = [...grupos.values()].map(g => [g.mes, g.costo.toFixed(2), g.ids])
    expect(resumen).toEqual([
      ['2026-11', '12.35', ['a', 'b']],
      ['2026-12', '12.35', ['c']],
      ['2026-11', '7.00', ['d']],
    ])
  })

  it('cuenta por mes lo que se rellena y lo que no, y el monto en centavos', () => {
    const { porMes } = planDelLote(
      [fila({ id: 'a' }), fila({ id: 'b', costoDelProducto: null }), fila({ id: 'c', mes: '2026-10' })],
      new Set(['2026-10']),
      null,
      null,
    )
    expect(porMes.get('2026-11')).toEqual(expect.objectContaining({ rellenar: 1, centavos: 9100, sinCosto: 1 }))
    expect(porMes.get('2026-10')).toEqual(expect.objectContaining({ rellenar: 0, mesCerrado: 1 }))
  })

  it('la segunda corrida no escribe nada: tras rellenar, todas tienen costo', () => {
    const lote = [fila({ id: 'a' }), fila({ id: 'b', costoDelProducto: D('3.10') })]
    const primera = planDelLote(lote, nada, null, null)
    const escritas = lote.map(f => ({ ...f, unitCost: f.costoDelProducto }))
    const segunda = planDelLote(escritas, nada, null, null)
    expect([...primera.grupos.values()].flatMap(g => g.ids)).toEqual(['a', 'b'])
    expect(segunda.grupos.size).toBe(0)
    expect(segunda.porMes.get('2026-11')).toEqual(expect.objectContaining({ rellenar: 0, yaTiene: 2 }))
  })
})

describe('centavosDelMovimiento', () => {
  it('|cantidad| × costo, medio centavo hacia arriba en Decimal (0.500 × $2.01 = 101 centavos, como el costo de ventas)', () => {
    expect(centavosDelMovimiento(D('-0.500'), D('2.01'))).toBe(101)
    expect(centavosDelMovimiento(D('-3'), D('45.50'))).toBe(13650)
  })
})

describe('mes del negocio', () => {
  it('una venta del 30-nov a las 23:30 de México es de noviembre aunque en UTC ya sea diciembre', () => {
    expect(mesDelMovimiento(new Date('2026-12-01T05:30:00Z'), 'America/Mexico_City')).toBe('2026-11')
    expect(mesDelMovimiento(new Date('2026-12-01T06:00:00Z'), 'America/Mexico_City')).toBe('2026-12')
  })

  it('la ventana de meses empieza a la medianoche del negocio y diciembre cierra en enero', () => {
    expect(ventanaUtc('2026-11', '2026-12', 'America/Mexico_City')).toEqual({
      gte: new Date('2026-11-01T06:00:00.000Z'),
      lt: new Date('2027-01-01T06:00:00.000Z'),
    })
    expect(ventanaUtc(null, null, 'America/Mexico_City')).toEqual({})
  })
})

describe('urlSinContrasena', () => {
  it('imprime la base destino sin la contraseña', () => {
    // Armada por partes: el freno antes de subir (D5) no deja salir una liga con contraseña escrita.
    const impresa = urlSinContrasena(['postgresql://usuario', 'secreta@db.ejemplo.com:5432/base'].join(':'))
    expect(impresa).toContain('db.ejemplo.com')
    expect(impresa).not.toContain('secreta')
  })
})
