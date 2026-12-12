/**
 * 🔴 Las ligas del KYC y posConfig nunca salen en una respuesta de Venue por default (hz:9ec1f8a5:D2).
 *
 * El omit global de `src/utils/prismaClient.ts` las esconde. Quien las necesita las pide con `omit: CON_DOCUMENTOS_KYC`:
 * la revisión del superadmin, «Enviar a revisión» y la ficha de la sucursal sólo para dueño, administrador o superadmin.
 * Lee el texto (importar el cliente lo construiría); la prueba con base real es
 * `tests/integration/dashboard/documentosKycFueraDeLaFicha.integration.test.ts`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CON_DOCUMENTOS_KYC, DOCUMENTOS_KYC, SIN_DOCUMENTOS_KYC } from '@/utils/documentosKyc'

const RAIZ = join(__dirname, '../../..')
const texto = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8')

const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
const omitDeVenue = /\bvenue:\s*\{([^}]*)\}/.exec(omitGlobal)?.[1] ?? ''

describe('ligas del KYC y posConfig fuera de toda respuesta de Venue', () => {
  it('el omit global de venue esconde posConfig y las siete ligas del KYC', () => {
    expect(omitDeVenue).toMatch(/\bposConfig:\s*true\b/)
    expect(omitDeVenue).toMatch(/\.\.\.SIN_DOCUMENTOS_KYC\b/)
    expect([...DOCUMENTOS_KYC].sort()).toEqual(
      [
        'actaDocumentUrl',
        'caratulaBancariaUrl',
        'comprobanteDomicilioUrl',
        'idDocumentUrl',
        'poderLegalUrl',
        'rfcDocumentUrl',
        'taxDocumentUrl',
      ].sort(),
    )
    expect(Object.values(SIN_DOCUMENTOS_KYC).every(v => v === true)).toBe(true)
    expect(Object.values(CON_DOCUMENTOS_KYC).every(v => v === false)).toBe(true)
  })

  it('regresión: sigue escondiendo las llaves de Google y la cerca del catálogo', () => {
    for (const campo of ['googleAccessToken', 'googleRefreshToken', 'catalogGovernanceEnforcedAt'])
      expect(omitDeVenue).toMatch(new RegExp(`\\b${campo}:\\s*true\\b`))
  })

  it('los lectores del KYC las siguen pidiendo', () => {
    expect(texto('src/services/superadmin/kycReview.service.ts').match(/omit: CON_DOCUMENTOS_KYC/g)).toHaveLength(3)
    expect(texto('src/services/dashboard/venueKyc.service.ts')).toMatch(/omit: CON_DOCUMENTOS_KYC/)
    expect(texto('src/services/dashboard/superadmin.service.ts')).toMatch(/omit: \{ idDocumentUrl: false, taxDocumentUrl: false \}/)
    expect(texto('src/services/dashboard/paymentActivation.service.ts')).toMatch(/idDocumentUrl: true/) // select le gana al omit
  })

  it('la ficha sólo las trae si quien la abre puede verlas', () => {
    expect(texto('src/controllers/dashboard/venue.dashboard.controller.ts')).toMatch(
      /conDocumentosKyc = await puedeVerDocumentosKyc\(venueId, req\.authContext\)[\s\S]{0,200}getVenueById\(orgId, venueId, \{ skipOrgCheck: true, conDocumentosKyc \}\)/,
    )
  })
})
