/**
 * hz:dcc82294:D6: el POST entró, se perdió la respuesta y la cola del POS lo repite. Lo que pedía ya es cierto y no se escribe nada: en la cola
 * es ACKED (como `CUENTA_YA_DE_CORTESIA`), no una «operación por revisar» que traba «Pagar». En línea sigue el 400 con su texto.
 */
export const CUENTA_YA_EN_ESA_MESA = 'CUENTA_YA_EN_ESA_MESA'
export const CUENTA_YA_POR_PUESTO = 'CUENTA_YA_POR_PUESTO'
