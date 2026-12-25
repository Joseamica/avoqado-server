/**
 * Planes libres A8: «qué plan trae esta función» es UNA regla (`planQueLaTrae`) que recorre la escalera de la vigente v2 (el plan de
 * menor `rango` EN_VENTA que la trae; un OCULTO o RETIRADO nunca se nombra) y que, con la v1, queda como hoy. Los textos fijos
 * «Premium» (`nombreDelPlanParaTexto`) sólo cambian con una v2 vigente.
 */
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion } from '@tests/__helpers__/planOfferFixtures'

const mockVersion = jest.fn()
const mockReparto = jest.fn()
const mockPorNumero = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: () => mockVersion(),
  ofertaPorNumero: (n: number) => mockPorNumero(n),
}))
// Ola r3 #10: la versión con que la compra le vende a la titular su plan.
const mockTitular = jest.fn(async (_planId: string): Promise<number | null> => null)
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ofertaDeLaTitular: (_db: unknown, _venueId: string, planId: string) => mockTitular(planId),
}))
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartoDeLaVigente: () => mockReparto() }))

import { CODIGOS_EDITABLES } from '@/services/access/repartoDePlanes'
import { fraseDelCandado, mensajeSinFuncion, nombreDelPlanParaTexto, planQueLaTrae, textoDePlanRequerido } from '@/mcp/planGate'

const CODIGO = 'INVENTORY_TRACKING'

/** Una v2 donde BASICO_2 (rango 1) también trae `CODIGO`, además de Pro y Premium. */
function v2ConBasico(estadoDelBasico: 'EN_VENTA' | 'OCULTO' | 'RETIRADO' = 'EN_VENTA') {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  basico.features = [...basico.features, CODIGO]
  basico.estado = estadoDelBasico
  return d
}
/** Una v2 donde ningún plan trae `CODIGO`. */
function v2SinLaFuncion() {
  const d = definicionV2DePrueba()
  for (const p of d.planes) p.features = p.features.filter(c => c !== CODIGO)
  return d
}
const vigente = (definition: unknown, number = 4) => mockVersion.mockResolvedValue({ versionId: 'v', number, definition, respaldo: false })

beforeEach(() => {
  mockVersion.mockReset().mockResolvedValue(null)
  mockReparto.mockReset().mockResolvedValue({ FREE: [], PRO: [], PREMIUM: [CODIGO] })
})

it('el código de la prueba es uno que el editor mueve', () => {
  expect(CODIGOS_EDITABLES).toContain(CODIGO)
})

describe('planQueLaTrae', () => {
  it('con una v2, es el plan EN_VENTA de menor rango que la trae (BASICO_2), no el reparto Gratis/Pro/Premium', async () => {
    vigente(v2ConBasico())
    expect(await planQueLaTrae(CODIGO)).toEqual({ id: 'BASICO_2', nombre: 'Básico', gratis: false })
  })

  it('con BASICO_2 OCULTO (o RETIRADO) nombra el siguiente EN_VENTA que la trae', async () => {
    for (const estado of ['OCULTO', 'RETIRADO'] as const) {
      vigente(v2ConBasico(estado))
      expect(await planQueLaTrae(CODIGO)).toEqual({ id: 'PREMIUM', nombre: 'Premium', gratis: false })
    }
  })

  it('con una v2 donde ningún plan EN_VENTA la trae: null', async () => {
    vigente(v2SinLaFuncion())
    expect(await planQueLaTrae(CODIGO)).toBeNull()
  })

  it('si el plan que la trae es el gratis (rango 0), lo marca gratis', async () => {
    const d = definicionV2DePrueba()
    d.planes[0].features.push(CODIGO)
    vigente(d)
    expect(await planQueLaTrae(CODIGO)).toMatchObject({ id: 'FREE', gratis: true })
  })

  it('igual que antes con la v1 editada: el reparto de la vigente y los nombres fijos de siempre', async () => {
    vigente(definicionDePrueba({ ids: idsDeLaVersion('v4') }))
    mockReparto.mockResolvedValue({ FREE: [], PRO: [CODIGO], PREMIUM: [CODIGO] })
    expect(await planQueLaTrae(CODIGO)).toEqual({ id: 'PRO', nombre: 'Pro', gratis: false })
  })

  it('un código que el editor no mueve: undefined; si leer la oferta falla: undefined, sin lanzar', async () => {
    expect(await planQueLaTrae('NO_EXISTE_ESTE_CODIGO')).toBeUndefined()
    mockVersion.mockRejectedValue(new Error('base caída'))
    mockReparto.mockRejectedValue(new Error('base caída'))
    expect(await planQueLaTrae(CODIGO)).toBeUndefined()
  })
})

describe('textoDePlanRequerido (MCP) con la v2', () => {
  it('nombra BASICO_2 y no «Pro» cuando BASICO_2 también trae la función', async () => {
    vigente(v2ConBasico())
    const texto = await textoDePlanRequerido(CODIGO, 'El inventario')
    expect(texto).toContain('que trae el plan Básico')
    expect(texto).not.toContain('plan Pro')
  })
})

// Ola r3 #10 (coherencia r2 #6): la titular de un Básico (su versión 3, sin la función) cuando la vigente le agregó la función. La
// compra le vende SU versión: «Sube a Básico» no se la da; el candado nombra el siguiente plan que sí, o «Escríbenos».
describe('(ola r3 #10) textoDePlanRequerido con el negocio: como la compra se lo vendería a ELLA', () => {
  beforeEach(() => {
    vigente(v2ConBasico())
    mockTitular.mockReset().mockImplementation(async planId => (planId === 'BASICO_2' ? 3 : null))
    mockPorNumero.mockReset().mockImplementation(async (n: number) => ({ number: n, definition: definicionV2DePrueba() }))
  })
  afterEach(() => {
    mockListos = true
  })

  it('nunca su mismo plan si su versión no trae la función: el siguiente que sí (Premium)', async () => {
    const texto = await textoDePlanRequerido(CODIGO, 'El inventario', 'venue-1')
    expect(texto).toContain('que trae el plan Premium')
    expect(texto).not.toContain('plan Básico')
    expect(mockPorNumero).toHaveBeenCalledWith(3)
  })

  it('sin otro plan a la venta que la traiga: «Escríbenos», sin nombrar un plan', async () => {
    const d = v2ConBasico()
    d.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
    vigente(d)
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', 'venue-1')).toBe(
      `El inventario: el plan actual de este local no incluye esta función (requiere ${CODIGO}). Escríbenos para agregarla.`,
    )
  })

  it('sin negocio (o si no es titular), la vigente como hasta hoy (Básico)', async () => {
    expect(await textoDePlanRequerido(CODIGO, 'El inventario')).toContain('que trae el plan Básico')
    mockTitular.mockResolvedValue(null)
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', 'venue-1')).toContain('que trae el plan Básico')
  })

  it('con el interruptor apagado no pregunta por la titular: el texto de hoy', async () => {
    mockListos = false
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', 'venue-1')).toContain('que trae el plan Básico')
    expect(mockTitular).not.toHaveBeenCalled()
  })

  // Ola r6 (H): las consultas de varias sucursales (reportes avanzados, reservaciones) pasan las que leyeron.
  it('(ola r6, H) con una sola sucursal en la lista, como con el negocio; con varias, no nombra un plan (no hay «el» de la sucursal)', async () => {
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', ['venue-1'])).toContain('que trae el plan Premium')
    mockTitular.mockClear()
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', ['venue-1', 'venue-2'])).toBe(
      `El inventario: el plan actual de este local no incluye esta función (requiere ${CODIGO}). El dueño puede subir de plan en el dashboard (Configuración → Plan).`,
    )
    expect(mockTitular).not.toHaveBeenCalled()
    // Si ningún plan a la venta la trae, lo dice igual que con una.
    vigente(v2SinLaFuncion())
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', ['venue-1', 'venue-2'])).toContain('ya no se incluye en los planes')
  })

  it('(ola r6, H) con varias sucursales y el interruptor apagado (o la v1): el texto de hoy', async () => {
    mockListos = false
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', ['venue-1', 'venue-2'])).toBe(
      await textoDePlanRequerido(CODIGO, 'El inventario'),
    )
    mockListos = true
    vigente(definicionDePrueba(), 3)
    expect(await textoDePlanRequerido(CODIGO, 'El inventario', ['venue-1', 'venue-2'])).toBe(
      await textoDePlanRequerido(CODIGO, 'El inventario'),
    )
  })

  it('(ola r5, coherencia r3 #4) los candados del menú con el negocio: el siguiente plan que sí la trae, o «Escríbenos»', async () => {
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium', 'venue-1')).toBe('Premium')
    const d = v2ConBasico()
    d.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
    vigente(d)
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium', 'venue-1')).toBe('ESCRIBENOS')
    // Sin el negocio, como hasta hoy: la vigente (Básico).
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Básico')
  })
})

describe('nombreDelPlanParaTexto (textos fijos de menú y delivery)', () => {
  it('sin versión del editor: el texto de hoy, byte a byte', async () => {
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Premium')
    expect(await nombreDelPlanParaTexto(CODIGO, 'PREMIUM')).toBe('PREMIUM')
  })

  it('con una v1 editada que ya pone la función en Pro, sigue diciendo «Premium»', async () => {
    vigente(definicionDePrueba({ ids: idsDeLaVersion('v4') }))
    mockReparto.mockResolvedValue({ FREE: [], PRO: [CODIGO], PREMIUM: [CODIGO] })
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Premium')
  })

  it('con una v2 donde BASICO_2 es el primer EN_VENTA que la trae, dice su nombre', async () => {
    vigente(v2ConBasico())
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Básico')
  })

  it('con BASICO_2 OCULTO nombra el siguiente EN_VENTA', async () => {
    vigente(v2ConBasico('OCULTO'))
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Premium')
  })

  it('🔴 r1 #10: con una v2 donde ningún plan EN_VENTA la trae (sin la función, o Premium RETIRADO): null, nunca un plan retirado', async () => {
    vigente(v2SinLaFuncion())
    expect(await nombreDelPlanParaTexto(CODIGO, 'PREMIUM')).toBeNull()
    const retirado = definicionV2DePrueba()
    retirado.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
    vigente(retirado)
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBeNull()
  })

  it('nunca lanza: si leer la oferta falla, el texto de hoy', async () => {
    mockVersion.mockRejectedValue(new Error('base caída'))
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Premium')
  })

  it('con una v2 donde el plan gratis ya trae la función no dice «plan Gratis»: el texto de hoy', async () => {
    const d = definicionV2DePrueba()
    d.planes[0].features.push(CODIGO)
    vigente(d)
    expect(await nombreDelPlanParaTexto(CODIGO, 'Premium')).toBe('Premium')
  })
})

// B4 P5: los candados que hoy dicen «PRO», «PREMIUM» o «Premium» dan ese nombre a `fraseDelCandado`; sin él, «Pro» como siempre.
describe('(B4 P5) fraseDelCandado con el nombre que cada candado dice hoy', () => {
  const SIN_FRASE_DE_ORGANIZACION = { conPlan: (plan: string) => `del plan ${plan}`, retirada: 'ya no', escribenos: 'escríbenos' }
  const FRASES = { ...SIN_FRASE_DE_ORGANIZACION, sinNombre: 'de pago' }
  beforeEach(() => mockTitular.mockReset().mockResolvedValue(null))
  afterEach(() => {
    mockListos = true
  })

  it('apagado o con la v1: el nombre de hoy, con negocio o sin él; sin el parámetro, «Pro»', async () => {
    const deHoy = async () => {
      for (const venueId of ['venue-1', undefined]) {
        expect(await fraseDelCandado(CODIGO, venueId, FRASES, 'PREMIUM')).toBe('del plan PREMIUM')
        expect(await fraseDelCandado(CODIGO, venueId, FRASES)).toBe('del plan Pro')
      }
    }
    vigente(definicionDePrueba({ ids: idsDeLaVersion('v4') }))
    await deHoy()
    mockListos = false
    vigente(v2ConBasico())
    await deHoy()
  })

  it('con una v2: el plan que la compra le vende a ese negocio, nunca el de hoy', async () => {
    vigente(v2ConBasico())
    expect(await fraseDelCandado(CODIGO, 'venue-1', FRASES, 'PREMIUM')).toBe('del plan Básico')
  })

  it('con una v2 y sin poder nombrar uno (la trae el gratis, o una organización sin frase propia): el de hoy', async () => {
    vigente(v2ConBasico())
    expect(await fraseDelCandado(CODIGO, undefined, FRASES, 'PREMIUM')).toBe('de pago')
    expect(await fraseDelCandado(CODIGO, undefined, SIN_FRASE_DE_ORGANIZACION, 'PREMIUM')).toBe('del plan PREMIUM')
    const d = definicionV2DePrueba()
    d.planes[0].features.push(CODIGO)
    vigente(d)
    expect(await fraseDelCandado(CODIGO, 'venue-1', FRASES, 'PREMIUM')).toBe('del plan PREMIUM')
  })
})

// hz:1e91f553:D6: el 403 que las apps y el panel enseñan tal cual salía en inglés y con la clave interna.
describe('mensajeSinFuncion', () => {
  const PEDIRLO = 'Pídele al dueño del negocio que la active desde el dashboard (Configuración → Plan).'
  const FUNCION = 'La función «Inventario FIFO, recetas y costeo»'

  it('con la v1 dice qué función falta, en qué plan viene y a quién pedírsela, sin la clave interna', async () => {
    const texto = await mensajeSinFuncion(CODIGO, 'venue-1')
    expect(texto).toBe(`${FUNCION} viene en el plan Premium. ${PEDIRLO}`)
    expect(texto).not.toContain(CODIGO)
  })

  it('con una v2 donde ningún plan la trae, no recomienda subir de plan', async () => {
    vigente(v2SinLaFuncion())
    expect(await mensajeSinFuncion(CODIGO, 'venue-1')).toBe(`${FUNCION} ya no se incluye en los planes.`)
  })

  it('si ningún plan que ese negocio pueda contratar se la da: «Escríbenos», sin nombrar un plan', async () => {
    const d = v2ConBasico()
    d.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
    vigente(d)
    mockTitular.mockReset().mockImplementation(async planId => (planId === 'BASICO_2' ? 3 : null))
    mockPorNumero.mockReset().mockImplementation(async (n: number) => ({ number: n, definition: definicionV2DePrueba() }))
    expect(await mensajeSinFuncion(CODIGO, 'venue-1')).toBe(`${FUNCION} no viene en tu plan. Escríbenos para agregarla.`)
  })

  it('prueba vencida o suspendida: qué pasó y quién lo arregla, sin leer la oferta', async () => {
    expect(await mensajeSinFuncion(CODIGO, 'venue-1', 'PRUEBA_VENCIDA')).toBe(
      `La prueba de la función «Inventario FIFO, recetas y costeo» ya terminó. ${PEDIRLO}`,
    )
    expect(await mensajeSinFuncion(CODIGO, 'venue-1', 'SUSPENDIDA')).toBe(
      `${FUNCION} está suspendida por un pago fallido. Pídele al dueño del negocio que actualice el método de pago desde el dashboard (Configuración → Plan).`,
    )
  })

  it('un código que el catálogo no conoce, o la oferta sin leer: texto corto y sin inventar un plan', async () => {
    expect(await mensajeSinFuncion('NO_EXISTE', 'venue-1')).toBe(`Esta función no viene en tu plan. ${PEDIRLO}`)
    mockReparto.mockRejectedValue(new Error('sin base'))
    expect(await mensajeSinFuncion(CODIGO, 'venue-1')).toBe(`${FUNCION} no viene en tu plan. ${PEDIRLO}`)
  })
})
