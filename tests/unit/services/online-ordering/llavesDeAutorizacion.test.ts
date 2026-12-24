/**
 * Permisos 4d-2 (hz:a3cf9914:D28): las llaves del PIN del gerente en los pedidos en línea de la TPV. El mismo texto exacto vive en la
 * TPV (`LlavesDeAutorizacion.kt`): el PIN se pide con la llave que arma la terminal y el SERVIDOR lo gasta con la que arma la ruta.
 */
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego, leerLlaveDePedido } from '@/services/online-ordering/llavesDeAutorizacion'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'
import { acceptConPinSchema, accionConPinSchema, cancelarGuardadoConPinSchema, rejectConPinSchema } from '@/schemas/online-ordering.schema'

const ORDEN = 'cmn3a6xr8000kn227eg8zeh50'
const GUARDADO = 'cmo9b1zz2000ab12cd34ef567'

describe('llaves del PIN de los pedidos en línea', () => {
  it('folio: una llave por acción y pedido', () => {
    expect(llaveDeFolio('listo', ORDEN)).toBe(`pedido-en-linea:listo:${ORDEN}`)
    expect(llaveDeFolio('entregado', ORDEN)).toBe(`pedido-en-linea:entregado:${ORDEN}`)
    expect(llaveDeFolio('cancelar', ORDEN)).toBe(`pedido-en-linea:cancelar:${ORDEN}`)
    // Permisos 4e-1 (hz:1c2e2347:D7): «Aceptar» y «Rechazar» del POS.
    expect(llaveDeFolio('aceptar', ORDEN)).toBe(`pedido-en-linea:aceptar:${ORDEN}`)
    expect(llaveDeFolio('rechazar', ORDEN)).toBe(`pedido-en-linea:rechazar:${ORDEN}`)
    // Shake al salir (hz:a5bfc2b4:D1): «Preparar ya», en el POS y en la TPV.
    expect(llaveDeFolio('preparar', ORDEN)).toBe(`pedido-en-linea:preparar:${ORDEN}`)
    // hz:be9ff982:D1: «Ya llegó» de un pedido ya pagado con tarjeta, en el POS y en la TPV.
    expect(llaveDeFolio('ya-llego', ORDEN)).toBe(`pedido-en-linea:ya-llego:${ORDEN}`)
  })

  it('guardado: cancelar', () => expect(llaveDeGuardado(GUARDADO)).toBe(`pedido-guardado:cancelar:${GUARDADO}`))

  it('«Ya llegó» sin cuerpo', () => expect(llaveDeYaLlego(GUARDADO)).toBe(`pedido-guardado:ya-llego:${GUARDADO}:t-:q-`))

  it('«Ya llegó» con el total en centavos y los beneficios ordenados y sin repetir', () => {
    expect(llaveDeYaLlego(GUARDADO, '125.5', ['PUNTOS', 'CUPON', 'PUNTOS'])).toBe(
      `pedido-guardado:ya-llego:${GUARDADO}:t12550:qCUPON+PUNTOS`,
    )
    expect(llaveDeYaLlego(GUARDADO, '0', [])).toBe(`pedido-guardado:ya-llego:${GUARDADO}:t0:q-`)
    expect(llaveDeYaLlego(GUARDADO, '180.00')).toBe(`pedido-guardado:ya-llego:${GUARDADO}:t18000:q-`)
  })

  it('se lee de vuelta', () => {
    expect(leerLlaveDePedido(llaveDeFolio('entregado', ORDEN))).toEqual({ tipo: 'folio', accion: 'entregado', id: ORDEN })
    expect(leerLlaveDePedido(`pedido-en-linea:aceptar:${ORDEN}`)).toEqual({ tipo: 'folio', accion: 'aceptar', id: ORDEN })
    expect(leerLlaveDePedido(`pedido-en-linea:rechazar:${ORDEN}`)).toEqual({ tipo: 'folio', accion: 'rechazar', id: ORDEN })
    expect(leerLlaveDePedido(`pedido-en-linea:preparar:${ORDEN}`)).toEqual({ tipo: 'folio', accion: 'preparar', id: ORDEN })
    expect(leerLlaveDePedido(`pedido-en-linea:ya-llego:${ORDEN}`)).toEqual({ tipo: 'folio', accion: 'ya-llego', id: ORDEN })
    expect(leerLlaveDePedido(llaveDeGuardado(GUARDADO))).toEqual({ tipo: 'guardado', accion: 'cancelar', id: GUARDADO })
    expect(leerLlaveDePedido(llaveDeYaLlego(GUARDADO, '1'))).toEqual({ tipo: 'ya-llego', accion: 'ya-llego', id: GUARDADO })
    expect(leerLlaveDePedido('pay-out:loc-1:5')).toBeNull()
    expect(leerLlaveDePedido(`pedido-en-linea:borrar:${ORDEN}`)).toBeNull()
  })
})

describe('el validador del PIN acepta las llaves de los pedidos en línea (Codex plan r1 #1)', () => {
  const con = (permission: string, operationKey: string) =>
    createPermissionOverrideSchema.safeParse({ params: { venueId: 'v1' }, body: { pin: '1234', permission, operationKey } })

  it.each([
    ['orders:update', llaveDeFolio('listo', ORDEN)],
    ['orders:update', llaveDeFolio('entregado', ORDEN)],
    ['orders:cancel-unpaid', llaveDeFolio('cancelar', ORDEN)],
    ['orders:update', llaveDeFolio('aceptar', ORDEN)],
    ['orders:update', llaveDeFolio('rechazar', ORDEN)],
    ['orders:update', llaveDeFolio('preparar', ORDEN)],
    ['orders:update', llaveDeFolio('ya-llego', ORDEN)],
    ['orders:cancel-unpaid', llaveDeGuardado(GUARDADO)],
    ['payments:create', llaveDeYaLlego(GUARDADO)],
    ['payments:create', llaveDeYaLlego(GUARDADO, '125.5', ['CUPON', 'PREMIO', 'PUNTOS'])],
  ])('acepta %s con %s', (permiso, llave) => {
    const r = con(permiso, llave)
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.operationKey).toBe(llave)
  })

  it('las llaves de antes siguen valiendo', () => {
    expect(con('cash-drawer:pay-out', 'pay-out:loc-1:500000').success).toBe(true)
    expect(con('discounts:apply', 'descuento-venta:manual:6f1c2a8e-1234-4abc-9def-0123456789ab:m1500').success).toBe(true)
  })

  it.each([
    `pedido-en-linea:borrar:${ORDEN}`,
    'pedido-en-linea:listo:a b',
    `pedido-guardado:ya-llego:${GUARDADO}:t12.5:q-`,
    `pedido-guardado:ya-llego:${GUARDADO}:t-:qOTRO`,
    `pedido-guardado:ya-llego:${GUARDADO}`,
  ])('rechaza %s', llave => expect(con('orders:update', llave).success).toBe(false))
})

describe('los esquemas con PIN de la TPV no rompen a las terminales viejas', () => {
  it('«Listo», «Entregado», «Cancelar» y cancelar guardado sin cuerpo (como manda una TPV vieja) siguen pasando', () => {
    expect(accionConPinSchema.safeParse({ params: { venueId: 'cmn3a6xr8000kn227eg8zeh51', orderId: ORDEN } }).success).toBe(true)
    expect(cancelarGuardadoConPinSchema.safeParse({ params: { venueId: 'cmn3a6xr8000kn227eg8zeh51', guardadoId: GUARDADO } }).success).toBe(
      true,
    )
  })
  it('una autorización que no es un token se rechaza', () => {
    const r = accionConPinSchema.safeParse({
      params: { venueId: 'cmn3a6xr8000kn227eg8zeh51', orderId: ORDEN },
      body: { autorizacion: 'x' },
    })
    expect(r.success).toBe(false)
  })
})

describe('Permisos 4e-1 (hz:1c2e2347:D7): los esquemas con PIN de «Aceptar» y «Rechazar» del POS', () => {
  const params = { venueId: 'cmn3a6xr8000kn227eg8zeh51', orderId: ORDEN }
  const TOKEN = '6f1c2a8e-1234-4abc-9def-0123456789ab'

  it('«Aceptar» sin cuerpo, con los campos de hoy o con la autorización', () => {
    expect(acceptConPinSchema.safeParse({ params }).success).toBe(true)
    expect(acceptConPinSchema.safeParse({ params, body: { estimatedMinutes: 20 } }).success).toBe(true)
    expect(acceptConPinSchema.safeParse({ params, body: { abrirPagadoEnLinea: true } }).success).toBe(true)
    const r = acceptConPinSchema.safeParse({ params, body: { estimatedMinutes: 20, autorizacion: TOKEN } })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body).toEqual({ estimatedMinutes: 20, autorizacion: TOKEN })
  })

  it('«Aceptar» con la autorización y abrir un pedido pagado en línea: 400 (abrir cobra; el PIN es para aceptar)', () => {
    const r = acceptConPinSchema.safeParse({ params, body: { abrirPagadoEnLinea: true, autorizacion: TOKEN } })
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0].message).toMatch(/PIN/)
  })

  it('«Rechazar» pide su motivo como hoy y acepta la autorización', () => {
    expect(rejectConPinSchema.safeParse({ params, body: { reason: 'TOO_BUSY' } }).success).toBe(true)
    expect(rejectConPinSchema.safeParse({ params, body: { reason: 'OTHER', note: 'x', autorizacion: TOKEN } }).success).toBe(true)
    expect(rejectConPinSchema.safeParse({ params, body: { autorizacion: TOKEN } }).success).toBe(false)
    expect(rejectConPinSchema.safeParse({ params, body: { reason: 'OTHER', autorizacion: 'x' } }).success).toBe(false)
  })
})
