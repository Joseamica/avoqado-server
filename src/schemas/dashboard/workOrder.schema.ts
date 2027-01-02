/**
 * Encargos: forma de las peticiones del panel. Cuerpos estrictos. Sólo forma: en los ajustes, cuántas etapas y datos caben, los
 * nombres repetidos y el teléfono los revisa el servicio; en la cotización, qué es de quién y el total.
 */
import { z } from 'zod'
import { CAMPO_DE_MAS, DIA, mayuscula, venueParams } from '../common/giftCard.common.schema'
import { satProductKeySchema, satUnitKeySchema } from './menu.schema'

/** El nulo y medio emoji no caben en la base: sin esto, guardar contesta 500. */
const SE_PUEDE_GUARDAR = /^[^\0\p{Cs}]*$/u
const NO_SE_PUEDE_GUARDAR = 'Hay un carácter que no se puede guardar. Bórralo y vuelve a escribirlo'

export const CLAVES_DEL_SAT_JUNTAS = 'Pon la clave de producto y la clave de unidad del SAT, o deja las dos vacías.'

const texto = (falta: string, maximo: number) =>
  z
    .string({ required_error: falta, invalid_type_error: falta })
    .trim()
    .min(1, falta)
    .max(maximo, `Usa hasta ${maximo} caracteres`)
    .regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR)

/** Lo que se deja en blanco viaja y se guarda como `null`. */
const enBlancoEsNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v)
const opcional = <T extends z.ZodTypeAny>(forma: T) => z.preprocess(enBlancoEsNull, forma.nullable())

const porcentaje = (que: string, maximo: number) =>
  z
    .number({ required_error: `Falta ${que}`, invalid_type_error: `Escribe ${que} con números` })
    .min(0, `${mayuscula(que)} va de 0 a ${maximo}`)
    .max(maximo, `${mayuscula(que)} va de 0 a ${maximo}`)
    .refine(v => /^\d+(\.\d{1,2})?$/.test(String(v)), `${mayuscula(que)} lleva hasta 2 decimales`)

export const guardarAjustesSchema = z.object({
  params: venueParams,
  body: z
    .object({
      enabled: z.boolean(),
      preset: z.enum(['general', 'jewelry', 'bakery', 'auto']),
      itemNoun: texto('Escribe cómo le llamas a cada pieza', 40),
      depositPercent: porcentaje('el anticipo', 100),
      markupPercent: porcentaje('la ganancia', 1000).optional(),
      validityDays: z
        .number()
        .int('Los días de vigencia van sin decimales')
        .min(1, 'Deja al menos 1 día de vigencia')
        .max(365, 'La vigencia es de hasta 365 días'),
      ivaTratamiento: z.enum(['IVA_16', 'IVA_8', 'IVA_0', 'EXENTO']),
      terms: opcional(texto('Escribe las condiciones', 3000)),
      howToPay: opcional(texto('Escribe cómo pagar', 2000)),
      contactPhone: opcional(texto('Escribe un teléfono de 10 dígitos.', 30)),
      satProductKey: opcional(satProductKeySchema),
      satUnitKey: opcional(satUnitKeySchema),
      fields: z.array(
        z
          .object({
            key: z.string().min(1).max(80).optional(),
            label: texto('Escribe el nombre de cada dato', 60),
            visibleToCustomer: z.boolean(),
          })
          .strict(CAMPO_DE_MAS),
      ),
      stages: z.array(
        z.object({ id: z.string().min(1).max(64).optional(), name: texto('Escribe el nombre de cada etapa', 60) }).strict(CAMPO_DE_MAS),
      ),
      expectedVersion: z.number().int().min(0),
    })
    .strict(CAMPO_DE_MAS),
})

/** Lo que cabe en la base, sobre el TEXTO del número: con decimales de más se rechaza, nunca se redondea callado. */
const numero = (que: string, decimales: number) =>
  z
    .number({ required_error: `Falta ${que}`, invalid_type_error: `Escribe ${que} con números` })
    .refine(
      v => new RegExp(`^\\d{1,8}(\\.\\d{1,${decimales}})?$`).test(String(v)),
      `${mayuscula(que)} va de 0 a 99,999,999 y lleva hasta ${decimales} decimales`,
    )
const cantidad = numero('la cantidad', 4).refine(v => v > 0, 'La cantidad debe ser mayor a 0')

/** Un día de calendario que existe: «2026-02-30» tiene la forma y no es un día. */
const dia = (que: string) => {
  const mal = `${mayuscula(que)} no es una fecha válida`
  return z.string({ required_error: `Falta ${que}`, invalid_type_error: mal }).refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`)
    return DIA.test(v) && v >= '0001' && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
  }, mal)
}

const lista = <T extends z.ZodTypeAny>(forma: T, maximo: number, de: string) =>
  z.array(forma).max(maximo, `Puedes poner hasta ${maximo} ${de}`)
const id = z.string().min(1).max(64).regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR)

const costos = z
  .object({
    markupPercent: porcentaje('la ganancia', 1000),
    lines: lista(
      z
        .object({
          concept: texto('Escribe el concepto de cada costo', 160),
          quantity: cantidad,
          unit: texto('Escribe la unidad de cada costo', 40),
          unitCost: numero('el costo', 2),
          extraPercent: porcentaje('el % extra', 1000),
        })
        .strict(CAMPO_DE_MAS),
      40,
      'costos por pieza',
    ),
  })
  .strict(CAMPO_DE_MAS)

const pieza = z
  .object({
    itemId: id.optional(),
    title: texto('Escribe el nombre de cada pieza', 120),
    fields: z
      .array(
        z
          .object({
            key: z.string().min(1).max(80).regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR),
            label: z.string().min(1).max(60).regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR),
            value: z.string().trim().max(200, 'Usa hasta 200 caracteres').regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR),
            visibleToCustomer: z.boolean(),
          })
          .strict(CAMPO_DE_MAS),
      )
      // Primero se van los que están en blanco y luego se cuenta.
      .transform(datos => datos.filter(d => d.value !== ''))
      .refine(datos => datos.length <= 12, 'Puedes poner hasta 12 datos por pieza'),
    lines: lista(
      z
        .object({
          concept: texto('Escribe el concepto de cada renglón', 160),
          quantity: cantidad,
          unitPrice: numero('el precio', 2),
          satProductKey: opcional(satProductKeySchema).optional(),
          satUnitKey: opcional(satUnitKeySchema).optional(),
        })
        .strict(CAMPO_DE_MAS)
        .refine(r => !r.satProductKey === !r.satUnitKey, CLAVES_DEL_SAT_JUNTAS),
      30,
      'renglones por pieza',
    ).min(1, 'Agrega al menos un renglón a cada pieza'),
    costs: costos.optional(),
    photoIds: lista(id, 6, 'fotos por pieza').optional(),
  })
  .strict(CAMPO_DE_MAS)

const promisedOn = opcional(dia('la fecha de entrega'))
const promisedTime = opcional(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'La hora de entrega va como 09:30'))
const horaConSuDia = (d: { promisedOn?: unknown; promisedTime?: unknown }) => !d.promisedTime || !!d.promisedOn
const FALTA_EL_DIA = { message: 'Elige también el día de entrega', path: ['promisedOn'] }

const draft = z
  .object({
    ivaTratamiento: z.enum(['IVA_16', 'IVA_8', 'IVA_0', 'EXENTO']),
    pieces: lista(pieza, 20, 'piezas').min(1, 'Agrega al menos una pieza'),
    depositAmount: numero('el anticipo', 2),
    validUntil: dia('la vigencia'),
    promisedOn,
    promisedTime,
    terms: opcional(texto('Escribe las condiciones', 3000)),
  })
  .strict(CAMPO_DE_MAS)
  .refine(horaConSuDia, FALTA_EL_DIA)

const encargoParams = venueParams.extend({ id })
const expectedVersion = z.number().int().min(0)

export const crearEncargoSchema = z.object({
  params: venueParams,
  body: z
    .object({
      altaKey: z.string().uuid('La llave del encargo no es válida'),
      customerId: z
        .string({ required_error: 'Elige un cliente' })
        .min(1, 'Elige un cliente')
        .max(64)
        .regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR),
      sellerStaffId: opcional(id).optional(),
      receivedBefore: numero('lo recibido antes', 2).optional(),
      draft,
    })
    .strict(CAMPO_DE_MAS),
})

export const encargoSchema = z.object({ params: encargoParams })

export const guardarBorradorSchema = z.object({ params: encargoParams, body: z.object({ expectedVersion, draft }).strict(CAMPO_DE_MAS) })

/** Quitar el cambio, mandar, hacer otra liga y deshacer la entrega: sólo la versión que se estaba viendo. */
export const soloVersionSchema = z.object({ params: encargoParams, body: z.object({ expectedVersion }).strict(CAMPO_DE_MAS) })

export const aprobarSchema = z.object({
  params: encargoParams,
  body: z.object({ expectedVersion, quoteNumber: z.number().int().min(1) }).strict(CAMPO_DE_MAS),
})

export const moverFechaSchema = z.object({
  params: encargoParams,
  body: z.object({ expectedVersion, promisedOn, promisedTime }).strict(CAMPO_DE_MAS).refine(horaConSuDia, FALTA_EL_DIA),
})

export const cancelarSchema = z.object({
  params: encargoParams,
  body: z
    .object({
      expectedVersion,
      reason: texto('Escribe por qué se cancela', 500),
      keep: numero('lo que se queda el negocio', 2).optional(),
    })
    .strict(CAMPO_DE_MAS),
})

export const recibidoAntesSchema = z.object({
  params: encargoParams,
  body: z.object({ expectedVersion, amount: numero('lo recibido antes', 2) }).strict(CAMPO_DE_MAS),
})

const importeQueSeMueve = numero('el importe', 2).refine(v => v > 0, 'El importe debe ser mayor a 0')
const cashRegister = z.literal('PRINCIPAL').or(z.string().cuid('Escoge una caja de la lista')).optional()

export const abonarSchema = z.object({
  params: encargoParams,
  body: z
    .object({
      moneyKey: z.string().uuid('La llave del abono no es válida'),
      amount: importeQueSeMueve,
      method: z.enum(['CASH', 'BANK_TRANSFER', 'CREDIT_CARD', 'DEBIT_CARD'], { errorMap: () => ({ message: 'Escoge cómo pagó' }) }),
      cashRegister,
      expectedRemaining: numero('lo que falta', 2),
      note: opcional(texto('Escribe la nota', 200)).optional(),
    })
    .strict(CAMPO_DE_MAS),
})

export const mandarALaTerminalSchema = z.object({
  params: encargoParams,
  body: z.object({ expectedVersion, expectedRemaining: numero('lo que falta', 2) }).strict(CAMPO_DE_MAS),
})

export const regresarSchema = z.object({
  params: encargoParams.extend({ paymentId: id }),
  body: z
    .object({
      moneyKey: z.string().uuid('La llave de la devolución no es válida'),
      seenRefundable: numero('lo que queda por regresar', 2),
      amount: importeQueSeMueve,
      how: z.enum(['CASH', 'BANK_TRANSFER', 'SAME'], { errorMap: () => ({ message: 'Escoge cómo se lo regresas' }) }),
      cashRegister,
      dueOn: dia('el día en que lo paga').optional(),
    })
    .strict(CAMPO_DE_MAS),
})

export const corregirSchema = z.object({
  params: encargoParams.extend({ paymentId: id }),
  body: z
    .object({
      moneyKey: z.string().uuid('La llave de la corrección no es válida'),
      seenAmount: numero('lo que decía el abono', 2),
      actualAmount: numero('cuánto entró', 2),
      dueOn: dia('el día en que lo paga').optional(),
    })
    .strict(CAMPO_DE_MAS),
})

export const todaviaLoDebeSchema = z.object({
  params: encargoParams.extend({ refundId: id }),
  body: z.object({ expectedVersion, dueOn: dia('el día en que lo paga').optional() }).strict(CAMPO_DE_MAS),
})

export const entregarSchema = z.object({
  params: encargoParams,
  body: z
    .object({ expectedVersion, expectedRemaining: numero('lo que falta', 2), dueOn: dia('el día en que lo paga').optional() })
    .strict(CAMPO_DE_MAS),
})

export const perdonarSchema = z.object({
  params: encargoParams,
  body: z.object({ expectedVersion, amount: importeQueSeMueve, reason: texto('Escribe por qué se lo perdonas', 500) }).strict(CAMPO_DE_MAS),
})

export const facturadaPorFueraSchema = z.object({
  params: encargoParams.extend({ orderId: id }),
  body: z.object({ outside: z.boolean() }).strict(CAMPO_DE_MAS),
})

export const piezaSchema = z.object({ params: encargoParams.extend({ itemId: id }) })

/** Lo que acompaña a la foto. La foto misma la revisa el servicio, por sus bytes. */
export const subirFotoSchema = z.object({
  body: z.object({ clientKey: z.string().uuid('La llave de la foto no es válida') }).strict(CAMPO_DE_MAS),
})

export const borrarFotoSchema = z.object({
  params: encargoParams.extend({ photoId: id }),
  query: z
    .object({
      expectedVersion: z
        .string()
        .regex(/^\d{1,9}$/, 'La versión del encargo no es válida')
        .transform(Number),
    })
    .strict(CAMPO_DE_MAS),
})

/** Sin máximo en `pageSize`: pedir de más no es un error, el servicio pone el tope y contesta cuántos trae. */
const pagina = (porPagina: number) => ({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).default(porPagina),
})

export const listarSchema = z.object({
  params: venueParams,
  query: z
    .object({
      view: z.enum(['active', 'today', 'tomorrow', 'overdue', 'owed', 'quoted', 'cancelled', 'all']).default('active'),
      stageId: id.optional(),
      q: z.string().trim().max(100, 'Busca con hasta 100 caracteres').regex(SE_PUEDE_GUARDAR, NO_SE_PUEDE_GUARDAR).optional(),
      ...pagina(50),
    })
    .strict(CAMPO_DE_MAS),
})

export const columnaSchema = z.object({ params: venueParams.extend({ column: id }), query: z.object(pagina(20)).strict(CAMPO_DE_MAS) })

export const historialSchema = z.object({ params: encargoParams, query: z.object(pagina(50)).strict(CAMPO_DE_MAS) })

/** A una etapa viva o a `'ready'`. Gana el último destino: no pide la versión. */
export const moverPiezaSchema = z.object({
  params: encargoParams.extend({ itemId: id }),
  body: z.object({ to: id }).strict(CAMPO_DE_MAS),
})
