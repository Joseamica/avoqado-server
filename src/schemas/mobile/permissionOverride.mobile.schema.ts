import { z } from 'zod'
import { FORMA_DE_LLAVE_DEL_CAJON } from '@/lib/llaveDelCajon'
import { FORMA_DE_LLAVE_DE_CUENTA } from '@/lib/llavesDeCuenta'
import { FORMA_DE_LLAVE_DE_MESA } from '@/lib/llavesDeMesa'
import { FORMA_DE_LLAVE_DE_TARJETAS } from '@/lib/llavesDeTarjetas'
import { FORMA_DE_LLAVE_DE_PEDIDO } from '@/services/online-ordering/llavesDeAutorizacion'
import { FORMA_DE_LLAVE_DE_MERMA } from '@/services/shared/wasteKey'
import { PIN_REGEX } from '../common/pin.schema'
import { SIN_REVISION_DE_LA_HUELLA, camposDeLaHuella, revisionConLaPersona } from './switchUser.mobile.schema'

/**
 * PIN de autorización de gerente. El PIN viaja UNA vez por request, sobre TLS,
 * y nunca se guarda en el dispositivo.
 */
export const createPermissionOverrideSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, { message: 'El ID de la sucursal es requerido.' }),
  }),
  body: z
    .object({
      // 4-10 dígitos: el mismo rango que tpv.schema.ts, invitation.schema.ts y el
      // alta por superadmin. Un rango distinto aquí rechazaría PINs válidos.
      pin: z.string().regex(PIN_REGEX, { message: 'El código debe tener entre 4 y 10 dígitos.' }),
      permission: z
        .string()
        .min(3, { message: 'El permiso es requerido.' })
        .regex(/^[a-z0-9-]+:[a-z0-9_-]+$/i, { message: 'Formato de permiso inválido.' }),
      // Ata la autorización a UNA operación: un retiro de caja ("pay-out:<localId>:<centavos>") o el descuento de un cliente
      // ("descuento-cliente:<customerId>:<discountId>[:<topeCents>]", cada id con la forma de `.cuid()` de Zod, la misma que acepta la venta)
      // o un descuento de cuenta libre (D6: "descuento-cuenta:<discountId del catálogo | manual>", sin monto; D21: atado al carrito y al
      // valor, "descuento-venta:<discountId | manual>:<carrito>:<p diezmilésimas de % | m centavos>"; 4d: «cupon» es el cupón de «Cobrar»
      // de la terminal, atado a su venta y a sus centavos; 4d-2: «Listo», «Entregado», «Cancelar» y «Ya llegó» de un pedido en línea,
      // `llavesDeAutorizacion.ts`; 4d-3: «Cerrar caja», `cierre-caja:<shiftId>:<operationId>`, `llaveDelCierre.ts`).
      // `validateRequest` reemplaza el cuerpo por lo validado: sin este campo la llave se perdía antes de llegar al controlador.
      operationKey: z
        .string()
        .min(1)
        .max(200)
        .regex(
          new RegExp(
            '^(pay-out:[^:\\s]{1,64}:\\d{1,12}|descuento-cliente:c[^\\s:-]{8,}:c[^\\s:-]{8,}(:\\d{1,12})?|descuento-cuenta:(c[^\\s:-]{8,}|manual)' +
              '|descuento-venta:(c[^\\s:-]{8,}|manual|cupon):[A-Za-z0-9-]{8,64}:(p\\d{1,7}|m\\d{1,12})' +
              `|${FORMA_DE_LLAVE_DE_PEDIDO}` +
              // Permisos 4e-2 (hz:1c2e2347:D7): «Cancelar cuenta» y «Regresar el saldo» del POS, `llavesDeCuenta.ts`; 4e-5: cobrar la de
              // otro mesero, «Cortesía en la cuenta» y un cobro por servicio.
              `|${FORMA_DE_LLAVE_DE_CUENTA}` +
              // Permisos 4e-3 (hz:1c2e2347:D7): vender, cancelar una venta y liberar su cancelación de tarjetas de regalo, `llavesDeTarjetas.ts`.
              `|${FORMA_DE_LLAVE_DE_TARJETAS}` +
              // Permisos 4e-4 (hz:1c2e2347:D7): registrar una merma, atada a su folio, `wasteKey.ts`.
              `|${FORMA_DE_LLAVE_DE_MERMA}` +
              // Permisos 4e-5 (hz:1c2e2347:D7): abrir una cuenta en una mesa, atada a su id local, `llavesDeMesa.ts`.
              `|${FORMA_DE_LLAVE_DE_MESA}` +
              // hz:e255fb63:D1: abrir el cajón sin una venta, atada a esa apertura, `llaveDelCajon.ts`.
              `|${FORMA_DE_LLAVE_DEL_CAJON}` +
              '|cierre-caja:c[a-z0-9]{24}:c[a-z0-9]{24})$',
          ),
          {
            message: 'Formato de operación inválido.',
          },
        )
        .optional(),
      // Huella en lugar del PIN (hz:45c542ef:D1): el PIN guardado del gerente que la caja reconoció, sólo válido como ÉL.
      ...camposDeLaHuella,
    })
    .refine(revisionConLaPersona, SIN_REVISION_DE_LA_HUELLA),
})
