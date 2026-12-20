/**
 * Planes libres (B1, Task A3): la validación de una entrada v2 del editor y la definición que sale de ella.
 *
 * Cada regla con su prueba y su ruta exacta (`planes.<id>.<campo>`): el SUPERADMIN pinta cada aviso junto a su campo.
 */
import {
  definicionDesdeEntradaV2,
  planOfferInputV2,
  problemasDeLaOfertaV2,
  type PlanOfferInputV2,
} from '@/services/billing/problemasDeLaOfertaV2'
import { planOfferDefinitionV2, type CualquierDefinicion, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { entradaDesdeDefinicion, problemasDeLaOferta } from '@/services/billing/planOffer'
import {
  conCampo,
  conFunciones,
  conId,
  definicionDePrueba,
  definicionV2DePrueba,
  entradaV2Valida,
  idsDeLaVersion,
  sinFuncion,
  sinPlan,
} from '@tests/__helpers__/planOfferFixtures'

const ids = new Set(['FREE', 'PRO', 'PREMIUM', 'BASICO_2'])
const problemas = (
  entrada: PlanOfferInputV2,
  existieron: ReadonlySet<string> = ids,
  vigente: CualquierDefinicion = definicionV2DePrueba(),
) => problemasDeLaOfertaV2(entrada, vigente, existieron)

describe('problemasDeLaOfertaV2', () => {
  it('una entrada válida no tiene problemas', () => {
    expect(problemas(entradaV2Valida())).toEqual([])
  })

  it.each([
    ['falta PRO', sinPlan('PRO'), 'planes.PRO', /Gratis, Pro y Premium siempre están/],
    ['FREE fuera de rango 0', conCampo('FREE', 'rango', 1), 'planes.FREE.rango', /Gratis va siempre abajo/],
    ['FREE no es el primero', conCampo('BASICO_2', 'rango', -1), 'planes.FREE.rango', /Gratis va siempre abajo/],
    ['Gratis oculto', conCampo('FREE', 'estado', 'OCULTO'), 'planes.FREE.estado', /Gratis no se retira ni se oculta/],
    ['rango repetido', conCampo('BASICO_2', 'rango', 2), 'planes.BASICO_2.rango', /mismo lugar de la escalera/],
    ['PRO arriba de PREMIUM', conCampo('PRO', 'rango', 4), 'planes.PRO.rango', /Pro va abajo de Premium/],
    ['id con minúsculas', conId('BASICO_2', 'Basico_2'), 'planes.Basico_2.id', /MAYÚSCULAS/],
    ['id BASICO', conId('BASICO_2', 'BASICO'), 'planes.BASICO.id', /reservado/],
    // BASICO_2 trae algo que PRO no
    [
      'escalera rota',
      conFunciones('BASICO_2', ['INVENTORY_TRACKING']),
      'planes.PRO.features',
      /también debe estar en Pro: INVENTORY_TRACKING/,
    ],
    // AUTO_REORDER sin INVENTORY_TRACKING (PREMIUM sí trae las dos: la escalera no se rompe)
    ['dependencia faltante', conFunciones('PRO', ['AUTO_REORDER']), 'planes.PRO.features', /AUTO_REORDER necesita INVENTORY_TRACKING/],
    [
      'función que no se vende en un plan',
      conFunciones('PREMIUM', ['BANKING_HUB']),
      'planes.PREMIUM.features',
      /no se puede poner en un plan/,
    ],
    ['usuarios bajan en plan publicado', conCampo('BASICO_2', 'usuarios', 2), 'planes.BASICO_2.usuarios', /sólo pueden subir/], // vigente: 3
    ['usuarios con tope donde no había', conCampo('PRO', 'usuarios', 50), 'planes.PRO.usuarios', /sólo pueden subir/], // vigente: sin límite
    ['quitar función de plan publicado', sinFuncion('PRO', REPARTO_V1.PRO[0]), 'planes.PRO.features', /no se quita nada: ADVANCED_REPORTS/],
    ['plan publicado desaparece', sinPlan('BASICO_2'), 'planes.BASICO_2', /ya se publicó/],
    ['trialDays 0', conCampo('BASICO_2', 'trialDays', 0), 'planes.BASICO_2.trialDays', /Sin tarjeta, la prueba es de 1 a 90 días/],
    ['precio con IVA menor a $10', conCampo('BASICO_2', 'monthlyNetCents', 800), 'planes.BASICO_2.monthlyNetCents', /entre \$10\.00/],
    ['plan de pago sin precio', conCampo('BASICO_2', 'annualNetCents', undefined), 'planes.BASICO_2.annualNetCents', /le falta/],
    ['Gratis con precio', conCampo('FREE', 'monthlyNetCents', 9900), 'planes.FREE.monthlyNetCents', /Gratis no lleva precio/],
    ['nombre de 1 carácter', conCampo('BASICO_2', 'displayName', 'B'), 'planes.BASICO_2.displayName', /de 2 a 24 caracteres/],
    [
      'nombres iguales sin importar mayúsculas',
      conCampo('BASICO_2', 'displayName', 'pro'),
      'planes.BASICO_2.displayName',
      /Ya hay otro plan/,
    ],
  ])('rechaza %s', (_, entrada, path, mensaje) => {
    expect(problemas(entrada)).toContainEqual({ path, message: expect.stringMatching(mensaje) })
  })

  // Coherencia B1 r1 #1: en B1 ningún plan nuevo pide tarjeta para la prueba (spec, «En 3a ningún plan nuevo pide tarjeta para la
  // prueba»): ni el alta ni «Tu plan» lo entregan. Pro y Premium clásicos sí la piden (su alta clásica con Stripe), como hoy.
  describe('coherencia #1: prueba con tarjeta sólo en Pro y Premium', () => {
    const conTarjeta = (id: string, dias: number) => {
      const e = entradaV2Valida()
      Object.assign(e.planes.find(p => p.id === id)!, { requiresCard: true, trialDays: dias })
      return e
    }
    it('un plan nuevo con tarjeta y días de prueba se rechaza en su campo, con qué hacer', () => {
      expect(problemas(conTarjeta('BASICO_2', 30))).toContainEqual({
        path: 'planes.BASICO_2.trialDays',
        message:
          'Por ahora un plan nuevo no pide tarjeta para su prueba: quita la tarjeta (prueba de 1 a 90 días) o deja 0 días (se paga desde el primer día).',
      })
    })
    it('un plan nuevo con tarjeta y 0 días (paga hoy) sigue valiendo', () => {
      expect(problemas(conTarjeta('BASICO_2', 0))).toEqual([])
    })
    it('Pro y Premium con tarjeta y 30 días siguen valiendo, como hoy', () => {
      expect(problemas(conTarjeta('PRO', 30))).toEqual([])
      expect(problemas(conTarjeta('PREMIUM', 30))).toEqual([])
    })
    it('la oferta v1 no cambia: Pro y Premium con tarjeta y 30 días se publican como hoy', () => {
      expect(problemasDeLaOferta(entradaDesdeDefinicion(definicionDePrueba()))).toEqual([])
    })
  })

  // Codex SA1 r1 #9: el tope cabe en la columna entera de la base (y es el mismo de la pantalla del SUPERADMIN). Es de la forma, que se
  // revisa antes que las reglas (`planOfferPreview.ts`).
  it('la forma rechaza más de 9,999 usuarios; 9,999 y «sin límite» pasan', () => {
    const forma = (usuarios: number | null) => planOfferInputV2.safeParse(conCampo('BASICO_2', 'usuarios', usuarios))
    const r = forma(10_000)
    expect(r.success).toBe(false)
    expect(r.error?.issues[0].message).toMatch(/9,999/)
    expect(forma(9999).success).toBe(true)
    expect(forma(null).success).toBe(true)
  })

  // Codex D1 código r1 #4: la escalera que lee el DASHBOARD (`planLadder`, los planes a la venta y el del negocio) tiene tope.
  it('a la venta van hasta 20 planes: el 21.º se señala en su estado', () => {
    const base = entradaV2Valida()
    const extra = Array.from({ length: 17 }, (_, i) => ({
      ...base.planes.find(p => p.id === 'BASICO_2')!,
      id: `EXTRA_${i}`,
      displayName: `Extra ${i}`,
      rango: 10 + i,
    }))
    const premium = base.planes.find(p => p.id === 'PREMIUM')!
    const veinte = { ...base, planes: [...base.planes.filter(p => p.id !== 'PREMIUM'), ...extra.slice(0, 16), { ...premium, rango: 100 }] }
    expect(problemas(veinte, new Set([...ids, ...extra.map(p => p.id)])).filter(p => /hasta 20/.test(p.message))).toEqual([])
    const veintiuno = { ...veinte, planes: [...veinte.planes.slice(0, -1), extra[16], { ...premium, rango: 100 }] }
    expect(problemas(veintiuno, new Set([...ids, ...extra.map(p => p.id)]))).toContainEqual({
      path: 'planes.PREMIUM.estado',
      message: expect.stringMatching(/hasta 20 planes/),
    })
  })

  it('un id repetido se señala en su campo', () => {
    const e = entradaV2Valida()
    e.planes.push({ ...e.planes[1], rango: 9 })
    expect(problemas(e)).toContainEqual({ path: 'planes.BASICO_2.id', message: 'El plan BASICO_2 está dos veces.' })
  })

  it('una liga en la entrada se rechaza: la genera el servidor, y sólo para un plan oculto', () => {
    const e = entradaV2Valida()
    Object.assign(e.planes[1], { ligaToken: 'liga-de-afuera' })
    expect(problemas(e)).toContainEqual({ path: 'planes.BASICO_2.ligaToken', message: expect.stringMatching(/la genera el servidor/) })
  })

  it('la escalera compara también PRO y PREMIUM aunque estén retirados', () => {
    const e = conFunciones('BASICO_2', ['INVENTORY_TRACKING'])
    e.planes.find(p => p.id === 'PRO')!.estado = 'RETIRADO'
    expect(problemas(e)).toContainEqual({ path: 'planes.PRO.features', message: expect.stringMatching(/INVENTORY_TRACKING/) })
  })

  it('un plan nuevo retirado sale de la escalera (Gratis se compara directo con Pro)', () => {
    const e = conFunciones('BASICO_2', ['INVENTORY_TRACKING'])
    e.planes.find(p => p.id === 'BASICO_2')!.estado = 'RETIRADO'
    expect(problemas(e)).toEqual([])
  })

  it('un id que existió en otra versión no se reusa con otro rango de significado', () => {
    const entrada = conId('BASICO_2', 'VIEJO')
    const conElViejo = new Set([...ids, 'VIEJO'])
    expect(problemas(entrada, conElViejo)).toContainEqual({ path: 'planes.VIEJO.id', message: expect.stringMatching(/ya lo usó/) })
    expect(problemas(entrada).map(p => p.path)).not.toContain('planes.VIEJO.id')
  })

  // Codex código r2 #5: `NONE` es el valor «ningún plan» de `data.plan.planFeaturePlans`; como id de un plan lo volvería ambiguo.
  it('r2 #5: el id NONE está reservado, como BASICO; NONE_2 y BASICO_2 sí se aceptan', () => {
    const desdeV1 = (entrada: PlanOfferInputV2) => problemas(entrada, new Set(['FREE', 'PRO', 'PREMIUM']), definicionDePrueba())
    expect(desdeV1(conId('BASICO_2', 'NONE'))).toContainEqual({ path: 'planes.NONE.id', message: expect.stringMatching(/reservado/) })
    expect(desdeV1(conId('BASICO_2', 'NONE_2'))).toEqual([])
    expect(desdeV1(entradaV2Valida())).toEqual([])
    // El esquema guardado tampoco lo admite (una definición que no pasó por el editor).
    const guardada = definicionV2DePrueba()
    guardada.planes[1].id = 'NONE'
    expect(planOfferDefinitionV2.safeParse(guardada).success).toBe(false)
    guardada.planes[1].id = 'NONE_2'
    expect(planOfferDefinitionV2.safeParse(guardada).success).toBe(true)
  })

  // Ola r7 (F, coherencia r5 #9): `SUELTO` es la opción «funciones sueltas» de la lista de precios y de su correo.
  it('ola r7 (F): el id SUELTO está reservado, en el editor y en el esquema guardado; SUELTO_2 sí se acepta', () => {
    const desdeV1 = (entrada: PlanOfferInputV2) => problemas(entrada, new Set(['FREE', 'PRO', 'PREMIUM']), definicionDePrueba())
    expect(desdeV1(conId('BASICO_2', 'SUELTO'))).toContainEqual({
      path: 'planes.SUELTO.id',
      message: 'El id SUELTO está reservado (quiere decir «funciones sueltas»): elige otro.',
    })
    expect(desdeV1(conId('BASICO_2', 'SUELTO_2'))).toEqual([])
    const guardada = definicionV2DePrueba()
    guardada.planes[1].id = 'SUELTO'
    expect(planOfferDefinitionV2.safeParse(guardada).success).toBe(false)
  })

  it('lo que sí se puede: usuarios que suben a sin límite, Pro oculto y un precio nuevo', () => {
    const e = conCampo('BASICO_2', 'usuarios', null)
    e.planes.find(p => p.id === 'PRO')!.estado = 'OCULTO'
    e.planes.find(p => p.id === 'PREMIUM')!.monthlyNetCents = 149900
    expect(problemas(e)).toEqual([])
  })

  it('con la v1 vigente, Gratis llega con 2 usuarios y Pro y Premium sin límite', () => {
    const v1 = definicionDePrueba()
    const e = sinPlan('BASICO_2')
    expect(problemas(e, new Set(['FREE', 'PRO', 'PREMIUM']), v1)).toEqual([])
    expect(problemas(conCampo('FREE', 'usuarios', 1), ids, v1)).toContainEqual({
      path: 'planes.FREE.usuarios',
      message: expect.stringMatching(/sólo pueden subir/),
    })
  })

  // Codex código r3 #1: el tope de Gratis es fijo (`FREE_TIER_SEAT_CAP`) y las invitaciones no leen el plan; anunciar otro número
  // dejaría a la dueña con un lugar prometido que el SERVIDOR le niega. Hasta que B4 haga que ese tope lea su plan, no se publica.
  describe('los usuarios de Gratis se quedan en el tope fijo', () => {
    it('Gratis con 3 usuarios no se publica', () => {
      expect(problemas(conCampo('FREE', 'usuarios', 3))).toEqual([
        { path: 'planes.FREE.usuarios', message: 'Por ahora los usuarios de Gratis se quedan en 2.' },
      ])
    })

    it('Gratis sin límite tampoco', () => {
      expect(problemas(conCampo('FREE', 'usuarios', null))).toContainEqual({
        path: 'planes.FREE.usuarios',
        message: 'Por ahora los usuarios de Gratis se quedan en 2.',
      })
    })

    it('Gratis con 2 sí se publica', () => {
      expect(problemas(conCampo('FREE', 'usuarios', 2))).toEqual([])
    })

    it('los demás planes no cambian: un plan nuevo suelta sus usuarios como antes', () => {
      expect(problemas(conCampo('BASICO_2', 'usuarios', 7))).toEqual([])
    })
  })

  it('una vigente con una función retirada de la venta no deja publicar nada: un solo aviso, en el plan más bajo que la trae', () => {
    const vigente = definicionV2DePrueba()
    for (const p of vigente.planes) if (p.id !== 'FREE') p.features = [...p.features, 'BANKING_HUB'].sort()
    expect(problemas(conCampo('PRO', 'displayName', 'x'), ids, vigente)).toEqual([
      {
        path: 'planes.BASICO_2.features',
        message:
          'No se puede publicar: la versión actual de los planes trae «Centro bancario» en Básico, y esa función ya se retiró de ' +
          'la venta. Pídele a ingeniería que la saque de los planes; mientras tanto no se puede publicar ningún cambio, ni ' +
          'siquiera de precio.',
      },
    ])
  })
})

describe('planOfferInputV2', () => {
  it('acepta la entrada del editor y rechaza un campo que no conoce (la liga incluida)', () => {
    expect(planOfferInputV2.safeParse(entradaV2Valida()).success).toBe(true)
    const conLiga = entradaV2Valida()
    Object.assign(conLiga.planes[1], { ligaToken: 'x' })
    expect(planOfferInputV2.safeParse(conLiga).success).toBe(false)
  })
})

describe('definicionDesdeEntradaV2', () => {
  const plan = (def: PlanOfferDefinitionV2, id: string) => def.planes.find(p => p.id === id)!

  it('la entrada de la vigente sin cambios arma la misma vigente (precios, priceId y nombres de producto)', () => {
    const def = definicionDesdeEntradaV2(entradaV2Valida(), definicionV2DePrueba())
    expect(def).toEqual(definicionV2DePrueba())
    expect(planOfferDefinitionV2.safeParse(def).success).toBe(true)
  })

  it('calcula el bruto y sólo la ranura cuyo bruto cambió pierde su priceId', () => {
    const def = definicionDesdeEntradaV2(conCampo('BASICO_2', 'monthlyNetCents', 59900), definicionV2DePrueba())
    expect(plan(def, 'BASICO_2').monthly).toEqual({ netCents: 59900, grossCents: 69484, stripePriceId: null })
    expect(plan(def, 'BASICO_2').annual).toEqual({ netCents: 499000, grossCents: 578840, stripePriceId: 'price_v2_basico_2_a' })
  })

  it('ordena por rango, recorta el nombre y un nombre nuevo pide su producto de Stripe', () => {
    const e = conCampo('BASICO_2', 'displayName', '  Esencial ')
    e.planes.reverse()
    const def = definicionDesdeEntradaV2(e, definicionV2DePrueba())
    expect(def.planes.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(plan(def, 'BASICO_2')).toMatchObject({ displayName: 'Esencial', stripeProductName: 'Plan Avoqado Esencial' })
    expect(plan(def, 'FREE')).toEqual({ id: 'FREE', displayName: 'Gratis', rango: 0, estado: 'EN_VENTA', features: [], usuarios: 2 })
  })

  it('la liga: un oculto nuevo la recibe, uno que ya la tenía la conserva y al dejar de estar oculto se va', () => {
    const recienOculto = definicionDesdeEntradaV2(conCampo('BASICO_2', 'estado', 'OCULTO'), definicionV2DePrueba())
    const liga = plan(recienOculto, 'BASICO_2').ligaToken!
    expect(liga).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(planOfferDefinitionV2.safeParse(recienOculto).success).toBe(true)

    const sigueOculto = definicionDesdeEntradaV2(conCampo('BASICO_2', 'estado', 'OCULTO'), recienOculto)
    expect(plan(sigueOculto, 'BASICO_2').ligaToken).toBe(liga)

    const aLaVenta = definicionDesdeEntradaV2(entradaV2Valida(), recienOculto)
    expect(plan(aLaVenta, 'BASICO_2')).not.toHaveProperty('ligaToken')
    expect(aLaVenta.planes.filter(p => p.estado !== 'OCULTO').some(p => p.ligaToken !== undefined)).toBe(false)
  })

  it('desde la v1 vigente conserva sus priceId y un plan nuevo nace sin precios de Stripe', () => {
    const v1 = definicionDePrueba({ ids: idsDeLaVersion('v1') })
    const def = definicionDesdeEntradaV2(entradaV2Valida(), v1)
    expect(plan(def, 'PRO').monthly?.stripePriceId).toBe('price_v1_pro_m')
    expect(plan(def, 'PREMIUM').annual?.stripePriceId).toBe('price_v1_premium_a')
    expect(plan(def, 'BASICO_2')).toMatchObject({
      monthly: { stripePriceId: null },
      annual: { stripePriceId: null },
      stripeProductName: 'Plan Avoqado Básico',
    })
  })
})
