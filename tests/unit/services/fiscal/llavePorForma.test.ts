/**
 * hz:eebc2dd4:D2 · la llave de una factura global de UNA forma de pago es la de su periodo + `-f<clave SAT>`; su complementaria, + `-c<n>`.
 */
import { closedPeriodFor } from '@/services/fiscal/globalPeriod'
import { SUFIJOS_DE_LLAVE_VIEJA_CORTA, llaveDeComplementaria, llaveDeLaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { esLlaveComplementaria, formaDeLaLlave, llaveDeLaForma, llavePrincipalDe, llavesPorForma } from '@/services/fiscal/exclusionGlobal'
import { FORMAS_DE_PAGO_SAT } from '@/services/fiscal/satCatalog'

const AHORA = new Date('2027-02-01T10:00:00Z')
const LLAVES = (['DIARIO', 'SEMANAL', 'QUINCENAL', 'MENSUAL', 'BIMESTRAL'] as const).map(p =>
  llaveDeLaGlobal('e1', closedPeriodFor(p, AHORA)),
)

describe('la llave de una global por forma de pago', () => {
  it('🔴 ida y vuelta en todas las periodicidades y con todas las formas, también su complementaria', () => {
    for (const llave of LLAVES) {
      const todas = llavesPorForma(llave)
      expect(todas).toHaveLength(FORMAS_DE_PAGO_SAT.size)
      expect(new Set(todas).size).toBe(todas.length)
      for (const forma of FORMAS_DE_PAGO_SAT) {
        const k = llaveDeLaForma(llave, forma)
        expect(todas).toContain(k)
        expect(formaDeLaLlave(k)).toBe(forma)
        expect(formaDeLaLlave(llaveDeComplementaria(k, 2))).toBe(forma)
        expect(llavePrincipalDe(llaveDeComplementaria(k, 2))).toBe(k)
        expect(esLlaveComplementaria(k)).toBe(false)
        // El filtro del trabajo descarta por este final las llaves viejas rechazadas: una por forma nunca debe parecerlo.
        expect(SUFIJOS_DE_LLAVE_VIEJA_CORTA.some(fin => k.endsWith(fin))).toBe(false)
      }
    }
  })
  it('control — las llaves de hoy, y lo que no es una llave, no son de ninguna forma', () => {
    for (const llave of LLAVES) {
      expect(formaDeLaLlave(llave)).toBeNull()
      expect(formaDeLaLlave(llaveDeComplementaria(llave, 2))).toBeNull()
    }
    expect([null, undefined, 4, '', `${LLAVES[3]}-f4`, `${LLAVES[3]}-f044`].map(formaDeLaLlave)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ])
  })
  it('🔴 «por definir» (99) o una clave que no existe no hacen llave', () => {
    for (const mala of ['99', '4', '', '00']) expect(() => llaveDeLaForma(LLAVES[3], mala)).toThrow(/forma de pago/)
  })
})
