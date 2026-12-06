/**
 * Planes libres (B1): el interruptor del camino nuevo. Apagado, nadie puede publicar una oferta `schemaVersion: 2` ni vender por
 * las entradas nuevas de la dueña (prueba local en el alta, transferencia, guardar tarjeta).
 *
 * 🔴 Sólo se prende (decisión 8): con una v2 ya vigente, la vigente manda en cada venta aunque esto vuelva a `false` por un
 * despliegue. Entregar, renovar, confirmar avisos, el barrido, los correos y los cobros al vencer corren siempre.
 */
export const PLANES_LIBRES_LISTOS: boolean = false
