import { z } from 'zod'
import { MAX_CART_LINES, MAX_LINE_QUANTITY, NOTE_MAX_LENGTH } from '@/services/online-ordering/constants'
import { TRACKING_TOKEN_PATTERN } from '@/services/online-ordering/trackingToken'

/* eslint-disable no-control-regex -- 🔴 ESC/POS: el nombre y las notas acaban impresos en la comanda, y un byte de control ahí
   es un COMANDO para la impresora (`ESC p` abre el cajón). Se borran al validar: C0, DEL y C1, siempre escritos como \uXXXX
   (como en `receiptLayout/sanitizeText.ts`). Las notas conservan el salto de línea; el nombre, no. */
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g
const CONTROL_SALVO_SALTO = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g
/** A9: un id o un slug viajan a una consulta: sin bytes de control (un `\u0000` revienta en Postgres = 500) ni espacios. */
const ID_SEGURO = /^[^\s\u0000-\u001F\u007F-\u009F]+$/
/** A9: además, sin diagonales: un slug es UN segmento de la ruta. */
const SLUG_SEGURO = /^[^\s\u0000-\u001F\u007F-\u009F/\\]+$/
/* eslint-enable no-control-regex */
const sinControl = <T extends z.ZodTypeAny>(re: RegExp, schema: T) =>
  z.preprocess(v => (typeof v === 'string' ? v.replace(re, '') : v), schema)

const note = sinControl(
  CONTROL_SALVO_SALTO,
  z.string().trim().max(NOTE_MAX_LENGTH, `La nota admite hasta ${NOTE_MAX_LENGTH} caracteres`),
).optional()

/**
 * A9: un id de producto, opción, categoría… — hasta 40 caracteres (un cuid son 25, un UUID heredado 36), sin bytes de control ni
 * espacios. Rechazo 400 con el mensaje en español, nunca un 500 de la base. También lo usan los ids de disponibilidad del panel.
 */
export const safeId = (mensaje: string) => z.string().min(1, mensaje).max(40, mensaje).regex(ID_SEGURO, mensaje)

/** A9: el slug de los negocios de la casa (hasta 200 caracteres: los de la casa llegan a 100 más un sufijo de unicidad); se valida ANTES de buscar el negocio. */
export const venueSlug = z.string().min(1, 'Negocio inválido').max(200, 'Negocio inválido').regex(SLUG_SEGURO, 'Negocio inválido')

const slugParams = z.object({ venueSlug })
/** Para la puerta de la API pública: sólo revisa el slug y deja pasar los demás parámetros (p. ej. el token de seguimiento). */
export const venueSlugGateSchema = z.object({ params: slugParams.passthrough() })

const cartItem = z.object({
  productId: safeId('Producto inválido').optional(),
  creditPackId: safeId('Paquete inválido').optional(),
  // Opaco (la cotización lo da). Que falte o no sea el vigente lo dice el servicio: 409 PACK_CHANGED.
  packVersion: z.string().max(64, 'Versión del paquete inválida').optional(),
  quantity: z
    .number()
    .int('La cantidad debe ser un número entero')
    .min(1, 'La cantidad mínima es 1')
    .max(MAX_LINE_QUANTITY, `La cantidad máxima por producto es ${MAX_LINE_QUANTITY}`),
  modifiers: z
    .array(
      z.object({
        modifierId: safeId('Opción inválida'),
        quantity: z
          .number()
          .int('La cantidad debe ser un número entero')
          .min(1, 'La cantidad mínima es 1')
          .max(MAX_LINE_QUANTITY)
          .optional(),
      }),
    )
    .max(30, 'Demasiadas opciones en un producto')
    .optional(),
  note,
  // Créditos en el carrito (hz:a5bfc2b4:D1, aditivos): «págalo aparte», y cuántas unidades vio pagadas con su paquete.
  aparte: z.boolean().optional(),
  conPaquete: z.number().int('La cantidad debe ser un número entero').min(0).max(MAX_LINE_QUANTITY).optional(),
})

/** Un renglón: un producto o un paquete de la tienda (paquete en el folio, hz:433063d4:D18), nunca los dos; el paquete va de uno. */
const renglon = cartItem
  .refine(i => (i.productId === undefined) !== (i.creditPackId === undefined), {
    message: 'Cada renglón lleva un producto o un paquete',
    path: ['productId'],
  })
  .refine(i => i.creditPackId === undefined || i.quantity === 1, { message: 'Un paquete se compra de uno en uno', path: ['quantity'] })
  .refine(i => i.conPaquete === undefined || (i.productId !== undefined && i.conPaquete <= i.quantity), {
    message: 'Tu paquete no puede cubrir más de lo que pides',
    path: ['conPaquete'],
  })

const items = z.array(renglon).min(1, 'Agrega al menos un producto').max(MAX_CART_LINES, `Máximo ${MAX_CART_LINES} renglones por pedido`)

export const publicVenueSchema = z.object({ params: slugParams })

/** S10 (P2-4): lo que la clienta eligió usar; sólo cuenta con sesión. La forma aquí; si está disponible lo decide el servicio. */
const beneficios = z.object({
  premioId: safeId('Premio inválido').optional(),
  puntos: z
    .number()
    .int('Los puntos deben ser un número entero')
    .min(1, 'Elige al menos 1 punto')
    .max(100_000_000, 'Demasiados puntos')
    .optional(),
  cupon: sinControl(CONTROL, z.string().trim().min(1, 'Escribe tu cupón').max(50, 'Cupón demasiado largo')).optional(),
})

/** Shake al salir (hz:a5bfc2b4:D1): el código de la reserva para cuya salida se pide. */
const salidaCodigo = safeId('Reserva inválida')

/** La carta; con `?salida=`, la de la hora en que termina esa clase. */
export const menuSchema = z.object({ params: slugParams, query: z.object({ salida: salidaCodigo.optional() }).passthrough() })

export const quoteSchema = z.object({
  params: slugParams,
  body: z.object({
    items,
    beneficios: beneficios.optional(),
    salidaCodigo: salidaCodigo.optional(),
    // hz:a5bfc2b4:D1: la tienda sabe enseñar lo que cubren sus paquetes. Sin él, la respuesta es la de siempre.
    usarPaquetes: z.boolean().optional(),
  }),
})

/** Pedir sin caja prendida: la hora que la tienda le enseñó a la clienta (la misma que dio `GET /info`, en ISO). */
const horaVista = z.string().datetime({ offset: true, message: 'Hora inválida' })

export const createOrderSchema = z.object({
  params: slugParams,
  body: z
    .object({
      items,
      paymentMode: z.enum(['PAY_AT_PICKUP', 'CARD_ONLINE'], { errorMap: () => ({ message: 'Medio de pago no disponible' }) }),
      // R5: el total que el comensal vio y confirmó; si el del servidor difiere, 409 PRICE_CHANGED.
      expectedTotal: z.string().regex(/^\d{1,7}\.\d{2}$/, 'Total inválido: pesos con dos decimales, por ejemplo 206.00'),
      customer: z.object({
        name: sinControl(CONTROL, z.string().trim().min(2, 'Escribe tu nombre').max(80, 'Nombre demasiado largo')),
        // Tienda híbrida (R7): en «Nadie» basta el nombre. D661 (r1 #12): también con tarjeta, porque la regla depende del modo de la
        // tienda y aquí sólo se ve el cuerpo; «Mi equipo» exige el teléfono en el servicio (al recoger, el probado; con tarjeta, uno).
        phone: z.string().trim().min(8, 'Teléfono inválido').max(20, 'Teléfono inválido').optional(),
        email: z.string().trim().email('Correo inválido').max(120, 'Correo demasiado largo').optional(),
      }),
      note,
      whatsappConsent: z.boolean().optional(),
      // Tienda híbrida: por dónde llegó la clienta (el QR de «Compartir tu tienda» lleva `?canal=qr`), sólo para medir.
      channel: z.enum(['QR', 'LINK'], { errorMap: () => ({ message: 'Canal inválido' }) }).optional(),
      // S11 (P2-4): lo que eligió usar, la MISMA forma que al cotizar; sólo cuenta con sesión (lo decide el servicio).
      beneficios: beneficios.optional(),
      // Pedir sin caja prendida (aditivos): qué modalidad vio la clienta y, «al llegar», la ventana que se le enseñó. Sin `modalidad`,
      // como hoy.
      modalidad: z.enum(['AL_LLEGAR', 'AHORA'], { errorMap: () => ({ message: 'Modalidad inválida' }) }).optional(),
      abrimosVisto: horaVista.nullable().optional(),
      valeHastaVisto: horaVista.optional(),
      // Shake al salir (hz:a5bfc2b4:D1, aditivos): para la salida de qué reserva es y qué salida vio la clienta. Van los dos o ninguno.
      salidaCodigo: salidaCodigo.optional(),
      salidaVista: horaVista.optional(),
    })
    // Siempre «al llegar» y pagado en la barra, aunque un día se admita apartar la tarjeta con «al llegar».
    .refine(b => !(b.salidaCodigo || b.salidaVista) || (b.modalidad === 'AL_LLEGAR' && b.paymentMode === 'PAY_AT_PICKUP'), {
      message: 'Lo que pides para tu salida se paga en la barra al llegar',
      path: ['salidaCodigo'],
    })
    .refine(b => !b.salidaCodigo || !!b.salidaVista, { message: 'Falta la salida que viste', path: ['salidaVista'] })
    .refine(b => !b.salidaVista || !!b.salidaCodigo, { message: 'Falta la reserva de tu salida', path: ['salidaCodigo'] })
    // «Al llegar» con tarjeta (hz:be9ff982:D1) sólo con la ventana que la tienda le enseñó; sin ella, se paga en caja como siempre.
    .refine(b => !(b.modalidad === 'AL_LLEGAR' && b.paymentMode === 'CARD_ONLINE' && !b.valeHastaVisto), {
      message: 'Para que se prepare al llegar, se paga en caja',
      path: ['paymentMode'],
    }),
})

export const trackingSchema = z.object({
  params: slugParams.extend({ trackingToken: z.string().regex(TRACKING_TOKEN_PATTERN, 'Seguimiento inválido') }),
})

/** Shake al salir (hz:a5bfc2b4:D1): el código de la reserva, el de su confirmación. */
export const salidaSchema = z.object({ params: slugParams.extend({ codigo: salidaCodigo }) })
