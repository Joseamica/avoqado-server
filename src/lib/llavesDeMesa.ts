/** La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`), sin `^$`. */
export const FORMA_DE_LLAVE_DE_MESA = 'mesa:abrir:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'

const LLAVE = new RegExp(`^${FORMA_DE_LLAVE_DE_MESA}$`)

export const esLlaveDeAbrirCuenta = (llave: string | null | undefined): boolean => LLAVE.test(llave ?? '')

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): la llave del PIN del gerente para abrir UNA cuenta en una mesa desde el POS. La ata al id local que le
 * puso el aparato (la cuenta todavía no existe aquí), en minúsculas. El POS arma el mismo texto exacto. Sin un UUID, un centinela que el
 * emisor no acepta: ningún PIN puede tener esa llave.
 */
export const llaveDeAbrirCuenta = (localOrderId: unknown): string => {
  const llave = `mesa:abrir:${typeof localOrderId === 'string' ? localOrderId.toLowerCase() : ''}`
  return esLlaveDeAbrirCuenta(llave) ? llave : 'mesa:abrir:sin-cuenta'
}
