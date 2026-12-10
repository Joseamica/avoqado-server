/**
 * hz:99a60f18:D1, Codex r8 #2, #3, #4 y #5: lo que la ficha dice del último correo al proveedor sale de la bitácora, por LLAVE de
 * confirmación. Un reintento que falla no tapa un «enviado» de la misma llave, un pedido sin desenlace es «no sabemos», el correo del
 * alta del panel (sin llave) cuenta y un rebote que avisa Resend gana.
 */
import { ultimoIntento } from '@/services/dashboard/correoDeLaOrden.service'

const t = (min: number) => new Date(Date.UTC(2026, 11, 9, 18, min))
let n = 0
const fila = (action: string, min: number, data: Record<string, unknown>) => ({ id: `f${++n}`, action, createdAt: t(min), data })
const PEDIDO = 'PURCHASE_ORDER_EMAIL_REQUESTED'
const SALIO = 'PURCHASE_ORDER_EMAIL_SENT'
const NO_SALIO = 'PURCHASE_ORDER_EMAIL_NOT_SENT'
const A = 'compras@proveedor.mx'

describe('ultimoIntento (la línea del correo en la ficha)', () => {
  it('sin filas no hay intento', () => {
    expect(ultimoIntento([])).toBeNull()
  })

  it('P1 un reintento que falla no tapa el «enviado» de la misma llave, y la hora es la del primer envío', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 5, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(SALIO, 6, { confirmationKey: 'k1', to: A }),
    ]
    expect(ultimoIntento(filas)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
  })

  it('P1 un pedido sin desenlace (se cayó el proceso) es «no sabemos si salió»', () => {
    expect(ultimoIntento([fila(PEDIDO, 0, { confirmationKey: 'k1', to: A })])).toEqual({
      estado: 'EN_DUDA',
      correo: A,
      fecha: t(0).toISOString(),
    })
  })

  it('P1 (Codex r9 #3) un segundo envío que no salió no esconde que el primero ya le llegó', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(PEDIDO, 10, { confirmationKey: 'k2', to: A }),
      fila(NO_SALIO, 11, { confirmationKey: 'k2', to: A, enDuda: false, motivo: 'UNDELIVERABLE_RECIPIENT' }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'ENVIADO', fecha: t(1).toISOString() })
  })

  it('P1 (Codex r9 #3) uno que pudo salir gana a uno posterior que no salió', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(PEDIDO, 10, { confirmationKey: 'k2', to: A }),
      fila(NO_SALIO, 11, { confirmationKey: 'k2', to: A, enDuda: false }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'EN_DUDA', fecha: t(1).toISOString() })
  })

  it('regresión: si ninguno salió ni pudo salir, manda el más nuevo', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'k1', to: A, enDuda: false }),
      fila(PEDIDO, 10, { confirmationKey: 'k2', to: A }),
      fila(NO_SALIO, 11, { confirmationKey: 'k2', to: A, enDuda: false, rebote: true }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'REBOTO', fecha: t(11).toISOString() })
  })

  it('P1 (Codex r9 #4) un «no» posterior de la misma llave no borra la duda del intento anterior', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(NO_SALIO, 2, { confirmationKey: 'k1', to: A, enDuda: false, motivo: 'rate_limit_exceeded' }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'EN_DUDA' })
  })

  it('P1 (Codex r9 #6) el aviso de que el envío falló (no rebote) gana al «enviado» y es «no salió»', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 3, { confirmationKey: 'k1', to: A, enDuda: false, falloDelEnvio: true, motivo: 'reached_daily_quota' }),
    ]
    expect(ultimoIntento(filas)).toEqual({ estado: 'NO_SALIO', correo: A, fecha: t(3).toISOString() })
  })

  it('P1 el aviso de rebote de Resend gana al «enviado» de su llave', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 30, { confirmationKey: 'k1', to: A, enDuda: false, rebote: true }),
    ]
    expect(ultimoIntento(filas)).toEqual({ estado: 'REBOTO', correo: A, fecha: t(30).toISOString() })
  })

  it('P1 el aviso de entrega convierte un «no sabemos» de su llave en «enviado»', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(SALIO, 3, { confirmationKey: 'k1', to: A, porAviso: true }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'ENVIADO', fecha: t(3).toISOString() })
  })

  it('P1 el correo del alta del panel (sin llave) cuenta como un intento propio', () => {
    expect(ultimoIntento([fila(SALIO, 2, { to: A, origen: 'PANEL' })])).toEqual({
      estado: 'ENVIADO',
      correo: A,
      fecha: t(2).toISOString(),
    })
    // Y aunque después haya uno de la tablet en duda, lo que cuenta es que el del panel ya le llegó (Codex r9 #3).
    const filas = [fila(SALIO, 2, { to: A, origen: 'PANEL' }), fila(PEDIDO, 9, { confirmationKey: 'k1', to: A })]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'ENVIADO', fecha: t(2).toISOString() })
  })

  it('regresión: el fallo viejo del panel (PURCHASE_ORDER_EMAIL_FAILED) es «no salió»', () => {
    expect(ultimoIntento([fila('PURCHASE_ORDER_EMAIL_FAILED', 4, { orderNumber: 'OC-1' })])).toEqual({
      estado: 'NO_SALIO',
      correo: '',
      fecha: t(4).toISOString(),
    })
  })
})
