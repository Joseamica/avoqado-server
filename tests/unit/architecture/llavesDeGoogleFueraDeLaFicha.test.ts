/**
 * 🔴 Las llaves de Google Business Profile nunca salen en una respuesta (hz:b82ca1b7:D1).
 *
 * `GET /dashboard/venues/:venueId` (y cualquier otra lectura de `Venue` sin `select`) devolvía `googleAccessToken` y
 * `googleRefreshToken`: con `venues:read` cualquiera del personal se llevaba la llave para actuar sobre el perfil de Google
 * del negocio. El omit global de `src/utils/prismaClient.ts` las esconde; sólo `googleBusinessProfile.service.ts` las pide,
 * con `select` explícito. Esta prueba lee el texto (importar el cliente lo construiría).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const texto = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8')

const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
const omitDeVenue = /\bvenue:\s*\{([^}]*)\}/.exec(omitGlobal)?.[1] ?? ''

describe('llaves de Google fuera de toda respuesta de Venue', () => {
  it.each(['googleAccessToken', 'googleRefreshToken'])('el omit global de venue esconde %s', campo => {
    expect(omitDeVenue).toMatch(new RegExp(`\\b${campo}:\\s*true\\b`))
  })

  it('sigue escondiendo lo que ya escondía (regresión)', () => {
    expect(omitDeVenue).toMatch(/\bcatalogGovernanceEnforcedAt:\s*true\b/)
  })

  it('el único lector las sigue pidiendo con select explícito (select le gana al omit global)', () => {
    const lector = texto('src/services/googleBusinessProfile.service.ts')
    expect(lector).toMatch(/select:\s*\{[^}]*googleAccessToken:\s*true[^}]*googleRefreshToken:\s*true/)
  })
})
