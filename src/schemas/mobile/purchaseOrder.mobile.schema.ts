/**
 * hz:99a60f18:D1: el alta de una orden de compra desde la tablet, contrato nuevo (lo distingue `operationId`). Cada renglón dice si es
 * insumo o producto, su costo en pesos y su IVA de compra; la llave hace que «Reintentar» devuelva la misma orden. Sin `operationId`
 * el controlador sigue con el contrato de antes (tablets viejas).
 */
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { z } from 'zod'
import { costoQueSeGuarda } from '../dashboard/inventory.schema'

// Por el texto del número, no por aritmética de punto flotante: 0.1 tiene un decimal.
const decimalesDe = (v: number) => new Decimal(v).decimalPlaces()

export const CrearOrdenDeLaTabletSchema = z.object({
  operationId: z.string().uuid('La llave de la operación no es válida.'),
  supplierId: z.string().cuid('Elige un proveedor.'),
  orderDate: z.string().datetime('La fecha de la orden no es válida.'),
  expectedDeliveryDate: z.string().datetime('La fecha de entrega no es válida.').optional().nullable(),
  notes: z.string().max(1000, 'Las notas admiten a lo más 1,000 caracteres.').optional().nullable(),
  items: z
    .array(
      z
        .object({
          productId: z.string().optional(),
          rawMaterialId: z.string().optional(),
          quantity: z
            .number({ invalid_type_error: 'La cantidad debe ser un número.' })
            .int('La cantidad debe ser entera.')
            .positive('La cantidad debe ser mayor a cero.')
            .max(999_999, 'La cantidad es demasiado grande.'),
          // Se rechaza, no se redondea, lo que la columna no guarda (v6 #8).
          unitCost: costoQueSeGuarda('El costo debe ser mayor a cero.').refine(
            c => decimalesDe(c) <= 8,
            'El costo admite a lo más 8 decimales.',
          ),
          unit: z.nativeEnum(Unit, { errorMap: () => ({ message: 'La unidad de medida no es válida.' }) }),
          ivaCompra: z.enum(['IVA_16', 'IVA_0', 'EXENTO'], {
            errorMap: () => ({ message: 'El IVA de compra debe ser 16 %, Tasa 0 % o Exento.' }),
          }),
        })
        .refine(i => !!i.productId !== !!i.rawMaterialId, 'Cada renglón debe indicar un insumo o un producto.')
        .refine(i => !i.productId || decimalesDe(i.unitCost) <= 2, 'El costo de un producto lleva a lo más 2 decimales.'),
    )
    .min(1, 'Agrega al menos un producto o insumo.')
    .max(100, 'Una orden admite a lo más 100 renglones.'),
})

export type CrearOrdenDeLaTablet = z.infer<typeof CrearOrdenDeLaTabletSchema>

/**
 * «Mandar por correo» la orden al proveedor (hz:99a60f18:D1): lo que enseñaba la pantalla de quien confirma (la versión de la orden, la
 * dirección y la `revision` del correo). Con eso el SERVIDOR sabe si es el mismo envío otra vez o uno nuevo; no hace falta otra llave.
 */
export const MandarCorreoDeLaOrdenSchema = z.object({
  updatedAt: z.string({ required_error: 'Falta la versión de la orden. Ábrela de nuevo.' }).datetime({
    offset: true,
    message: 'La versión de la orden no es válida. Ábrela de nuevo.',
  }),
  /** La dirección que vio quien confirma (Codex r8 #1): si el proveedor cambió de correo, no sale a la nueva. */
  correo: z
    .string({ required_error: 'Falta el correo que confirmaste. Ábrela de nuevo.' })
    .trim()
    .min(1, 'Falta el correo que confirmaste.'),
  revision: z
    .number({ required_error: 'Falta la versión del correo. Ábrela de nuevo.', invalid_type_error: 'La versión del correo no es válida.' })
    .int('La versión del correo no es válida.')
    .min(0, 'La versión del correo no es válida.'),
})
