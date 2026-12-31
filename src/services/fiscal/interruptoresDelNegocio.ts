/**
 * Los interruptores de facturación que usa un cobro cuando su comercio no decidió nada: el que se cobró sin comercio (efectivo,
 * transferencia, tarjeta de otra terminal) y, desde hz:0e700fcf:D1, el de un comercio que nadie ha agregado en Facturación (una terminal
 * nueva). La factura es del negocio y el comercio la hereda (founder, 21-sep-2026: spec «facturación por negocio con excepciones por
 * comercio»); un comercio CON su configuración decide lo suyo y no pasa por aquí.
 *
 * Un solo dueño: lo leen el cargador (`loadOrderForCfdiFromDb`) y el alta de un comercio (`upsertMerchantConfigRow`).
 *
 * - Se factura si alguno de los comercios ligados la tiene encendida; el QR sólo si TODOS los que facturan lo tienen encendido (el mismo
 *   criterio que una cuenta con varios comercios).
 * - 🔴 D11 opción A (founder, 5-nov, «el RFC basta»): un RFC SIN ningún comercio ligado factura desde el panel. Su QR lo decide el
 *   interruptor del RFC «Que el cliente se facture solo con el QR del ticket» (hz:b0c28cec:D3, apagado de fábrica); con comercios no cuenta.
 */
export function interruptoresDelNegocio(rfc: {
  autofacturaSinComercio?: boolean
  merchantConfigs: ReadonlyArray<{ facturacionEnabled: boolean; autofacturaEnabled: boolean }>
}): { rfcSinComercio: boolean; facturacionEnabled: boolean; autofacturaEnabled: boolean } {
  const encendidos = rfc.merchantConfigs.filter(c => c.facturacionEnabled)
  const rfcSinComercio = rfc.merchantConfigs.length === 0
  return {
    rfcSinComercio,
    facturacionEnabled: rfcSinComercio || encendidos.length > 0,
    autofacturaEnabled: rfcSinComercio
      ? rfc.autofacturaSinComercio === true
      : encendidos.length > 0 && encendidos.every(c => c.autofacturaEnabled),
  }
}
