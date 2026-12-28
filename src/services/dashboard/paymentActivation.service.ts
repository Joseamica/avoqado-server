/**
 * S10 — «Activar cobros»: lo que salió del alta corta y ahora se captura después
 * (spec 2026-09-17 § 4.2).
 *
 * 🔴 LA PIEZA QUE NO SE PUEDE OLVIDAR, y por eso está primero: **`venueAddress` es la ÚNICA
 * captura de la dirección del local que queda en todo el producto** una vez que el alta corta
 * la retira. Las cuatro columnas son nulables, así que nada revienta si falta: simplemente
 * ningún local nacido por el flujo corto tendría dirección jamás, y su ticket saldría sin ella.
 *
 * 🔴 Y la segunda: la CLABE se ESPEJA en `step8_paymentInfo`, que es de donde la lee la revisión
 * de KYC. Hoy la CLABE capturada en V2 no llega nunca a esa revisión — es un defecto existente.
 */
import { EntityType, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { getBankNameFromCLABE, validateCLABE } from '../../utils/clabeValidator'
import { logAction } from './activity-log.service'
import { esSuperadminDeLaSesion } from '../access/rolVigente'
import { esDuenoDeLaOrgEnSuSesion, exigirSesionDePersona, SesionDelPanel } from '../access/duenoDeEstaOrganizacion'
import { auditarAccesoNegado } from './accesoNegado'
import { fusionarV2SetupData } from '../onboarding/onboardingProgress.service'

/** RFC de persona física (13) o moral (12), en mayúsculas. */
const RFC_RE = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/
const CURP_RE = /^[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d$/

export interface PaymentActivationProfileInput {
  entity?: { entityType?: string | null; entitySubType?: string | null; commercialName?: string | null; businessActivity?: string | null }
  identity?: {
    legalFirstName: string
    legalLastName: string
    rfc?: string | null
    curp?: string | null
    birthdate?: string | null
    personalPhone?: string | null
    legalAddress?: string | null
    legalCity?: string | null
    legalState?: string | null
    legalCountry?: string | null
    legalZipCode?: string | null
  }
  /** La dirección del LOCAL (§4.2). Es lo que el alta corta ya no pide. */
  venueAddress?: { address: string; city: string; state: string; zipCode: string; country?: string | null }
  bank?: { clabe: string; accountHolder: string; accountType?: string | null; bankName?: string | null }
}

/**
 * OWNER o ADMIN activo de ESE local, el dueño de su organización, o SUPERADMIN. La misma regla que `venueKyc.service.ts`:
 * no se estrena un nombre de permiso, así que no hay nada que espejear en el dashboard.
 */
export async function assertPaymentActivationAccess(
  venueId: string,
  staffId: string,
  role?: string,
  sesion?: SesionDelPanel,
): Promise<{ organizationId: string }> {
  exigirSesionDePersona(sesion) // la CLABE no se ve ni se cambia desde un aparato (hz:9ec1f8a5:D4)
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true, organizationId: true } })
  if (!venue) throw new NotFoundError('No encontramos este negocio')
  // SUPERADMIN sólo si LO ES en la base (Codex ronda 3).
  if (await esSuperadminDeLaSesion({ userId: staffId, role })) return { organizationId: venue.organizationId }

  const asignacion = await prisma.staffVenue.findFirst({
    where: { venueId, staffId, active: true, staff: { active: true }, role: { in: ['OWNER', 'ADMIN'] } },
    select: { id: true },
  })
  // El dueño de la organización sin ficha en esta sucursal también (hz:34572469:D1).
  if (!asignacion && !(await esDuenoDeLaOrgEnSuSesion({ ...sesion, userId: staffId }, venue.organizationId))) {
    auditarAccesoNegado({
      staffId,
      venueId,
      organizationId: venue.organizationId,
      entity: 'payment-activation',
      reason: 'NOT_OWNER_OR_ADMIN',
    })
    throw new ForbiddenError('Solo el dueño o un administrador de este negocio puede activar los cobros')
  }
  return { organizationId: venue.organizationId }
}

/**
 * El nombre del banco que acompaña a la cuenta.
 *
 * 🔴 POR QUÉ EXISTE: `kycReview.service.ts:227` hace `bankName: paymentInfo?.bankName || null`, y
 * eso es lo que viaja a la hoja de Blumon. Sin este dato, TODO local nacido del alta corta llega a
 * la revisión con el banco vacío — y este endpoint existe justamente para que nada se pierda
 * cuando el alta corta retira los pasos 7 y 8 (§4.2).
 *
 * Dos reglas, en este orden:
 *  1. **Manda lo que escribió la persona.** En el `BankAccountStep` el campo es editable, así que
 *     un nombre tecleado es una corrección deliberada y no se pisa.
 *  2. **Si no mandó nada, se DERIVA de los tres primeros dígitos de la CLABE**, que por
 *     definición de Banxico SON el código del banco. Fuera del catálogo se devuelve `null` y no
 *     el literal `'Unknown'` del utilitario: un hueco es honesto, un texto inventado en inglés
 *     dentro de un documento que lee una persona, no.
 */
function nombreDelBanco(bank: { clabe: string; bankName?: string | null }): string | null {
  const declarado = bank.bankName?.trim()
  if (declarado) return declarado
  const derivado = getBankNameFromCLABE(bank.clabe.replace(/\s/g, ''))
  return derivado === 'Unknown' ? null : derivado
}

/** Enmascara un RFC dejando los 3 primeros y los 3 últimos: `XAXX••••••00X`. */
function enmascararRfc(rfc: string | null): string | null {
  if (!rfc) return null
  if (rfc.length <= 6) return '•'.repeat(rfc.length)
  return `${rfc.slice(0, 3)}${'•'.repeat(rfc.length - 6)}${rfc.slice(-3)}`
}

export async function getPaymentActivation(venueId: string) {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: {
      id: true,
      organizationId: true,
      kycStatus: true,
      entityType: true,
      legalName: true,
      rfc: true,
      address: true,
      city: true,
      state: true,
      zipCode: true,
      idDocumentUrl: true,
      rfcDocumentUrl: true,
      comprobanteDomicilioUrl: true,
      caratulaBancariaUrl: true,
      actaDocumentUrl: true,
      poderLegalUrl: true,
    },
  })
  if (!venue) throw new NotFoundError('No encontramos este negocio')

  const progress = await prisma.onboardingProgress.findUnique({
    where: { organizationId: venue.organizationId },
    select: { v2SetupData: true, step8_paymentInfo: true },
  })
  const v2 = (progress?.v2SetupData ?? {}) as Record<string, Record<string, unknown> | undefined>
  const identidad = (v2.step5 ?? {}) as Record<string, unknown>
  const negocio = (v2.step4 ?? {}) as Record<string, unknown>
  const banco = (v2.step7 ?? (progress?.step8_paymentInfo as Record<string, unknown> | null) ?? {}) as Record<string, unknown>

  const clabe = typeof banco.clabe === 'string' ? banco.clabe : null
  const legalAddressPresent = typeof identidad.legalAddress === 'string' && identidad.legalAddress.trim().length > 0
  const direccionDelLocal = Boolean(venue.address && venue.city && venue.state && venue.zipCode)

  const [terminalsCount, terminalOrder, ecommerce] = await Promise.all([
    // Sólo las de cobro: una tableta con el POS no quita el paso «Compra tu terminal».
    prisma.terminal.count({ where: { venueId, type: { in: ['TPV_ANDROID', 'TPV_IOS'] } } }),
    // La que ya pagó (o mandó su comprobante) y espera sus documentos: sin esto Inicio le ofrecería comprar otra (hz:7ec64f51:D2).
    prisma.terminalOrder.findFirst({
      where: { venueId, paymentStatus: { in: ['PROOF_UPLOADED', 'PAID'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
    // «Cobros en línea listos» = hay un comerciante de ecommerce con su alta COMPLETADA. Es la
    // misma señal que ya usa el checklist del Home del dashboard.
    prisma.ecommerceMerchant.findFirst({ where: { venueId, onboardingStatus: 'COMPLETED' }, select: { id: true } }),
  ])

  // 🔴 Qué significa «completo», y por qué NO incluye los documentos.
  //
  // El checklist del Home tiene dos pasos SEPARADOS: «1 · dirección y datos» (esta pantalla) y
  // «2 · sube tus documentos» (otra pantalla). El paso 1 se palomea con este `complete`. Si aquí
  // se exigieran los documentos, el paso 1 estaría pidiendo lo del paso 2: el negocio llena todo
  // lo que la pantalla le pide, guarda, y el paso sigue en gris sin decirle por qué.
  //
  // Así que esto mide SÓLO lo que se captura aquí — y desde el 18-sep eso es la dirección del
  // LOCAL, porque el RFC, la CURP, el domicilio legal, el tipo de entidad y los datos bancarios
  // dejaron de teclearse: vienen en los documentos que el negocio sube. Los documentos los mide
  // el paso 2 con `kycStatus`, que para eso está.
  const complete = Boolean(direccionDelLocal)

  return {
    kycStatus: venue.kycStatus,
    entityType: venue.entityType,
    profile: {
      entityType: venue.entityType,
      legalName: venue.legalName,
      // 🔴 `businessActivity` NO es `step3.businessType`, y el nombre parecido es la trampa: aquél
      // es el enum `VenueType` que alimenta `Venue.type` (RESTAURANT, BAR…) y escribir texto libre
      // ahí rompería el enum de Prisma. Éste es el GIRO en palabras del dueño («estética canina»,
      // «renta de inflables»), que es lo que el adquirente pide para clasificar el comercio.
      businessActivity: typeof negocio.businessActivity === 'string' ? negocio.businessActivity : null,
      // 🔴 Nunca el RFC entero ni la CLABE entera: esta respuesta la lee el navegador (§7.8).
      rfcMasked: enmascararRfc(venue.rfc),
      curpPresent: typeof identidad.curp === 'string' && identidad.curp.length > 0,
      legalAddressPresent,
      // Lo que «Quién es el responsable» pide HOY: a quién llamarle. La palomita de esa sección se
      // mide con esto, no con el RFC — que ya no se teclea en ninguna pantalla.
      contactPresent: Boolean(
        typeof identidad.legalFirstName === 'string' &&
          identidad.legalFirstName.trim() &&
          typeof identidad.personalPhone === 'string' &&
          identidad.personalPhone.trim(),
      ),
      venueAddressPresent: direccionDelLocal,
      // 🔴 Los valores, no sólo el sí/no: sin esto la pantalla no puede volver a pintar lo que el
      // negocio ya capturó, y quien regresa a su checklist ve los campos en blanco y lo teclea
      // otra vez. No es dato sensible —va impresa en el ticket de cada venta—, al revés que el
      // RFC y la CLABE, que siguen enmascarados justo arriba.
      venueAddress: {
        address: venue.address ?? '',
        city: venue.city ?? '',
        state: venue.state ?? '',
        zipCode: venue.zipCode ?? '',
      },
      clabeLast4: clabe ? clabe.slice(-4) : null,
      bankName: typeof banco.bankName === 'string' ? banco.bankName : null,
      complete,
    },
    documents: {
      required: ['ine', 'rfc', 'comprobanteDomicilio', 'caratulaBancaria'],
      uploaded: [
        venue.idDocumentUrl ? 'ine' : null,
        venue.rfcDocumentUrl ? 'rfc' : null,
        venue.comprobanteDomicilioUrl ? 'comprobanteDomicilio' : null,
        venue.caratulaBancariaUrl ? 'caratulaBancaria' : null,
        venue.actaDocumentUrl ? 'actaConstitutiva' : null,
        venue.poderLegalUrl ? 'poderLegal' : null,
      ].filter((x): x is string => x !== null),
      // 🔴 Los que FALTAN, por nombre. Sin esto la pantalla sólo puede decir «te faltan
      // documentos» y el negocio tiene que adivinar cuál de los cuatro. Se calcula sobre los
      // obligatorios; el acta y el poder son de persona moral y no entran aquí.
      missing: [
        venue.idDocumentUrl ? null : 'ine',
        venue.rfcDocumentUrl ? null : 'rfc',
        venue.comprobanteDomicilioUrl ? null : 'comprobanteDomicilio',
        venue.caratulaBancariaUrl ? null : 'caratulaBancaria',
      ].filter((x): x is string => x !== null),
    },
    terminalsCount,
    terminalOrderId: terminalOrder?.id ?? null,
    onlinePaymentsConnected: Boolean(ecommerce),
  }
}

export async function updatePaymentActivationProfile(
  venueId: string,
  organizationId: string,
  input: PaymentActivationProfileInput,
  staffId: string,
) {
  const secciones: string[] = []

  // ---- Validación, toda ANTES de escribir nada ----
  if (input.entity) {
    // 🔴 `entityType` es OPCIONAL desde el 18-sep: la pantalla dejó de preguntarlo porque viene en
    // la constancia de situación fiscal que el negocio ya sube. Sigue validándose cuando SÍ llega
    // (el alta lo manda), pero su ausencia no puede impedir guardar el giro — y sobre todo no
    // puede escribir `undefined` encima del que el negocio ya tenía.
    if (input.entity.entityType != null && !Object.values(EntityType).includes(input.entity.entityType as EntityType)) {
      throw new BadRequestError('El tipo de persona no es válido', 'INVALID_ENTITY_TYPE')
    }
    secciones.push('entity')
  }
  if (input.identity) {
    const rfc = input.identity.rfc?.trim().toUpperCase()
    if (rfc && !RFC_RE.test(rfc)) throw new BadRequestError('El RFC no tiene un formato válido', 'INVALID_RFC')
    const curp = input.identity.curp?.trim().toUpperCase()
    if (curp && !CURP_RE.test(curp)) throw new BadRequestError('La CURP no tiene un formato válido', 'INVALID_CURP')
    secciones.push('identity')
  }
  if (input.venueAddress) {
    const { address, city, state, zipCode } = input.venueAddress
    if (!address?.trim() || !city?.trim() || !state?.trim() || !zipCode?.trim()) {
      throw new BadRequestError('La dirección del negocio necesita calle, ciudad, estado y código postal', 'INVALID_VENUE_ADDRESS')
    }
    secciones.push('venueAddress')
  }
  if (input.bank) {
    // 🔴 `validateCLABE` comprueba el DÍGITO VERIFICADOR, no sólo el largo: una CLABE con un
    // dedazo pasa cualquier `length === 18` y el depósito se pierde.
    // ⚠️ `validateCLABE` devuelve un BOOLEANO, no un objeto `{isValid}`. Escribirlo como objeto
    // compila (un booleano no tiene `.isValid`, pero TypeScript lo deja pasar en un `!r.isValid`
    // sobre `any`) y rechaza TODA CLABE, incluidas las buenas. Lo cazó la prueba de esta misma
    // tanda con una CLABE válida de verdad.
    if (!validateCLABE(input.bank.clabe)) {
      throw new BadRequestError('La CLABE no es válida: revisa el número', 'INVALID_CLABE')
    }
    if (!input.bank.accountHolder?.trim()) throw new BadRequestError('Falta el titular de la cuenta', 'INVALID_ACCOUNT_HOLDER')
    secciones.push('bank')
  }
  if (secciones.length === 0) throw new BadRequestError('No mandaste nada que guardar', 'NOTHING_TO_UPDATE')

  const progress = await prisma.onboardingProgress.findUnique({
    where: { organizationId },
    select: { step8_paymentInfo: true },
  })

  // 🔴 Se FUSIONA por sección y NO se tocan `currentStep` ni `completedSteps`: este checklist
  // vive DESPUÉS del alta, y mover el puntero del asistente mandaría a alguien que ya terminó
  // de vuelta a una pantalla del alta. La fusión la hace Postgres en una sentencia (`fusionarV2SetupData`):
  // reescribir el formulario leído antes borraba lo que otra escritura guardó en medio (20-oct).
  const secciones2: Record<string, Record<string, unknown>> = {}
  if (input.entity) secciones2.step4 = { ...input.entity }
  if (input.identity) secciones2.step5 = { ...input.identity }
  if (input.bank) secciones2.step7 = { ...input.bank, bankName: nombreDelBanco(input.bank) }

  const bancoActual = (progress?.step8_paymentInfo ?? {}) as Record<string, unknown>

  await prisma.$transaction(async tx => {
    if (input.entity || input.identity || input.venueAddress) {
      const data: Prisma.VenueUpdateInput = {}
      if (input.entity?.entityType) data.entityType = input.entity.entityType as EntityType
      if (input.identity) {
        if (input.identity.rfc) data.rfc = input.identity.rfc.trim().toUpperCase()
        // La misma regla del alta: el nombre comercial manda, y si no hay, nombre + apellidos.
        const legal = input.entity?.commercialName?.trim() || `${input.identity.legalFirstName} ${input.identity.legalLastName}`.trim()
        if (legal) data.legalName = legal
      }
      if (input.venueAddress) {
        data.address = input.venueAddress.address.trim()
        data.city = input.venueAddress.city.trim()
        data.state = input.venueAddress.state.trim()
        data.zipCode = input.venueAddress.zipCode.trim()
      }
      if (Object.keys(data).length > 0) await tx.venue.update({ where: { id: venueId }, data })
    }

    // 🔴 Una organización hecha a mano o vieja NO tiene fila de alta (hz:5c80eb2d:D1). La dirección vive en `Venue` y no la
    // necesita: la fusión toca 0 filas y se sigue. Lo demás vive en la fila de alta, y crearla aquí la haría pasar por un
    // alta a medias (CRM 🟠, campañas): se rechaza claro y la transacción no deja nada.
    // ponytail: ninguna pantalla manda razón social, identidad ni CLABE desde el 18-sep (se leen de los documentos); si una
    // vuelve a mandarlos, decidir dónde viven para una organización sin alta antes de quitar este 409.
    const filasDeAlta = await fusionarV2SetupData(tx, organizationId, {}, secciones2)
    if (filasDeAlta === 0 && Object.keys(secciones2).length > 0) {
      throw new ConflictError(
        'Este negocio no tiene registro de alta. Guarda la dirección y sube tus documentos: de ahí leemos tus datos fiscales y bancarios.',
        'ONBOARDING_RECORD_MISSING',
      )
    }
    if (input.bank) {
      await tx.onboardingProgress.update({
        where: { organizationId },
        data: {
          // 🔴 EL ESPEJO. `step8_paymentInfo` es lo que lee la revisión de KYC; sin esta línea, la
          // CLABE capturada aquí no llega nunca a quien la necesita para dar de alta la cuenta.
          step8_paymentInfo: {
            ...bancoActual,
            clabe: input.bank.clabe,
            accountHolder: input.bank.accountHolder,
            // 🔴 SIEMPRE se escribe, incluso `null`: este espejo describe la cuenta de HOY.
            // Dejar el banco anterior cuando la CLABE cambió le pondría al revisor el nombre
            // de OTRO banco encima de la cuenta nueva, que es peor que un hueco.
            bankName: nombreDelBanco(input.bank),
            ...(input.bank.accountType ? { accountType: input.bank.accountType } : {}),
          } as Prisma.InputJsonValue,
        },
      })
    }
  })

  // 🔴 La bitácora registra QUÉ SECCIONES se tocaron, nunca los valores: son datos fiscales.
  await logAction({
    staffId,
    venueId,
    organizationId,
    action: 'PAYMENT_ACTIVATION_PROFILE_UPDATED',
    entity: 'Venue',
    entityId: venueId,
    data: { sections: secciones },
  })

  return getPaymentActivation(venueId)
}
