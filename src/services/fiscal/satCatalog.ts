// src/services/fiscal/satCatalog.ts
import { PaymentMethod, VenueType } from '@prisma/client'

/** Avoqado PaymentMethod → SAT c_FormaPago. 99 = "Por definir" (caller flags for review). */
const FORMA_PAGO: Record<PaymentMethod, string> = {
  CASH: '01',
  CREDIT_CARD: '04',
  DEBIT_CARD: '28',
  BANK_TRANSFER: '03',
  DIGITAL_WALLET: '99', // monedero(05) vs wallet(04/06) — disambiguation deferred (spec §10)
  CRYPTOCURRENCY: '99',
  OTHER: '99',
}
/**
 * 🔴 `tenderSatFormaPago` es la forma SAT que el NEGOCIO declaró al dar de alta su tipo de
 * pago ("Vale de despensa = 05"), congelada en el cobro. Gana sobre el mapa por método, y
 * por una razón concreta: un cobro con un tipo del catálogo se guarda con `method = OTHER`,
 * que mapea a **'99' (por definir)** — así que sin este override, un negocio que YA había
 * declarado la forma correcta veía sus facturas salir con "por definir" mientras el dato
 * correcto estaba en la base.
 *
 * Un snapshot '99' NO se aplica: es justo lo que hay que evitar, así que se cae al método.
 */
export function mapFormaPago(method: PaymentMethod, tenderSatFormaPago?: string | null): string {
  const declarada = tenderSatFormaPago?.trim()
  if (declarada && declarada !== '99') return declarada
  return FORMA_PAGO[method] ?? '99'
}
export function isFormaPagoAmbiguous(method: PaymentMethod, tenderSatFormaPago?: string | null): boolean {
  return mapFormaPago(method, tenderSatFormaPago) === '99'
}

/** Per-sector fallback SAT keys (last resort when product + category have none). */
const SECTOR_DEFAULTS: Partial<Record<VenueType, { productKey: string; unitKey: string }>> = {
  RESTAURANT: { productKey: '90101500', unitKey: 'E48' }, // Servicio de restaurante / unidad de servicio
  RETAIL_STORE: { productKey: '01010101', unitKey: 'H87' }, // genérico / pieza
}
const GENERIC_DEFAULT = { productKey: '01010101', unitKey: 'H87' }
export function sectorSatDefaults(venueType: VenueType): { productKey: string; unitKey: string } {
  return SECTOR_DEFAULTS[venueType] ?? GENERIC_DEFAULT
}

/** La clave y la unidad del SAT van juntas: con una sola no hay ninguna, y nunca se completa con la de otro lado. */
export function clavesSatCompletas(
  de: { satProductKey?: string | null; satUnitKey?: string | null } | null | undefined,
): { satProductKey: string; satUnitKey: string } | null {
  return de?.satProductKey && de.satUnitKey ? { satProductKey: de.satProductKey, satUnitKey: de.satUnitKey } : null
}

/**
 * La clave y la unidad SAT con que se factura un producto: la suya, si no la de su categoría, si no la del giro. La ÚNICA regla: la usan la
 * factura (`cfdiPayloadBuilder`) y la tienda en línea al decidir qué paquete se vende y qué claves guarda su foto (hz:433063d4:D18).
 */
export function clavesSatDelProducto(
  p: {
    satProductKey: string | null
    satUnitKey: string | null
    categoryDefaultProductKey: string | null
    categoryDefaultUnitKey: string | null
  },
  venueType: VenueType,
): { satProductKey: string; satUnitKey: string } {
  const sector = sectorSatDefaults(venueType)
  return {
    satProductKey: p.satProductKey ?? p.categoryDefaultProductKey ?? sector.productKey,
    satUnitKey: p.satUnitKey ?? p.categoryDefaultUnitKey ?? sector.unitKey,
  }
}

/**
 * Nombres del catálogo c_RegimenFiscal, los MISMOS que el dueño ve al elegirlo en el DASHBOARD
 * (`avoqado-web-dashboard/src/pages/Cfdi/components/receptor-catalog.ts`). Sólo para imprimirlo en el ticket (D3).
 */
const REGIMEN_FISCAL_NOMBRES: Readonly<Record<string, string>> = {
  '601': 'General de Ley Personas Morales',
  '603': 'Personas Morales con Fines no Lucrativos',
  '605': 'Sueldos y Salarios e Ingresos Asimilados a Salarios',
  '606': 'Arrendamiento',
  '607': 'Régimen de Enajenación o Adquisición de Bienes',
  '608': 'Demás ingresos',
  '610': 'Residentes en el Extranjero sin Establecimiento Permanente en México',
  '611': 'Ingresos por Dividendos (socios y accionistas)',
  '612': 'Personas Físicas con Actividades Empresariales y Profesionales',
  '614': 'Ingresos por intereses',
  '615': 'Régimen de los ingresos por obtención de premios',
  '616': 'Sin obligaciones fiscales',
  '620': 'Sociedades Cooperativas de Producción que optan por diferir sus ingresos',
  '621': 'Incorporación Fiscal',
  '622': 'Actividades Agrícolas, Ganaderas, Silvícolas y Pesqueras',
  '623': 'Opcional para Grupos de Sociedades',
  '624': 'Coordinados',
  '625': 'Régimen de las Actividades Empresariales con ingresos a través de Plataformas Tecnológicas',
  '626': 'Régimen Simplificado de Confianza (RESICO)',
}

/**
 * «612 Personas Físicas con …», listo para el ticket (hz:41d22374:D3). Vacía o fuera del catálogo del SAT → null: el emisor
 * sólo exige 3 dígitos al guardarse, y un «999» impreso como régimen sería un dato falso en el comprobante.
 */
export function regimenParaElTicket(clave: string | null | undefined): string | null {
  const c = clave?.trim()
  const nombre = c ? REGIMEN_FISCAL_NOMBRES[c] : undefined
  return nombre ? `${c} ${nombre}` : null
}

/** Shape check only (numeric, 3 digits). Full c_RegimenFiscal validity is the PAC's job at stamp time. */
export function isValidRegimen(code: string): boolean {
  return /^\d{3}$/.test(code)
}

/**
 * Claves de c_FormaPago del SAT que sí dicen con qué se pagó, con el nombre que lee el dueño (los mismos de `tenderTypes.json` del DASHBOARD). '99'
 * (por definir) queda fuera a propósito.
 */
export const NOMBRE_FORMA_SAT: Readonly<Record<string, string>> = {
  '01': 'Efectivo',
  '02': 'Cheque nominativo',
  '03': 'Transferencia electrónica',
  '04': 'Tarjeta de crédito',
  '05': 'Monedero electrónico (vale en tarjeta)',
  '06': 'Dinero electrónico',
  '08': 'Vales de despensa (papel)',
  '12': 'Dación en pago',
  '13': 'Pago por subrogación',
  '14': 'Pago por consignación',
  '15': 'Condonación',
  '17': 'Compensación',
  '23': 'Novación',
  '24': 'Confusión',
  '25': 'Remisión de deuda',
  '26': 'Prescripción o caducidad',
  '27': 'A satisfacción del acreedor',
  '28': 'Tarjeta de débito',
  '29': 'Tarjeta de servicios',
  '30': 'Aplicación de anticipos',
  '31': 'Intermediario de pagos',
}
export const FORMAS_DE_PAGO_SAT = new Set(Object.keys(NOMBRE_FORMA_SAT))
