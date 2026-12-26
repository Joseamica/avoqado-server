/**
 * Planes libres: el interruptor del camino nuevo. Prendido, se puede publicar la PRIMERA oferta `schemaVersion: 2` y, con ella
 * vigente, la dueña usa las entradas nuevas: la prueba local del alta, comprar un plan con tarjeta y guardar su tarjeta.
 *
 * 🔴 Sólo se prende (decisión 8): con una v2 vigente, la vigente manda en cada venta aunque esto vuelva a `false` por un despliegue.
 * Entregar, renovar, confirmar avisos, el barrido, los correos y los cobros al vencer corren siempre.
 *
 * Siguen apagados a propósito, cada uno con su condición junto a su constante: {@link TRANSFERENCIA_DEL_PLAN_LISTA} (founder, 20-dic,
 * «b»: al prender, sólo tarjeta) y {@link CORREGIR_CAPTURAS_SPEI_LISTO}. Prender la primera sin la segunda deja la publicación en 409.
 */
export const PLANES_LIBRES_LISTOS: boolean = true

/**
 * Lo que falta antes de prender {@link PLANES_LIBRES_LISTOS}: nada. Con el interruptor prendido se queda vacía, o falla
 * `interruptorConPendientes`. La prueba conjunta (P6), la auditoría y el recorrido completo (P7) van sobre el commit que prende, antes
 * de unirlo.
 */
export const PENDIENTES_PARA_PRENDER: readonly string[] = []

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
