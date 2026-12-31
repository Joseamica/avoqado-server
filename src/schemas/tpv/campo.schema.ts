import { Prisma } from '@prisma/client'
import { z } from 'zod'

/** La venta de SIM que sube el celular del promotor (App de campo, bloque 0). La llave la crea el celular al tocar. */
export const ventaDeCampoBodySchema = z.object({
  llave: z.string().uuid({ message: 'La llave de la venta debe ser un UUID.' }),
  // Como lo guarda el inventario: sin espacios y en mayúsculas.
  serialNumber: z
    .string()
    .transform(s => s.replace(/\s+/g, '').toUpperCase())
    .pipe(z.string().min(1, { message: 'El número de la SIM es requerido.' }).max(64)),
  precioVisto: z
    .number()
    .nonnegative({ message: 'El precio no puede ser negativo.' })
    .max(99_999_999.99) // la ficha lo guarda en Decimal(10, 2)
    .refine(n => new Prisma.Decimal(n).decimalPlaces() <= 2, { message: 'El precio lleva máximo 2 decimales.' }),
  ocurrioAt: z.string().datetime({ offset: true, message: 'La hora de la venta debe ser ISO 8601.' }).optional(),
  origenHora: z.enum(['RELOJ_ANCLADO', 'RELOJ_DEL_CELULAR']).optional(),
  isPortabilidad: z.boolean().optional(),
  notas: z.string().max(500).optional(),
})

export const ventaDeCampoSchema = z.object({ body: ventaDeCampoBodySchema })

export type VentaDeCampoBody = z.infer<typeof ventaDeCampoBodySchema>

/** La checada del celular (Tarea 6). La persona sale del token: no hay PIN. La llave la crea el celular al tocar. */
const checadaBase = {
  llave: z.string().uuid({ message: 'La llave de la checada debe ser un UUID.' }),
  ocurrioAt: z.string().datetime({ offset: true, message: 'La hora de la checada debe ser ISO 8601.' }).optional(),
  origenHora: z.enum(['RELOJ_ANCLADO', 'RELOJ_DEL_CELULAR']).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracy: z.number().nonnegative().optional(),
  ubicacionFalsa: z.boolean().optional(),
}
const foto = z.string().url().max(2048).optional()

export const entradaDeCampoBodySchema = z.object({ ...checadaBase, checkInPhotoUrl: foto, facadePhotoUrl: foto })

/** La salida nombra su entrada: por `timeEntryId` (entrada hecha en una PAX) o por `llaveEntrada` (la entrada sigue en la cola). */
export const salidaDeCampoBodySchema = z
  .object({
    ...checadaBase,
    // Sin `.cuid()`: un id raro de la cola sale 404 («esa entrada no existe»), igual que uno que no está.
    timeEntryId: z.string().min(1).max(64).optional(),
    llaveEntrada: z.string().uuid({ message: 'La llave de la entrada debe ser un UUID.' }).optional(),
    checkOutPhotoUrl: foto,
    depositPhotoUrl: foto, // la ficha del depósito, como en la salida de la PAX
    skipReason: z.string().max(500).optional(), // por qué no hay fotos, como en la salida de la PAX
  })
  .refine(b => (b.timeEntryId === undefined) !== (b.llaveEntrada === undefined), {
    message: 'La salida nombra su entrada: manda timeEntryId o llaveEntrada, sólo uno.',
    params: { code: 'SALIDA_SIN_ENTRADA' }, // `validateRequest` responde el 400 con este código
  })

/** La comida (hz:c2377907), sin foto. El inicio nombra su entrada como la salida; el fin, la llave de su inicio. */
export const inicioDeComidaBodySchema = z
  .object({
    ...checadaBase,
    timeEntryId: z.string().min(1).max(64).optional(),
    llaveEntrada: z.string().uuid({ message: 'La llave de la entrada debe ser un UUID.' }).optional(),
  })
  .refine(b => (b.timeEntryId === undefined) !== (b.llaveEntrada === undefined), {
    message: 'La comida nombra su entrada: manda timeEntryId o llaveEntrada, sólo uno.',
    params: { code: 'COMIDA_SIN_ENTRADA' },
  })
export const finDeComidaBodySchema = z.object({
  ...checadaBase,
  llaveInicio: z.string().uuid({ message: 'La llave del inicio de la comida debe ser un UUID.' }),
})

export const entradaDeCampoSchema = z.object({ body: entradaDeCampoBodySchema })
export const salidaDeCampoSchema = z.object({ body: salidaDeCampoBodySchema })
export const inicioDeComidaSchema = z.object({ body: inicioDeComidaBodySchema })
export const finDeComidaSchema = z.object({ body: finDeComidaBodySchema })

export type EntradaDeCampoBody = z.infer<typeof entradaDeCampoBodySchema>
export type SalidaDeCampoBody = z.infer<typeof salidaDeCampoBodySchema>
export type InicioDeComidaBody = z.infer<typeof inicioDeComidaBodySchema>
export type FinDeComidaBody = z.infer<typeof finDeComidaBodySchema>

/**
 * Custodia del celular: aceptar varias SIMs (tope 50) o rechazar UNA. Cada SIM lleva la `custodyVersion` de la asignación que
 * vio el celular (Codex C3): una decisión vieja no vale para una entrega nueva de la misma SIM.
 */
const simConVersion = z.object({ serialNumber: z.string().min(1), custodyVersion: z.number().int().nonnegative() })
export const aceptarCustodiaSchema = z.object({ body: z.object({ sims: z.array(simConVersion).min(1).max(50) }) })
export const rechazarCustodiaSchema = z.object({ body: simConVersion })

/** Activar el celular (bloque 1): el código del supervisor (se pasa a mayúsculas), el PIN de la persona y el aparato. */
const textoDelAparato = z.string().max(60).optional()
export const activarCelularSchema = z.object({
  body: z
    .object({
      codigo: z
        .string()
        .regex(/^[A-Za-z0-9]{6}$/, { message: 'El código son 6 letras o números.' })
        .transform(c => c.toUpperCase()),
      pin: z.string().regex(/^\d{4,10}$/, { message: 'El PIN son de 4 a 10 dígitos.' }),
      aparato: z
        .object({
          aparatoId: z.string().min(8).max(100),
          marca: textoDelAparato,
          modelo: textoDelAparato,
          versionAndroid: textoDelAparato,
          versionApp: textoDelAparato,
        })
        .strict(),
    })
    .strict(),
})

/** Entrar con PIN (bloque 1): la credencial del celular va en la cabecera; aquí sólo el PIN y, si tiene varias, la sucursal. */
export const entrarConPinSchema = z.object({
  body: z
    .object({
      pin: z.string().regex(/^\d{4,10}$/, { message: 'El PIN son de 4 a 10 dígitos.' }),
      venueId: z.string().min(1).max(50).optional(),
    })
    .strict(),
})

/** Renovar la sesión del celular: el refresh es opaco (64 hex), no un JWT. */
export const renovarSesionSchema = z.object({
  body: z.object({ refreshToken: z.string().regex(/^[a-f0-9]{64}$/, { message: 'El refresh no es válido.' }) }).strict(),
})

/**
 * El latido (bloque 1, A5): cuánto tiene por subir y la HUELLA de cada pieza (sha256 hex de `tipo\nvenueId\ncuerpoJson`),
 * hasta 500. El aparato va sin `aparatoId` (ése no cambia).
 */
const cuantos = z.number().int().nonnegative()
export const latidoSchema = z.object({
  body: z
    .object({
      porSubir: z
        .object({
          total: cuantos,
          ventas: cuantos.optional(),
          fotos: cuantos.optional(),
          checadas: cuantos.optional(),
          custodia: cuantos.optional(),
        })
        .strict(),
      huellas: z
        .array(z.string().regex(/^[a-f0-9]{64}$/, { message: 'Cada huella son 64 hex.' }))
        .max(500, { message: 'Hasta 500 huellas.' }),
      aparato: z
        .object({ marca: textoDelAparato, modelo: textoDelAparato, versionAndroid: textoDelAparato, versionApp: textoDelAparato })
        .strict()
        .optional(),
    })
    .strict(),
})

/** Desvincular desde el celular: dice cuánto le queda por subir (la verdad es la suya; 0 para poder soltar). */
export const desvincularSchema = z.object({ body: z.object({ porSubir: cuantos }).strict() })

/** Lo que el celular puede mandar por la gracia (bloque 1, Tarea 7): cada tipo es una ruta normal del celular. */
export const TIPOS_DE_ENVIO = [
  'VENTA',
  'ENTRADA',
  'SALIDA',
  'COMIDA_INICIO',
  'COMIDA_FIN',
  'CUSTODIA_ACEPTAR',
  'CUSTODIA_RECHAZAR',
  'EVIDENCIA',
] as const

/**
 * POST /tpv/campo/gracia: el cuerpo viaja como TEXTO, exacto como lo llevaría la ruta normal, porque su huella se calcula
 * sobre ese texto (`tipo\nvenueId\ncuerpoJson`).
 */
export const graciaSchema = z.object({
  body: z
    .object({
      tipo: z.enum(TIPOS_DE_ENVIO),
      venueId: z.string().min(1).max(50),
      cuerpoJson: z.string().min(1).max(20_000, { message: 'El cuerpo es demasiado grande.' }),
    })
    .strict(),
})

/**
 * La evidencia en la gracia y en «Aplicar» nombra su venta con la llave de la venta (`ventaLlave`) en vez del `paymentId`
 * (el celular desvinculado nunca supo el pago). Lo demás se valida con el `body` de `createProofOfSaleSchema`, el de la ruta.
 */
export const evidenciaDeCampoLlaveSchema = z
  .object({ ventaLlave: z.string().uuid({ message: 'La llave de la venta debe ser un UUID.' }) })
  .passthrough()
