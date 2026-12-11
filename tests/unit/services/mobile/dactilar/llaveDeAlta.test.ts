/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: la llave de alta. La sella el SERVIDOR al empezar el alta y la caja sólo la
 * devuelve al guardar: cifrada con la llave de la plantilla, la caja no la puede leer ni cambiar. Vale 3 min.
 */
import { abrirLlave, sellarLlave, VIGENCIA_DE_LA_LLAVE_MS, type LlaveDeAlta } from '@/services/mobile/dactilar/llaveDeAlta'
import { createTokenCipher } from '@/lib/token-encryption'

const LLAVE_DE_PRUEBA = 'e'.repeat(64)
const AHORA = 1_800_000_000_000

const llave = (cambios: Partial<LlaveDeAlta> = {}): LlaveDeAlta => ({
  tipo: 'alta-dactilar',
  venueId: 'cvenue000000000000000000a',
  terminalId: 'cterminal0000000000000000',
  cajaActivadaAt: AHORA - 60_000,
  staffVenueId: 'cstaffvenue00000000000000',
  revision: 'crevision0000000000000000',
  cambioAlEmpezar: 2,
  autorizoStaffVenueId: 'cgerente00000000000000000',
  consentimientoVersion: '2026-12-04',
  consentimientoSha256: 'f'.repeat(64),
  consentimientoTexto: 'Para entrar, autorizar y checar con tu huella…',
  venceAt: AHORA + VIGENCIA_DE_LA_LLAVE_MS,
  ...cambios,
})

const antes = process.env.DACTILAR_PLANTILLA_KEY
beforeEach(() => {
  process.env.DACTILAR_PLANTILLA_KEY = LLAVE_DE_PRUEBA
})
afterAll(() => {
  process.env.DACTILAR_PLANTILLA_KEY = antes
})

it('sellar y abrir da lo mismo', () => {
  const texto = sellarLlave(llave())
  expect(texto).not.toContain('cstaffvenue') // la caja no la puede leer
  expect(abrirLlave(texto, AHORA)).toEqual(llave())
  expect(VIGENCIA_DE_LA_LLAVE_MS).toBe(3 * 60_000)
})

it('vencida, de otro tipo o alterada da null', () => {
  // Vencida: justo en `venceAt` ya no sirve.
  expect(abrirLlave(sellarLlave(llave()), AHORA + VIGENCIA_DE_LA_LLAVE_MS)).toBeNull()

  // De otro tipo: algo cifrado con la misma llave que no es una llave de alta (p. ej. una plantilla).
  const cifrador = createTokenCipher('DACTILAR_PLANTILLA_KEY')
  expect(abrirLlave(cifrador.encryptToBase64(JSON.stringify({ ...llave(), tipo: 'otra-cosa' })), AHORA)).toBeNull()
  expect(abrirLlave(cifrador.encryptToBase64(JSON.stringify(['oSAx'])), AHORA)).toBeNull()

  // Alterada: un byte cambiado no pasa la etiqueta de autenticación.
  const bytes = Buffer.from(sellarLlave(llave()), 'base64')
  bytes[bytes.length - 1] ^= 0x01
  expect(abrirLlave(bytes.toString('base64'), AHORA)).toBeNull()

  // Basura, o sellada con otra llave del servidor.
  expect(abrirLlave('no-es-una-llave', AHORA)).toBeNull()
  const sellada = sellarLlave(llave())
  process.env.DACTILAR_PLANTILLA_KEY = '1'.repeat(64)
  expect(abrirLlave(sellada, AHORA)).toBeNull()
})
