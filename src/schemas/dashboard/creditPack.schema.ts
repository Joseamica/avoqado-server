import { z } from 'zod'
import { rejectBodyCustomerId } from '../common/publicIdentity.schema'

// ==========================================
// DASHBOARD SCHEMAS
// ==========================================

// Destacado del paquete («Más popular»): etiqueta corta + ícono de una lista fija. Los mismos nombres los dibujan el DASHBOARD y el WIDGET.
export const CREDIT_PACK_BADGE_ICONS = ['star', 'tag', 'flame', 'heart', 'sparkles', 'trophy'] as const

const badgeTextSchema = z
  .string()
  .trim()
  .max(40, 'La etiqueta es de máximo 40 caracteres')
  .nullable()
  .optional()
  .transform(v => (v === '' ? null : v))

const badgeIconSchema = z
  .enum(CREDIT_PACK_BADGE_ICONS, { errorMap: () => ({ message: 'Ícono no válido' }) })
  .nullable()
  .optional()

// Un ícono sin etiqueta no se puede guardar.
const iconoSinTexto = (body: { badgeText?: string | null; badgeIcon?: string | null }, ctx: z.RefinementCtx) => {
  if (body.badgeIcon && !body.badgeText) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['badgeText'], message: 'Escribe la etiqueta del destacado' })
  }
}

const interruptorDesdeLaPrimera = z.boolean({ invalid_type_error: 'La vigencia desde la primera clase o cita debe ser sí o no' }).optional()

export const createCreditPackSchema = z.object({
  body: z
    .object({
      name: z.string({ required_error: 'Escribe el nombre' }).min(1, 'El nombre es requerido'),
      description: z.string().optional(),
      price: z.number({ required_error: 'Escribe el precio' }).positive('El precio debe ser mayor a 0'),
      currency: z.string().default('MXN'),
      validityDays: z.number().int().positive('Los días de vigencia deben ser mayores a 0').optional(),
      // hz:79185340:D6: «Contar los días desde la primera clase reservada». Sin días se guarda apagado (lo decide el servicio).
      validityStartsOnFirstClass: interruptorDesdeLaPrimera,
      maxPerCustomer: z.number().int().positive('El límite por cliente debe ser mayor a 0').optional(),
      // Interruptor «Activo» del alta en el POS (hz:00e03653:D11). El panel no lo manda: sin él, nace a la venta.
      active: z.boolean().optional(),
      displayOrder: z.number().int().min(0).optional(),
      badgeText: badgeTextSchema,
      badgeIcon: badgeIconSchema,
      items: z
        .array(
          z.object({
            productId: z.string().min(1, 'El producto es requerido'),
            // D679: un renglón Ilimitado no trae cantidad (la pone el servidor). Uno normal sin cantidad lo rechaza el servicio.
            quantity: z.number().int().positive('La cantidad debe ser mayor a 0').optional(),
            unlimited: z.boolean({ invalid_type_error: 'Ilimitado debe ser sí o no' }).optional(),
            // hz:cf6cbc51:D5: las demás clases del mismo total. El panel la manda siempre (`[]` = una sola); la tablet vieja, nunca.
            alsoProductIds: z.array(z.string().min(1, 'El producto es requerido')).optional(),
          }),
          { required_error: 'Agrega al menos un producto al paquete' },
        )
        .min(1, 'El paquete debe tener al menos un producto'),
    })
    .superRefine(iconoSinTexto),
})

/**
 * Lo que vio la hoja del DASHBOARD viaja de vuelta y se compara bajo el candado (hz:433063d4:D18). Un renglón por servicio del paquete, y
 * el alta no tiene tope de servicios: este tope sólo frena un cuerpo absurdo (el tamaño lo limita la petición).
 */
const clasesVistas = z
  .array(z.object({ productId: z.string().min(1), restantes: z.number().int().nullable() }), { required_error: 'Faltan las clases' })
  .max(10_000, 'Demasiadas clases')
const movimientosVistos = z.number({ required_error: 'Faltan los movimientos' }).int().min(0)
const devolucionesDelFolioVistas = z
  .array(z.string().min(1), { required_error: 'Faltan las devoluciones del folio' })
  .max(2_001, 'Demasiadas devoluciones')
const importeEnCentavos = z
  .number({ required_error: 'Escribe el importe a devolver' })
  .int('El importe va en centavos enteros')
  .positive('El importe debe ser mayor a 0')

/** «Devolver paquete» y «Devolver más» (hz:433063d4:D18). El formato de la llave lo valida `issueRefund`, como en todo reembolso. */
export const refundPackInFolioSchema = z.object({
  body: z.object({
    idempotencyKey: z.string({ required_error: 'Falta la llave de la operación' }).min(1, 'Falta la llave de la operación'),
    paymentId: z.string({ required_error: 'Elige de qué cobro se devuelve' }).min(1, 'Elige de qué cobro se devuelve'),
    amountCents: importeEnCentavos,
    destino: z.enum(['GAVETA', 'EFECTIVO_ESCOGIDO', 'TRANSFERENCIA', 'SALDO_A_FAVOR', 'MISMO_MEDIO'], {
      errorMap: () => ({ message: 'Elige a dónde se devuelve' }),
    }),
    clasesVistas,
    movimientosVistos,
    devolucionesDelFolioVistas,
  }),
})

/** «Ya se devolvió por fuera» (hz:433063d4:D18): la forma. El número normalizado, los renglones repetidos y los topes, en el servicio. */
const centavosDesdeCero = z.number().int('El importe va en centavos enteros').min(0, 'El importe no puede ser negativo')
export const externalRefundInFolioSchema = z.object({
  body: z.object({
    idempotencyKey: z
      .string({ required_error: 'Falta la llave de la operación' })
      .regex(/^[A-Za-z0-9_-]{8,64}$/, 'La llave de la operación no es válida'),
    paymentId: z.string({ required_error: 'Elige de qué cobro se devolvió' }).min(1, 'Elige de qué cobro se devolvió'),
    devolucionesDelFolioVistas,
    receiptNumber: z.string().max(100, 'El número de la devolución es demasiado largo').nullable(),
    description: z.string().max(500, 'La descripción es demasiado larga').nullable(),
    paquetes: z
      .array(z.object({ orderItemId: z.string().min(1), amountCents: importeEnCentavos, clasesVistas, movimientosVistos }))
      .max(200, 'Demasiados paquetes'),
    loDemasCents: centavosDesdeCero,
    propinaCents: centavosDesdeCero,
  }),
})

/** «Retirar el paquete» y «El negocio absorbe» (hz:433063d4:D18): no mueven dinero; lo visto se compara bajo el candado. */
const llaveDelPanel = z
  .string({ required_error: 'Falta la llave de la operación' })
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'La llave de la operación no es válida')
const faltanteVisto = z
  .number({ required_error: 'Falta el faltante del caso', invalid_type_error: 'Falta el faltante del caso' })
  .int('El faltante va en centavos enteros')
  .positive('El faltante debe ser mayor a 0')
export const retirePackInFolioSchema = z.object({
  body: z.object({
    idempotencyKey: llaveDelPanel,
    clasesVistas,
    movimientosVistos,
    // `null` = desde el renglón del paquete, no desde el caso.
    faltanteVistoCents: faltanteVisto.nullable(),
  }),
})
export const absorbPackShortfallSchema = z.object({
  body: z.object({ idempotencyKey: llaveDelPanel, faltanteVistoCents: faltanteVisto }),
})

export const updateCreditPackSchema = z.object({
  params: z.object({
    packId: z.string().min(1),
  }),
  body: z
    .object({
      name: z.string().min(1, 'El nombre es requerido').optional(),
      description: z.string().nullable().optional(),
      price: z.number().positive('El precio debe ser mayor a 0').optional(),
      currency: z.string().optional(),
      validityDays: z.number().int().positive().nullable().optional(),
      // hz:79185340:D6: «Contar los días desde la primera clase reservada». Sin días se guarda apagado (lo decide el servicio).
      validityStartsOnFirstClass: interruptorDesdeLaPrimera,
      maxPerCustomer: z.number().int().positive().nullable().optional(),
      // Interruptor «A la venta» del DASHBOARD (mismo efecto que DELETE al apagar).
      active: z.boolean().optional(),
      displayOrder: z.number().int().min(0).optional(),
      badgeText: badgeTextSchema,
      badgeIcon: badgeIconSchema,
      items: z
        .array(
          z.object({
            productId: z.string().min(1, 'El producto es requerido'),
            // D679: un renglón Ilimitado no trae cantidad (la pone el servidor). Uno normal sin cantidad lo rechaza el servicio.
            quantity: z.number().int().positive('La cantidad debe ser mayor a 0').optional(),
            unlimited: z.boolean({ invalid_type_error: 'Ilimitado debe ser sí o no' }).optional(),
            // hz:cf6cbc51:D5: las demás clases del mismo total. El panel la manda siempre (`[]` = una sola); la tablet vieja, nunca.
            alsoProductIds: z.array(z.string().min(1, 'El producto es requerido')).optional(),
          }),
        )
        .min(1, 'El paquete debe tener al menos un producto')
        .optional(),
    })
    .superRefine(iconoSinTexto),
})

export const packIdParamsSchema = z.object({
  params: z.object({
    packId: z.string().min(1),
  }),
})

export const balanceIdParamsSchema = z.object({
  params: z.object({
    balanceId: z.string().min(1),
  }),
})

export const purchaseIdParamsSchema = z.object({
  params: z.object({
    purchaseId: z.string().min(1),
  }),
})

export const customerIdParamsSchema = z.object({
  params: z.object({
    customerId: z.string().min(1),
  }),
})

/** hz:16b4e757:D3: el último movimiento que la ventana ya enseñó (`null`: ninguno). Las versiones viejas no lo mandan: no saben preguntar «¿Es otro?». */
const lastSeenTransactionId = z.string().nullable().optional()

export const redeemBodySchema = z.object({
  body: z.object({
    lastSeenTransactionId,
    // hz:b32ef103:D1: sin cantidad es 1 (el POS y iOS no la mandan).
    quantity: z
      .number({ invalid_type_error: 'La cantidad debe ser un número' })
      .int('La cantidad debe ser un número entero')
      .min(1, 'La cantidad debe ser 1 o más')
      .max(99_999, 'La cantidad no puede pasar de 99,999')
      .optional(),
    reason: z.string().optional(),
  }),
})

export const adjustBodySchema = z.object({
  body: z.object({
    lastSeenTransactionId,
    quantity: z
      .number({ required_error: 'Escribe la cantidad', invalid_type_error: 'La cantidad debe ser un número' })
      .int('La cantidad debe ser un número entero')
      // Lo que no cabe en la columna contestaba 500, y un 500 no dice si el ajuste entró (hz:16b4e757:D3).
      .min(-99_999, 'La cantidad no puede pasar de 99,999')
      .max(99_999, 'La cantidad no puede pasar de 99,999')
      .refine(n => n !== 0, 'La cantidad no puede ser 0'),
    reason: z.string({ required_error: 'Escribe la razón' }).min(1, 'Escribe la razón'),
  }),
})

export const refundBodySchema = z.object({
  body: z.object({
    reason: z.string({ required_error: 'Escribe la razón' }).min(1, 'Escribe la razón'),
  }),
})

/** hz:c222f6db:D2: `lastSeenUpdatedAt` es el `updatedAt` de la compra que se veía al decidir. */
export const changeExpirationBodySchema = z.object({
  body: z.object({
    expiresOn: z
      .string({ required_error: 'Elige la fecha de vencimiento', invalid_type_error: 'Elige la fecha de vencimiento' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener formato AAAA-MM-DD'),
    reason: z
      .string({ required_error: 'Escribe la razón' })
      .trim()
      .min(1, 'Escribe la razón')
      .max(500, 'La razón es de máximo 500 caracteres'),
    lastSeenUpdatedAt: z
      .string({ required_error: 'Falta la versión del paquete que se vio' })
      .datetime()
      .transform(d => new Date(d)),
  }),
})

export const purchasesQuerySchema = z.object({
  query: z
    .object({
      customerId: z.string().optional(),
      // Uno o varios separados por coma: `ACTIVE,EXPIRED`.
      status: z
        .string()
        .transform(s => s.split(','))
        .pipe(z.array(z.enum(['ACTIVE', 'EXHAUSTED', 'EXPIRED', 'REFUNDED'])))
        .optional(),
      /** Nombre, correo o teléfono de la clienta. */
      search: z.string().optional(),
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
    })
    .optional()
    .default({}),
})

export const transactionsQuerySchema = z.object({
  query: z
    .object({
      customerId: z.string().optional(),
      // Uno o varios separados por coma: `REDEEM,ADJUST`.
      type: z
        .string()
        .transform(s => s.split(','))
        .pipe(z.array(z.enum(['PURCHASE', 'REDEEM', 'EXPIRE', 'REFUND', 'ADJUST'])))
        .optional(),
      /** Nombre, correo o teléfono de la clienta. */
      search: z.string().optional(),
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
    })
    .optional()
    .default({}),
})

// ==========================================
// PUBLIC SCHEMAS
// ==========================================

/**
 * Lo que la lista enseñó antes de cobrar (kiosco y página de reservas). Si el paquete ya no es eso, 409 `KIOSK_PACK_CHANGED`.
 * `startsOnFirstClass` es opcional: un cliente anterior no lo manda y compra como antes (hz:79185340:D6). Igual `version`, la que venía en
 * la lista (hz:cf6cbc51:D5).
 */
export const paqueteMostradoSchema = z.object(
  {
    priceCents: z
      .number({ required_error: 'Falta el precio mostrado', invalid_type_error: 'Precio mostrado inválido' })
      .int('Precio mostrado inválido')
      .min(0, 'Precio mostrado inválido'),
    validityDays: z
      .number({ required_error: 'Falta la vigencia mostrada', invalid_type_error: 'Vigencia mostrada inválida' })
      .int('Vigencia mostrada inválida')
      .nullable(),
    startsOnFirstClass: z.boolean({ invalid_type_error: 'La vigencia desde la primera clase o cita debe ser sí o no' }).optional(),
    version: z.string({ invalid_type_error: 'Versión mostrada inválida' }).max(64, 'Versión mostrada inválida').optional(),
  },
  { invalid_type_error: 'Paquete mostrado inválido' },
)

export const publicCheckoutSchema = z.object({
  params: z.object({
    venueSlug: z.string().min(1),
    packId: z.string().min(1),
  }),
  // Fase 0.B: la identidad viene de la sesión, nunca del body.
  body: rejectBodyCustomerId(
    z.object({
      email: z.string().email('Email inválido').optional(),
      // D655: opcional. Con sesión la compra va por el id de la clienta (quien entró con Google no tiene teléfono);
      // sin sesión, el controlador (`createCheckout`) lo sigue exigiendo.
      phone: z.string().trim().optional(),
      // hz:0f02ba7c:D10: como al reservar, una dirección que no sirve se ignora (`buildPackCheckoutReturnUrls`): nunca impide la compra.
      successUrl: z.string().optional(),
      cancelUrl: z.string().optional(),
      // hz:cc60a312:D1: opcional; la clase para la que se compra, para cotejar su hora actual.
      paraLaClase: z.string().min(1, 'Clase inválida').max(64, 'Clase inválida').optional(),
      // hz:79185340:D6: lo que la página enseñó; el servidor lo coteja como el kiosco.
      shown: paqueteMostradoSchema.optional(),
    }),
  ),
})

export const publicBalanceQuerySchema = z.object({
  params: z.object({
    venueSlug: z.string().min(1),
  }),
  // Fase 0.B: ya no acepta email/phone — el balance es del customer de la sesión. Zod
  // descarta claves desconocidas, así que un widget viejo que las mande no recibe 400
  // por eso (recibe el 401 de sesión de la ruta).
  query: z.object({
    seats: z.string().regex(/^\d+$/).optional(),
    productId: z.string().optional(),
    // Comma-separated product IDs for the multi-service /appointments wizard.
    // Service treats this as "show balances for any of these products" so the
    // PaymentChoiceInline picker can verify coverage across every selected
    // service in a single round trip.
    productIds: z.string().optional(),
    // hz:58b8415a:D2: el horario de la reserva (cita) o la clase; con uno de ellos cada saldo trae su veredicto.
    startsAt: z.string().datetime({ message: 'La hora de la reserva no es válida', offset: true }).optional(),
    classSessionId: z.string().min(1).max(64).optional(),
  }),
})

export const publicPacksParamsSchema = z.object({
  params: z.object({
    venueSlug: z.string().min(1),
  }),
  // hz:58b8415a:D2: opcionales; sin ellos la lista es la de siempre.
  query: z
    .object({
      productId: z.string().optional(),
      seats: z.string().regex(/^\d+$/, 'El número de lugares no es válido').optional(),
      startsAt: z.string().datetime({ message: 'La hora de la reserva no es válida', offset: true }).optional(),
      classSessionId: z.string().min(1).max(64).optional(),
    })
    .optional(),
})

export const customerLoginSchema = z.object({
  params: z.object({
    venueSlug: z.string().min(1),
  }),
  body: z.object({
    email: z.string().email('Correo inválido'),
    password: z.string().min(1, 'La contraseña es requerida'),
  }),
})

export const customerUpdateProfileSchema = z.object({
  params: z.object({
    venueSlug: z.string().min(1),
  }),
  body: z
    .object({
      firstName: z.string().max(50, 'El nombre es muy largo').optional(),
      lastName: z.string().max(50, 'El apellido es muy largo').optional(),
      // El teléfono ya no se cambia desde aquí (seguridad, 1-oct): sólo se acota; el servicio decide si es el mismo y lo ignora.
      phone: z.string().max(32, 'El teléfono es muy largo').optional(),
    })
    .refine(data => Object.keys(data).length > 0, {
      message: 'Se requiere al menos un campo para actualizar',
    }),
})

export const otpRequestSchema = z
  .object({
    phone: z.string().min(8, 'Teléfono inválido').optional(),
    email: z.string().email('Correo inválido').optional(),
  })
  .refine(d => Boolean(d.phone) || Boolean(d.email), { message: 'Proporciona teléfono o correo', path: ['phone'] })

export const otpVerifySchema = z
  .object({
    phone: z.string().min(8, 'Teléfono inválido').optional(),
    email: z.string().email('Correo inválido').optional(),
    code: z.string().regex(/^\d{6}$/, 'El código debe ser de 6 dígitos'),
    /**
     * R7/H1 (pedidos en línea): verificar para PEDIR no activa la cuenta de reservas y devuelve el token de pedidos.
     * S7: `SESSION` es la sesión única (pedidos y reservas), sin activar reservas.
     */
    purpose: z.enum(['ORDERING', 'SESSION'], { errorMap: () => ({ message: 'Propósito inválido' }) }).optional(),
    /** S7: sin ficha, no crear nada y preguntar «¿ya eres cliente?». */
    alNoEncontrar: z.enum(['PREGUNTAR'], { errorMap: () => ({ message: 'Opción inválida' }) }).optional(),
    /** S7: la `pruebaPendiente` del primer contacto, para ligarlo a la ficha que encuentra este código. */
    vincular: z.string().min(1).max(4096, 'Verificación inválida').optional(),
    // Nombre del alta en la página de la tarjeta (spec 2026-10-14 §3.3). Opcional para no romper clientes viejos; el widget
    // lo hace obligatorio. Sólo forma aquí: la regla «nunca pisa un nombre existente» vive en el servicio.
    firstName: z.string().trim().min(1, 'Escribe tu nombre').max(60, 'Tu nombre no puede pasar de 60 caracteres').optional(),
  })
  .refine(d => Boolean(d.phone) || Boolean(d.email), { message: 'Proporciona teléfono o correo', path: ['phone'] })

/** S7: «no, soy nueva». Sólo la prueba firmada; un contacto escrito en el cuerpo se rechaza (no puede sustituir al probado). */
export const sessionNuevaFichaSchema = z
  .object({
    pruebaPendiente: z.string().min(1, 'Falta la verificación').max(4096, 'Verificación inválida'),
    firstName: z.string().trim().min(1, 'Escribe tu nombre').max(60, 'Tu nombre no puede pasar de 60 caracteres').optional(),
  })
  .strict()

/** S7: entrar con Google. */
export const googleSessionSchema = z
  .object({
    idToken: z.string().min(1, 'Falta el inicio de sesión de Google').max(8192, 'Inicio de sesión de Google inválido'),
    alNoEncontrar: z.enum(['PREGUNTAR'], { errorMap: () => ({ message: 'Opción inválida' }) }).optional(),
    vincular: z.string().min(1).max(4096, 'Verificación inválida').optional(),
    firstName: z.string().trim().min(1, 'Escribe tu nombre').max(60, 'Tu nombre no puede pasar de 60 caracteres').optional(),
  })
  .strict()

/** S8: cambiar de número (pedir el código y confirmarlo). */
export const customerPhoneChangeRequestSchema = z.object({
  params: z.object({ venueSlug: z.string().min(1) }),
  body: z.object({ phone: z.string().min(8, 'Teléfono inválido').max(32, 'El teléfono es muy largo') }).strict(),
})
export const customerPhoneChangeVerifySchema = z.object({
  params: z.object({ venueSlug: z.string().min(1) }),
  body: z
    .object({
      phone: z.string().min(8, 'Teléfono inválido').max(32, 'El teléfono es muy largo'),
      code: z.string().regex(/^\d{6}$/, 'El código debe ser de 6 dígitos'),
    })
    .strict(),
})

/** S13: `?cursor=&limit=` de las listas de «Mi cuenta». El tamaño lo recorta el servidor (1 a 50); el cursor lo valida el servicio. */
export const customerMyListSchema = z.object({
  params: z.object({ venueSlug: z.string().min(1) }),
  query: z
    .object({
      cursor: z.string().max(80, 'Cursor inválido').optional(),
      limit: z.coerce.number({ invalid_type_error: 'El límite debe ser un número' }).int('El límite debe ser un entero').optional(),
    })
    .passthrough(),
})

/**
 * «Mis reservas de clase»: las mismas `dateFrom`/`dateTo` que el horario público. Sin `limit`: la página (100) la impone el servidor;
 * las fechas imposibles, el orden y el tope de 60 días los juzga el servicio (`leerRangoDelHorario`).
 */
export const customerClassReservationsSchema = z.object({
  params: z.object({ venueSlug: z.string().min(1) }),
  query: z
    .object({
      dateFrom: z
        .string({ required_error: 'Falta la fecha de inicio (dateFrom).', invalid_type_error: 'La fecha de inicio debe ser un texto.' })
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha de inicio debe tener el formato AAAA-MM-DD.'),
      dateTo: z
        .string({ invalid_type_error: 'La fecha final debe ser un texto.' })
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha final debe tener el formato AAAA-MM-DD.')
        .optional(),
      cursor: z.string({ invalid_type_error: 'Cursor inválido' }).max(80, 'Cursor inválido').optional(),
    })
    .passthrough(),
})

/** S13: «Guardar en mi cuenta». Sólo la forma; el código lo juzga el servicio (mal escrito o ajeno = el mismo 404). */
export const customerGiftCardClaimSchema = z.object({
  params: z.object({ venueSlug: z.string().min(1) }),
  body: z.object({ code: z.string().min(1, 'Escribe el código de la tarjeta').max(64, 'Código inválido') }).strict(),
})
