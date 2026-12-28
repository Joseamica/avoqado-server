/**
 * Planes editables F2 (Task 9): toda creación o cambio de precio de una suscripción de PLAN en Stripe lleva `planFeaturesVersion`
 * (la versión de las funciones con la que entra) junto con `planFeaturesTier`. Sin ella, el ligado de la fila no sabe con qué
 * versión entró el negocio y, después de prender la edición, conservaría lo que no compró (o perdería lo que sí).
 *
 * Busca en `src/` cada llamada que crea o cambia una suscripción (`subscriptions.create|update`, `subscriptionItems.*`,
 * `subscriptionSchedules.create|update`, `checkout.sessions.create`). Cada una está en una función que escribe la versión con
 * `metadataDeFunciones(` o en la lista de abajo, con la razón de por qué no es de un plan. Una llamada nueva falla aquí hasta que
 * alguien decida de cuál de las dos es.
 *
 * La marca es SÓLO la llamada: el texto de una función llega hasta la siguiente `function`, y en medio puede haber una interfaz
 * con un campo `planFeaturesVersion` (pasaba con `createTrialSubscriptions` y `CreatePlanSubscriptionInput`) que haría pasar a un
 * creador que ya no la escribe.
 */
import * as fs from 'fs'
import * as path from 'path'

const RAIZ = path.resolve(__dirname, '../../..')
const LLAMADA =
  /\b(?:subscriptions\.(?:create|update)|subscriptionItems\.(?:create|update)|subscriptionSchedules\.(?:create|update)|checkout\.sessions\.create)\s*\(/g
const MARCA = /\bmetadataDeFunciones\s*\(/
const FUNCION = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm
const FUNCION_SIGUIENTE = /^(?:export\s+)?(?:async\s+)?function\s+\w+/m

/** Lo que crea o cambia una suscripción que NO es la de una fila de plan (`VenueFeature` PLAN_*). `archivo` = todo el archivo. */
const NO_SON_DE_PLAN: Record<string, string> = {
  'src/services/stripe.service.ts#setSubscriptionCancelAtPeriodEnd': 'sólo programa o quita la cancelación; no cambia el precio',
  'src/services/stripe.service.ts#applySubscriptionCoupon': 'sólo aplica un cupón; no cambia el precio',
  'src/services/stripe.service.ts#guardarLaTarjetaConQuePague': 'sólo dice que se guarde la tarjeta con la que paguen; no cambia el precio',
  'src/services/stripe.service.ts#cobrarConLaPredeterminada': 'sólo cambia la tarjeta que se cobra; no cambia el precio',
  'src/services/billing/cobroDeSucursalSuspendida.ts#conciliarSuscripcion':
    'sólo pausa o reanuda el cobro de una sucursal suspendida; no cambia el precio',
  'src/services/payments/providers/stripe-connect.provider.ts': "cobros del negocio a SUS clientes (mode: 'payment')",
  'src/services/dashboard/creditPack.public.service.ts': "paquetes de créditos (mode: 'payment')",
  'src/services/dashboard/terminalOrder/stripeCheckout.service.ts': "pedido de terminales (mode: 'payment')",
  'src/services/launchCampaigns/hybridProvision.service.ts':
    'contrato híbrido: su entrada es la versión que regía al crear el contrato (Task 10), sin fila de plan ligada a Stripe',
  'src/services/launchCampaigns/hybridSchedule.ts': 'calendario de un contrato híbrido (misma razón)',
  'src/services/launchCampaigns/hybridDelivery.service.ts#heredarTarjeta':
    'sólo pone la tarjeta con que se cobra un contrato híbrido; no cambia el precio',
  'src/services/launchCampaigns/hybridManagement.service.ts': 'calendario y motivo de baja de un contrato híbrido (misma razón)',
}

function archivosDeSrc(dir = path.join(RAIZ, 'src')): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return archivosDeSrc(p)
    return /\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name) ? [p] : []
  })
}

/** Las llamadas de un archivo, cada una con la función de primer nivel que la contiene (`archivo#funcion`) y si ésta escribe la versión. */
function llamadas(archivo: string, texto: string): { clave: string; conVersion: boolean }[] {
  const funciones = Array.from(texto.matchAll(FUNCION), m => ({ nombre: m[1], desde: m.index! }))
  return Array.from(texto.matchAll(LLAMADA), m => {
    const i = funciones.filter(f => f.desde < m.index!).length - 1
    const desde = i >= 0 ? funciones[i].desde : 0
    const hasta = funciones[i + 1]?.desde ?? texto.length
    return { clave: i >= 0 ? `${archivo}#${funciones[i].nombre}` : archivo, conVersion: MARCA.test(texto.slice(desde, hasta)) }
  })
}

const exenta = (clave: string) => clave in NO_SON_DE_PLAN || clave.split('#')[0] in NO_SON_DE_PLAN
const violaciones = (archivo: string, texto: string) => [
  ...new Set(llamadas(archivo, texto).flatMap(l => (l.conVersion || exenta(l.clave) ? [] : [l.clave]))),
]

const TODAS = archivosDeSrc().map(abs => {
  const archivo = path.relative(RAIZ, abs).split(path.sep).join('/')
  return { archivo, texto: fs.readFileSync(abs, 'utf8') }
})

describe('🔴 toda suscripción de plan lleva planFeaturesVersion', () => {
  it('cada llamada que crea o cambia una suscripción escribe la versión o está en la lista con su razón', () => {
    expect(TODAS.flatMap(({ archivo, texto }) => violaciones(archivo, texto))).toEqual([])
  })

  it('la lista no tiene entradas muertas (cada una corresponde a una llamada que existe y no escribe la versión)', () => {
    const exentas = new Set(
      TODAS.flatMap(({ archivo, texto }) => llamadas(archivo, texto).flatMap(l => (l.conVersion ? [] : [l.clave, l.clave.split('#')[0]]))),
    )
    expect(Object.keys(NO_SON_DE_PLAN).filter(k => !exentas.has(k))).toEqual([])
  })

  const STRIPE = 'src/services/stripe.service.ts'
  it.each(['createPlanSubscription', 'createPlanCheckoutSession', 'updateSubscriptionPrice', 'createTrialSubscriptions'])(
    'la guardia falla si se quita la llamada a metadataDeFunciones de %s',
    funcion => {
      const texto = TODAS.find(t => t.archivo === STRIPE)!.texto
      const inicio = texto.search(new RegExp(`^export async function ${funcion}\\b`, 'm'))
      const fin = texto.slice(inicio + 1).search(FUNCION_SIGUIENTE) + inicio + 1
      // Sólo se quita la llamada; el resto (también un campo `planFeaturesVersion` que caiga en el tramo) queda igual.
      const sinVersion =
        texto.slice(0, inicio) + texto.slice(inicio, fin).replace(/metadataDeFunciones\s*\(/g, 'otraMetadata(') + texto.slice(fin)

      expect(violaciones(STRIPE, texto)).toEqual([])
      expect(violaciones(STRIPE, sinVersion)).toEqual([`${STRIPE}#${funcion}`])
    },
  )
})
