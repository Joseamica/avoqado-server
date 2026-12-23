/**
 * Ola r7 (ronda 1, B): el ciclo de una factura de suscripción, UN solo lector para la entrega, el conciliador y el webhook del cobro
 * rechazado. Sin esa evidencia (`null`), la entrega no entrega y el aviso no sale.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { cicloDeLaFactura } from '@/services/launchCampaigns/cicloDeLaFactura'

const CICLO = 1_798_000_000
const MES = 30 * 86_400
const renglon = (o: Record<string, unknown> = {}) => ({
  parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } },
  period: { start: CICLO, end: CICLO + MES },
  quantity: 1,
  amount: 58_000,
  ...o,
})
const ciclo = (data: unknown[], has_more = false) => cicloDeLaFactura({ lines: { data, has_more } } as never)

describe('cicloDeLaFactura', () => {
  it('los renglones de la suscripción con su periodo; un renglón suelto (no de la suscripción) no cuenta', () => {
    const suelto = { parent: { invoice_item_details: { invoice_item: 'ii_1' } }, period: { start: 1, end: 2 }, quantity: 1, amount: 100 }
    expect(
      ciclo([renglon(), renglon({ parent: { subscription_item_details: { subscription_item: 'si_2', proration: false } } }), suelto]),
    ).toMatchObject({
      inicio: CICLO,
      fin: CICLO + MES,
      renglones: [expect.anything(), expect.anything()],
    })
  })

  it('la forma vieja del endpoint de planes (2020-03-02): `subscription_item` y `proration` en el renglón', () => {
    const vieja = { subscription_item: 'si_1', proration: false, period: { start: CICLO, end: CICLO + MES }, quantity: 1, amount: 58_000 }
    expect(ciclo([vieja])).toMatchObject({ inicio: CICLO, fin: CICLO + MES })
    expect(ciclo([{ ...vieja, proration: true }])).toBeNull()
  })

  it.each([
    ['un prorrateo', [renglon(), renglon({ parent: { subscription_item_details: { subscription_item: 'si_2', proration: true } } })]],
    ['dos periodos', [renglon(), renglon({ period: { start: CICLO - 86_400, end: CICLO + MES - 86_400 } })]],
    ['otra cantidad', [renglon({ quantity: 2 })]],
    ['importe en cero', [renglon({ amount: 0 })]],
    ['más de 8 renglones', Array.from({ length: 9 }, () => renglon())],
    ['un periodo al revés', [renglon({ period: { start: CICLO, end: CICLO } })]],
    ['ningún renglón de la suscripción', []],
  ])('sin evidencia del ciclo con %s', (_caso, data) => {
    expect(ciclo(data)).toBeNull()
  })

  it('sin evidencia con la lista incompleta o sin lista', () => {
    expect(ciclo([renglon()], true)).toBeNull()
    expect(cicloDeLaFactura({} as never)).toBeNull()
  })

  it('la entrega, el conciliador y el webhook leen el ciclo con ESTE lector (ninguno filtra los renglones por su cuenta)', () => {
    const raiz = join(__dirname, '../../../../src/services')
    for (const archivo of [
      'launchCampaigns/hybridDelivery.service.ts',
      'launchCampaigns/hybridLifecycle.service.ts',
      'stripe.webhook.service.ts',
    ]) {
      const fuente = readFileSync(join(raiz, archivo), 'utf8')
      expect({ archivo, usa: fuente.includes('cicloDeLaFactura(') }).toEqual({ archivo, usa: true })
      expect({
        archivo,
        copia: /\.filter\(\s*\w+\s*=>\s*\w+\.parent\?\.subscription_item_details\?\.subscription_item\s*\)/.test(fuente),
      }).toEqual({
        archivo,
        copia: false,
      })
    }
  })
})
