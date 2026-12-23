/**
 * Codex b1e r2 #6: la columna `Venue.revisionDeTarjeta` (planes libres, la tarjeta guardada) no sale en ninguna respuesta de `Venue`.
 * Con el interruptor apagado, la ficha de la sucursal (`GET /dashboard/venues/:venueId`, la de la TPV y la lista) trae exactamente las
 * llaves de develop. El omit global de `src/utils/prismaClient.ts` la esconde en toda lectura sin `select` (también anidada), y
 * `toLegacyVenuePayload` la quita otra vez en la frontera HTTP. Sus lectores la piden con `select` (select le gana al omit global).
 * Las demás columnas de las migraciones de E son de tablas que ninguna ruta devuelve enteras (`HybridPurchase` sale por
 * `hybridPurchaseView`; `AvisoDelPlan` y `CobroAlVencer` no salen enteras).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toLegacyVenuePayload } from '@/utils/legacyProductPayload'

const RAIZ = join(__dirname, '../../..')
const texto = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8')

const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
const omitDeVenue = /\bvenue:\s*\{([^}]*)\}/.exec(omitGlobal)?.[1] ?? ''

describe('revisionDeTarjeta fuera de toda respuesta de Venue (Codex b1e r2 #6)', () => {
  it('el omit global de venue la esconde', () => {
    expect(omitDeVenue).toMatch(/\brevisionDeTarjeta:\s*true\b/)
  })

  it('la frontera HTTP de la ficha deja exactamente las llaves de develop', () => {
    const deDevelop = { id: 'cven1', name: 'Sucursal', slug: 'sucursal', timezone: 'America/Mexico_City' }
    const conLaNueva = { ...deDevelop, revisionDeTarjeta: 0, catalogGovernanceEnforcedAt: null }
    expect(Object.keys(toLegacyVenuePayload(conLaNueva)).sort()).toEqual(Object.keys(deDevelop).sort())
  })

  it('sus lectores la piden con select (regresión: la tarjeta guardada sigue leyendo su revisión)', () => {
    const lector = texto('src/services/planesLibres/cobroAlVencer/tarjeta.service.ts')
    const lecturas = lector.match(/tx\.venue\.(update|findUnique)\(\{[\s\S]*?\}\)\n/g) ?? []
    expect(lecturas.length).toBeGreaterThan(0)
    for (const l of lecturas) if (/revisionDeTarjeta/.test(l)) expect(l).toMatch(/select:\s*\{[^}]*revisionDeTarjeta:\s*true/)
  })
})
