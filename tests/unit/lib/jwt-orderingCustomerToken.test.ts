import jwt from 'jsonwebtoken'
import {
  clientaFirmada,
  generateCustomerSession,
  generateCustomerToken,
  generateOrderingCustomerToken,
  verifyCustomerToken,
  verifyOrderingCustomerToken,
} from '@/jwt.service'

const PHONE = '+525543453965'

describe('token de PEDIDOS (H1): otro tipo de token, no el de cliente', () => {
  it('lleva type customer_ordering y el teléfono verificado, con la vigencia del token de cliente; su verificador lo acepta', () => {
    const p = verifyOrderingCustomerToken(generateOrderingCustomerToken('c1', 'v1', PHONE))
    expect(p).toMatchObject({ sub: 'c1', venueId: 'v1', type: 'customer_ordering', verifiedPhone: PHONE })
    expect(p.exp! - p.iat!).toBe(2_592_000) // 30 días
  })

  it('🔴 verifyCustomerToken lo RECHAZA: reservas, apartados, perfil y portal no aceptan el token de pedidos', () => {
    expect(() => verifyCustomerToken(generateOrderingCustomerToken('c1', 'v1', PHONE))).toThrow('Token de cliente inválido.')
  })

  it('verifyOrderingCustomerToken rechaza el token de cliente general y uno de pedidos sin teléfono', () => {
    const general = generateCustomerToken('c1', 'v1')
    expect(verifyCustomerToken(general)).not.toHaveProperty('verifiedPhone') // el token general no cambia
    expect(() => verifyOrderingCustomerToken(general)).toThrow('Token de pedidos inválido.')
    const sinTelefono = jwt.sign({ sub: 'c1', venueId: 'v1', type: 'customer_ordering' }, process.env.ACCESS_TOKEN_SECRET!, {
      algorithm: 'HS256',
      expiresIn: 60,
    })
    expect(() => verifyOrderingCustomerToken(sinTelefono)).toThrow('Token de pedidos inválido.')
  })

  // Firmados con el MISMO secreto y con todos los demás reclamos del token de pedidos: sólo el `type` los distingue.
  const firmar = (claims: object) => jwt.sign(claims, process.env.ACCESS_TOKEN_SECRET!, { algorithm: 'HS256', expiresIn: 60 })

  it('🔴 un token SIN type (como uno viejo o del personal) no pasa por token de pedidos', () => {
    expect(() => verifyOrderingCustomerToken(firmar({ sub: 'c1', venueId: 'v1', verifiedPhone: PHONE }))).toThrow(
      'Token de pedidos inválido.',
    )
  })

  it('🔴 un token de consumidor (type consumer) no pasa por token de pedidos', () => {
    expect(() => verifyOrderingCustomerToken(firmar({ sub: 'c1', venueId: 'v1', type: 'consumer', verifiedPhone: PHONE }))).toThrow(
      'Token de pedidos inválido.',
    )
  })
})

describe('clientaFirmada (hz:a5bfc2b4:D1): de quién es la cabecera, sólo para contar', () => {
  it('la de la sesión o la del token de pedidos, los dos que acepta la tienda', () => {
    const sesion = generateCustomerSession({ sub: 'c1', venueId: 'v1', v: 0, contactos: [] })
    expect(clientaFirmada(`Bearer ${sesion}`)).toBe('c1')
    expect(clientaFirmada(`Bearer ${generateOrderingCustomerToken('c2', 'v1', PHONE)}`)).toBe('c2')
  })

  it('con cualquier otra cosa, null; nunca lanza', () => {
    const general = generateCustomerToken('c1', 'v1')
    for (const cabecera of [undefined, '', 'Bearer', 'Bearer ', 'Bearer x.y.z', general, `Basic ${general}`, `Bearer ${general}`]) {
      expect(clientaFirmada(cabecera)).toBeNull()
    }
  })
})
