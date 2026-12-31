import { seOfrecenEncargos } from '@/services/workOrders/disponibles'
import { PLANTILLAS } from '@/services/workOrders/plantillas'
import {
  claveDeCampo,
  diaDe,
  estadoDeCotizacion,
  estaVencida,
  folioDeEncargo,
  hayCambioPendiente,
  importeDelRenglon,
  queAprueba,
  queQuita,
  totalDeLaPieza,
  versionesQueCuentan,
} from '@/services/workOrders/reglas'

// La cantidad llega a 4 decimales, como se guarda.
const r = (quantity: number, unitPrice: number) => ({ concept: 'x', quantity: Number(quantity.toFixed(4)), unitPrice })

describe('importes', () => {
  it.each([
    ['1.5', '333.33', '500.00'],
    ['0.0333', '100', '3.33'],
    ['0.005', '3', '0.02'],
    ['0.125', '1', '0.13'], // la mitad exacta sube: con el redondeo «al par» daría 0.12
  ])('%s × %s = %s', (q, p, esperado) => expect(importeDelRenglon(q, p).toFixed(2)).toBe(esperado))

  it('suma renglones ya redondeados, no redondea la suma', () =>
    expect(totalDeLaPieza([r(1 / 3, 10), r(1 / 3, 10), r(1 / 3, 10)]).toFixed(2)).toBe('9.99'))

  it('sin renglones el total es cero', () => expect(totalDeLaPieza([]).toFixed(2)).toBe('0.00'))
})

describe('folio', () => {
  it.each([
    [1, 'E-0001'],
    [142, 'E-0142'],
    [12345, 'E-12345'],
  ])('%s → %s', (n, folio) => expect(folioDeEncargo(n)).toBe(folio))
})

describe('vigencia', () => {
  it('vence a la medianoche de la sucursal, no a la de UTC ni a la del servidor', () => {
    expect(estaVencida('2027-01-05', new Date('2027-01-06T07:59:59Z'), 'America/Tijuana')).toBe(false)
    expect(estaVencida('2027-01-05', new Date('2027-01-06T08:00:00Z'), 'America/Tijuana')).toBe(true)
    expect(estaVencida('2027-01-05', new Date('2027-01-06T05:00:00Z'), 'America/Cancun')).toBe(true)
  })

  it('con una zona inválida usa la de México en vez de tronar', () => {
    expect(diaDe(new Date('2027-01-06T05:59:59Z'), 'GMT-6')).toBe('2027-01-05')
    expect(diaDe(new Date('2027-01-06T06:00:00Z'), '')).toBe('2027-01-06')
  })
})

describe('clave de un dato', () => {
  it.each([
    ['Talla del anillo', [], 'talla-del-anillo'],
    ['  ¿Diseño / Relleno?  ', [], 'diseno-relleno'],
    ['Talla del anillo', ['talla-del-anillo'], 'talla-del-anillo-2'],
    ['Metal', ['metal', 'metal-2'], 'metal-3'],
    ['¿¡—!?', [], 'dato'],
    ['***', ['dato'], 'dato-2'],
  ])('%j con %j → %s', (label, usadas, clave) => expect(claveDeCampo(label, new Set(usadas))).toBe(clave))
})

describe('qué versión vale', () => {
  const nada = null
  const soloBorrador = { borrador: true, mandada: false }
  it.each([
    // aprobada, mandada, borrador, aprueba, quita, cambio pendiente
    [null, null, 1, 1, nada, false],
    [null, 1, null, 1, nada, false],
    [null, 1, 2, 2, soloBorrador, false],
    [1, null, null, null, nada, false],
    [1, null, 2, 2, soloBorrador, true],
    [1, 2, null, 2, { borrador: false, mandada: true }, true],
    [1, 2, 3, 3, { borrador: true, mandada: true }, true],
  ])('aprobada %s, mandada %s, borrador %s', (aprobada, mandada, borrador, aprueba, quita, cambio) => {
    const v = { aprobada, mandada, borrador }
    expect(queAprueba(v)).toBe(aprueba)
    expect(queQuita(v)).toEqual(quita)
    expect(hayCambioPendiente(v)).toBe(cambio)
  })
})

describe('estado de cada versión', () => {
  const fecha = new Date()
  const q = (id: string, cambios = {}) => ({ id, sentAt: fecha, acceptedAt: null, withdrawnAt: null, ...cambios })

  it.each([
    ['sin mandar', q('q1', { sentAt: null }), 'DRAFT'],
    ['la vigente', q('q1'), 'SENT'],
    ['mandada y ya no es la vigente', q('q0'), 'REPLACED'],
    ['retirada', q('q0', { withdrawnAt: fecha }), 'WITHDRAWN'],
    ['aprobada y vigente', q('q1', { acceptedAt: fecha }), 'ACCEPTED'],
    ['aprobada, con otra mandada después', q('q0', { acceptedAt: fecha }), 'ACCEPTED'],
  ])('%s', (_que, version, estado) => expect(estadoDeCotizacion(version, 'q1')).toBe(estado))

  it('separa aprobada, mandada y borrador; la vigente ya aprobada no es una mandada', () => {
    const [una, dos, tres] = [q('q1', { acceptedAt: fecha }), q('q2'), q('q3', { sentAt: null })]
    expect(versionesQueCuentan({ acceptedQuoteId: 'q1', currentQuoteId: 'q2' }, [tres, una, dos])).toEqual({
      aprobada: una,
      mandada: dos,
      borrador: tres,
    })
    expect(versionesQueCuentan({ acceptedQuoteId: 'q1', currentQuoteId: 'q1' }, [una])).toEqual({
      aprobada: una,
      mandada: null,
      borrador: null,
    })
    expect(versionesQueCuentan({ acceptedQuoteId: null, currentQuoteId: null }, [tres])).toEqual({
      aprobada: null,
      mandada: null,
      borrador: tres,
    })
  })
})

describe('plantillas', () => {
  it.each([
    ['general', 'pieza', ['Por empezar', 'En proceso', 'Terminado'], ['Medidas', 'Color']],
    ['jewelry', 'pieza', ['Diseño', 'Material', 'En taller', 'Acabado'], ['Talla', 'Metal', 'Piedra']],
    ['bakery', 'pastel', ['Por hornear', 'Horneado', 'Decorado'], ['Personas', 'Sabor', 'Relleno', 'Dedicatoria']],
    ['auto', 'vehículo', ['Por revisar', 'Esperando refacciones', 'En reparación', 'Prueba'], ['Placas', 'Marca y modelo', 'Kilometraje']],
  ])('%s: sus etapas y datos, y todos los datos nacen privados', (key, itemNoun, stages, labels) => {
    const plantilla = PLANTILLAS.find(p => p.key === key)
    expect(plantilla).toEqual({ key, itemNoun, stages, fields: labels.map(label => ({ label, visibleToCustomer: false })) })
  })

  it('son esas cuatro y ninguna más', () => expect(PLANTILLAS.map(p => p.key)).toEqual(['general', 'jewelry', 'bakery', 'auto']))
})

describe('Encargos escondido', () => {
  const antes = { ...process.env }
  afterEach(() => {
    process.env = { ...antes }
  })

  it.each([
    ['production', 'true', false],
    ['test', 'true', true],
    ['development', 'true', true],
    ['test', undefined, false],
    ['test', 'false', false],
  ])('NODE_ENV=%s y WORK_ORDERS_AVAILABLE=%s → %s', (nodeEnv, variable, esperado) => {
    process.env.NODE_ENV = nodeEnv
    if (variable === undefined) delete process.env.WORK_ORDERS_AVAILABLE
    else process.env.WORK_ORDERS_AVAILABLE = variable
    expect(seOfrecenEncargos()).toBe(esperado)
  })
})
