/**
 * Planes libres (B1): el interruptor del camino nuevo. Apagado, nadie puede publicar la PRIMERA oferta `schemaVersion: 2` ni vender por
 * las entradas nuevas de la dueña (prueba local en el alta, transferencia, guardar tarjeta); con una v2 ya vigente sí se publican
 * versiones nuevas, porque la vigente manda.
 *
 * 🔴 NO SE PRENDE (ni se publica la primera v2) hasta que estén unidos los bloques que cierran el hueco de la compra híbrida: tras la
 * primera v2 (y la vigente manda: nunca se regresa), comprar Pro o Premium por la compra híbrida da un PAQUETE (`planTier: null`,
 * `planId: 'PRO'`; `hybridPurchase.service.ts`, `hybridProvision.service.ts`, `basePlan.service.ts`): sin tier para las apps viejas
 * ni tope de usuarios. Lo cierran: B1 (`planId` y `seatCap` en el contrato), B2 (SERVIDOR y DASHBOARD: el DASHBOARD maneja
 * `PLAN_FUERA_DE_VENTA` y el `PLAN_NOT_ON_SALE` de «Tu plan»), E2 (`loQueDaElContrato`), E3, la vista previa de funciones de B/E
 * (`funcionesDeLaVistaPrevia`) y la reserva de identidades de lista (`L_PLAN_`, `LA_PLAN_`, `lista-plan-`, `lista-anual-plan-`)
 * contra campañas hechas a mano. Además (Codex código r1):
 *  - B5, E2 y E9 venden los planes nuevos en el alta, la compra híbrida y «Tu plan», y la compra híbrida recibe y comprueba la liga
 *    de un plan OCULTO (#2 y #3; E2 la recibe por `cotizarPlan` y la revisa al aceptar; las rutas de `hybrid-billing`, no);
 *  - E2 abre la venta híbrida de los planes de la v2 (`compraDePlan.service.ts`; con esto apagado, toda línea de plan por su id sigue
 *    en `PLAN_FUERA_DE_VENTA`, `exigirCompraNuevaPermitida`); falta que el catálogo y «Ver ofertas» la ofrezcan (Codex código r2 #1);
 *  - en esa reserva de identidades de lista (E2), que una promoción ya existente no choque con el `code`/`slug` de un plan nuevo, y
 *    que los ids con `_` al final o doble den un slug aceptable (#5 y #11; `ID_DE_PLAN` los acepta a propósito);
 *  - B4 hace que el tope de Gratis (`getVenueSeatCap` y `assertCanAddSeatsBulk` en `seatCap.service.ts`) lea su plan, y sólo
 *    entonces se quita la regla de `problemasDeLaOfertaV2` que deja los usuarios de Gratis en `FREE_TIER_SEAT_CAP` (Codex código
 *    r3 #1: hoy B4 sólo cambia el tope de los contratos locales e híbridos);
 *  - D8: el escritor de los contratos híbridos v2 (E2) pone `Venue.conContratosNuevos = true` en su misma transacción (como
 *    `crearContratoLocal`): sin eso, el plan del negocio que leen el POS y las apps no ve ese contrato;
 *  - D8: con planes libres nadie vuelve solo cuando el tope sube (una prueba, una cortesía o una conversión de demo; rumbo B de
 *    hz:4f44541a:D13). La dueña los regresa con «Volver a activarlas» de Equipo, que llega con D13: no se prende sin ella en develop;
 *  - C (Codex C r3 #2 y #3, Astra `direccion-astra-codigo-c.md`): la publicación de una v2 estrena el registro de depósitos sólo con
 *    {@link TRANSFERENCIA_DEL_PLAN_LISTA} (founder, 20-dic, «b»: al prender, sólo tarjeta), y éste no se estrena mientras
 *    {@link CORREGIR_CAPTURAS_SPEI_LISTO} siga apagado: prender la transferencia sin aquello deja la publicación en 409.
 *
 * 🔴 Sólo se prende (decisión 8): con una v2 ya vigente, la vigente manda en cada venta aunque esto vuelva a `false` por un
 * despliegue. Entregar, renovar, confirmar avisos, el barrido, los correos y los cobros al vencer corren siempre.
 * 🔴 Y no se prende con `PENDIENTES_PARA_PRENDER` no vacío (Astra 19-dic, `direccion-astra-coherencia-b1.md` del workspace).
 */
export const PLANES_LIBRES_LISTOS: boolean = false

/**
 * Lo que falta antes de prender {@link PLANES_LIBRES_LISTOS} (Astra 19-dic). Una prueba de arquitectura (`interruptorConPendientes`)
 * falla si el interruptor se prende con esta lista no vacía, y si la lista trae una clave fuera de estas siete: sólo puede encoger.
 */
// P1 (cuadrícula con la versión histórica de la titular) y P3 (el informe de impacto distingue un plan de una función suelta) ya
// salieron: Codex b2-s1 r2 y r3 los dan por cerrados (`direccion.md` del workspace, 20-dic). P2 (la suscripción del
// SUPERADMIN y `subscription_status` leen el contrato nuevo) y P4 («Versiones») salieron en B4: una sola lectura por lotes del estado común.
// P5 también salió en B4: la guardia por fuente de datos, en vez de por nombre de función, es `FUENTES` (`lectoresDelPlan.test.ts`).
// P6 también salió en B4: es la prueba conjunta de escenarios.
export const PENDIENTES_PARA_PRENDER: readonly string[] = [
  'P7', // coherencia y tarjeta con 0 bloqueantes, y recorrido completo.
]

/**
 * Planes libres C (Codex C r3 #2 y #3; Astra, `direccion-astra-codigo-c.md` §3): el registro de depósitos SPEI no se estrena
 * (`estrenarRegistroDeDepositos`) hasta que exista cómo corregir una captura equivocada. Hoy una captura mala (otro importe, la salida
 * en otra devolución, la llave en el otro sentido) sólo deja su caso en «Casos de dinero», que el cierre genérico no cierra.
 *
 * 🔴 Se prende cuando B2 traiga «Corregir captura» desde «Casos de dinero» y la conciliación contra el banco. Con el registro ya
 * estrenado no hace nada (la marca manda).
 */
export const CORREGIR_CAPTURAS_SPEI_LISTO: boolean = false

/**
 * Planes libres B (founder, 20-dic-2026, «b»: «al prender, sólo tarjeta»; `direccion.md` del workspace, «Decisión del founder ·
 * transferencia al prender»). Apagado, publicar una v2 no estrena el registro de depósitos, y sin ese estreno la dueña no tiene
 * transferencia: «Tu plan» no manda «Transferencia» ni «Ya te pagué», el correo de vencimiento tampoco, y las instrucciones y el aviso
 * contestan 409 `PLANES_LIBRES_APAGADO`. La señal que leen todos es la marca del estreno en la base (`registroEstrenado`), no esto.
 *
 * 🔴 Para prenderla, ya PUBLICADOS Y FUNCIONANDO en el ambiente donde se va a estrenar (en producción, el DASHBOARD y el SUPERADMIN
 * publicados ANTES que el SERVIDOR que trae esto en `true`; Codex b2-s3 r1 #1 y r2 #1): «Corregir captura» y la conciliación contra el
 * banco (B2-C, con {@link CORREGIR_CAPTURAS_SPEI_LISTO} en `true`), la transferencia y «Ya te pagué» del DASHBOARD (D3c) y el registro
 * y «Confirmar» de depósitos del SUPERADMIN (B2-SA2), con los pedidos de terminal por SPEI que el estreno pasa al registro nuevo.
 * Y falta que confirmar un depósito (`confirmarIntento`) termine el alta a medias, como la cortesía (`terminarAltaPorPlanRegalado`):
 * hoy, la dueña que se quedó en la pantalla de la tarjeta y pagó por SPEI seguiría en `ONBOARDING`.
 * Entonces esto en `true`, y la siguiente publicación de una v2 la estrena. Una vez estrenada, apagar esto no la apaga (la marca manda).
 */
export const TRANSFERENCIA_DEL_PLAN_LISTA: boolean = false
