/**
 * Permisos 4e-2 (hz:1c2e2347:D7): las llaves del PIN del gerente para cancelar UNA cuenta desde el POS. Atan la autorización a ESA
 * cuenta y ESA acción; «regresar el saldo y cancelar» además a lo que se regresa (centavos). El POS arma el mismo texto exacto.
 */
export const llaveDeCancelarCuenta = (orderId: string) => `cuenta:cancelar:${orderId}`

export const llaveDeRegresarSaldo = (orderId: string, hastaCentavos: number) =>
  `cuenta:regresar-saldo-y-cancelar:${orderId}:${hastaCentavos}`

/** La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`), sin `^$`. */
export const FORMA_DE_LLAVE_DE_CUENTA = 'cuenta:(?:cancelar:c[a-z0-9]{24}|regresar-saldo-y-cancelar:c[a-z0-9]{24}:\\d{1,10})'
