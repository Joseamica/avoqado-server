const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'

/** La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`), sin `^$`. */
export const FORMA_DE_LLAVE_DEL_CAJON = `cajon:${UUID}`

const LLAVE = new RegExp(`^${FORMA_DE_LLAVE_DEL_CAJON}$`)

export const esLlaveDelCajon = (llave: string | null | undefined): boolean => LLAVE.test(llave ?? '')

/** hz:e255fb63:D1: ata el PIN del gerente a UNA apertura del cajón sin venta. El POS arma el mismo texto exacto. */
export const llaveDelCajon = (localId: string): string => `cajon:${localId.toLowerCase()}`
