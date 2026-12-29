import { esLlaveDelCajon } from './llaveDelCajon'
import { esLlaveDeAbrirCuenta } from './llavesDeMesa'

/**
 * Permisos 4e-2 (hz:1c2e2347:D7): las llaves del PIN del gerente para cancelar UNA cuenta desde el POS. Atan la autorización a ESA
 * cuenta y ESA acción; «regresar el saldo y cancelar» además a lo que se regresa (centavos). El POS arma el mismo texto exacto.
 */
export const llaveDeCancelarCuenta = (orderId: string) => `cuenta:cancelar:${orderId}`

export const llaveDeRegresarSaldo = (orderId: string, hastaCentavos: number) =>
  `cuenta:regresar-saldo-y-cancelar:${orderId}:${hastaCentavos}`

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): las llaves de la cuenta de una mesa. Cobrar la de otro mesero ata a ESA cuenta; «Cortesía en la cuenta»,
 * también a la versión que vio el gerente y a los centavos que regala como máximo; un cobro por servicio, a ESE cobro y a sus centavos
 * como máximo. El cuerpo llega sin validar: lo que no es un id, o un entero ≥ 0 de a lo más 10 cifras, arma una llave que el emisor no
 * acepta y ningún PIN puede tener.
 */
export const llaveDeCobrarAjena = (orderId: string): string => `cuenta:cobrar-ajena:${orderId}`

const COBRAR_AJENA = 'cobrar-ajena:(c[a-z0-9]{24})'
const LLAVE_DE_COBRAR_AJENA = new RegExp(`^cuenta:${COBRAR_AJENA}$`)

/** La cuenta de una llave de cobrar la de otro mesero, o `null` si no lo es. */
export const cuentaDeCobrarAjena = (llave: string | null | undefined): string | null => LLAVE_DE_COBRAR_AJENA.exec(llave ?? '')?.[1] ?? null

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): abrir una cuenta y cobrar la de otro mesero valen al DARLAS, y sólo para quien las pidió: sin saber quién,
 * no se dan. Abrir el cajón sin venta tampoco: el registro dice quién autorizó a quién (hz:e255fb63:D1). («Cerrar caja» también, con su propia revisión y su texto.)
 */
export const pideSaberQuien = (llave: string | null | undefined): boolean =>
  esLlaveDeAbrirCuenta(llave) || esLlaveDelCajon(llave) || cuentaDeCobrarAjena(llave) !== null

/** Un entero ≥ 0 de a lo más 10 cifras: lo que cabe en una llave. */
export const esEntero = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= 9_999_999_999

export const llaveDeCortesia = (orderId: string, version: unknown, hastaCentavos: unknown): string =>
  `cuenta:cortesia:${orderId}:${esEntero(version) && esEntero(hastaCentavos) ? `${version}:${hastaCentavos}` : 'sin-importe'}`

export const llaveDeCargo = (orderId: string, serviceChargeId: unknown, hastaCentavos: unknown): string => {
  const cargo = typeof serviceChargeId === 'string' ? serviceChargeId : 'sin-cargo'
  return `cuenta:cargo:${orderId}:${cargo}:${esEntero(hastaCentavos) ? hastaCentavos : 'sin-importe'}`
}

/** La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`), sin `^$`. */
export const FORMA_DE_LLAVE_DE_CUENTA =
  'cuenta:(?:cancelar:c[a-z0-9]{24}|regresar-saldo-y-cancelar:c[a-z0-9]{24}:\\d{1,10}' +
  `|${COBRAR_AJENA}|cortesia:c[a-z0-9]{24}:\\d{1,10}:\\d{1,10}|cargo:c[a-z0-9]{24}:c[a-z0-9]{24}:\\d{1,10})`
