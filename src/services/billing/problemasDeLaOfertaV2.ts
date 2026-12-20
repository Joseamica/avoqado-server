/**
 * Planes libres (B1, Task A3): la ENTRADA v2 del editor (la escalera de planes), lo que está mal en ella y la definición que se
 * guarda a partir de ella. Diseño: «Planes libres», §2 y §3.1.
 *
 * 🔴 El esquema guardado (`planOfferDefinitionV2`) sólo exige la forma; las reglas que todo lector da por hechas (Gratis en el
 * rango 0 y en venta, Pro abajo de Premium, la liga sólo en un plan oculto) se exigen AQUÍ, al entrar, y `definicionDesdeEntradaV2`
 * las conserva. Las reglas del nombre, la prueba, el precio y la lista de cada plan son las mismas de la v1 (`planOffer.ts`).
 */
import { randomBytes } from 'crypto'
import { z } from 'zod'
import { FREE_TIER_SEAT_CAP } from '../access/seatCap.service'
import {
  CAMPO_DESCONOCIDO,
  centavos,
  dias,
  nombreDelProductoEnStripe,
  problemaDeLaPrueba,
  problemaDelNombre,
  problemaDelPrecio,
  problemaDeRetiradas,
  problemasDeLaLista,
  siNo,
  texto,
  type PrecioDeLaVersion,
} from './planOffer'
import {
  aV2,
  brutoDeNeto,
  ID_DE_PLAN,
  PLANES_CLASICOS,
  planDe,
  type CualquierDefinicion,
  type EstadoDelPlan,
  type PlanDeLaVersion,
  type PlanOfferDefinitionV2,
} from './planOfferV2'

export interface EntradaDelPlanV2 {
  id: string
  displayName: string
  rango: number
  estado: EstadoDelPlan
  features: string[]
  usuarios: number | null
  monthlyNetCents?: number
  annualNetCents?: number
  requiresCard?: boolean
  trialDays?: number
}

/** Lo que escribe el founder: todos los planes (los retirados también), precios SIN IVA. La liga no va: la genera el SERVIDOR. */
export interface PlanOfferInputV2 {
  schemaVersion: 2
  planes: EntradaDelPlanV2[]
}

type Problema = { path: string; message: string }

const entradaDelPlanV2 = z
  .object({
    id: texto('el id del plan'),
    displayName: texto('el nombre'),
    rango: z
      .number({ required_error: 'Falta el rango.', invalid_type_error: 'El rango debe ser un número.' })
      .int('El rango debe ser un número entero.')
      .min(0, 'El rango no puede ser negativo.'),
    estado: z.enum(['EN_VENTA', 'OCULTO', 'RETIRADO'], { errorMap: () => ({ message: 'El estado del plan no es válido.' }) }),
    features: z.array(z.string({ invalid_type_error: 'Cada función debe ser un código de texto.' }), {
      required_error: 'Faltan las funciones del plan.',
      invalid_type_error: 'Las funciones deben ser una lista.',
    }),
    usuarios: z
      .number({ required_error: 'Faltan los usuarios.', invalid_type_error: 'Los usuarios deben ser un número.' })
      .int('Los usuarios deben ser un número entero.')
      .positive('Los usuarios deben ser mayor que cero.')
      // Codex SA1 r1 #9: cabe en la columna entera de la base; para más, «sin límite». El mismo tope de la pantalla del SUPERADMIN.
      .max(9999, 'Los usuarios van de 1 a 9,999; para más, elige «sin límite».')
      .nullable(),
    monthlyNetCents: centavos('el precio mensual sin IVA').optional(),
    annualNetCents: centavos('el precio anual sin IVA').optional(),
    requiresCard: siNo('si pide tarjeta').optional(),
    trialDays: dias().optional(),
  })
  .strict(CAMPO_DESCONOCIDO)

/** La ENTRADA v2 (forma; las reglas de negocio las dice `problemasDeLaOfertaV2`). */
export const planOfferInputV2: z.ZodType<PlanOfferInputV2> = z
  .object({
    schemaVersion: z.literal(2, { errorMap: () => ({ message: 'Versión de formato desconocida.' }) }),
    planes: z.array(entradaDelPlanV2, { required_error: 'Faltan los planes.', invalid_type_error: 'Los planes deben ser una lista.' }),
  })
  .strict(CAMPO_DESCONOCIDO)

const CAMPOS_DE_PAGO = ['monthlyNetCents', 'annualNetCents', 'requiresCard', 'trialDays'] as const
const MAX_PLANES_A_LA_VENTA = 20
const esClasico = (id: string) => (PLANES_CLASICOS as readonly string[]).includes(id)

/**
 * Lo que está mal en una entrada v2 (vacío = se puede publicar). `path` = `planes.<id>` o `planes.<id>.<campo>`.
 * `idsQueYaExistieron`: todo id de toda versión publicada (lo arma el publicador); un id vive para siempre.
 */
export function problemasDeLaOfertaV2(
  entrada: PlanOfferInputV2,
  vigente: CualquierDefinicion,
  idsQueYaExistieron: ReadonlySet<string>,
): Problema[] {
  // Como en la v1: una vigente con una función retirada de la venta no deja publicar nada, y el aviso va solo.
  const retirada = problemaDeRetiradas(vigente, 'vigente')
  if (retirada) return [retirada]

  const problemas: Problema[] = []
  const anota = (id: string, campo: string | null, message: string) =>
    problemas.push({ path: campo ? `planes.${id}.${campo}` : `planes.${id}`, message })
  const publicada = aV2(vigente)
  const planes = entrada.planes
  const ids = planes.map(p => p.id)

  // Gratis, Pro y Premium siempre están (toda versión los trae), y un plan publicado nunca se borra: sólo se retira.
  for (const v of publicada.planes) {
    if (ids.includes(v.id)) continue
    anota(
      v.id,
      null,
      esClasico(v.id)
        ? `Falta el plan ${v.displayName}: Gratis, Pro y Premium siempre están.`
        : `«${v.displayName}» ya se publicó: no se borra; para dejar de venderlo, retíralo u ocúltalo.`,
    )
  }

  planes.forEach((p, i) => {
    const antes = planDe(publicada, p.id)

    if (!ID_DE_PLAN.test(p.id)) anota(p.id, 'id', 'El id va en MAYÚSCULAS, números y _ (de 2 a 24) y empieza con una letra.')
    else if (p.id === 'BASICO') anota(p.id, 'id', 'El id BASICO está reservado para el Plan Básico de antes: elige otro.')
    // Codex código r2 #5: `NONE` es el valor «ningún plan» de `planFeaturePlans`; como id de un plan lo volvería ambiguo.
    else if (p.id === 'NONE') anota(p.id, 'id', 'El id NONE está reservado (quiere decir «ningún plan»): elige otro.')
    // Ola r7 (F, coherencia r5 #9): `SUELTO` es la opción «funciones sueltas» de la lista de precios y de su correo.
    else if (p.id === 'SUELTO') anota(p.id, 'id', 'El id SUELTO está reservado (quiere decir «funciones sueltas»): elige otro.')
    if (ids.indexOf(p.id) !== i) anota(p.id, 'id', `El plan ${p.id} está dos veces.`)
    if (!antes && idsQueYaExistieron.has(p.id)) anota(p.id, 'id', `El id ${p.id} ya lo usó un plan de otra versión: elige otro.`)

    const nombre = problemaDelNombre(p.displayName)
    if (nombre) anota(p.id, 'displayName', nombre)
    else if (
      planes.some(o => o !== p && o.displayName.trim().toLocaleLowerCase('es-MX') === p.displayName.trim().toLocaleLowerCase('es-MX'))
    )
      anota(p.id, 'displayName', `Ya hay otro plan que se llama «${p.displayName.trim()}».`)

    if (planes.some(o => o !== p && o.rango === p.rango)) anota(p.id, 'rango', 'Hay otro plan en el mismo lugar de la escalera.')

    // La entrada nunca trae liga (el esquema la rechaza); si llega por otro camino, no se acepta.
    if ((p as { ligaToken?: unknown }).ligaToken !== undefined)
      anota(p.id, 'ligaToken', 'La liga de un plan oculto la genera el servidor: no va en lo que se publica.')

    if (p.id === 'FREE') {
      for (const campo of CAMPOS_DE_PAGO) if (p[campo] !== undefined) anota(p.id, campo, 'Gratis no lleva precio, prueba ni tarjeta.')
    } else {
      for (const campo of CAMPOS_DE_PAGO)
        if (p[campo] === undefined) anota(p.id, campo, 'A un plan de pago le falta su precio o sus términos.')
      if (p.requiresCard !== undefined && p.trialDays !== undefined) {
        const prueba = problemaDeLaPrueba(p.requiresCard, p.trialDays)
        if (prueba) anota(p.id, 'trialDays', prueba)
        // Coherencia B1 r1 #1 (spec: «En 3a ningún plan nuevo pide tarjeta para la prueba»): ni el alta ni «Tu plan» la entregan; sólo
        // Pro y Premium conservan su alta clásica con tarjeta. Lo que no se puede entregar, no se publica.
        else if (!esClasico(p.id) && p.requiresCard && p.trialDays > 0)
          anota(
            p.id,
            'trialDays',
            'Por ahora un plan nuevo no pide tarjeta para su prueba: quita la tarjeta (prueba de 1 a 90 días) o deja 0 días (se paga desde el primer día).',
          )
      }
      for (const campo of ['monthlyNetCents', 'annualNetCents'] as const) {
        const precio = p[campo] === undefined ? null : problemaDelPrecio(p[campo])
        if (precio) anota(p.id, campo, precio)
      }
    }

    for (const message of problemasDeLaLista(p.features)) anota(p.id, 'features', message)

    if (antes) {
      // Un plan publicado: los usuarios sólo suben (`null` = sin límite, el máximo) y no se le quita ninguna función.
      if (p.usuarios !== null && (antes.usuarios === null || p.usuarios < antes.usuarios))
        anota(
          p.id,
          'usuarios',
          `Los usuarios de un plan ya publicado sólo pueden subir (hoy: ${antes.usuarios ?? 'sin límite'}). Para bajarlos, crea otro plan.`,
        )
      const quitadas = antes.features.filter(c => !p.features.includes(c))
      if (quitadas.length)
        anota(p.id, 'features', `De un plan ya publicado no se quita nada: ${quitadas.join(', ')}. Para dejar de venderlo, retíralo.`)
    }
  })

  // Codex D1 código r1 #4: la escalera que lee cada cliente (`planLadder`: los planes a la venta y el del negocio) va acotada; el
  // DASHBOARD la lee hasta 50. Una página de precios con más de 20 planes ya no se puede leer.
  for (const p of [...planes]
    .sort((a, b) => a.rango - b.rango)
    .filter(p => p.estado === 'EN_VENTA')
    .slice(MAX_PLANES_A_LA_VENTA))
    anota(p.id, 'estado', `A la venta van hasta ${MAX_PLANES_A_LA_VENTA} planes: oculta o retira otro para vender éste.`)

  const free = planes.find(p => p.id === 'FREE')
  if (free) {
    if (free.rango !== 0 || planes.some(p => p.id !== 'FREE' && p.rango <= 0))
      anota('FREE', 'rango', 'Gratis va siempre abajo de todos, en el rango 0.')
    if (free.estado !== 'EN_VENTA') anota('FREE', 'estado', 'Gratis no se retira ni se oculta.')
    // Codex código r3 #1: el tope de Gratis es fijo (`getVenueSeatCap` y `assertCanAddSeatsBulk` no leen el plan); anunciar otro
    // número promete un lugar que las invitaciones niegan. Se quita cuando B4 haga que ese tope lea el plan (`planesLibresListos.ts`).
    if (free.usuarios !== FREE_TIER_SEAT_CAP)
      anota('FREE', 'usuarios', `Por ahora los usuarios de Gratis se quedan en ${FREE_TIER_SEAT_CAP}.`)
  }
  const pro = planes.find(p => p.id === 'PRO')
  const premium = planes.find(p => p.id === 'PREMIUM')
  if (pro && premium && pro.rango >= premium.rango) anota('PRO', 'rango', 'Pro va abajo de Premium.')

  // La escalera: cada plan trae todo lo del de abajo. Cuentan los que no están retirados y SIEMPRE Gratis, Pro y Premium, para
  // que un plan nuevo traiga todo lo de su plan clásico de abajo (una app vieja que decide por rango cierra de más, nunca abre).
  const escalera = planes.filter(p => p.estado !== 'RETIRADO' || esClasico(p.id)).sort((a, b) => a.rango - b.rango)
  for (let i = 1; i < escalera.length; i++) {
    const abajo = escalera[i - 1]
    const arriba = escalera[i]
    const faltan = [...new Set(abajo.features.filter(c => !arriba.features.includes(c)))].sort()
    if (faltan.length)
      anota(
        arriba.id,
        'features',
        `Lo que trae ${abajo.displayName.trim()} también debe estar en ${arriba.displayName.trim()}: ${faltan.join(', ')}.`,
      )
  }
  return problemas
}

/**
 * La definición v2 que se guarda, a partir de una entrada YA validada y de la vigente:
 * - los planes en orden de rango, con el nombre recortado y las funciones ordenadas;
 * - el bruto se calcula (`brutoDeNeto`); la ranura (plan × periodicidad) cuyo bruto no cambió conserva su `stripePriceId`, la que
 *   cambió o es nueva queda `null` (su precio lo crea la publicación);
 * - el producto de Stripe se hereda si el nombre no cambió; si cambió o el plan es nuevo, se arma;
 * - la liga sólo en un plan OCULTO: la que ya tenía o una nueva; al dejar de estar oculto se va (y la de antes ya no sirve).
 */
export function definicionDesdeEntradaV2(entrada: PlanOfferInputV2, vigente: CualquierDefinicion): PlanOfferDefinitionV2 {
  const publicada = aV2(vigente)
  const planes = [...entrada.planes]
    .sort((a, b) => a.rango - b.rango)
    .map((e): PlanDeLaVersion => {
      const antes = planDe(publicada, e.id)
      const displayName = e.displayName.trim()
      const plan: PlanDeLaVersion = {
        id: e.id,
        displayName,
        rango: e.rango,
        estado: e.estado,
        features: [...e.features].sort(),
        usuarios: e.usuarios,
      }
      if (e.id !== 'FREE') {
        const ranura = (periodicidad: 'monthly' | 'annual', netCents: number): PrecioDeLaVersion => {
          const grossCents = brutoDeNeto(netCents)
          const previo = antes?.[periodicidad]
          return { netCents, grossCents, stripePriceId: previo && previo.grossCents === grossCents ? previo.stripePriceId : null }
        }
        plan.monthly = ranura('monthly', e.monthlyNetCents!)
        plan.annual = ranura('annual', e.annualNetCents!)
        plan.requiresCard = e.requiresCard
        plan.trialDays = e.trialDays
        plan.stripeProductName =
          antes && displayName === antes.displayName ? (antes.stripeProductName ?? null) : nombreDelProductoEnStripe(displayName)
      }
      if (e.estado === 'OCULTO') plan.ligaToken = antes?.ligaToken ?? randomBytes(16).toString('base64url')
      return plan
    })
  return { schemaVersion: 2, planes }
}
