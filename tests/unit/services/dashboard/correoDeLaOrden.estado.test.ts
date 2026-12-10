/**
 * hz:99a60f18:D1 (founder 10-dic: «A», como Square): lo que la ficha dice del correo al proveedor sale de la bitácora, por LLAVE de
 * confirmación, sin avisos de Resend después. La ficha enseña cómo terminó el ÚLTIMO intento (Codex r10 #4) y, aparte, el que PUDO
 * LLEGARLE: el último que salió o, si ninguno salió, el último en duda (para «le llegará otra vez» o «podría recibirlo dos veces»,
 * Codex r9 #3 y r11 #2). Un reintento que falla no tapa un «enviado» de su misma llave, un pedido sin desenlace es «no sabemos» y el
 * correo del alta del panel (sin llave) cuenta como intento propio.
 */
import { pudoLlegar, ultimoIntento } from '@/services/dashboard/correoDeLaOrden.service'

const t = (min: number) => new Date(Date.UTC(2026, 11, 9, 18, min))
let n = 0
const fila = (action: string, min: number, data: Record<string, unknown>) => ({ id: `f${++n}`, action, createdAt: t(min), data })
const PEDIDO = 'PURCHASE_ORDER_EMAIL_REQUESTED'
const SALIO = 'PURCHASE_ORDER_EMAIL_SENT'
const NO_SALIO = 'PURCHASE_ORDER_EMAIL_NOT_SENT'
const A = 'compras@proveedor.mx'
const B = 'pedidos@proveedor.mx'

describe('ultimoIntento y pudoLlegar (la línea del correo en la ficha)', () => {
  it('sin filas no hay intento ni envío', () => {
    expect(ultimoIntento([])).toBeNull()
    expect(pudoLlegar([])).toBeNull()
  })

  it('P1 un reintento que falla no tapa el «enviado» de la misma llave, y la hora es la del primer envío', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 5, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(SALIO, 6, { confirmationKey: 'k1', to: A }),
    ]
    expect(ultimoIntento(filas)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
    expect(pudoLlegar(filas)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
  })

  it('P1 un pedido sin desenlace (se cayó el proceso) es «no sabemos si salió»: pudo llegarle, en duda', () => {
    const filas = [fila(PEDIDO, 0, { confirmationKey: 'k1', to: A })]
    expect(ultimoIntento(filas)).toEqual({ estado: 'EN_DUDA', correo: A, fecha: t(0).toISOString() })
    expect(pudoLlegar(filas)).toEqual({ estado: 'EN_DUDA', correo: A, fecha: t(0).toISOString() })
  })

  it('P1 (Codex r11 #2) un intento que no salió después de otro en duda no esconde la duda: el primero pudo llegarle', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'kA', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'kA', to: A, enDuda: true }),
      fila(PEDIDO, 5, { confirmationKey: 'kB', to: A }),
      fila(NO_SALIO, 6, { confirmationKey: 'kB', to: A, enDuda: false, motivo: 'UNDELIVERABLE_RECIPIENT' }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'NO_SALIO', fecha: t(6).toISOString() })
    expect(pudoLlegar(filas)).toEqual({ estado: 'EN_DUDA', correo: A, fecha: t(1).toISOString() })
  })

  it('P1 lo que ya salió gana a lo que quedó en duda después', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(PEDIDO, 5, { confirmationKey: 'k2', to: A }),
    ]
    expect(pudoLlegar(filas)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
  })

  it('P1 (Codex r11 #5) el que salió y ya no cabe en los registros leídos se sigue contando como enviado', () => {
    // Los registros leídos sólo traen fallos; el envío de antes llega aparte.
    const fallos = [fila(PEDIDO, 20, { confirmationKey: 'k9', to: A }), fila(NO_SALIO, 21, { confirmationKey: 'k9', to: A, enDuda: false })]
    const antes = fila(SALIO, 1, { confirmationKey: 'k1', to: A })
    expect(pudoLlegar(fallos, antes)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
    expect(pudoLlegar(fallos)).toBeNull()
  })

  it('P1 (Codex r10 #4) la ficha enseña cómo terminó el último intento; el que ya salió va aparte', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(SALIO, 1, { confirmationKey: 'k1', to: A }),
      fila(PEDIDO, 10, { confirmationKey: 'k2', to: B }),
      fila(NO_SALIO, 11, { confirmationKey: 'k2', to: B, enDuda: false, motivo: 'UNDELIVERABLE_RECIPIENT' }),
    ]
    expect(ultimoIntento(filas)).toEqual({ estado: 'NO_SALIO', correo: B, fecha: t(11).toISOString() })
    expect(pudoLlegar(filas)).toEqual({ estado: 'ENVIADO', correo: A, fecha: t(1).toISOString() })
  })

  it('P1 el último intento es el que EMPEZÓ después, aunque uno anterior haya terminado más tarde', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(PEDIDO, 2, { confirmationKey: 'k2', to: A }),
      fila(SALIO, 3, { confirmationKey: 'k2', to: A }),
      fila(NO_SALIO, 4, { confirmationKey: 'k1', to: A, enDuda: true }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'ENVIADO', fecha: t(3).toISOString() })
  })

  it('P1 (Codex r9 #4) un «no» posterior de la misma llave no borra la duda del intento anterior', () => {
    const filas = [
      fila(PEDIDO, 0, { confirmationKey: 'k1', to: A }),
      fila(NO_SALIO, 1, { confirmationKey: 'k1', to: A, enDuda: true }),
      fila(NO_SALIO, 2, { confirmationKey: 'k1', to: A, enDuda: false, motivo: 'rate_limit_exceeded' }),
    ]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'EN_DUDA' })
  })

  it('P1 el correo del alta del panel (sin llave) cuenta como un intento propio', () => {
    expect(ultimoIntento([fila(SALIO, 2, { to: A, origen: 'PANEL' })])).toEqual({
      estado: 'ENVIADO',
      correo: A,
      fecha: t(2).toISOString(),
    })
    // Después, uno de la tablet en duda es el último intento, y el del panel sigue siendo el que ya le llegó.
    const filas = [fila(SALIO, 2, { to: A, origen: 'PANEL' }), fila(PEDIDO, 9, { confirmationKey: 'k1', to: A })]
    expect(ultimoIntento(filas)).toMatchObject({ estado: 'EN_DUDA', fecha: t(9).toISOString() })
    expect(pudoLlegar(filas)).toMatchObject({ estado: 'ENVIADO', fecha: t(2).toISOString() })
  })

  it('regresión: el fallo viejo del panel (PURCHASE_ORDER_EMAIL_FAILED) es «no salió»', () => {
    expect(ultimoIntento([fila('PURCHASE_ORDER_EMAIL_FAILED', 4, { orderNumber: 'OC-1' })])).toEqual({
      estado: 'NO_SALIO',
      correo: '',
      fecha: t(4).toISOString(),
    })
  })
})
