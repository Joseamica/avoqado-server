// src/services/fiscal/cfdiValidation.ts
import { CsdStatus } from '@prisma/client'
import { CfdiItemInput, ReceptorValidationResult } from './providers/fiscal-provider.interface'

export interface PreStampInput {
  csdStatus: CsdStatus
  /** hz:b0c28cec:D3 (Codex r3 #1): nadie pasa el CSD a `EXPIRED` al vencer; con la fecha pasada no se manda al PAC. */
  csdExpiresAt?: Date | null
  formaPago: string
  receptor: { rfc: string; razonSocial: string; regimenFiscal: string; codigoPostal: string; usoCfdi: string }
  items: CfdiItemInput[]
  expectedSubtotalCents: number
  expectedTaxCents: number
  expectedTotalCents: number
  /** True only for the month-end global CFDI (Flow C). Individual issuance (Flow B/A) must pass false or omit. */
  isGlobal?: boolean
  /**
   * C2 · Tarea 8: true sólo para una nota de crédito (egreso) RELACIONADA con una factura global (relación 01 con el UUID de la global): su
   * receptor es el mismo Público en General de la global (Guía de llenado, ejemplo del SAT; medido en el sandbox, T1 de C2).
   */
  relacionadaConGlobal?: boolean
  /** La venta es de un encargo: sus renglones no están en el menú, y su clave SAT se pone en Configuración › Encargos. */
  esEncargo?: boolean
}

const RFC_RE = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i

export const SIN_CONCEPTOS = 'El CFDI no tiene conceptos.'

/** Pure, deterministic pre-timbrado validation. Returns Spanish reasons (shown to staff/customer). */
export function validateBeforeStamp(input: PreStampInput): ReceptorValidationResult {
  const reasons: string[] = []

  // Emisor CSD must be live
  if (input.csdStatus !== 'ACTIVE') reasons.push('El sello digital (CSD) del emisor no está activo. No se puede facturar.')
  else if (input.csdExpiresAt && input.csdExpiresAt.getTime() <= Date.now())
    reasons.push('El sello digital (CSD) del emisor ya venció. Sube el CSD vigente para facturar.')

  // Receptor
  if (!RFC_RE.test(input.receptor.rfc)) reasons.push('El RFC del receptor no tiene un formato válido.')
  // XAXX010101000 "Público en General" is ONLY valid on the global CFDI (Flow C), never on an individual invoice.
  // C2 · Tarea 8: ni en una nota de crédito individual; SÓLO en la nota relacionada con una global (su receptor es el de la global).
  if (!input.isGlobal && !input.relacionadaConGlobal && input.receptor.rfc?.toUpperCase() === 'XAXX010101000') {
    reasons.push('El RFC "Público en General" (XAXX010101000) solo es válido en la factura global, no en una factura individual.')
  }
  if (!/^\d{5}$/.test(input.receptor.codigoPostal)) reasons.push('El código postal del receptor debe tener 5 dígitos.')
  if (!input.receptor.razonSocial?.trim()) reasons.push('La razón social del receptor es obligatoria.')
  if (!/^\d{3}$/.test(input.receptor.regimenFiscal)) reasons.push('El régimen fiscal del receptor no es válido.')
  if (!input.receptor.usoCfdi?.trim()) reasons.push('Falta el Uso del CFDI.')

  // FormaPago resolved
  if (!input.formaPago || input.formaPago === '99') reasons.push('La forma de pago no está definida para este CFDI.')

  // Conceptos
  if (input.items.length === 0) reasons.push(SIN_CONCEPTOS)
  input.items.forEach((it, i) => {
    const n = i + 1
    if (!it.satProductKey?.trim()) reasons.push(`Concepto ${n} ("${it.description}") sin clave de producto SAT (ClaveProdServ).`)
    if (!it.satUnitKey?.trim()) reasons.push(`Concepto ${n} ("${it.description}") sin clave de unidad SAT (ClaveUnidad).`)
    const hasTraslado = it.taxes.some(t => !t.withholding)
    if (it.objetoImp === '02' && !hasTraslado)
      reasons.push(`Concepto ${n}: ObjetoImp 02 (sí objeto de impuesto) pero sin impuesto trasladado.`)
    if (it.objetoImp === '01' && it.taxes.length > 0)
      reasons.push(`Concepto ${n}: ObjetoImp 01 (no objeto de impuesto) no debe llevar impuestos.`)
    // hz:0f68e878:D2: con IVA 8 % (frontera) el SAT exige una clave con la marca «Estímulo Franja Fronteriza» y rechaza 01010101
    // (CFDI40999) salvo con Público en General, o sea en la global o en su nota.
    const ochoPorCiento = it.taxes.some(t => !t.withholding && t.type === 'IVA' && t.factor === 'Tasa' && Math.abs(t.rate - 0.08) < 1e-9)
    if (ochoPorCiento && it.satProductKey?.trim() === '01010101' && !input.isGlobal && !input.relacionadaConGlobal)
      reasons.push(
        `Concepto ${n} ("${it.description}") lleva IVA 8 % (frontera) con la clave genérica del SAT (01010101), que el SAT sólo acepta en la factura global. Ponle su clave de producto SAT en ${input.esEncargo ? 'Configuración › Encargos' : 'el menú'} y vuelve a facturar.`,
      )
  })

  // Money cuadra al centavo (integer cents): subtotal + tax = total
  if (input.expectedSubtotalCents + input.expectedTaxCents !== input.expectedTotalCents) {
    reasons.push('Los importes no cuadran al centavo (subtotal + impuestos ≠ total).')
  }

  return { valid: reasons.length === 0, reasons }
}
