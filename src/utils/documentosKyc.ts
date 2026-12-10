/**
 * Ligas a los documentos del KYC de una sucursal (INE, carátula bancaria, acta…) (hz:9ec1f8a5:D2).
 *
 * La carga deja el archivo público: quien tiene la liga lo abre. Por eso nunca salen en una respuesta por default
 * (omit global en `prismaClient.ts`). Quien las necesita las pide con `omit: CON_DOCUMENTOS_KYC`:
 * la revisión del superadmin, «Enviar a revisión» y la ficha de la sucursal cuando la abre su dueño o un
 * administrador (`puedeVerDocumentosKyc`).
 */
export const DOCUMENTOS_KYC = [
  'taxDocumentUrl',
  'idDocumentUrl',
  'actaDocumentUrl',
  'rfcDocumentUrl',
  'comprobanteDomicilioUrl',
  'caratulaBancariaUrl',
  'poderLegalUrl',
] as const

type CampoKyc = (typeof DOCUMENTOS_KYC)[number]

export const SIN_DOCUMENTOS_KYC = Object.fromEntries(DOCUMENTOS_KYC.map(c => [c, true])) as Record<CampoKyc, true>
export const CON_DOCUMENTOS_KYC = Object.fromEntries(DOCUMENTOS_KYC.map(c => [c, false])) as Record<CampoKyc, false>
