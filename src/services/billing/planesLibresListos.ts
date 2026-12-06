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
 * contra campañas hechas a mano.
 *
 * 🔴 Sólo se prende (decisión 8): con una v2 ya vigente, la vigente manda en cada venta aunque esto vuelva a `false` por un
 * despliegue. Entregar, renovar, confirmar avisos, el barrido, los correos y los cobros al vencer corren siempre.
 */
export const PLANES_LIBRES_LISTOS: boolean = false
