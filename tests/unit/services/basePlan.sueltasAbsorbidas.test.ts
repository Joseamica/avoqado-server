/**
 * «Como lo hace Claude» — decisión del founder, 21-sep-2026.
 *
 * Al subir de plan, la función suelta que el plan YA incluye se cancela y se acreditan los días
 * no usados, en vez de cobrar las dos. Esta es la pieza que hoy no existía: saber CUÁLES absorbe
 * el plan al que te mudas. Es pura a propósito — decide, no cobra — para que la cotización y la
 * ejecución no puedan contestar distinto.
 */
import { sueltasAbsorbidasPorElPlan } from '../../../src/services/access/basePlan.service'
import { funcionesClasicas, REPARTOS_V1, REPARTO_V1, type Repartos } from '../../../src/services/access/repartoDePlanes'

describe('sueltasAbsorbidasPorElPlan', () => {
  it('PREMIUM absorbe inventario, que es su diferenciador', () => {
    expect(sueltasAbsorbidasPorElPlan('PREMIUM', ['INVENTORY_TRACKING'], REPARTOS_V1)).toEqual(['INVENTORY_TRACKING'])
  })

  it('PRO NO absorbe inventario: no se lo da, así que el cliente debe seguir pagándolo aparte', () => {
    expect(sueltasAbsorbidasPorElPlan('PRO', ['INVENTORY_TRACKING'], REPARTOS_V1)).toEqual([])
  })

  it('PRO sí absorbe lealtad y referidos, que ya vienen incluidos', () => {
    expect(sueltasAbsorbidasPorElPlan('PRO', ['LOYALTY_PROGRAM', 'REFERRAL_PROGRAM'], REPARTOS_V1)).toEqual([
      'LOYALTY_PROGRAM',
      'REFERRAL_PROGRAM',
    ])
  })

  it('un plan NUNCA se absorbe a sí mismo ni a otro plan', () => {
    expect(sueltasAbsorbidasPorElPlan('PREMIUM', ['PLAN_PRO', 'PLAN_PREMIUM'], REPARTOS_V1)).toEqual([])
  })

  it('lo que ya es gratis para todos se absorbe con cualquier plan', () => {
    // Pagar CHATBOT suelto es pagar de más SIEMPRE: está en el paquete gratis.
    expect(sueltasAbsorbidasPorElPlan('PRO', ['CHATBOT'], REPARTOS_V1)).toEqual(['CHATBOT'])
  })

  it('separa lo absorbido de lo que se conserva, en una lista mixta', () => {
    const sueltas = ['INVENTORY_TRACKING', 'LOYALTY_PROGRAM', 'PLAN_PRO']
    expect(sueltasAbsorbidasPorElPlan('PRO', sueltas, REPARTOS_V1)).toEqual(['LOYALTY_PROGRAM'])
  })

  it('sin sueltas no absorbe nada', () => {
    expect(sueltasAbsorbidasPorElPlan('PREMIUM', [], REPARTOS_V1)).toEqual([])
  })

  // Planes editables F2, Task 12a: el plan que se compra hoy trae lo de la VIGENTE (v3: inventario entra a Pro, promociones sale).
  it('con la v3, subir a Pro absorbe el inventario suelto y ya no las promociones', () => {
    const V3: Repartos = {
      vigente: 3,
      versiones: [
        { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
        {
          numero: 3,
          publicadaEn: new Date(),
          ...funcionesClasicas({
            FREE: [],
            PRO: [...REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'],
            PREMIUM: REPARTO_V1.PREMIUM,
          }),
        },
      ],
    }
    expect(sueltasAbsorbidasPorElPlan('PRO', ['INVENTORY_TRACKING', 'PROMOTIONS', 'LOYALTY_PROGRAM'], V3)).toEqual([
      'INVENTORY_TRACKING',
      'LOYALTY_PROGRAM',
    ])
  })
})
