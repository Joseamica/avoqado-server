/** La regla que decide si a una persona le llega el resumen de ventas de una sucursal (la lista completa, en la de integración). */
import { correoPrendido, preferenciaDelResumen } from '@/services/notifications/resumenDiario'

const f = (type: string, venueId: string | null, enabled: boolean, channels: string[]) => ({ type, venueId, enabled, channels })
const D = 'DAILY_SALES_SUMMARY'
const general = (v: string, ch: string[], enabled = true) =>
  ['SYSTEM_MAINTENANCE', 'HIGH_COMMISSION_ALERT', 'VENUE_APPROVAL_NEEDED'].map(t => f(t, v, enabled, ch))

describe('preferenciaDelResumen', () => {
  it.each([
    ['sin filas, dueño', [], true, true],
    ['sin filas, administrador', [], false, false],
    ['apagada en esta sucursal', [f(D, 'a', false, ['EMAIL'])], true, false],
    ['apagada en OTRA sucursal', [f(D, 'b', false, ['EMAIL'])], true, true],
    ['prendida por un administrador', [f(D, 'a', true, ['EMAIL'])], false, true],
    ['prendida antes de este cambio, nació [IN_APP]', [f(D, 'a', true, ['IN_APP'])], false, true],
    ['prendida y luego apagó «Correo» para todo', [f(D, 'a', true, [])], true, false],
    ['baja de la persona', [f(D, null, false, ['EMAIL'])], true, false],
    ['baja y luego prendida aquí', [f(D, null, false, ['EMAIL']), f(D, 'a', true, ['EMAIL'])], true, true],
    ['apagó «Correo» para todo antes de este cambio', general('a', ['IN_APP']), true, false],
    // El interruptor general se salta los avisos apagados: su fila conserva el correo aunque lo haya quitado a todos.
    [
      'uno de esos avisos estaba apagado cuando quitó «Correo» para todo',
      [...general('a', ['IN_APP']).slice(1), general('a', ['IN_APP', 'EMAIL'], false)[0]],
      true,
      false,
    ],
    ['lo apagó para todo en OTRA sucursal', general('b', ['IN_APP']), true, true],
    ['tiene esos avisos con correo', general('a', ['IN_APP', 'EMAIL']), true, true],
    ['sólo filas que se crean solas', [f('PAYMENT_FAILED', 'a', true, ['IN_APP']), f('BAD_REVIEW', 'a', true, ['IN_APP'])], true, true],
    ['lo apagó para todo y prendió éste', [...general('a', ['IN_APP']), f(D, 'a', true, ['EMAIL'])], true, true],
    ['sólo dos de los tres avisos sin correo', general('a', ['IN_APP']).slice(1), true, true],
    ['una fila general PRENDIDA no prende al administrador', [f(D, null, true, ['EMAIL'])], false, false],
  ])('%s', (_n, filas, nace, espera) => expect(correoPrendido(preferenciaDelResumen(filas as any, 'a', nace))).toBe(espera))

  it.each([
    ['1 · su fila de la sucursal', [f(D, 'a', true, ['IN_APP'])], false, { enabled: true, channels: ['EMAIL'] }],
    ['1 · su fila sin canales', [f(D, 'a', true, [])], false, { enabled: true, channels: [] }],
    [
      '2 · la baja de la persona',
      [f(D, null, false, ['EMAIL']), ...general('a', ['IN_APP'])],
      true,
      { enabled: false, channels: ['EMAIL'] },
    ],
    ['3 · apagó «Correo» para todo, dueño', general('a', ['IN_APP']), true, { enabled: true, channels: [] }],
    ['3 · apagó «Correo» para todo, administrador', general('a', ['IN_APP']), false, { enabled: false, channels: [] }],
    ['4 · nada guardado', [], true, { enabled: true, channels: ['EMAIL'] }],
  ])('la respuesta completa del paso %s', (_n, filas, nace, espera) =>
    expect(preferenciaDelResumen(filas as any, 'a', nace)).toEqual(espera),
  )
})
