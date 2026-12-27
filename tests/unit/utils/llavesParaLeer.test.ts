/**
 * hz:1122f93f:D4: lo que ya salió firmado y vive más que un cambio de llave se sigue leyendo con la anterior; lo nuevo se firma siempre
 * con la vigente. Sin `ACCESS_TOKEN_SECRET_ANTERIOR`, todo es como siempre. `setup.ts` fija la vigente en `test-access-token-secret`.
 */
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { Prisma } from '@prisma/client'
import { issueConfirmation, validConfirmation } from '@/mcp/confirmation'
import type { McpScope } from '@/mcp/scope'
import { firmarAutorTpv, firmarChecador, leerFirmaDeAutorTpv, leerFirmaDelChecador } from '@/security'
import { firmarCotizacion, verificarCotizacion } from '@/services/billing/comprobanteDeCotizacion'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'
import {
  signBirthdateCaptureToken,
  signCustomerUnsubscribeToken,
  verifyBirthdateCaptureToken,
  verifyCustomerUnsubscribeToken,
} from '@/utils/customerActionToken'
import { signPlatformUnsubscribeToken, verifyPlatformUnsubscribeToken } from '@/utils/platformUnsubscribeToken'
import { signUnsubscribeToken, verifyUnsubscribeToken } from '@/utils/unsubscribeToken'

const VIGENTE = process.env.ACCESS_TOKEN_SECRET!
const DE_ANTES = 'llave-de-antes-del-cambio-0123456789'
const terminal = { venueId: 'venue-1', terminalSerialNumber: 'AVQD-PRUEBA-1' }
const alcance = { staffId: 'dueno', activeOrg: 'org-1' } as McpScope
const paquete = {
  id: 'pack-1',
  name: '10 clases',
  price: new Prisma.Decimal(1500),
  currency: 'MXN',
  validityDays: 30,
  items: [{ productId: 'prod-1', quantity: 10 }],
}

const conLlave = (token: string, llave: string) => {
  const { payload } = jwt.decode(token, { complete: true })!
  return jwt.sign(payload as object, llave, { algorithm: 'HS256' })
}
/** El mismo cuerpo, firmado como lo hacía el SERVIDOR con esa llave: una subllave por propósito. */
const conSubllave = (token: string, llave: string, etiqueta: string) => {
  const cuerpo = token.slice(0, token.indexOf('.'))
  const subllave = crypto.createHmac('sha256', llave).update(etiqueta).digest()
  return `${cuerpo}.${crypto.createHmac('sha256', subllave).update(cuerpo).digest('base64url')}`
}

const cotizacion = {
  versionNumber: 1,
  tier: 'PRO' as const,
  interval: 'monthly' as Parameters<typeof firmarCotizacion>[0]['interval'],
  firstChargeCents: 0,
  precioCents: 115884,
  trialEndsAt: null,
  alcance: 'org:org-1',
}
const oNull = <T>(leer: () => T): T | null => {
  try {
    return leer()
  } catch {
    return null
  }
}

const lectores: Array<[string, (llave: string) => unknown]> = [
  [
    'firma de autor de la terminal',
    llave => leerFirmaDeAutorTpv(conLlave(firmarAutorTpv({ staffId: 'mesero', ...terminal }), llave), terminal),
  ],
  [
    'confirmación del asistente',
    llave => validConfirmation(conLlave(issueConfirmation(alcance, 'canjear', { a: 1 }), llave), alcance, 'canjear', { a: 1 }) || null,
  ],
  [
    'cotización del plan',
    llave => oNull(() => verificarCotizacion(conSubllave(firmarCotizacion(cotizacion), llave, 'avoqado-plan-quote-v1'), 'org:org-1')),
  ],
  ['foto del paquete', llave => leerFotoDelPaquete(conSubllave(firmarFotoDelPaquete(paquete)!, llave, 'avoqado-credit-pack-sale-v1'))],
  [
    'baja de avisos del personal',
    llave =>
      verifyUnsubscribeToken(
        conSubllave(signUnsubscribeToken({ staffId: 's', venueId: 'v', category: 'PLAN' }), llave, 'avoqado-unsubscribe-token-v1'),
      ),
  ],
  [
    'baja de correos del negocio',
    llave =>
      verifyCustomerUnsubscribeToken(
        conSubllave(signCustomerUnsubscribeToken({ customerId: 'c', venueId: 'v' }), llave, 'avoqado-customer-unsub-v1'),
      ),
  ],
  [
    'liga de cumpleaños',
    llave =>
      verifyBirthdateCaptureToken(
        conSubllave(signBirthdateCaptureToken({ customerId: 'c', venueId: 'v' }).token, llave, 'avoqado-customer-capture-v1'),
      ),
  ],
  [
    'baja de correos de Avoqado',
    llave => verifyPlatformUnsubscribeToken(conSubllave(signPlatformUnsubscribeToken('a@b.mx'), llave, 'avoqado-platform-unsub-v1')),
  ],
]

afterEach(() => delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR)

describe.each(lectores)('%s', (_que, leer) => {
  it('sin llave anterior: sólo vale la vigente', () => {
    expect(leer(VIGENTE)).toBeTruthy()
    expect(leer(DE_ANTES)).toBeNull()
  })

  it('con llave anterior: valen las dos, y una tercera no', () => {
    process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
    expect(leer(VIGENTE)).toBeTruthy()
    expect(leer(DE_ANTES)).toBeTruthy()
    expect(leer('otra-llave-cualquiera-0123456789')).toBeNull()
  })
})

it('🔴 la firma del reloj checador NO se lee con la anterior: su ruta no pide sesión, y quien la tuviera inventaría checadas', () => {
  process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
  const firma = firmarChecador({ staffId: 'mesero', venueId: 'venue-1', deviceUid: 'caja-1' })
  expect(leerFirmaDelChecador(firma, 'venue-1', new Date())).toMatchObject({ staffId: 'mesero' })
  expect(leerFirmaDelChecador(conLlave(firma, DE_ANTES), 'venue-1', new Date())).toBeNull()
})

it('lo nuevo se firma con la vigente aunque haya anterior', () => {
  process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
  expect(() => jwt.verify(firmarAutorTpv({ staffId: 'mesero', ...terminal }), VIGENTE)).not.toThrow()
})
