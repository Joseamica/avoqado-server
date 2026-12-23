import { FEATURE_CATALOG } from '@/config/featureCatalog'

// Planes editables F2 (Task 14): el nombre en español de cada función que un plan puede traer, el mismo del catálogo.
const NOMBRES = new Map(
  FEATURE_CATALOG.flatMap(e => (e.featureCode && e.offering === 'CONFIGURABLE' ? [[e.featureCode, e.names.es] as const] : [])),
)

/** `{ code, nombre }` de cada código, en el orden dado; un código que el catálogo no conoce se nombra a sí mismo. */
export const conNombre = (codes: readonly string[]) => codes.map(code => ({ code, nombre: NOMBRES.get(code) ?? code }))
