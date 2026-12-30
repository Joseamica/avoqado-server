/**
 * «Ver costos y márgenes» (hz:e255fb63:D1, punto 2; founder, 30-dic: ocultarlo en todos lados). Diseño: `docs/audit/2026-12-30-ver-costos/` del
 * workspace.
 */
export const PERMISO_VER_COSTOS = 'inventory:view-costs'

/**
 * Etapa A: apagado. Todos siguen viendo todo hasta que el panel y la caja sepan qué hacer con un costo oculto (etapa C).
 * Fuera de producción se prende con `COSTOS_SE_PUEDEN_OCULTAR=1`, para probar esas apps.
 */
export const costosSePuedenOcultar = (): boolean => process.env.NODE_ENV !== 'production' && process.env.COSTOS_SE_PUEDEN_OCULTAR === '1'
