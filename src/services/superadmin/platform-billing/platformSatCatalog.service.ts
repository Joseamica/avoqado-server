/**
 * Buscador del catálogo del SAT (ClaveProdServ / ClaveUnidad) para «Nueva factura» del SUPERADMIN.
 *
 * Reusa `searchSatCatalog` del DASHBOARD; lo único distinto es la llave: aquí es la de ORGANIZACIÓN del emisor de
 * Avoqado (`PlatformEmisor.providerKeyEnc`), nunca la de cuenta, que Facturapi rechaza en catálogos (ver la cabecera
 * de `satCatalogLookup.service.ts`). Sin llave guardada (servidor de QA) cae a `FACTURAPI_TEST_KEY`: el catálogo del
 * SAT es el mismo en pruebas y en vivo. Es una lectura de datos de referencia: no va a la bitácora.
 */
import Facturapi from 'facturapi'
import { resolveFacturapiKey } from '@/services/fiscal/fiscalProvider.factory'
import {
  searchSatCatalog,
  SatCatalogUnavailableError,
  type SatCatalogItem,
  type SatCatalogType,
} from '@/services/fiscal/satCatalogLookup.service'
import { getActivePlatformEmisor, PlatformBillingError } from './platformEmisor.service'

type CatalogClient = Pick<Facturapi, 'catalogs'>

export async function searchPlatformSatCatalog(
  type: SatCatalogType,
  q: string | undefined,
  makeClient: (apiKey: string) => CatalogClient = apiKey => new Facturapi(apiKey),
): Promise<SatCatalogItem[]> {
  const emisor = await getActivePlatformEmisor()
  if (!emisor) throw new PlatformBillingError('Primero configura el emisor de Avoqado', 'NO_EMISOR')

  const apiKey = resolveFacturapiKey(emisor, { sandbox: !emisor.providerKeyEnc })
  if (!apiKey) throw new PlatformBillingError('El emisor de Avoqado no tiene llave de Facturapi', 'NO_EMISOR')

  const fa = makeClient(apiKey)
  try {
    const { results } = await searchSatCatalog(
      { type, q: q || undefined, venueId: '' },
      {
        searchProducts: text => fa.catalogs.searchProducts(text ? { q: text } : {}),
        searchUnits: text => fa.catalogs.searchUnits(text ? { q: text } : {}),
      },
    )
    return results
  } catch (err) {
    if (err instanceof SatCatalogUnavailableError) throw new PlatformBillingError(err.message, 'PROVIDER')
    throw err
  }
}
