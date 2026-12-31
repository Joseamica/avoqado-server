/**
 * Planes libres, ola E r6 (parada tras la r4 de coherencia): todo lo que le dice a un negocio o a un prospecto algo de su plan (cuál
 * tiene, cuánto cuesta, cuándo se cobra, a cuál subir, qué botones tiene) lee el ESTADO COMÚN (`estadoDelPlan`, o `getPlanState`, que
 * lo incluye) y la regla única de «a qué plan subir» (`primerPlanQueLeSirve`). Codex encontraba en cada ronda una entrada nueva que lo
 * calculaba por su lado; esta guardia congela el inventario (`inventario-lectores-del-plan.md` del workspace cuenta cómo se llegó ahí).
 *
 * Cuatro listas fijas, cada entrada con su razón. Fallan si aparece un archivo nuevo o cambia una cuenta; las tres primeras sólo pueden
 * encoger:
 * 1. quién lee el plan por una primitiva VIEJA (por debajo del estado común): dinero que relee bajo candados, acceso, escritores;
 * 2. quién pide «el plan que trae esta función» SIN el negocio (no es el plan que la compra le vendería a ella);
 * 3. quién escribe a mano el nombre de un plan en un texto;
 * 4. (P5) cuántas veces nombra cada archivo una FUENTE del plan: su fila, los lectores clásicos, los contratos nuevos, los lectores del
 *    estado, `planTier` y los códigos. Quien la lea por su cuenta vuelve a ver como «Gratis» a un negocio con un plan nuevo. Que la cuenta
 *    cambie pide abrir el archivo y actualizar su renglón: así también se ve una segunda lectura en un archivo ya revisado.
 *
 * Límites aceptados de la 4: no ve un acceso armado con texto (`prisma[nombre]`) ni sigue una constante partida en varios renglones
 * (cuenta lo que guarda, no dónde se usa); tampoco ve una búsqueda que no nombre la fuente ni su prefijo (por la categoría de la función,
 * por ejemplo) ni una relación escrita abreviada (`select: { contract }`, con la variable declarada aparte).
 * Busca el descuido, no a quien quiera saltársela.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.resolve(__dirname, '../../../src')

/** Leen el plan por debajo del estado común. Usarlas en un archivo nuevo es saltárselo. `FUENTES` no las cuenta: por eso siguen aparte. */
const VIEJAS = [
  'planQueManda',
  'loQueVence',
  'finDeCobertura',
  'contratosNuevosQueMandan',
  'resolverLoteCompleto',
  'sigueEnSuPlan',
  'bestOffersByProduct',
  'planesPublicos',
] as const

const DINERO = 'dinero: relee bajo tomarCandadosDelPlan, no muestra el plan'
const COBRA_AL_VENCER = 'dinero: cobra la tarjeta guardada en la gracia de su plan, si no lo reemplazó otro; lo relee al aceptar el cobro'
const COTIZA = 'dinero: cotiza la transferencia: qué plan cambia o renueva, cuántos días le quedan y con qué versión de la oferta'
const ACCESO = 'acceso (la puerta, el tope de usuarios): decide, no muestra el plan'
const ESCRITOR = 'escritor de contratos o del tier'

const LECTORES_VIEJOS: Record<string, { usa: string[]; porque: string }> = {
  'jobs/plan-renewal-reminder.job.ts': { usa: ['planQueManda'], porque: 'correos del plan clásico: sólo pregunta si manda otro plan' },
  'mcp/tools/planPrices.ts': { usa: ['planesPublicos'], porque: 'lo que se vende, sin negocio' },
  'controllers/hybridBilling.controller.ts': { usa: ['planesPublicos'], porque: 'lo que se vende, sin negocio' },
  'services/access/basePlan.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/access/seatCap.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/dashboard/planState.service.ts': {
    usa: ['contratosNuevosQueMandan'],
    porque: '«Tu plan»: el ganador de hoy; la obligación sale de tuPlan (estado común)',
  },
  'services/dashboard/seatReconciliation.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/launchCampaigns/hybridFeatureGrid.service.ts': {
    usa: ['bestOffersByProduct'],
    porque: 'la oferta más barata de una función (lo que se vende); el plan del negocio, del estado común',
  },
  // Ola r10 (A2): restaurar el periodo revertido de un contrato v2 sólo si ningún otro plan pagado manda (no da doble cobertura).
  'services/launchCampaigns/hybridDelivery.service.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/launchCampaigns/hybridProvision.service.ts': { usa: ['loQueVence'], porque: DINERO },
  'services/planesLibres/avisosDelPlan.service.ts': {
    usa: ['planQueManda', 'loQueVence'],
    porque: '¿el aviso del corte aún aplica?: la misma lectura estricta que el barrido',
  },
  'services/planesLibres/barrido.service.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/planesLibres/cobroAlVencer/cobrar.service.ts': { usa: ['loQueVence', 'sigueEnSuPlan'], porque: COBRA_AL_VENCER },
  'services/planesLibres/cobroAlVencer/tarjeta.service.ts': { usa: ['loQueVence', 'finDeCobertura'], porque: DINERO },
  'services/planesLibres/conciliadorDelTier.service.ts': { usa: ['resolverLoteCompleto'], porque: ESCRITOR },
  'services/planesLibres/contratoLocal.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/cortesia.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  // hz:e5b93316:D6: al entregar las funciones, en su transacción: ¿de verdad quedó en Gratis? Sólo entonces lo anota y le escribe.
  'services/planesLibres/entregaDePlan.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/pagoManual/confirmar.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/pagoManual/cotizacion.ts': { usa: ['planQueManda'], porque: COTIZA },
  'services/planesLibres/pruebaLocal.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/toques.service.ts': {
    usa: ['planQueManda'],
    porque: 'rango del plan de hoy para no sugerir bajar; la sugerencia sale de primerPlanQueLeSirve',
  },
}

/** Piden el plan que trae una función sin el negocio: no es el que la compra le vendería a ELLA. */
const RECOMENDACION = ['textoDePlanRequerido', 'nombreDelPlanParaTexto', 'planQueLaTrae', 'fraseDelCandado'] as const

const SIN_NEGOCIO: Record<string, { veces: number; porque: string }> = {
  'routes/delivery-channels.routes.ts': { veces: 1, porque: 'la ruta no trae el negocio: el texto público de la vigente' },
}

/** Un nombre de plan escrito a mano en un texto (`plan Pro`, `plan PREMIUM`, `'Gratis'`…). */
const NOMBRE_A_MANO = /\bplan (Gratis|Pro|PRO|Premium|PREMIUM|Básico)\b|['"`](Gratis|Básico)['"`]/g
const aMano = (src: string) => (src.match(NOMBRE_A_MANO) ?? []).length

const NOMBRES_A_MANO: Record<string, { veces: number; porque: string }> = {
  'mcp/instructions.ts': { veces: 1, porque: 'guía general para el modelo' },
  'mcp/planGate.ts': { veces: 1, porque: 'A8: con la v1, los nombres de siempre' },
  'mcp/tools/crm.ts': { veces: 1, porque: 'CRM interno' },
  'mcp/tools/deliveryChannels.ts': { veces: 2, porque: 'descripción de la herramienta' },
  'mcp/tools/help.ts': { veces: 1, porque: 'guía general para el modelo' },
  'mcp/tools/hybridBilling.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'mcp/tools/promotions.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'mcp/tools/saleVerifications.ts': { veces: 1, porque: 'no es un plan: la forma de pago de una venta de $0, como en el Excel del panel' },
  'mcp/tools/upsell.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'services/billing/cotizacionDeLaOferta.ts': { veces: 1, porque: 'Plan Básico clásico (v1)' },
  'services/billing/nombresDeLosPlanes.ts': { veces: 1, porque: 'la fuente de los nombres' },
  'services/billing/planOffer.ts': { veces: 1, porque: 'la definición de la v1' },
  'services/email.service.ts': { veces: 2, porque: 'respaldo sin nombre del editor' },
  'services/onboarding/planActivation.service.ts': { veces: 1, porque: 'Plan Básico clásico (v1)' },
  'services/planesLibres/compraDePlan.service.ts': { veces: 1, porque: 'rechazo de una petición mal formada (planId FREE)' },
  'services/planesLibres/pagoManual/cotizacion.ts': { veces: 1, porque: 'rechazo de una petición mal formada (planId FREE)' },
  'services/support/data/planText.ts': { veces: 1, porque: 'respaldo del bot sin versión del editor' },
  'services/support/data/texts.ts': { veces: 3, porque: 'respaldo del bot si la vigente no se lee' },
}

/** Las fuentes del plan y cómo se escribe cada una: el modelo (`prisma.x`), su relación (`x: {…}`) y su tabla en SQL (`"X"`). */
const FORMAS = {
  /** La fila que escribe el conciliador. Leerla sin el plan clásico diría «Gratis» de quien sólo tiene ése. */
  foto: ['[fF]otoDelPlan'],
  /** De un plan nuevo contestan «ninguno». */
  clasico: [
    'getVenueBaseTier',
    'planMasAltoWhere',
    'planDelNegocio',
    'planVigenteSql',
    'venueHasActiveBasePlan',
    'pagaSql',
    'concesionComercialSql',
  ],
  /** Los contratos nuevos, sus periodos pagados y sus cobros. */
  contratos: [
    '[hH]ybridContract(?:s|Selections?)?',
    'contracts?(?=\\??:|\\()', // la relación a HybridContract en una concesión, una compra o una oferta: `contracts:` o `.contracts({…})`
    '[cC]ontratoLocal',
    'contratosLocales',
    'localContract',
    '[hH]ybridPaymentPeriods?',
    'paymentPeriod',
    '[cC]obroAlVencer',
    'cobrosAlVencer',
  ],
  estado: ['getVenuePlanInfo', 'getPlanState', 'getPlanStateYSuscripcion'],
  planTier: ['planTier'],
  /**
   * `PLAN_` es el prefijo: `PLAN_${plan}`, `startsWith: 'PLAN_'`, `LIKE 'PLAN_%'`. Los otros `PLAN_ALGO` (errores, avisos) no cuentan. Más
   * corto, `PLAN`, sólo en una búsqueda por prefijo (`startsWith`, o `LIKE 'PLAN%'` en mayúsculas o no, entre paréntesis o como
   * parámetro): suelto es otra cosa (`tipo: 'PLAN'`).
   */
  codigos: [
    'PLAN_PRO',
    'PLAN_PREMIUM',
    'PLAN_',
    'PLAN(?=[\'"`%])(?<=startsWith\\s*[:(]\\s*[\'"`]PLAN)',
    // Es una red para las formas conocidas, no una prueba de que nadie lea el plan por fuera.
    '[Pp][Ll][Aa][Nn]_?(?=[\'"`%])(?<=[Ll][Ii][Kk][Ee][\\s(${]*[\'"`][Pp][Ll][Aa][Nn]_?)',
    'PAID_PLAN_TIER_CODES',
    'codigoDelPlan',
  ],
}
type Fuente = keyof typeof FORMAS
type Uso = Partial<Record<Fuente, number>>

const ESTADO_COMUN = 'le pregunta al estado común, que ya trae los planes nuevos'
const LA_FILA = 'con contratos nuevos, su fila FotoDelPlan; sin ellos, el plan clásico'
const CLASICO = 'la fila o la suscripción del plan clásico; un plan nuevo no pasa por aquí'
const AVISO_CLASICO = 'correos del plan clásico: antes de mandarlos revisa que no mande otro plan'
const COMPRA_CLASICA = 'compra de un plan clásico: compara la fila o el estado que le pasan'
const ALTA = 'el alta: activa el plan que se eligió ahí y pone su nivel, sólo sin contratos nuevos'
const YA_COBRA = 'dinero: qué ya se cobra, para evitar o detectar un cobro doble; no muestra el plan'
const EN_VENTA = 'la oferta y sus precios: lo que se vende, no el plan de un negocio'
const CAMPANA = 'LaunchCampaign.planTier: el plan que vende una campaña, no el de un negocio'
const INFORME = 'informe de la oferta: los clásicos por su plan y los nuevos por su contrato'

/** Por archivo de `src/`: cuántas veces nombra cada fuente (sin comentarios ni importaciones de tipos) y por qué está bien que lo haga. */
const FUENTES: Record<string, { usa: Uso; porque: string }> = {
  'controllers/dashboard/venue.dashboard.controller.ts': { usa: { estado: 3 }, porque: ESTADO_COMUN },
  'controllers/dashboard/venueFeature.dashboard.controller.ts': { usa: { codigos: 5 }, porque: CLASICO },
  'controllers/mobile/tpvSettings.mobile.controller.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
  'controllers/onboarding.controller.ts': { usa: { planTier: 2, codigos: 4 }, porque: ALTA },
  'controllers/superadmin/launchCampaign.superadmin.controller.ts': { usa: { planTier: 1 }, porque: CAMPANA },
  'controllers/superadmin/onboarding.controller.ts': { usa: { codigos: 4 }, porque: CLASICO },
  'controllers/tpv/terminal.tpv.controller.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
  'jobs/pagada-aparte.job.ts': { usa: { contratos: 1, planTier: 1, codigos: 2 }, porque: YA_COBRA },
  'jobs/plan-access-reconciliation.job.ts': { usa: { codigos: 2 }, porque: CLASICO },
  // No conviven: el clásico no se vende sobre uno nuevo (autorizarObligacionNueva) y el nuevo lo cancela al entregarse (hybridDelivery).
  'jobs/plan-renewal-reminder.job.ts': {
    usa: { estado: 3, codigos: 11 },
    porque: 'correos del plan clásico que cobra Stripe: con uno nuevo no convive; la prueba regalada sí puede, y ahí pregunta quién manda',
  },
  'jobs/plan-winback.job.ts': { usa: { codigos: 4 }, porque: AVISO_CLASICO },
  'jobs/subscription-cancellation.job.ts': { usa: { codigos: 6 }, porque: CLASICO },
  'jobs/weekly-new-customers-report.job.ts': { usa: { foto: 3, planTier: 11 }, porque: LA_FILA },
  'mcp/tools/features.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
  'mcp/tools/hybridBilling.ts': { usa: { contratos: 2 }, porque: 'sólo el nombre de la entidad en la bitácora' },
  'mcp/tools/launchCampaigns.ts': { usa: { planTier: 8 }, porque: CAMPANA },
  'mcp/tools/planAdmin.ts': { usa: { contratos: 9, estado: 2, planTier: 5 }, porque: ESTADO_COMUN },
  'mcp/tools/seats.ts': { usa: { estado: 2, planTier: 1 }, porque: ESTADO_COMUN },
  'mcp/tools/subscriptions.ts': {
    usa: { contratos: 1, planTier: 2, codigos: 1 },
    porque: 'los renglones de superadmin/subscription.service, que ya traen el plan nuevo',
  },
  'services/access/autorizarObligacionNueva.ts': { usa: { contratos: 1 }, porque: YA_COBRA },
  'services/access/basePlan.service.ts': {
    usa: { clasico: 6, contratos: 8, estado: 1, planTier: 18, codigos: 13 },
    porque: 'aquí viven la puerta y los lectores clásicos; getVenuePlanInfo pregunta primero si manda un contrato nuevo',
  },
  'services/access/feature-metadata.service.ts': { usa: { clasico: 2, codigos: 2 }, porque: ACCESO },
  'services/access/inventarioDeObligaciones.ts': { usa: { contratos: 1, planTier: 4, codigos: 1 }, porque: YA_COBRA },
  'services/access/obligacionesDeCobro.ts': { usa: { codigos: 2 }, porque: YA_COBRA },
  'services/access/repartoDePlanes.ts': {
    usa: { planTier: 5, codigos: 6 },
    porque: 'aquí se definen los códigos y qué da cada plan: regla pura, sin negocio',
  },
  'services/access/seatCap.service.ts': { usa: { clasico: 2, contratos: 1, planTier: 1, codigos: 2 }, porque: ACCESO },
  'services/announcements/audience.service.ts': {
    usa: { clasico: 3, planTier: 4 },
    porque: 'sin contratos nuevos, su plan clásico; con ellos, Venue.planTier (lo pone el conciliador), y «Gratis» pide no tener uno nuevo',
  },
  'services/billing/avisosDelBasico.ts': { usa: { contratos: 1, planTier: 1, codigos: 6 }, porque: AVISO_CLASICO },
  'services/billing/cotizacionDeLaOferta.ts': { usa: { planTier: 1, codigos: 3 }, porque: COMPRA_CLASICA },
  'services/billing/interruptorPlanesEditables.ts': { usa: { planTier: 1 }, porque: CAMPANA },
  'services/billing/nombreDelPlanEnStripe.ts': { usa: { codigos: 6 }, porque: EN_VENTA },
  'services/billing/nombresDeLosPlanes.ts': { usa: { codigos: 5 }, porque: EN_VENTA },
  'services/billing/opcionesDeCompra.ts': { usa: { codigos: 5 }, porque: COMPRA_CLASICA },
  'services/billing/pagadaAparteQueElPlanDa.ts': { usa: { clasico: 2, contratos: 1 }, porque: YA_COBRA },
  'services/billing/planOffer.ts': { usa: { codigos: 5 }, porque: EN_VENTA },
  'services/billing/planOfferImpacto.ts': { usa: { clasico: 3, contratos: 4, planTier: 1 }, porque: INFORME },
  'services/billing/planOfferPreview.ts': {
    usa: { foto: 1, planTier: 18 },
    porque: 'vista previa de la oferta: las campañas por su plan, y quién conserva su precio según su fila',
  },
  'services/billing/planOfferPublisher.ts': { usa: { codigos: 7 }, porque: EN_VENTA },
  'services/billing/planOfferSeed.ts': { usa: { codigos: 9 }, porque: EN_VENTA },
  'services/billing/planOfferV2.ts': {
    usa: { planTier: 3 },
    porque: 'regla pura sobre el estado que le pasan: si ya trae un plan nuevo, lo respeta',
  },
  'services/billing/planOfferVersionsReport.ts': { usa: { clasico: 2, contratos: 4, codigos: 8 }, porque: INFORME },
  'services/billing/precioDelPlan.ts': { usa: { codigos: 1 }, porque: EN_VENTA },
  'services/billing/tarjetaDelPlan.ts': {
    usa: { contratos: 1, codigos: 3 },
    porque:
      'con qué tarjeta se cobra: la suscripción clásica en Stripe y, de un plan nuevo, la obligación del estado común; no dice qué plan tiene',
  },
  'services/cleanup/liveDemoCleanup.service.ts': { usa: { contratos: 1 }, porque: 'borra los cobros de una demo vencida; no lee el plan' },
  'services/crm/clientFacts.ts': { usa: { foto: 4, clasico: 6, contratos: 3, planTier: 4, codigos: 8 }, porque: LA_FILA },
  'services/crm/clientPage.ts': { usa: { planTier: 1, codigos: 5 }, porque: LA_FILA },
  'services/crm/clientPageSql.ts': { usa: { foto: 1, clasico: 5, contratos: 1, planTier: 3 }, porque: LA_FILA },
  'services/crm/clients.service.ts': { usa: { clasico: 1, estado: 2, planTier: 1 }, porque: ESTADO_COMUN },
  'services/crm/clientsSql.ts': { usa: { clasico: 2, contratos: 1, planTier: 1, codigos: 3 }, porque: LA_FILA },
  'services/crm/email/audience.service.ts': { usa: { clasico: 3 }, porque: LA_FILA },
  'services/customer-display/venuePlanSnapshot.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
  'services/dashboard/autoReorder.service.ts': {
    usa: { clasico: 7 },
    porque: 'acceso: Premium clásico o la concesión AUTO_REORDER, que es la que da un plan nuevo',
  },
  'services/dashboard/planState.service.ts': {
    // 9: las funciones de la compra de un contrato de campaña, para decir si su renovación no se cobró (hz:126035cb:D19).
    usa: { clasico: 2, contratos: 9, estado: 11, planTier: 6, codigos: 4 },
    porque: 'aquí vive getPlanState: primero el contrato nuevo que manda, luego lo clásico',
  },
  'services/dashboard/superadmin.service.ts': {
    usa: { estado: 6, codigos: 17 },
    porque: 'cortesías y pruebas del plan clásico; lo que contesta sale de getPlanState',
  },
  'services/dashboard/venue.dashboard.service.ts': {
    usa: { contratos: 2, estado: 2, codigos: 11 },
    porque:
      'compra y conversión de la demo; «Predeterminado» cambia la tarjeta de las suscripciones del plan, clásico o nuevo; si ya compró el que aceptó en la demo, lo dice el estado común',
  },
  'services/dashboard/venueFeature.dashboard.service.ts': {
    usa: { clasico: 3, codigos: 4 },
    porque: 'funciones sueltas: el plan clásico y las concesiones de uno nuevo, cuyo nivel le pregunta al estado común',
  },
  'services/launchCampaigns/basicPlanAccess.ts': { usa: { contratos: 1 }, porque: ACCESO },
  'services/launchCampaigns/hybridBestOffer.ts': { usa: { planTier: 2 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridCampaign.service.ts': { usa: { planTier: 6 }, porque: EN_VENTA },
  // 3: la forma de las funciones de UNA compra (`DE_LA_COMPRA`), para saber cuáles se renuevan; no dice qué plan tiene (hz:126035cb:D19).
  // 11: de qué contrato viene una concesión y si el cobro de su plan sigue guardado, para vender lo que sólo dan los 3 días (hz:e5b93316:D6).
  'services/launchCampaigns/hybridCoverage.ts': { usa: { contratos: 11, planTier: 6, codigos: 3 }, porque: YA_COBRA },
  // 19: antes de cerrar una compra sin entregar mira si una renovación suya le sigue dando plan, y al anular lo que quedó abierto cuáles ya
  // se entregaron (`hybridPaymentPeriod`); no dice qué plan tiene. 22 y 2: una compra sólo de funciones cierra el cobro rechazado de su plan
  // y lo anota (hz:e5b93316:D6).
  'services/launchCampaigns/hybridDelivery.service.ts': { usa: { contratos: 22, planTier: 2 }, porque: ESCRITOR },
  'services/launchCampaigns/hybridFeatureGrid.service.ts': {
    usa: { clasico: 2, contratos: 3, planTier: 4 },
    porque: 'de dónde viene cada función: plan clásico, contrato de campaña o plan nuevo',
  },
  // 8: las funciones de la compra, para avisar su renovación rechazada sin leer Stripe de más (hz:126035cb:D20).
  'services/launchCampaigns/hybridLifecycle.service.ts': { usa: { contratos: 8 }, porque: ESCRITOR },
  'services/launchCampaigns/hybridListPrice.service.ts': { usa: { planTier: 15, codigos: 1 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridManagement.service.ts': {
    // 18: cierra la compra entera de una función aparte cuya renovación no se cobró (hz:126035cb:D19).
    usa: { contratos: 18, planTier: 8, codigos: 2 },
    porque: 'los contratos de una compra: verlos, elegir y cancelar; no dice qué plan manda',
  },
  'services/launchCampaigns/hybridOffer.schema.ts': { usa: { planTier: 4 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridOffer.service.ts': { usa: { planTier: 5 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridPlanCatchUp.ts': { usa: { contratos: 9, planTier: 5 }, porque: ESCRITOR },
  'services/launchCampaigns/hybridPriceGap.service.ts': {
    usa: { contratos: 2 },
    porque: 'informe de precios: lo que paga cada contrato contra la lista',
  },
  'services/launchCampaigns/hybridProduct.ts': { usa: { planTier: 2, codigos: 1 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridProvision.service.ts': { usa: { contratos: 5, planTier: 5 }, porque: ESCRITOR },
  'services/launchCampaigns/hybridPurchase.service.ts': { usa: { contratos: 4, planTier: 9, codigos: 8 }, porque: YA_COBRA },
  'services/launchCampaigns/hybridQuote.ts': { usa: { planTier: 9 }, porque: EN_VENTA },
  'services/launchCampaigns/hybridSchedule.ts': {
    usa: { contratos: 1 },
    porque: 'las renovaciones en Stripe de los contratos de una compra; no lee el plan',
  },
  'services/launchCampaigns/hybridSeats.ts': { usa: { contratos: 3, planTier: 2, codigos: 2 }, porque: ESCRITOR },
  'services/launchCampaigns/launchCampaign.schema.ts': { usa: { planTier: 1 }, porque: CAMPANA },
  'services/launchCampaigns/launchCampaign.service.ts': { usa: { planTier: 6 }, porque: CAMPANA },
  'services/launchCampaigns/launchCampaignStripe.service.ts': { usa: { planTier: 17, codigos: 2 }, porque: CAMPANA },
  'services/launchCampaigns/launchOfferMath.ts': { usa: { planTier: 6 }, porque: CAMPANA },
  'services/liveDemo.service.ts': { usa: { codigos: 1 }, porque: 'una demo nace con un solo plan: prende todo menos PLAN_PRO' },
  'services/onboarding/correosDeLaPrueba.service.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
  'services/moneyCases/facturaPagadaSinEntregar.ts': {
    usa: { contratos: 2 },
    porque: 'dinero: sólo el tipo del periodo pagado, no lee la base',
  },
  'services/onboarding/planActivation.service.ts': { usa: { planTier: 6, codigos: 14 }, porque: ALTA },
  'services/launchCampaigns/hybridSources.ts': {
    usa: { contratos: 1, planTier: 2 },
    porque: 'de qué es la suscripción que se quiere reemplazar, para decir por qué no se puede y desde cuándo; no dice qué plan manda',
  },
  'services/organization-dashboard/venueDuplication.service.ts': {
    usa: { contratos: 1, planTier: 3 },
    porque: 'duplicar una tienda: la copia nace sin el plan nuevo de la modelo',
  },
  'services/planesLibres/avisosDelPlan.service.ts': {
    // 6: las funciones compradas aparte cuya renovación rechazó el banco, para su propio correo (hz:126035cb:D20). 8: las que compró al
    // dejar su plan, para callar «tu plan vence hoy» y nombrarlas en su correo (hz:e5b93316:D6).
    usa: { contratos: 8 },
    porque: 'a quién avisar y qué compra conciliar antes; lo que dice el correo, también de un cobro que no se hizo, sale del estado común',
  },
  'services/planesLibres/barrido.service.ts': { usa: { contratos: 21 }, porque: DINERO },
  'services/planesLibres/cobroAlVencer/cobrar.service.ts': { usa: { contratos: 12 }, porque: COBRA_AL_VENCER },
  'services/planesLibres/cobroAlVencer/pagarAhora.service.ts': {
    usa: { contratos: 3 },
    porque: 'dinero: el apunte de la tarjeta guardada o la factura por pagar; qué plan debe lo dice el estado común',
  },
  'services/planesLibres/cobroAlVencer/tarjeta.service.ts': { usa: { contratos: 25 }, porque: DINERO },
  'services/planesLibres/compraDePlan.service.ts': {
    usa: { contratos: 4, codigos: 1 },
    porque:
      'dinero: qué días ya pagó, con qué versión de la oferta y hasta cuándo sigue el que ya tiene; qué plan manda lo dice el estado común',
  },
  'services/planesLibres/conciliadorDelTier.service.ts': {
    usa: { foto: 2, planTier: 6 },
    porque: 'el único escritor de la fila FotoDelPlan, y pone al día Venue.planTier',
  },
  'services/planesLibres/conciliarPrepagos.service.ts': { usa: { contratos: 10, planTier: 3 }, porque: YA_COBRA },
  'services/planesLibres/contratoLocal.service.ts': { usa: { contratos: 25, planTier: 1 }, porque: ESCRITOR },
  'services/planesLibres/cortesia.service.ts': { usa: { contratos: 10 }, porque: ESCRITOR },
  // 7, 1 y 2: el nombre del plan que la compra reemplazó, para su renglón de la Bitácora (hz:e5b93316:D6).
  'services/planesLibres/entregaDePlan.ts': { usa: { contratos: 7, planTier: 1, codigos: 2 }, porque: ESCRITOR },
  'services/planesLibres/pagoManual/confirmar.service.ts': { usa: { contratos: 4 }, porque: ESCRITOR },
  'services/planesLibres/pagoManual/cotizacion.ts': { usa: { contratos: 11 }, porque: COTIZA },
  'services/planesLibres/planQueManda.ts': {
    usa: { contratos: 16, planTier: 4, codigos: 5 },
    porque: 'aquí vive el estado común: lee todas las fuentes y decide qué plan manda',
  },
  'services/planesLibres/pruebaLocal.service.ts': { usa: { contratos: 5, codigos: 2 }, porque: ESCRITOR },
  'services/planesLibres/sinPlanQueStripeCobre.ts': { usa: { contratos: 1 }, porque: YA_COBRA },
  'services/planesLibres/tuPlan.service.ts': { usa: { contratos: 3 }, porque: ESTADO_COMUN },
  'services/planesLibres/vigilante.service.ts': { usa: { contratos: 8 }, porque: ACCESO },
  'services/stripe.service.ts': { usa: { codigos: 30 }, porque: CLASICO },
  'services/stripe.webhook.service.ts': { usa: { codigos: 11 }, porque: CLASICO },
  'services/superadmin/subscription.service.ts': {
    usa: { contratos: 6, planTier: 7, codigos: 19 },
    porque: 'con contratos nuevos, el estado común por lote; sin ellos, la fila clásica',
  },
  'services/support/data/capabilities/planStatus.ts': { usa: { estado: 2 }, porque: ESTADO_COMUN },
}

const QUE_HACER =
  'Qué hacer: abre el archivo. Si ahí se dice qué plan tiene un negocio, que salga del estado común (`estadoDelPlan`, `getPlanState` o, ' +
  'de varios, `estadosDelPlanPorLote`) o de su fila `FotoDelPlan` y, sin contratos nuevos, de su plan clásico. Luego pon en su renglón ' +
  'de FUENTES la cuenta de hoy y su porqué; si ya no nombra ninguna fuente, bórralo.'

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
/** Además, sin importaciones de tipos (`import type {…}` y `import { type X }`): no leen nada. */
const limpio = (s: string) =>
  sinComentarios(s).replace(/^import\b[^'"]*/gm, i => (/^import\s+type\b/.test(i) ? '' : i.replace(/\btype\s+\w+/g, '')))
const fuentes = () =>
  archivos(RAIZ).map(p => ({ rel: path.relative(RAIZ, p).split(path.sep).join('/'), src: limpio(fs.readFileSync(p, 'utf8')) }))

/** Las primitivas `nombres` que `src` LLAMA (también con un alias de importación), sin contar las que define. */
function llamadas(src: string, nombres: readonly string[]): string[] {
  return nombres.filter(nombre => {
    if (new RegExp(`export\\s+(async\\s+)?function\\s+${nombre}\\b`).test(src)) return false
    const alias = [...src.matchAll(new RegExp(`\\b${nombre}\\s+as\\s+(\\w+)`, 'g'))].map(m => m[1])
    return [nombre, ...alias].some(n => new RegExp(`(?<![\\w/$])${n}\\s*\\(`).test(src.replace(new RegExp(`function\\s+${n}\\b`, 'g'), '')))
  })
}

/** Cuántas llamadas a la recomendación no llevan el negocio (ningún argumento menciona `venueId`). */
function sinNegocio(src: string): number {
  let veces = 0
  for (const m of src.matchAll(new RegExp(`(?<![\\w.])(${RECOMENDACION.join('|')})\\s*\\(`, 'g'))) {
    let i = (m.index ?? 0) + m[0].length
    const inicio = i
    for (let abiertos = 1; abiertos && i < src.length; i++) abiertos += src[i] === '(' ? 1 : src[i] === ')' ? -1 : 0
    if (!/venueId/.test(src.slice(inicio, i - 1))) veces++
  }
  return veces
}

/**
 * Cuántas veces nombra `src` cada fuente, también con otro nombre: un alias de importación (`getPlanState as leer`) o una constante suya,
 * de un solo renglón, que la guarda (`const CODIGOS = ['PLAN_PRO']`).
 */
function menciones(src: string): Uso {
  const suelto = (nombres: string[]) => `(?<![\\w/$-])(?:${nombres.join('|')})\\b`
  const importado = (src.match(/^import\b[^'"]*/gm) ?? []).join('\n')
  const usa: Uso = {}
  for (const [fuente, formas] of Object.entries(FORMAS) as [Fuente, string[]][]) {
    const otrosNombres = [
      ...importado.matchAll(new RegExp(`${suelto(formas)}\\s+as\\s+(\\w+)`, 'g')),
      ...src.matchAll(new RegExp(`\\bconst ([A-Z][A-Z0-9_]+)\\b.*?${suelto(formas)}`, 'g')),
    ].map(m => m[1])
    const veces = src.match(new RegExp(suelto([...formas, ...otrosNombres]), 'g'))?.length
    if (veces) usa[fuente] = veces
  }
  return usa
}

/** Una línea por cada cuenta que cambió y, al final, qué hacer. Vacía si todo sigue igual. */
function cuentasQueCambiaron(habia: Record<string, Uso>, hay: Record<string, Uso>): string[] {
  const lineas = [...new Set([...Object.keys(habia), ...Object.keys(hay)])].sort().flatMap(rel =>
    (Object.keys(FORMAS) as Fuente[])
      .map(fuente => ({ fuente, antes: habia[rel]?.[fuente] ?? 0, ahora: hay[rel]?.[fuente] ?? 0 }))
      .filter(c => c.antes !== c.ahora)
      .map(c => `src/${rel} · ${c.fuente}: había ${c.antes}, hay ${c.ahora}`),
  )
  return lineas.length ? [...lineas, QUE_HACER] : []
}

const conRazon = (lista: Record<string, { porque: string }>) => Object.values(lista).every(r => r.porque.trim().length > 10)

describe('🔴 todo lo que dice el plan lee el estado común (inventario fijo)', () => {
  it('sólo los archivos revisados leen el plan por una primitiva vieja', () => {
    const encontrados: Record<string, string[]> = {}
    for (const { rel, src } of fuentes()) {
      const usa = llamadas(src, VIEJAS)
      if (usa.length) encontrados[rel] = usa
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(LECTORES_VIEJOS).map(([p, r]) => [p, r.usa])))
  })

  it('la recomendación «Sube a <plan>» lleva el negocio, salvo donde no existe', () => {
    const encontrados: Record<string, number> = {}
    for (const { rel, src } of fuentes()) {
      if (rel === 'mcp/planGate.ts') continue
      const veces = sinNegocio(src)
      if (veces) encontrados[rel] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(SIN_NEGOCIO).map(([p, r]) => [p, r.veces])))
  })

  it('ningún texto nuevo escribe a mano el nombre de un plan', () => {
    const encontrados: Record<string, number> = {}
    for (const { rel, src } of fuentes()) {
      const veces = aMano(src)
      if (veces) encontrados[rel] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(NOMBRES_A_MANO).map(([p, r]) => [p, r.veces])))
  })

  it('cada archivo nombra las fuentes del plan las veces que dice FUENTES', () => {
    const habia = Object.fromEntries(Object.entries(FUENTES).map(([p, r]) => [p, r.usa]))
    const hay = Object.fromEntries(fuentes().map(({ rel, src }) => [rel, menciones(src)]))
    expect(cuentasQueCambiaron(habia, hay)).toEqual([])
  })

  it('cada entrada de las listas dice por qué', () => {
    expect(conRazon(LECTORES_VIEJOS) && conRazon(SIN_NEGOCIO) && conRazon(NOMBRES_A_MANO) && conRazon(FUENTES)).toBe(true)
  })

  it('el detector ve las llamadas, los alias y la falta de negocio (y no las propiedades)', () => {
    expect(llamadas('const x = await planQueManda(v, a)', VIEJAS)).toEqual(['planQueManda'])
    expect(llamadas("import { loQueVence as lqv } from './x'\nconst y = await lqv(v, a)", VIEJAS)).toEqual(['loQueVence'])
    expect(llamadas('const f = p.finDeCobertura ?? null', VIEJAS)).toEqual([])
    expect(llamadas('export async function planQueManda(v) {}\nplanQueManda(v)', VIEJAS)).toEqual([])
    expect(sinNegocio("await textoDePlanRequerido('X', 'Y')")).toBe(1)
    expect(sinNegocio("await textoDePlanRequerido('X', 'Y', venueId)")).toBe(0)
    expect(sinNegocio("await nombreDelPlanParaTexto(f('a'), 'Y', venueIdDelTexto)")).toBe(0)
  })

  it('el detector ve cada forma de escribir un plan a mano (y no un código ni otro «plan»)', () => {
    for (const texto of [
      "'es del plan Pro'",
      "'es del plan PRO.'",
      "'requiere el plan PREMIUM'",
      "'del plan Premium'",
      "'plan Básico'",
      "'Gratis'",
    ]) {
      expect([texto, aMano(texto)]).toEqual([texto, 1])
    }
    for (const texto of ["conPlan('PRO')", "'PLAN_PRO'", "'el plan PROMOCIONAL'", '`el plan ${plan}`']) {
      expect([texto, aMano(texto)]).toEqual([texto, 0])
    }
  })

  it('la cuenta ve cada forma de nombrar una fuente (y no un comentario ni una importación de tipos)', () => {
    const casos: [string, Uso][] = [
      ['await prisma.hybridContract.findFirst({ where: { venueId } })', { contratos: 1 }], // el modelo
      ['select: { fotoDelPlan: true }', { foto: 1 }], // la relación
      ['include: { contracts: true }', { contratos: 1 }], // la relación de una compra
      ['await prisma.hybridPurchase.findUnique({ where: { id } }).contracts({ take: 1 })', { contratos: 1 }], // o con la llamada de Prisma
      ['Prisma.sql`JOIN "ContratoLocal" c ON c."venueId" = v."id"`', { contratos: 1 }], // la tabla en SQL
      ['await getVenueBaseTier(venueId)', { clasico: 1 }], // una llamada
      ["import { getPlanState as leer } from './x'\nawait leer(venueId)", { estado: 3 }], // con alias
      ['venue.planTier', { planTier: 1 }],
      ["feature: { code: 'PLAN_PRO' }", { codigos: 1 }], // el código
      ['feature: { code: `PLAN_${tier}` }', { codigos: 1 }],
      ["feature: { code: { startsWith: 'PLAN_' } }", { codigos: 1 }], // su prefijo, como texto
      ['feature: { code: { startsWith: "PLAN_" } }', { codigos: 1 }],
      ['feature: { code: { startsWith: `PLAN_` } }', { codigos: 1 }],
      [`Prisma.sql\`f."code" LIKE 'PLAN_%'\``, { codigos: 1 }],
      ["feature: { code: { startsWith: 'PLAN' } }", { codigos: 1 }], // o más corto, si es una búsqueda por prefijo
      ["feature.code.startsWith('PLAN')", { codigos: 1 }],
      [`Prisma.sql\`f."code" LIKE 'PLAN%'\``, { codigos: 1 }],
      [`Prisma.sql\`f."code" like 'PLAN%'\``, { codigos: 1 }],
      ['Prisma.sql`f."code" LIKE ${\'PLAN%\'}`', { codigos: 1 }], // como parámetro
      [`Prisma.sql\`f."code" LIKE ('PLAN%')\``, { codigos: 1 }], // entre paréntesis
      [`Prisma.sql\`f."code" ILIKE 'plan%'\``, { codigos: 1 }], // en minúsculas, también con su guion
      [`Prisma.sql\`f."code" ILIKE 'plan_%'\``, { codigos: 1 }],
      ["feature.code.startsWith('PLAN_PRO')", { codigos: 1 }], // sin contarlo dos veces
      ["{ tipo: 'PLAN' }", {}], // suelto es otra cosa
      ['code: { in: [...PAID_PLAN_TIER_CODES] }', { codigos: 1 }], // su constante
      ["const CODIGOS = ['PLAN_PRO']\ncode: { in: CODIGOS }", { codigos: 3 }], // y una constante del mismo archivo
      ['// prisma.hybridContract\n/* planTier */', {}],
      ["import type { HybridContract } from '@prisma/client'\nimport { Prisma, type FotoDelPlan } from '@prisma/client'", {}],
    ]
    for (const [texto, usa] of casos) expect([texto, menciones(limpio(texto))]).toEqual([texto, usa])
  })

  it('el aviso dice el archivo, la fuente, cuántas había, cuántas hay y qué hacer', () => {
    const habia: Record<string, Uso> = { 'a.ts': { planTier: 1, estado: 2 }, 'b.ts': { foto: 1 } }
    expect(cuentasQueCambiaron(habia, habia)).toEqual([])
    expect(cuentasQueCambiaron(habia, { 'a.ts': { planTier: 2, estado: 2 }, 'c.ts': { codigos: 1 } })).toEqual([
      'src/a.ts · planTier: había 1, hay 2',
      'src/b.ts · foto: había 1, hay 0',
      'src/c.ts · codigos: había 0, hay 1',
      QUE_HACER,
    ])
  })
})
