import { esMensualidad, FOTO_ILEGIBLE, fotoDe, VIGENCIA_DE_LA_FOTO_MS, type CondicionDelPlan } from '@/services/planesLibres/fotoDelPlan'
import type { ObligacionDeCobro, PlanQueManda } from '@/services/planesLibres/planQueManda'

const FIN = new Date('2027-01-15T06:00:00.000Z')
const ANTES = new Date(FIN.getTime() - 1)
const GRACIA = new Date('2027-01-18T06:00:00.000Z')

const usa = (o: Partial<PlanQueManda> = {}): PlanQueManda => ({
  fuente: 'LOCAL',
  tipo: 'PRUEBA',
  contratoId: 'c1',
  planId: 'BASICO_2',
  planName: 'Básico',
  rango: 1,
  baseTier: 'FREE',
  featureCodes: [],
  seatCap: 3,
  finDeCobertura: FIN,
  finDeGracia: GRACIA,
  finDelContrato: FIN,
  ...o,
})
const NADA = usa({ fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', rango: 0, finDelContrato: null })
const cobra = (tipo: ObligacionDeCobro['tipo'], estado: ObligacionDeCobro['estado'], o: Partial<ObligacionDeCobro> = {}) =>
  ({
    tipo,
    estado,
    id: 'ob1',
    revision: 1,
    planId: 'BASICO_2',
    ofertaNumero: 2,
    intervalo: 'MONTHLY',
    importeCents: 57884,
    seCobraEl: FIN,
    hasta: GRACIA,
    ...o,
  }) as ObligacionDeCobro
const suNombre = { nombre: 'Básico (el que autorizó)', nivel: 'OTRO' as const }
const foto = (manda: PlanQueManda, obligacion: ObligacionDeCobro | null, ahora = ANTES, yaPago = false, porCortar: string | null = null) =>
  fotoDe({ manda, obligacion, porCortar, yaPago }, obligacion ? suNombre : undefined, ahora)

describe('B4 P5 T1 · fotoDe: lo que dice la foto del plan', () => {
  type Tipo = NonNullable<PlanQueManda['tipo']>
  // Cada forma en que se le puede cobrar, y si eso es una mensualidad y si paga. Escrito a mano.
  const COBROS: [string, ObligacionDeCobro | null, { mensualidad: boolean; paga: boolean }][] = [
    ['sin cobro', null, { mensualidad: false, paga: false }],
    ['tarjeta guardada', cobra('APUNTE', 'AL_DIA'), { mensualidad: false, paga: false }],
    ['tarjeta cobrándose', cobra('APUNTE', 'COBRANDO'), { mensualidad: false, paga: false }],
    ['tarjeta rechazada', cobra('APUNTE', 'FALLO'), { mensualidad: false, paga: false }],
    ['tarjeta por revisar', cobra('APUNTE', 'REVISAR'), { mensualidad: false, paga: false }],
    ['suscripción al corriente', cobra('SUSCRIPCION', 'AL_DIA'), { mensualidad: true, paga: true }],
    ['suscripción cobrándose', cobra('SUSCRIPCION', 'COBRANDO'), { mensualidad: true, paga: true }],
    ['suscripción rechazada', cobra('SUSCRIPCION', 'FALLO'), { mensualidad: false, paga: true }],
  ]
  // Lo que usa hoy → su condición antes de vencer, y desde el instante en que vence.
  const TIPOS: [Tipo, (cobro: ObligacionDeCobro | null) => CondicionDelPlan, CondicionDelPlan][] = [
    ['SUSCRIPCION', () => 'PAGADO', 'POR_RENOVAR'],
    ['PREPAGO', () => 'PAGADO', 'POR_RENOVAR'],
    ['CORTESIA', () => 'CORTESIA', 'POR_RENOVAR'],
    ['PRUEBA', c => (c?.tipo === 'APUNTE' ? 'PRUEBA_CON_TARJETA' : 'PRUEBA_SIN_TARJETA'), 'POR_RENOVAR'],
    ['PRORROGA', () => 'PRORROGA', 'PRORROGA'],
  ]

  it.each(TIPOS.flatMap(([tipo, antes, despues]) => COBROS.map(([nombre, cobro, es]) => ({ tipo, nombre, cobro, es, antes, despues }))))(
    '$tipo · $nombre: la fecha decide antes que el tipo, y el cobro se queda igual',
    ({ tipo, cobro, es, antes, despues }) => {
      const manda = usa({ tipo, fuente: tipo === 'SUSCRIPCION' ? 'HIBRIDO' : 'LOCAL' })
      const vigente = foto(manda, cobro, ANTES)
      expect(vigente).toEqual({
        legible: true,
        nivel: 'OTRO',
        planId: 'BASICO_2',
        nombre: 'Básico',
        condicion: antes(cobro),
        yaPago: es.paga,
        cobroTipo: cobro?.tipo ?? null,
        cobroPlanId: cobro ? 'BASICO_2' : null,
        cobroNombre: cobro ? 'Básico (el que autorizó)' : null,
        cobroNivel: cobro ? 'OTRO' : null,
        cobroIntervalo: cobro ? 'MONTHLY' : null,
        cobroCents: cobro ? 57884 : null,
        cobroEstado: cobro?.estado ?? null,
      })
      // En sus 3 días sólo cambia la condición: pierde «Pagado» y conserva la mensualidad.
      expect(foto(manda, cobro, FIN)).toEqual({ ...vigente, condicion: despues })
      expect(cobro ? esMensualidad(cobro) : false).toBe(es.mensualidad)
    },
  )

  it('la tarjeta de OTRO plan no es la tarjeta de esa prueba', () => {
    expect(foto(usa(), cobra('APUNTE', 'AL_DIA', { planId: 'PRO' })).condicion).toBe('PRUEBA_SIN_TARJETA')
  })

  it('una cortesía Premium encima: usa Premium de cortesía, y lo que se cobra y lo que ya pagó salen aparte', () => {
    const premium = usa({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', baseTier: 'PREMIUM' })
    // Sobre un Pro pagado con la baja puesta: nada que cobrar, y ya pagó.
    expect(foto(premium, null, ANTES, true)).toMatchObject({ nivel: 'PREMIUM', condicion: 'CORTESIA', yaPago: true, cobroTipo: null })
    // Sobre su Básico con tarjeta: el nombre y el nivel de lo que se cobra son los suyos, nunca los de Premium.
    expect(foto(premium, cobra('SUSCRIPCION', 'AL_DIA'))).toMatchObject({
      nivel: 'PREMIUM',
      nombre: 'Premium',
      cobroPlanId: 'BASICO_2',
      cobroNombre: 'Básico (el que autorizó)',
      cobroNivel: 'OTRO',
    })
  })

  it('cancelado con días pagados: «Pagado» y ya pagó, sin cobro', () => {
    expect(foto(usa({ tipo: 'SUSCRIPCION', fuente: 'HIBRIDO', baseTier: 'PRO', planId: 'PRO' }), null, ANTES, true)).toMatchObject({
      nivel: 'PRO',
      condicion: 'PAGADO',
      yaPago: true,
      cobroTipo: null,
      cobroEstado: null,
    })
  })

  it('reembolsado que se sigue cobrando: sin nivel ni condición, con su cobro; con un clásico, igual: su nivel lo dice lo clásico', () => {
    const clasico = usa({
      fuente: 'CLASICO',
      tipo: null,
      contratoId: null,
      planId: 'PRO',
      planName: 'Pro',
      baseTier: 'PRO',
      finDelContrato: null,
    })
    for (const manda of [NADA, clasico])
      expect(foto(manda, cobra('SUSCRIPCION', 'AL_DIA'))).toMatchObject({
        legible: true,
        nivel: null,
        planId: null,
        nombre: null,
        condicion: null,
        yaPago: true,
        cobroTipo: 'SUSCRIPCION',
        cobroNombre: 'Básico (el que autorizó)',
        cobroCents: 57884,
      })
  })

  // Codex P5 r4 #2: vencidos sus 3 días ya no hay cobro que anunciar, pero hasta que el barrido la corta Stripe todavía la puede cobrar.
  it('🔴 una suscripción por cortar sigue siendo de quien paga, aunque ya no use nada ni se le anuncie un cobro', () => {
    expect(foto(NADA, null, ANTES, false, 'sub_1')).toEqual({ ...foto(NADA, null), yaPago: true })
    expect(foto(NADA, null)).toMatchObject({ legible: true, yaPago: false })
  })

  it('el importe o el intervalo de un cobro que no se saben salen vacíos (nunca 0)', () => {
    expect(foto(usa(), cobra('SUSCRIPCION', 'AL_DIA', { importeCents: null, intervalo: null }))).toMatchObject({
      legible: true,
      cobroNivel: 'OTRO',
      cobroCents: null,
      cobroIntervalo: null,
    })
  })

  it.each([
    ['no se leyó nada de él', undefined],
    ['sólo se supo su id', { nombre: 'BASICO_2', nivel: null }],
  ])('un cobro cuyo nivel no se pudo leer (%s) deja la foto por confirmar: sin nivel es sólo «no se le cobra nada»', (_, delCobro) => {
    for (const manda of [usa(), NADA])
      expect(fotoDe({ manda, obligacion: cobra('SUSCRIPCION', 'AL_DIA'), porCortar: null, yaPago: true }, delCobro, ANTES)).toEqual(
        FOTO_ILEGIBLE,
      )
  })

  it('un tipo de contrato que no se conoce no recibe una condición por descarte: queda por confirmar', () => {
    expect(foto(usa({ tipo: 'REGALO' as never }), null)).toMatchObject({ legible: false, nivel: null, planId: null, condicion: null })
  })

  it('la foto vale tres pasadas del conciliador (15 minutos)', () => {
    expect(VIGENCIA_DE_LA_FOTO_MS).toBe(3 * 5 * 60 * 1000)
  })
})
