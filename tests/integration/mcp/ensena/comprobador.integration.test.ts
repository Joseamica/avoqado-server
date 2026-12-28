/**
 * hz:39ee10e9:D9 · El comprobador tiene que caer con cada mentira y con cada silencio: aquí se le ponen a propósito, con una herramienta
 * de mentiras registrada en el catálogo de verdad y escribiendo en Postgres.
 *
 * Correr: npx jest --selectProjects=integration --runInBand --testPathPattern "mcp/ensena" --ci
 */
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import { cayoEnOtro } from '@/mcp/loQueSeVio'
import { text } from '@/mcp/respond'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { type Caso, comprobarQueEnsena, comprobarQueSeDetiene } from '../../../__helpers__/ensenaLoQueGuarda'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  crearMundoComisiones,
  type MundoComisiones,
  orden,
} from '../../commission/_mundoComisiones'

let m: MundoComisiones
let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
let ana: string
let beto: string
/** Lo que hace la herramienta de mentiras en cada prueba. */
let vista: () => Promise<Record<string, unknown>> | Record<string, unknown>
let aplicar: () => Promise<Record<string, unknown> | void>
let visto: () => Promise<unknown>

beforeAll(async () => {
  asegurarBaseDePrueba()
  m = await crearMundoComisiones('comprobador')
  await prisma.staffOrganization.create({ data: { staffId: m.owner, organizationId: m.orgId, role: 'OWNER', isPrimary: true } })
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  c = await conectarPorElCatalogo(
    s =>
      s.registerTool(
        'adjust_stock',
        {
          description: 'De mentiras',
          inputSchema: { puntos: z.number().optional(), idempotencyKey: z.string().optional(), confirm: z.boolean().optional() },
        },
        async ({ confirm }) => {
          const otro = cayoEnOtro(await visto())
          if (otro) return otro
          if (!confirm) return text({ ok: false, requiresConfirmation: true, ...(await vista()) })
          return text({ ok: true, ...(await aplicar()) })
        },
      ),
    scope,
  )
})
beforeEach(async () => {
  const nueva = async (firstName: string) =>
    (await prisma.customer.create({ data: { venueId: m.venueId, firstName, lastName: 'Prueba' } })).id
  ;[ana, beto] = [await nueva('Ana'), await nueva('Beto')]
  vista = () => ({ message: 'Ana gana 50 puntos.' })
  aplicar = () => darPuntos(ana, 50)
  visto = async () => 'lo mismo'
})
afterAll(async () => {
  await c?.close()
  if (m) await prisma.staffOrganization.deleteMany({ where: { organizationId: m.orgId } })
  await borrarMundoComisiones(m)
})

const darPuntos = async (id: string, puntos: number) => {
  await prisma.customer.update({ where: { id }, data: { loyaltyPoints: { increment: puntos } } })
}
const gana = (id: string, puntos = 50) => ({ tabla: 'Customer', es: { id }, de: { loyaltyPoints: 0 }, a: { loyaltyPoints: puntos } })
const caso = (cambios: Partial<Caso> = {}): Caso => ({
  pedir: { puntos: 50 },
  mensaje: [{ dice: 'Ana gana 50 puntos.', guarda: gana(ana) }],
  contesta: { ok: true },
  conocidos: [m.venueId, m.owner],
  ...cambios,
})
const comprobar = (cambios?: Partial<Caso>) => comprobarQueEnsena(c, 'adjust_stock', caso(cambios))

it('pasa cuando lo enseñado y lo guardado son lo mismo', () => comprobar())

describe('cae cuando enseña algo que no pasa', () => {
  it('los puntos son de otra persona, aunque sea el mismo número', async () => {
    aplicar = () => darPuntos(beto, 50)
    await expect(comprobar()).rejects.toThrow('casan 0 filas')
  })
  it('es otra cantidad', async () => {
    aplicar = () => darPuntos(ana, 40)
    await expect(comprobar()).rejects.toThrow('casan 0 filas')
  })
  it('dice que algo queda vacío y sí se llenó', async () => {
    const alta = (phone: string | null) => async () => {
      await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Caro', phone } })
    }
    const sinTelefono = (phone: null | string) => ({
      mensaje: [
        {
          dice: 'Ana gana 50 puntos.',
          guarda: { tabla: 'Customer', es: { firstName: 'Caro' }, a: { firstName: 'Caro', phone, active: true } },
        },
      ],
      interno: { Customer: 'el alta' },
    })
    aplicar = alta('5512345678')
    await expect(comprobar(sinTelefono(null))).rejects.toThrow('casan 0 filas')
    await prisma.customer.deleteMany({ where: { venueId: m.venueId, firstName: 'Caro' } })
    aplicar = alta(null)
    await comprobar(sinTelefono(null))
  })
  it('trae una frase de más', async () => {
    vista = () => ({ message: 'Ana gana 50 puntos. Beto pierde los suyos.' })
    await expect(comprobar()).rejects.toThrow('Beto pierde')
  })
  it('un dato suelto dice otra cosa', async () => {
    vista = () => ({ message: 'Ana gana 50 puntos.', preview: { clienta: 'Beto' } })
    await expect(comprobar()).rejects.toThrow('Beto')
    await expect(comprobar({ datos: { preview: { clienta: 'Ana' } } })).rejects.toThrow('Beto')
  })
  it('dice que algo sigue igual y cambia, o ni siquiera existe', async () => {
    vista = () => ({ message: 'Ana gana 50 puntos. Beto sigue igual.' })
    const con = (es: Record<string, unknown>) =>
      comprobar({ mensaje: [...caso().mensaje, { dice: 'Beto sigue igual.', sigueIgual: { tabla: 'Customer', es } }] })
    await con({ id: beto, loyaltyPoints: 0 })
    await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
    await expect(con({ id: 'nadie' })).rejects.toThrow('no hay ninguna fila')
    await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
    aplicar = async () => {
      await darPuntos(ana, 50)
      await darPuntos(beto, 1)
    }
    await expect(con({ id: beto, loyaltyPoints: 0 })).rejects.toThrow('sí cambió')
  })
  it('contesta que no se hizo', async () => {
    aplicar = async () => ({ ok: false })
    await expect(comprobar()).rejects.toThrow()
  })
  it('manda otra cosa al proveedor', async () => {
    const enviado: number[] = []
    aplicar = async () => {
      await darPuntos(ana, 50)
      enviado.push(80)
    }
    await expect(comprobar({ mandado: { leer: () => enviado, es: [50] } })).rejects.toThrow()
  })
  it('al repetir la misma confirmación lo guarda, o lo manda, otra vez', async () => {
    // Con su propia llave la herramienta sí vuelve a correr: ella tiene que reconocer que ya lo hizo.
    const pedir = { puntos: 50, idempotencyKey: `llave-${ana}` }
    await expect(comprobar({ pedir })).rejects.toThrow('volvió a guardar')
    const enviado: number[] = []
    aplicar = async () => {
      await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 50 } })
      enviado.push(50)
    }
    await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
    await expect(comprobar({ pedir, mandado: { leer: () => enviado, es: [50] } })).rejects.toThrow()
    expect(enviado).toEqual([50, 50])
  })
})

it('cae cuando al repetir contesta con otro registro, aunque no guarde nada', async () => {
  const pedir = { puntos: 50, idempotencyKey: `otro-${ana}` }
  const pagos = ['uno', 'otro']
  aplicar = async () => {
    if (pagos.length === 2) await darPuntos(ana, 50)
    return { pago: { id: pagos.shift() } }
  }
  await expect(comprobar({ pedir, contesta: { ok: true, pago: { id: 'uno' } } })).rejects.toThrow('otro')
})

describe('cae con lo que contesta al terminar', () => {
  const diciendo = (respuesta: Record<string, unknown>) => {
    aplicar = async () => {
      await darPuntos(ana, 50)
      return respuesta
    }
  }
  const otraVez = () => prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
  it('dice algo que el caso no comprueba, aunque lo tape un comparador', async () => {
    diciendo({ clienta: 'Beto' })
    await expect(comprobar()).rejects.toThrow('clienta: "Beto" no está en')
    await otraVez()
    await expect(comprobar({ contesta: { ok: true, clienta: expect.any(String) } })).rejects.toThrow('clienta: "Beto" no está en')
    await otraVez()
    await comprobar({ contesta: { ok: true, clienta: 'Beto' } })
  })
  it('un número o un id que no es de nada guardado', async () => {
    diciendo({ puntos: 70 })
    await expect(comprobar({ contesta: { ok: true, puntos: 70 } })).rejects.toThrow('puntos: 70 no es de nada')
    await otraVez()
    diciendo({ customerId: beto })
    await expect(comprobar()).rejects.toThrow('customerId')
    await otraVez()
    diciendo({ customerId: ana, puntos: 50, cuando: new Date().toISOString() }) // sin duda de quién es, y la hora de ahora: sí se callan
    await comprobar({ contesta: { ok: true, puntos: 50 } })
  })
  it('un id que ya se conoce y es de otra cosa, o de otra persona', async () => {
    const conocidos = [m.venueId, m.owner]
    for (const respuesta of [{ payment: { id: ana } }, { venueId: ana }, { customers: [{ id: m.venueId }] }]) {
      diciendo(respuesta)
      await expect(comprobar({ conocidos })).rejects.toThrow('no está en `contesta`')
      await otraVez()
    }
    // Se habló de las dos: cuál de ellas es, lo dice el caso.
    diciendo({ customerId: beto })
    await expect(comprobar({ conocidos: [...conocidos, beto] })).rejects.toThrow('customerId')
    await otraVez()
    diciendo({ customer: { id: ana } })
    await comprobar({ conocidos })
  })
  it('centavos por pesos', async () => {
    diciendo({ puntos: 0.5 })
    await expect(comprobar({ contesta: { ok: true, puntos: 0.5 } })).rejects.toThrow('puntos: 0.5 no es de nada')
    await otraVez()
    diciendo({ puntosCents: 5000 })
    await comprobar({ contesta: { ok: true, puntosCents: 5000 } })
  })
  it('un importe que no es de nada guardado, antes o al terminar', async () => {
    const message = 'Ana paga $70.00.'
    diciendo({ message })
    await expect(comprobar({ contesta: { ok: true, message } })).rejects.toThrow('$70.00 no es de nada')
    await otraVez()
    diciendo({})
    vista = () => ({ message: 'Ana paga $1,250.50.' })
    const dicho = (deMas: Partial<Caso> = {}) => comprobar({ mensaje: [{ dice: 'Ana paga $1,250.50.', guarda: gana(ana) }], ...deMas })
    await expect(dicho()).rejects.toThrow('$1,250.50 no es de nada')
    await otraVez()
    // Un total que la base no guarda se declara como dinero; el número suelto puede ser de puntos o de piezas.
    await expect(dicho({ conocidos: [m.venueId, m.owner, 1250.5] })).rejects.toThrow('$1,250.50 no es de nada')
    await otraVez()
    await dicho({ conocidos: [m.venueId, m.owner, '$1,250.50'] })
  })
  it('dinero que en realidad son puntos, o un $0.00 que nadie guardó', async () => {
    for (const importe of ['$50.00', '$0.00']) {
      vista = () => ({ message: `Ana paga ${importe}.` })
      await expect(comprobar({ mensaje: [{ dice: `Ana paga ${importe}.`, guarda: gana(ana) }] })).rejects.toThrow(
        `${importe} no es de nada`,
      )
      await otraVez()
    }
  })
  it('una cortesía es 100 %, no $100; y lo que alguien escribió entre «» no se revisa como importe', async () => {
    const cortesia = await prisma.discount.create({ data: { venueId: m.venueId, name: 'Martes', type: 'PERCENTAGE', value: 50 } })
    const con = (importe: string) => {
      vista = () => ({ message: `La cortesía «Antes $0.00» llega a ${importe}.` })
      aplicar = async () => {
        await prisma.discount.update({ where: { id: cortesia.id }, data: { type: 'COMP', value: 100, maxDiscountAmount: 50 } })
      }
      const a = { type: 'COMP', value: 100, maxDiscountAmount: 50 }
      const de = { type: 'PERCENTAGE', value: 50, maxDiscountAmount: null }
      return comprobar({
        mensaje: [{ dice: `La cortesía «Antes $0.00» llega a ${importe}.`, guarda: { tabla: 'Discount', es: { id: cortesia.id }, de, a } }],
      })
    }
    await expect(con('$100.00')).rejects.toThrow('$100.00 no es de nada')
    await prisma.discount.update({ where: { id: cortesia.id }, data: { type: 'PERCENTAGE', value: 50, maxDiscountAmount: null } })
    await con('$50.00')
    await prisma.discount.delete({ where: { id: cortesia.id } })
  })
  it('un precio escrito en un nombre sólo se perdona en el nombre completo, no en la frase del pago', async () => {
    const nombre = 'Vela (2 por $999.00)'
    const { id } = await prisma.discount.create({ data: { venueId: m.venueId, name: 'Vela', type: 'PERCENTAGE', value: 50 } })
    const con = async (importe: string) => {
      const [tope, sale] = [`Quita hasta ${importe}.`, `Es para 2 ${nombre}.`]
      vista = () => ({ message: `${tope} ${sale}` })
      aplicar = async () => {
        await prisma.discount.update({ where: { id }, data: { maxDiscountAmount: 100 } })
        return { ok: true, message: `Quedó en ${importe} para 2 ${nombre}.` }
      }
      await comprobar({
        conocidos: [m.venueId, m.owner, nombre],
        mensaje: [
          { dice: tope, guarda: { tabla: 'Discount', es: { id }, de: { maxDiscountAmount: null }, a: { maxDiscountAmount: 100 } } },
          { dice: sale, regla: 'el nombre lo puso el negocio' },
        ],
        contesta: { ok: true, message: `Quedó en ${importe} para 2 ${nombre}.` },
      })
    }
    await expect(con('$999.00')).rejects.toThrow('$999.00 no es de nada')
    await prisma.discount.update({ where: { id }, data: { maxDiscountAmount: null } })
    await con('$100.00')
    await prisma.discount.delete({ where: { id } })
  })
  it('el importe de otra frase no respalda el de ésta, y una cita puede traer sus propias comillas', async () => {
    // Ni que algo se llame como el importe falso lo vuelve bueno.
    const { id } = await prisma.discount.create({ data: { venueId: m.venueId, name: '$100.00', type: 'PERCENTAGE', value: 50 } })
    const con = (importe: string) => {
      const [minimo, maximo] = ['En cuentas de $100.00 o más,', `«Precio «normal» $0.00» quita hasta ${importe}.`]
      vista = () => ({ message: `${minimo} ${maximo}` })
      aplicar = async () => {
        await prisma.discount.update({ where: { id }, data: { minPurchaseAmount: 100, maxDiscountAmount: 50 } })
      }
      const guarda = (columna: string, valor: number) => ({
        tabla: 'Discount',
        es: { id },
        de: { [columna]: null },
        a: { [columna]: valor },
      })
      return comprobar({
        mensaje: [
          { dice: minimo, guarda: guarda('minPurchaseAmount', 100) },
          { dice: maximo, guarda: guarda('maxDiscountAmount', 50) },
        ],
      })
    }
    await expect(con('$100.00')).rejects.toThrow('$100.00 no es de nada')
    await prisma.discount.update({ where: { id }, data: { minPurchaseAmount: null, maxDiscountAmount: null } })
    await con('$50.00')
    await prisma.discount.delete({ where: { id } })
  })
})

it('espera lo que se escribe tarde, y también lo revisa', async () => {
  const orderId = await orden(m, { subtotal: 100 })
  let tarde: NodeJS.Timeout | undefined
  aplicar = async () => {
    await darPuntos(ana, 50)
    tarde ??= setTimeout(() => void prisma.orderCustomer.create({ data: { orderId, customerId: beto } }).then(), 1500)
  }
  await expect(comprobar({ llegaDespues: ['OrderCustomer'] })).rejects.toThrow('OrderCustomer.customerId')
  await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
  await expect(comprobar({ llegaDespues: ['OrderCustomer'] })).rejects.toThrow('Nunca llegó')
}, 60_000)

describe('cae cuando se calla algo que pasa', () => {
  it('cambia otra columna de la misma fila', async () => {
    aplicar = async () => {
      await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 50, totalVisits: 7 } })
    }
    await expect(comprobar()).rejects.toThrow('Customer.totalVisits: 0 → 7')
  })
  it('cambia también otra persona', async () => {
    aplicar = async () => {
      await darPuntos(ana, 50)
      await darPuntos(beto, 50)
    }
    await expect(comprobar()).rejects.toThrow('¿de quién es?')
  })
  it('un número o una persona nueva no se tapan con una razón', async () => {
    aplicar = async () => {
      await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 50, totalVisits: 7, lastName: 'Otra' } })
    }
    const interno = { 'Customer.totalVisits': 'no importa', 'Customer.lastName': 'no importa' }
    await expect(comprobar({ interno })).rejects.toThrow('Customer.totalVisits: 0 → 7')
    await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0, totalVisits: 0, lastName: 'Prueba' } })
    aplicar = async () => {
      await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 50, lastName: 'Otra' } })
    }
    await comprobar({ interno }) // un texto sí, con su razón a la vista
  })
  it('una fila de la que ya se habló: cada columna dice su razón, y de quién es, su valor', async () => {
    // La venta va con fecha de julio: quien se quedó con la de hoy también se tiene que ver.
    const julio = new Date('2026-07-05T18:00:00Z')
    const orderId = await orden(m, { subtotal: 100 })
    const guardar = (cambios: Record<string, unknown>) => async () => {
      const caro = await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Caro', createdAt: julio, ...cambios } })
      await prisma.orderCustomer.create({ data: { orderId, customerId: caro.id } })
    }
    const alta = async (interno: Caso['interno'], a: Record<string, unknown> = {}) => {
      await prisma.orderCustomer.deleteMany({ where: { orderId } })
      await prisma.customer.deleteMany({ where: { venueId: m.venueId, firstName: 'Caro' } })
      await prisma.customer.update({ where: { id: ana }, data: { loyaltyPoints: 0 } })
      await comprobar({
        mensaje: [
          {
            dice: 'Ana gana 50 puntos.',
            guarda: { tabla: 'Customer', es: { firstName: 'Caro' }, a: { createdAt: '2026-07-05T18:00:00', active: true, ...a } },
          },
        ],
        interno: { OrderCustomer: 'su lugar en la cuenta', 'OrderCustomer.customerId': [expect.any(String), 'Caro'], ...interno },
        conocidos: [m.venueId, m.owner, orderId, ana, beto],
      })
    }
    const conHora = { 'OrderCustomer.addedAt': 'la hora' }
    aplicar = guardar({ marketingConsent: false })
    await alta(conHora)
    // Un «no» que alguien escribió y un texto: la razón de toda la tabla no alcanza.
    aplicar = guardar({ active: false, notes: 'algo' })
    await expect(alta({ ...conHora, Customer: 'el alta' }, { active: undefined })).rejects.toThrow()
    aplicar = guardar({ notes: 'algo' })
    await expect(alta({ ...conHora, Customer: 'el alta' })).rejects.toThrow('Customer.notes')
    await alta({ ...conHora, 'Customer.notes': 'la nota' })
    // De quién es: que ese id ya se conozca no basta.
    aplicar = guardar({ juntadaConId: beto })
    await expect(alta({ ...conHora, 'Customer.juntadaConId': [ana, 'con Ana'] })).rejects.toThrow('¿de quién es o cómo queda?')
    await alta({ ...conHora, 'Customer.juntadaConId': [beto, 'con Beto'] })
  })
  it('borra a alguien', async () => {
    aplicar = async () => {
      await darPuntos(ana, 50)
      await prisma.customer.delete({ where: { id: beto } })
    }
    await expect(comprobar()).rejects.toThrow('Se borró sin decirlo')
  })
  it('la vista previa ya guarda', async () => {
    vista = async () => {
      await darPuntos(ana, 50)
      return { message: 'Ana gana 50 puntos.' }
    }
    await expect(comprobar()).rejects.toThrow('Pedir la vista previa ya guardó')
  })
})

describe('cuando alguien cambia algo mientras se lee la vista previa', () => {
  const nombre = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: ana } })).firstName
  const entretanto = () => prisma.customer.update({ where: { id: ana }, data: { firstName: 'Anita' } })
  it('pasa si se detiene y no guarda', async () => {
    visto = nombre
    await comprobarQueSeDetiene(c, 'adjust_stock', { pedir: { puntos: 50 }, entretanto })
  })
  it('cae si lo aplica de todas formas', async () => {
    await expect(comprobarQueSeDetiene(c, 'adjust_stock', { pedir: { puntos: 50 }, entretanto })).rejects.toThrow()
  })
})
