// Reconoce ÚNICAMENTE la consulta con que el outbox relee su pago fuente
// (`paymentEffects.service.ts:22-26`): id + venueId + status COMPLETED, y un select que pide
// SOLO orderId (más la marca de tarjetas de regalo de B6, `order.items` con `giftCardId`, y el
// `tenderType.systemKind` del cobro, que dice si es crédito de cambio).
// Ser preciso importa: un reflejo laxo intercepta búsquedas legítimas del
// servicio y le cambia el comportamiento, que sería peor que el fallo que viene a evitar.
const esConsultaDelOutbox = (a: any) =>
  a?.where?.status === 'COMPLETED' &&
  typeof a?.where?.id === 'string' &&
  'venueId' in (a?.where ?? {}) &&
  Object.keys(a?.select ?? {}).every(
    (k: string) =>
      k === 'orderId' ||
      (k === 'order' && !!a.select.order?.select?.items?.where?.giftCardId) ||
      (k === 'tenderType' && a.select.tenderType?.select?.systemKind === true),
  ) &&
  a?.select?.orderId === true
// tests/__helpers__/setup.ts
import { vaciarLlavesDeEnvio } from './sinLlavesDeEnvio'

// This file is executed once per test file after the test framework is setup
// but before the tests are run.

// Set test timeout to 30 seconds to prevent timeout issues
jest.setTimeout(30000)

// Nunca mandar correo ni WhatsApp de verdad desde una prueba unitaria (hz:a5e98202:D1): el .env de la Mac trae las llaves reales y
// @prisma/client lo relee al cargarse. Una prueba que necesite el envío pone su propia llave falsa dentro de la prueba.
vaciarLlavesDeEnvio()

// Set required environment variables for tests
process.env.NODE_ENV = 'test'
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret'
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret'
process.env.SESSION_SECRET = 'test-session-secret'
process.env.COOKIE_SECRET = 'test-cookie-secret'
// OTP_PEPPER is REQUIRED (min 16 chars) in src/config/env.ts — peppers WhatsApp/email
// login OTP hashes. Without it here, CI (no .env file) fails env validation and env.ts
// calls process.exit(1) at import time, crashing Jest workers → "Jest worker encountered
// N child process exceptions, exceeding retry limit". Locally it passes because .env has it.
process.env.OTP_PEPPER = 'test-otp-pepper-secret-1234567890'
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test'
process.env.RABBITMQ_URL = 'amqp://test:test@localhost:5672'
// Parte A (sesiones revocables) — Task 9: cifra el sucesor del refresh token durante la
// ventana de retransmisión de 60 s (successorCrypto.ts). Debe ser hex de 32 bytes (64
// chars) para pasar el validador de env.ts, igual que GOOGLE_CALENDAR_TOKEN_KEY abajo.
process.env.SESSION_SUCCESSOR_ENC_KEY = process.env.SESSION_SUCCESSOR_ENC_KEY || 'b'.repeat(64)
// Stripe key must be set before any service module imports — TokenBudgetService
// instantiates its Stripe client in the constructor (singleton), and tests rely
// on jest.mock('stripe') hooking that constructor. Without this, CI (which has
// no STRIPE_SECRET_KEY) skips Stripe init and chargeOverage returns 'no_stripe'.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_dummy_for_jest'

// OpenAI key must be set before any service module imports — AssistantDashboardService
// builds its OpenAI client in the constructor and is exported as a module-load singleton
// (`export default new AssistantDashboardService()`), reached transitively by importing
// dashboard.routes (e.g. route-permission tests). Without this, CI (no .env file) throws
// "OPENAI_API_KEY is required" at import time and the whole suite fails to run. Locally it
// passes because .env has it. The dummy is never used for a real call in unit tests.
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-test-dummy-for-jest'

// Google Calendar Sync (Phase 1) — services that read these at module-load time
// need deterministic test values BEFORE any import. The token key must be 32-byte
// hex (64 chars) to satisfy GoogleCalendarTokenEncryption's getKey() validator.
process.env.GOOGLE_CALENDAR_TOKEN_KEY = process.env.GOOGLE_CALENDAR_TOKEN_KEY || 'a'.repeat(64)
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || 'test-oauth-state-secret'
process.env.GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || 'test-google-oauth-client-id'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET || 'test-google-oauth-client-secret'
process.env.GOOGLE_OAUTH_REDIRECT_URI =
  process.env.GOOGLE_OAUTH_REDIRECT_URI || 'http://localhost:4000/api/v1/google-calendar/oauth/callback'
process.env.GOOGLE_CALENDAR_WEBHOOK_BASE = process.env.GOOGLE_CALENDAR_WEBHOOK_BASE || 'http://localhost:4000'

// Mercado Pago — services that read these at module-load time (Brick OAuth,
// token encryption, webhook signing) need deterministic test values BEFORE any
// import. Token key must be 32-byte hex (64 chars) to satisfy createTokenCipher.
process.env.MP_CLIENT_ID = process.env.MP_CLIENT_ID || 'test-mp-client-id'
process.env.MP_CLIENT_SECRET = process.env.MP_CLIENT_SECRET || 'test-mp-client-secret'
process.env.MP_REDIRECT_URI = process.env.MP_REDIRECT_URI || 'http://localhost:3000/api/v1/integrations/mercadopago/oauth/callback'
process.env.MP_WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET || 'test-mp-webhook-secret'
process.env.MP_PUBLIC_KEY_TEST = process.env.MP_PUBLIC_KEY_TEST || 'TEST-pk-test'
process.env.MP_ACCESS_TOKEN_TEST = process.env.MP_ACCESS_TOKEN_TEST || 'TEST-at-test'
process.env.MERCADO_PAGO_TOKEN_KEY =
  process.env.MERCADO_PAGO_TOKEN_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
process.env.AGGREGATOR_TOKEN_KEY = process.env.AGGREGATOR_TOKEN_KEY || 'b'.repeat(64)
// Tarjetas de regalo: llaves de prueba deterministas (hex de 32 bytes) ANTES de cualquier import.
process.env.GIFT_CARD_CODE_KEY = process.env.GIFT_CARD_CODE_KEY || 'c'.repeat(64)
process.env.GIFT_CARD_HMAC_KEY = process.env.GIFT_CARD_HMAC_KEY || 'd'.repeat(64)
process.env.TOTALPASS_PARTNER_API_KEY = process.env.TOTALPASS_PARTNER_API_KEY || 'partner-test-key'
process.env.MP_API_BASE_URL = process.env.MP_API_BASE_URL || 'https://api.mercadopago.com'
process.env.MP_AUTH_BASE_URL = process.env.MP_AUTH_BASE_URL || 'https://auth.mercadopago.com.mx'

// Deliverect (delivery channels) — deliverect.client.ts builds its axios instance
// and reads client-credentials at module-load time, before any test import.
process.env.DELIVERECT_API_URL = process.env.DELIVERECT_API_URL || 'https://api.staging.deliverect.com'
process.env.DELIVERECT_CLIENT_ID = process.env.DELIVERECT_CLIENT_ID || 'test-deliverect-client-id'
process.env.DELIVERECT_CLIENT_SECRET = process.env.DELIVERECT_CLIENT_SECRET || 'test-deliverect-client-secret'

// Comprehensive Prisma Mock Setup
const createMockModel = () => ({
  findUnique: jest.fn(),
  findUniqueOrThrow: jest.fn(),
  findFirst: jest.fn(),
  findFirstOrThrow: jest.fn(),
  findMany: jest.fn(),
  create: jest.fn(),
  createMany: jest.fn(),
  createManyAndReturn: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
  updateManyAndReturn: jest.fn(),
  upsert: jest.fn(),
  delete: jest.fn(),
  deleteMany: jest.fn(),
  count: jest.fn(),
  aggregate: jest.fn(),
  groupBy: jest.fn(),
})

const prismaMock: any = {
  $queryRaw: jest.fn(),
  $queryRawUnsafe: jest.fn().mockResolvedValue([]), // lo de los encargos (`encargosPorCubeta`): por default, ninguno
  // La comisión del cobro se encola bajo un SAVEPOINT para que su fallo NO tumbe el dinero ya
  // capturado (`paymentEffects.service.ts:177`). Los tests que pasan este mock como `tx` lo
  // necesitan; sin él, el TypeError sustituye a la aserción real.
  $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  $executeRaw: jest.fn().mockResolvedValue(0),
  documentRequest: createMockModel(),
  documentRequestFile: createMockModel(),
  documentRequestDelivery: createMockModel(),
  documentRequestSubmission: createMockModel(),
  documentRequestSubmissionFile: createMockModel(),
  documentRequestVenueLink: createMockModel(),
  staff: createMockModel(),
  venue: createMockModel(),
  venueRolePermission: createMockModel(),
  permissionOverride: createMockModel(),
  notification: createMockModel(),
  exportRun: createMockModel(),
  notificationPreference: createMockModel(),
  notificationTemplate: createMockModel(),
  staffVenue: createMockModel(),
  // Parte A (sesiones revocables) — Task 6: el login móvil (password y passkey) ahora
  // crea una Session ANTES de emitir tokens. Sin esta entrada, cualquier test que ejercite
  // loginWithEmail/verifyPasskeyAssertion sin conocer la Session revienta con "Cannot read
  // properties of undefined (reading 'create')" — misma clase de bug que venueFeature.findMany
  // más abajo. staffPasskey es lo que verifyPasskeyAssertion consulta para resolver la credencial.
  session: createMockModel(),
  // Parte A (sesiones revocables) — Task 10: el login (password y passkey) ahora emite el
  // PRIMER RefreshGrant justo después de crear la Session (issueGrant → prisma.refreshGrant
  // .create). Sin esta entrada, cualquier test que ejercite loginWithEmail/
  // verifyPasskeyAssertion sin conocer los grants revienta con "Cannot read properties of
  // undefined (reading 'create')" — misma clase de bug que session arriba.
  refreshGrant: createMockModel(),
  // Outbox de efectos del cobro (Task 5) — `recordOrderPayment` encola RECEIPT/REVIEW/REFERRAL/
  // COMMISSION DENTRO de la transacción financiera (`paymentEffects.service.ts:28`). Sin esta
  // entrada, cualquier test que ejercite un cobro revienta con "Cannot read properties of
  // undefined (reading 'createMany')" — la MISMA clase de fallo que `session` y `refreshGrant`
  // arriba, y la tercera vez que muerde. Un `tx` armado a mano tiene que declararla aparte.
  paymentEffect: createMockModel(),
  staffPasskey: createMockModel(),
  chatTrainingData: createMockModel(),
  chatFeedback: createMockModel(),
  learnedPatterns: createMockModel(),
  area: createMockModel(),
  order: createMockModel(),
  orderItem: createMockModel(),
  orderKeyRelease: createMockModel(), // D9: llaves de «Pagar después» cerradas
  // 🔴 Sin esta entrada, `awardLoyaltyForPaidOrder` (services/shared/loyaltyOnPaidOrder.ts:84)
  // revienta con "Cannot read properties of undefined (reading 'findMany')", entra por su
  // catch y guarda `loyaltyLastError` — o sea que el camino de lealtad del cobro en efectivo
  // móvil, el que se cerró el 2026-09-01 porque el sello no subía en el Sunmi de Testarudo,
  // NUNCA se ejercitaba: sus pruebas pasaban sin tocar la lógica que dicen cuidar.
  // El `?? []` de ese archivo no alcanza: protege de un findMany que devuelve undefined,
  // no de un modelo ausente, que falla un paso antes al leer `.findMany`.
  orderCustomer: createMockModel(),
  promotion: createMockModel(),
  promotionGroup: createMockModel(),
  promotionOption: createMockModel(),
  orderPromotion: createMockModel(),
  deliveryChannelLink: createMockModel(),
  deliveryConnectIntent: createMockModel(),
  kdsOrder: createMockModel(),
  kdsOrderItem: createMockModel(),
  printStation: createMockModel(),
  printGateway: createMockModel(),
  printer: createMockModel(),
  deliveryOrderEvent: createMockModel(),
  deliveryActivationRequest: createMockModel(),
  payment: createMockModel(),
  terminalPaymentRequest: createMockModel(),
  // S1 (checkpoint 1 del webhook, 13-sep): vínculo intento → solicitud; lo consulta el webhook y el arbitraje.
  terminalPaymentAttemptLink: createMockModel(),
  // «Ninguna terminal muerta» (22-sep): sin esta entrada, la consulta S6 de un cobro LOCAL ejecuta `.findFirst` sobre
  // `undefined` y el controlador convierte ese TypeError en un 500 (Codex P2-7).
  terminalAttemptResolution: createMockModel(),
  providerEventLog: createMockModel(),
  paymentAllocation: createMockModel(),
  posCommand: createMockModel(),
  shift: createMockModel(),
  tpvShiftOperation: createMockModel(),
  // El cajón físico: `getShiftById` lo consulta desde `resolveShiftCashDrawer`
  // (unificación de caja, fase 5). Este mock ENUMERA los modelos, así que un modelo
  // nuevo no falla donde se agregó — falla en cualquier suite vecina que llame al
  // servicio, con un `Cannot read properties of undefined`.
  cashDrawerSession: createMockModel(),
  cashDrawerEvent: createMockModel(),
  // Varias cajas (hz:de3ca3e4:D1): las cajas extra de la sucursal.
  cashRegister: createMockModel(),
  // Máquina de efectivo (fase 1a): el cierre por folio y sus incidencias durables.
  cashMachineClose: createMockModel(),
  cashMachineIncident: createMockModel(),
  // R4-3: qué PC (Terminal) controla qué máquina; la credencial sólo como hash.
  cashMachineBinding: createMockModel(),
  // Rediseño r3: lo que congela el primer mensaje de un folio y cada observación física distinta.
  cashMachineFolio: createMockModel(),
  cashMachineObservation: createMockModel(),
  product: createMockModel(),
  productGroup: createMockModel(),
  productGroupOption: createMockModel(),
  productGroupOptionValue: createMockModel(),
  productGroupModifierGroup: createMockModel(),
  productVariantValue: createMockModel(),
  // Biblioteca de opciones del POS (product-option.mobile.service).
  productOption: createMockModel(),
  productOptionValue: createMockModel(),
  // IVA por producto (plan 1): `createProduct`/`updateProduct` consultan este modelo para
  // saber si el flag está encendido ANTES de escribir `ivaTratamiento` (normalizarIvaDeProducto).
  // Sin esta entrada, cualquier test que ejercite esos escritores revienta con "Cannot read
  // properties of undefined (reading 'count')" — misma clase de bug que los demás de esta lista.
  venueIvaPorProducto: createMockModel(),
  menu: createMockModel(),
  menuCategory: createMockModel(),
  menuCategoryAssignment: createMockModel(),
  organization: createMockModel(),
  review: createMockModel(),
  digitalReceipt: createMockModel(),
  venueTransaction: createMockModel(),
  billV2: createMockModel(),
  // Stripe-related models
  feature: createMockModel(),
  // `fields`: el aviso de la prueba regalada compara columna contra columna (`freeTrialNoticeFor` ≠ `endDate`).
  venueFeature: Object.assign(createMockModel(), { fields: { endDate: { name: 'endDate' } } }),
  capabilityGrant: createMockModel(),
  contratoLocal: createMockModel(),
  toqueDeFuncionCerrada: createMockModel(),
  avisoDelPlan: createMockModel(),
  cobroAlVencer: createMockModel(),
  intentoDePago: createMockModel(),
  hybridCampaign: createMockModel(),
  hybridPurchase: createMockModel(),
  hybridContract: createMockModel(),
  hybridBillingOperation: createMockModel(),
  hybridRedemption: createMockModel(),
  hybridPaymentPeriod: createMockModel(),
  hybridCreditAllocation: createMockModel(),

  hybridOfferPublication: createMockModel(),
  billingObligationConflict: createMockModel(),
  webhookEvent: createMockModel(),
  // Platform billing CFDI (Avoqado factura a sus propios clientes)
  platformEmisor: createMockModel(),
  billingTaxProfile: createMockModel(),
  // `fields`: «Por cobrar» cuenta las PPD sin liquidar comparando columna contra columna (`amountPaidCents < totalCents`).
  platformCfdi: Object.assign(createMockModel(), { fields: { totalCents: { name: 'totalCents' } } }),
  // «Por cobrar» (recordatorios manuales de cobro con factura, SUPERADMIN)
  platformCharge: createMockModel(),
  platformChargeOccurrence: createMockModel(),
  platformChargeDigest: createMockModel(),
  // Planes editables B3: el aviso de cada mañana con las altas a medias (un renglón por día y destinatario).
  avisoAltasAMedias: createMockModel(),
  // Planes editables B1 (Task 9): los destinatarios de los avisos internos (`avisosDelAltaCorreos`) los lee `estadoDeLaOferta`.
  // Sin renglón (`findUnique` → undefined) la lista es [].
  platformSettings: createMockModel(),
  posAppVersionPolicy: createMockModel(),
  // Actualizador del POS (r7): la política crea y archiva sus avisos de actualizar como anuncios de plataforma. Las entregas
  // están para que una prueba pueda afirmar que NUNCA se crean (las pruebas de anuncios usan su propio `jest.mock`).
  platformAnnouncement: createMockModel(),
  platformAnnouncementDelivery: createMockModel(),
  // Token budget models
  chatbotTokenBudget: createMockModel(),
  tokenUsageRecord: createMockModel(),
  tokenPurchase: createMockModel(),
  // Customer & Loyalty models
  customer: createMockModel(),
  // Global consumer identity + passwordless OTP login
  consumer: createMockModel(),
  otpChallenge: createMockModel(),
  customerGroup: createMockModel(),
  customerOrderMetric: createMockModel(),
  loyaltyConfig: createMockModel(),
  loyaltyTransaction: createMockModel(),
  loyaltyPromotion: createMockModel(),
  loyaltyPromotionUse: createMockModel(),
  walletPass: createMockModel(),
  walletPassOutbox: createMockModel(),
  receiptLayout: createMockModel(),
  // Pantalla del cliente (F0-A). Sin estas entradas, cualquier prueba unitaria o HTTP que toque el diseño o sus
  // activos muere con TypeError, y la ruta HTTP responde 500 en vez de su código real.
  customerDisplayDesign: createMockModel(),
  customerDisplayAsset: createMockModel(),
  walletCardDesign: createMockModel(),
  walletPassRegistration: createMockModel(),
  stampCard: createMockModel(),
  stampEvent: createMockModel(),
  stampReward: createMockModel(),
  posSyncIntent: createMockModel(),
  // Discount & Coupon models
  discount: createMockModel(),
  couponCode: createMockModel(),
  couponRedemption: createMockModel(),
  customerDiscount: createMockModel(),
  orderDiscount: createMockModel(),
  // Order-level service charges (cobros por servicio) — MANUAL: without this
  // entry, `prisma.orderServiceCharge` is undefined and mergeOrders/split/
  // recalculateOrderTotals (which all read/write it) throw.
  orderServiceCharge: createMockModel(),
  // T-S (hz:cf2c4372:D4): separar una cuenta guarda aquí su desenlace.
  separacionDeCuenta: createMockModel(),
  // Upsell "¿Algo más?" — este registro es MANUAL: sin la entrada aquí,
  // `prisma.upsellRule` es undefined y cualquier test que lo toque truena.
  // hz:2d85d6fc:D27: un descuento a mano en un producto pregunta si venía de una sugerencia; por default, ninguna.
  upsellRule: { ...createMockModel(), groupBy: jest.fn().mockResolvedValue([]) },
  upsellImpression: createMockModel(),
  upsellAcceptance: createMockModel(),
  upsellAiRun: createMockModel(),
  // Referral Program — configurable tier rewards (grant + unlock tables)
  referral: createMockModel(),
  referralProgramConfig: createMockModel(),
  referralTierReward: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findUnique: jest.fn(),
  },
  // 🔴 Parte de `createMockModel()` y sólo DESPUÉS fija sus defaults. Escrito a mano enumeraba
  // 7 operaciones y le faltaba `deleteMany`, así que la limpieza de demos —que borra estas
  // filas antes del venue— reventaba con un TypeError tres capas abajo, en una suite que no
  // habla de referidos. Es la trampa de [[mock-de-modulo-con-lista-fija]]: lo que el doble
  // ENUMERA se rompe en cuanto producción usa una operación más.
  referralRewardGrant: {
    ...createMockModel(),
    findMany: jest.fn().mockResolvedValue([]),
    createMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  referralTierUnlock: { createMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn(), delete: jest.fn() },
  // Venue Role Config (custom role display names)
  venueRoleConfig: createMockModel(),
  // Invitation and StaffOrganization models
  invitation: createMockModel(),
  staffOrganization: createMockModel(),
  // Modifier Inventory Analytics models
  modifier: createMockModel(),
  modifierGroup: createMockModel(),
  productModifierGroup: createMockModel(),
  orderItemModifier: createMockModel(),
  rawMaterial: createMockModel(),
  reservationModifier: createMockModel(),
  // Inventory models (QUANTITY method)
  inventory: createMockModel(),
  inventoryMovement: createMockModel(),
  inventoryWasteReport: createMockModel(), // Folio de merma
  inventoryPosting: createMockModel(),
  inventoryPostingLine: createMockModel(),
  // Stock counts (conteo de existencias)
  stockCount: createMockModel(),
  stockCountItem: createMockModel(),
  // Recipe models (RECIPE method)
  recipe: createMockModel(),
  recipeLine: createMockModel(),
  stockBatch: createMockModel(),
  valuationSwitch: createMockModel(), // Interruptor y marca de la carga de «lotes con importe» (hz:77bc0e80:D41)
  rawMaterialMovement: createMockModel(),
  lowStockAlert: createMockModel(),
  rawMaterialPresentation: createMockModel(), // Presentaciones de compra/salida (caja, cono, kilo)
  // Compras (un modelo sin registrar aquí revienta con "Cannot read properties of undefined")
  supplier: createMockModel(),
  purchaseOrder: createMockModel(),
  purchaseOrderDispatch: createMockModel(),
  // Cada correo de una orden es una fila (hz:99a60f18:D1): sin ella no sale. Por default, ninguno todavía y se guarda lo que llegue.
  purchaseOrderEmail: {
    ...createMockModel(),
    findFirst: jest.fn().mockResolvedValue(null),
    aggregate: jest.fn().mockResolvedValue({ _max: { revision: null } }),
    create: jest.fn(async ({ data }: any) => ({ id: 'correo-1', attempts: 1, status: 'SENDING', ...data })),
    findUniqueOrThrow: jest.fn(async ({ where }: any) => ({ id: where.id, attempts: 1, status: 'SENDING' })),
    update: jest.fn(async ({ where, data }: any) => ({ id: where.id, attempts: 1, ...data })),
  },
  // Limpieza de negocios demo (deleteVenueDataTx) borra también cotizaciones y traspasos.
  estimate: createMockModel(),
  // Encargos (trabajo a la medida)
  workOrderSettings: createMockModel(),
  workOrderStage: createMockModel(),
  workOrder: createMockModel(),
  workOrderItem: createMockModel(),
  workOrderQuote: createMockModel(),
  workOrderQuoteItem: createMockModel(),
  workOrderQuoteLine: createMockModel(),
  workOrderFile: createMockModel(),
  deviceToken: createMockModel(), // dueños de los teléfonos (candado de avisos push de los negocios demo)
  inventoryTransfer: createMockModel(),
  purchaseOrderInvoice: createMockModel(),
  purchaseOrderInvoiceLine: createMockModel(),
  supplierItemCode: createMockModel(),
  staffDocument: createMockModel(),
  staffPosition: createMockModel(),
  staffAssignment: createMockModel(),
  purchaseOrderItem: createMockModel(),
  // Payment config & analytics models
  merchantAccount: createMockModel(),
  angelPayUserAccount: createMockModel(),
  providerCostStructure: createMockModel(),
  venuePaymentConfig: createMockModel(),
  organizationPaymentConfig: createMockModel(),
  venuePricingStructure: createMockModel(),
  organizationPricingStructure: createMockModel(),
  settlementConfiguration: createMockModel(),
  transactionCost: createMockModel(),
  // Time entry models
  timeEntry: createMockModel(),
  // Horas extra (29-ago): el resumen de nómina consulta las autorizaciones para saber qué
  // entra al reparto doble/triple. Sin esta entrada, cualquier test que llegue a
  // getPayrollSummary revienta con "Cannot read properties of undefined (reading 'findMany')"
  // — la misma clase que session y venueFeature de arriba: este mock es una lista FIJA, así
  // que un modelo nuevo hay que declararlo aquí a mano.
  overtimeApproval: createMockModel(),
  timeEntryBreak: createMockModel(),
  // Field-promoter geolocation ("cambaceo" tracking)
  promoterLocationPing: createMockModel(),
  venueSettings: createMockModel(),
  // Custom tender types (VenueTenderType catalog + append-only revisions)
  venueTenderType: createMockModel(),
  venueTenderTypeRevision: createMockModel(),
  serviceCharge: createMockModel(),
  // Organization dashboard models
  cashDeposit: createMockModel(),
  stockAlertConfig: createMockModel(),
  serializedItem: createMockModel(),
  performanceGoal: createMockModel(),
  module: createMockModel(),
  venueModule: createMockModel(),
  organizationModule: createMockModel(),
  organizationSalesGoalConfig: createMockModel(),
  organizationAttendanceConfig: createMockModel(),
  terminal: createMockModel(),
  retiredTerminalSerial: createMockModel(),
  // Menú del aparato (31-oct-2026): la regla de qué menús muestra un aparato lee `terminalMenu.findMany`, y los fixtures POS de
  // `settingsEnvelope.test.ts` la llaman sin saberlo. Este mock es una LISTA FIJA: sin esta entrada revientan con «Cannot read
  // properties of undefined (reading 'findMany')» en vez de fallar por su aserción. Su default (`[]`) va más abajo.
  terminalMenu: createMockModel(),
  terminalOrder: createMockModel(),
  tpvCommandQueue: createMockModel(),
  // Vales por área (AREA_TICKETS): cuenta compartida entre áreas emisoras + entrega
  fulfillmentArea: createMockModel(),
  orderFulfillment: createMockModel(),
  orderFulfillmentLine: createMockModel(),
  venueAreaTicketSettings: createMockModel(),
  areaTicket: createMockModel(),
  areaTicketLine: createMockModel(),
  areaTicketInventoryReservation: createMockModel(),
  areaTicketCheckoutSession: createMockModel(),
  areaTicketPaymentAttempt: createMockModel(),
  areaTicketPrintAttempt: createMockModel(),
  areaTicketFulfillment: createMockModel(),
  areaTicketExternalSettlement: createMockModel(),
  areaTicketExternalIncident: createMockModel(),
  venueScaleSettings: createMockModel(),
  scaleProfile: createMockModel(),
  // Reservation / Booking models
  // `fields` sin enumerar: hay suites que recorren el modelo y reinician cada función.
  reservation: Object.defineProperty(createMockModel(), 'fields', { value: {} }),
  reservationNoShowCorrection: createMockModel(),
  kioskCheckInChallenge: createMockModel(),
  kioskCheckInAttempt: createMockModel(),
  kioskCoachAction: createMockModel(),
  kioskQrKey: createMockModel(),
  kioskCheckInOp: createMockModel(),
  kioskOutreachOutbox: createMockModel(),
  classSession: createMockModel(),
  staffSchedule: createMockModel(),
  staffScheduleException: createMockModel(),
  productStaff: createMockModel(),
  reservationWaitlistEntry: createMockModel(),
  table: createMockModel(),
  // Permission Set models
  permissionSet: createMockModel(),
  // Item Category models
  itemCategory: createMockModel(),
  // Commission models
  commissionConfig: createMockModel(),
  commissionTier: createMockModel(),
  commissionOverride: createMockModel(),
  commissionCalculation: createMockModel(),
  commissionPayout: createMockModel(),
  staffPayLevel: createMockModel(),
  staffPayLevelAssignment: createMockModel(),
  servicePayTable: createMockModel(),
  servicePayTableVersion: createMockModel(),
  servicePayTableCell: createMockModel(),
  classSessionPayState: createMockModel(),
  servicePayPeriod: createMockModel(),
  serviceEarning: createMockModel(),
  staffPayStatement: createMockModel(),
  staffPayTipWindow: createMockModel(),
  commissionSummary: createMockModel(),
  milestoneAchievement: createMockModel(),
  // Credit Pack models
  creditPack: createMockModel(),
  creditPackItem: createMockModel(),
  creditPackItemProduct: createMockModel(),
  creditPackPurchase: createMockModel(),
  creditPackLineTitular: createMockModel(),
  folioPackAbsorption: createMockModel(),
  folioPackNotice: createMockModel(),
  externalRefundCapture: createMockModel(),
  creditItemBalance: createMockModel(),
  creditItemBalanceProduct: createMockModel(),
  creditTransaction: createMockModel(),
  // Catálogo central. 🔴 Faltaban, y el mock tiene LISTA FIJA: en cuanto la limpieza de demos
  // empezó a borrarlos, sus pruebas tronaban con «Cannot read properties of undefined».
  catalogVenueBinding: createMockModel(),
  catalogBindingLine: createMockModel(),
  catalogVenueOverride: createMockModel(),
  catalogPublicationLine: createMockModel(),
  catalogPublicationFieldDecision: createMockModel(),
  // Money reconciliation (Fase 0.B: fulfillment fail-closed registra anomalías)
  moneyAnomaly: createMockModel(),
  // Tarjetas de regalo (spec 2026-10-14): sobre, libreta y ajustes.
  giftCard: createMockModel(),
  giftCardActivity: createMockModel(),
  giftCardSettings: createMockModel(),
  // Stripe webhook idempotency claims (Connect + platform)
  processedStripeEvent: createMockModel(),
  // Fase 1: outbox de avisos de aprobación de clientes (evento + entrega por destinatario)
  customerApprovalOutbox: createMockModel(),
  customerApprovalDelivery: createMockModel(),
  // Payment Link models
  paymentLink: createMockModel(),
  // Liga por prenda: el cierre de toda liga de Stripe busca la ficha del intento y la consume (0 filas en las ligas de siempre).
  paymentLinkStockHold: createMockModel(),
  checkoutSession: createMockModel(),
  ecommerceMerchant: createMockModel(),
  paymentProvider: createMockModel(),
  // Mercado Pago (Phase 0 of MP marketplace integration)
  mercadoPagoWebhookEvent: createMockModel(),
  // Google Calendar Sync (Phase 1)
  googleCalendarConnection: createMockModel(),
  googleCalendarChannel: createMockModel(),
  externalBusyBlock: createMockModel(),
  googleCalendarWebhookInbox: createMockModel(),
  googleOAuthSession: createMockModel(),
  // Google Calendar Sync (Phase 2 — push)
  calendarSyncOutbox: createMockModel(),
  // Conector Shopify: el conteo (B6) pregunta si el negocio tiene sucursal ligada, y él y el paso a receta (B7) por la
  // pareja del producto.
  shopifyLocationLink: createMockModel(),
  shopifyVariantLink: createMockModel(),
  aggregatorConnection: createMockModel(),
  aggregatorProductLink: createMockModel(),
  aggregatorSessionLink: createMockModel(),
  aggregatorCapacityRule: createMockModel(),
  aggregatorBooking: createMockModel(),
  aggregatorVisit: createMockModel(),
  customerExternalIdentity: createMockModel(),
  aggregatorInboundEvent: createMockModel(),
  aggregatorOutbox: createMockModel(),
  reservationGoogleEventMapping: createMockModel(),
  reservationSettings: createMockModel(),
  // Los ajustes de reservas la leen siempre; sin fechas especiales salvo que la prueba diga otra cosa.
  reservationDateOverride: { ...createMockModel(), findMany: async () => [] },
  // Slot holds (booking + reschedule countdown)
  slotHold: createMockModel(),
  // hz:ea4f509b:D7: la cita por pagar (anticipo en línea) mientras la clienta paga.
  reservationCheckout: createMockModel(),
  // Venue chat (WhatsApp relay) — venue-chat v1
  venueWhatsappActivation: createMockModel(),
  whatsappContactWindow: createMockModel(),
  whatsappInboundEvent: createMockModel(),
  supportWhatsappLink: createMockModel(),
  supportLinkChallenge: createMockModel(),
  supportConversation: createMockModel(),
  supportMessage: createMockModel(),
  supportAttempt: createMockModel(),
  supportBudget: createMockModel(),
  supportNotice: createMockModel(),
  supportEvent: createMockModel(),
  supportDataAcceptance: createMockModel(),
  supportDataUnlock: createMockModel(),
  supportDataQuery: createMockModel(),
  venueChatSession: createMockModel(),
  venueChatMessage: createMockModel(),
  // Audit trail
  activityLog: createMockModel(),
  // MCP tool-call audit (12h bad-experience audit cron)
  mcpToolCall: createMockModel(),
  mcpFeedback: createMockModel(),
  mcpConfirmationReceipt: createMockModel(),
  // Sale verification (PlayTelecom SIM-sale documentation / back-office review)
  saleVerification: createMockModel(),
  // Live demo sessions (demo.dashboard.avoqado.io)
  liveDemoSession: createMockModel(),
  // Ledger de consentimiento (campañas de correo, Fase 0). La limpieza de demos los borra
  // explícitamente: `ConsentEvent.noticeVersionId` es RESTRICT contra `PrivacyNoticeVersion`,
  // que sí cascadea desde el venue — el borrado del venue truena si quedan filas.
  consentEvent: createMockModel(),
  privacyNoticeVersion: createMockModel(),
  // Huella en lugar del PIN (hz:45c542ef:D1): la plantilla de cada persona y la versión de la lista de la sucursal.
  plantillaDactilar: createMockModel(),
  dactilarDeLaSucursal: createMockModel(),
  // Lanzamiento con campañas ligeras (spec 2026-09-17). El progreso del alta lo escriben el
  // reclamo de campaña y `activate-plan`; sin estas tres entradas cualquier test que los toque
  // revienta con «Cannot read properties of undefined» en vez de fallar por su aserción.
  // 🔴 `fields` no es decorativo: la reserva del cupo compara columna contra columna
  // (`redemptionCount < redemptionCap`) con una REFERENCIA DE CAMPO de Prisma. Sin esta entrada
  // el servicio revienta con un TypeError y la prueba del cupo falla por el motivo equivocado.
  launchCampaign: Object.assign(createMockModel(), {
    fields: { redemptionCap: { name: 'redemptionCap' }, redemptionCount: { name: 'redemptionCount' } },
  }),
  launchCampaignRedemption: createMockModel(),
  planOfferVersion: createMockModel(),
  planOfferPointer: createMockModel(),
  planAcceptance: createMockModel(),
  onboardingProgress: createMockModel(),
  customerCaptureToken: createMockModel(),
  // Lo demás que BLOQUEA el borrado de un venue desechable (ver liveDemoCleanup.service).
  commissionClawback: createMockModel(),
  merchantFiscalConfig: createMockModel(),
  cfdi: createMockModel(),
  orderItemSelloIva: createMockModel(),
  cfdiGlobalOrden: createMockModel(),
  // Pedidos en línea (plan 1a): este mock es una LISTA FIJA. Sin estas dos entradas cualquier prueba que toque los modelos
  // nuevos revienta con «Cannot read properties of undefined» en vez de fallar por su aserción.
  interruptorDePlataforma: createMockModel(),
  onlineOrderingSettings: createMockModel(),
  onlineOrder: createMockModel(),
  // Pedir sin caja prendida: el pedido guardado y la señal de la caja (lista FIJA, igual que arriba).
  onlineOrderGuardado: createMockModel(),
  onlineOrderingCajaSignal: createMockModel(),
  // Fase 2 (tarjeta en línea): el cargo del pedido. Por omisión no hay cargo (pagar al recoger), así la máquina de estados se
  // comporta igual que en 1a.
  onlineOrderCharge: { ...createMockModel(), findUnique: jest.fn().mockResolvedValue(null) },
  // T10 fix r1: el candado compartido del reembolso las lee cuando el cobro trae `processorId`; por default, ninguna.
  onlineOrderCardRefund: { ...createMockModel(), findMany: jest.fn().mockResolvedValue([]) },
  onlineOrderCardRefundReversal: createMockModel(),
  // Product exchange (block A): this mock is a FIXED list. Without these two entries any test that touches the new models
  // dies with «Cannot read properties of undefined» instead of failing on its assertion.
  exchange: createMockModel(),
  exchangeCreditLink: createMockModel(),
  // CRM propio (spec 2026-10-30): same FIXED-list rule — without these entries a test touching the CRM models dies with
  // «Cannot read properties of undefined» instead of failing on its assertion.
  platformAccess: createMockModel(),
  crmTeam: createMockModel(),
  crmHiddenClient: createMockModel(),
  crmAccount: createMockModel(),
  crmContact: createMockModel(),
  crmStage: createMockModel(),
  crmLostReason: createMockModel(),
  crmActivity: createMockModel(),
  crmTimelineEvent: createMockModel(),
  crmInboundEntry: createMockModel(),
  crmDigestSend: createMockModel(),
  // CRM fase 2 (correo): plantillas, campañas, bajas, consentimiento, Gmail del vendedor y correos de la ficha.
  crmEmailTemplate: createMockModel(),
  crmCampaign: createMockModel(),
  crmCampaignDelivery: createMockModel(),
  crmEmailOptOut: createMockModel(),
  crmEmailConsent: createMockModel(),
  crmGmailConnection: createMockModel(),
  crmGmailAccountSeen: createMockModel(),
  crmEmailMessage: createMockModel(),
  // La supresión global de correo (rebotes y quejas): `isBlocked` la lee antes de cualquier envío del CRM.
  emailSuppression: createMockModel(),
  crmWhatsappMessage: createMockModel(),
  crmErased: createMockModel(),
  // C2 Tarea 5: el RFC de la ficha sale del emisor de facturas.
  fiscalEmisor: createMockModel(),
  // La fila del aviso del cupo de Resend (`services/email/resendQuota.ts`): el CAS que avisa una vez por día.
  emailQuotaAlert: createMockModel(),
  // Add $connect and $disconnect for connection management
  $connect: jest.fn(),
  $disconnect: jest.fn(),
}

// Add $transaction after the object is created to avoid circular reference
prismaMock.$transaction = jest.fn((callback: any) => callback(prismaMock))

// Add $queryRaw for raw SQL queries. Planes editables F2: `repartosPublicados` lee las versiones publicadas y el puntero en UNA
// sentencia (`$queryRaw`); por default no hay ninguna (= la v1 de siempre). Sólo reconoce ESA consulta: cualquier otra sigue
// sin default, como antes.
// Se llama como plantilla etiquetada (b23 #10): el primer argumento son las cadenas.
const esLecturaDeVersiones = (sql: any) => Array.isArray(sql) && sql.join('?').includes('FROM "PlanOfferVersion" v')
// Sellos (hz:eb3cbbf7:D1, dirección C): el sello sube y baja por la cadena de Cambios con una consulta recursiva. Por default, ninguno.
const esCadenaDelCambio = (sql: any) => Array.isArray(sql) && sql.join('?').includes('cadena-del-cambio')
prismaMock.$queryRaw = jest.fn((sql: any) => (esLecturaDeVersiones(sql) || esCadenaDelCambio(sql) ? Promise.resolve([]) : undefined))

// Set safe default return values for mocks that are frequently queried
prismaMock.productModifierGroup.findMany.mockResolvedValue([])
// Área de reportes (hz:5fad4f26:D1): «Ventas por categoría» lee las categorías con área del negocio. Casi ninguno tiene: ninguna,
// y el reporte sale igual que siempre. La prueba que afirma áreas declara las suyas.
prismaMock.menuCategory.findMany.mockResolvedValue([])
// Variantes (tarea 11): `archivarProductos` (todo borrado de producto y «Reemplazar menú») busca los padres que se quedaron sin
// variantes vivas, y «Reemplazar» las familias vivas cuya categoría vuelve al menú. Casi ningún negocio tiene familias: ninguna.
prismaMock.productGroup.findMany.mockResolvedValue([])
// Entrega de paquetes de créditos: `renglonesVivos` relee qué renglones del paquete siguen existiendo antes de ligar el saldo.
// Por default ninguno (el saldo queda sin enlace); la prueba que afirma el enlace declara los suyos.
prismaMock.creditPackItem.findMany.mockResolvedValue([])
prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
// Terminal list endpoints (getOrgTerminals / getAllTerminals) run an incidental
// migration-badge query (prisma.tpvCommandQueue.findMany) for the page's terminals.
// Tests that don't exercise migration badges shouldn't have to mock it — default to
// no in-flight migrations so the result is iterable and the "Migrando…" badge is off.
prismaMock.tpvCommandQueue.findMany.mockResolvedValue([])
// Conector de pases: `checkInReservation` (rama de transición) busca visitas de pase de la reserva. Casi ninguna reserva
// las tiene: por default ninguna, para que los tests de check-in que no ejercitan pases no tengan que mockearlo.
prismaMock.aggregatorVisit.findMany.mockResolvedValue([])
// Conector de pases: crear/editar/cancelar sesiones y cambiar su lista llama `enqueuePassSessionSync`, que busca las
// conexiones activas del venue. Casi ningún venue tiene: por default ninguna, para que esos tests no tengan que mockearlo.
prismaMock.aggregatorConnection.findMany.mockResolvedValue([])
// Conector Shopify: casi ningún producto tiene pareja. Sin estos defaults, los tests del conteo y del asistente que no
// saben de Shopify reventarían con «parejas is not iterable» o leerían `undefined` como pareja.
prismaMock.shopifyLocationLink.findUnique.mockResolvedValue(null)
prismaMock.shopifyVariantLink.findMany.mockResolvedValue([])
prismaMock.shopifyVariantLink.findUnique.mockResolvedValue(null)
prismaMock.orderItem.findMany.mockResolvedValue([])
// hz:433063d4:D18: como Prisma, «no hay renglón» es `null` (no `undefined`). Sin esto, `estadoDelPaqueteEnTx` (el escritor común de
// devoluciones lo lee en cada reembolso) vería un renglón de paquete en toda cuenta de las unitarias que no lo mockean.
prismaMock.orderItem.findFirst.mockResolvedValue(null)
// Tarjetas de regalo: la activación, la cancelación de una cuenta sin cobrar y la revisión de la libreta consultan
// sobres en caminos que muchas pruebas recorren sin saberlo. Sin sobres por default, igual que antes de la función.
prismaMock.giftCard.findMany.mockResolvedValue([])
prismaMock.giftCardActivity.findMany.mockResolvedValue([])
// hz:a5bfc2b4:D1: anular la cuenta de un pedido en línea busca los créditos de paquete que gastó; por omisión, ninguno.
prismaMock.creditTransaction.groupBy.mockResolvedValue([])
// IVA por producto B2: los escritores de descuentos sincronizan los repartos leyendo las filas de la orden
// (`sincronizarRepartos`). Mismo patrón que `orderItem`: una orden sin filas, salvo que la prueba diga otra cosa.
prismaMock.orderDiscount.findMany.mockResolvedValue([])
// hz:cf2c4372:D4: separar una cuenta lee las separaciones que ya tuvo. Por default ninguna.
prismaMock.separacionDeCuenta.findMany.mockResolvedValue([])
prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'posting-default', status: 'PENDING' })
// Sellos tardíos R11-2: la decisión «A» de las ligas de cliente (`ventaYaCobradaBajoCandado`) suma los cobros capturados de
// una venta abierta. Por default ninguno (la venta abierta sigue abierta), para que las pruebas de ligas que no ejercitan esa
// ventana no tengan que mockearlo.
prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null, tipAmount: null } })
prismaMock.inventoryPosting.updateMany.mockResolvedValue({ count: 0 })
// «Regresa lo que salió menos lo que ya regresó» (28-oct): las devoluciones leen lo ya resuelto de la venta. Por default nada:
// ninguna anotación de regreso ni devolución previa, salvo que la prueba diga otra cosa.
prismaMock.inventoryPostingLine.findMany.mockResolvedValue([])
prismaMock.payment.findMany.mockResolvedValue([])
// IVA por producto: por default el flag está APAGADO (ningún VenueIvaPorProducto sembrado) —
// el estado real de casi todo negocio hoy. Tests que lo necesitan encendido lo sobrescriben.
prismaMock.venueIvaPorProducto.count.mockResolvedValue(0)
// `updateProduct` (dashboard) lee el tratamiento ACTUAL del producto dentro de la transacción
// para normalizarIvaDeProducto. Default = el estado de fábrica de cualquier Product (IVA_16 /
// 0.16), así que un test que no manda campos de IVA no ve ningún efecto de esto.
prismaMock.product.findFirstOrThrow.mockResolvedValue({ ivaTratamiento: 'IVA_16', taxRate: 0.16, objetoImp: '02' })
// Plan-tier gating (checkFeatureAccess middleware → getVenueBaseTier in
// src/services/access/basePlan.service.ts) iterates the rows returned by
// prisma.venueFeature.findMany. A bare jest.fn() resolves undefined and the
// `for (const r of rows)` throws, surfacing as a handled 500 in ANY route behind
// a feature gate. Default to [] (= no base-plan rows → FREE tier); tests that
// exercise tiers override with their own mockResolvedValue per test.
prismaMock.venueFeature.findMany.mockResolvedValue([])
prismaMock.capabilityGrant.groupBy.mockResolvedValue([])
prismaMock.capabilityGrant.findFirst.mockResolvedValue(null)
// El tope por lote busca Pro/Premium por contrato (hz:6aeee04e:D1): por default, ninguno.
prismaMock.capabilityGrant.findMany.mockResolvedValue([])
// Tope de usuarios (Task 3 del Plan Básico): getVenueSeatCap / assertCanAddSeatsBulk preguntan por un Básico vigente con
// hybridContract.findMany. Por default ninguno (= tope de Gratis), igual que venueFeature.findMany arriba.
prismaMock.hybridContract.findMany.mockResolvedValue([])
// Planes libres (B4): el tope, `/plan-tier`, «Tu plan» y la regla común preguntan si manda un contrato nuevo
// (`contratosNuevosQueMandan` → venue.findMany) o si hay una obligación local (`hayObligacionLocal` → contratoLocal.findMany).
// Por default ninguno: un negocio de hoy, que contesta igual que antes.
prismaMock.venue.findMany.mockResolvedValue([])
prismaMock.contratoLocal.findMany.mockResolvedValue([])
// El estado común (B4) pregunta además, en lote, por la tarjeta guardada y por el aviso de cobro fallido: por default, ninguno.
prismaMock.cobroAlVencer.findMany.mockResolvedValue([])
prismaMock.avisoDelPlan.findMany.mockResolvedValue([])
// Planes editables F2 (Task 10): `planDelNegocio` lee en cada portón los contratos de plan con concesión vigente
// (`hybridContract.groupBy`). Por default ninguno, igual que venueFeature.findMany arriba.
prismaMock.hybridContract.groupBy.mockResolvedValue([])
prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
// Pedir sin caja prendida (Task 6a): la vista de ajustes (panel y MCP) lee las señales de caja (¿hay caja capaz? y el aviso de cajas
// viejas). Por default ninguna caja anotó nada, como un negocio de hoy.
prismaMock.onlineOrderingCajaSignal.findMany.mockResolvedValue([])
prismaMock.onlineOrderingCajaSignal.groupBy.mockResolvedValue([])
prismaMock.hybridPurchase.findMany.mockResolvedValue([])
// Mobile venue-settings promotions block (getVenueTpvSettings, src/controllers/mobile/
// tpvSettings.mobile.controller.ts) calls prisma.venueSettings.findUnique(...).catch(...).
// A bare jest.fn() resolves undefined (not a Promise), so `.catch` on it throws
// "Cannot read properties of undefined (reading 'catch')" in ANY test that reaches this
// endpoint without knowing about `promotions` — same class of bug as venueFeature.findMany
// above. Default to null (= no VenueSettings row → design defaults TAB/SIDE_PANEL); tests
// that exercise the promotions block override with their own mockResolvedValue/mockRejectedValue.
prismaMock.venueSettings.findUnique.mockResolvedValue(null)
// Parte A (sesiones revocables) — Task 6: loginWithEmail/verifyPasskeyAssertion now call
// createSession(...) → prisma.session.create(...) BEFORE minting tokens (they need the row's
// `id` for the `sid` claim). Default so pre-existing mobile-auth tests that don't know about
// sessions yet (auth.permisosDeLaApp.test.ts, auth.loginSuspendedVenue.test.ts) keep passing;
// tests exercising the Session itself override with their own mockResolvedValue.
prismaMock.session.create.mockResolvedValue({ id: 'session-mock-default' })
// hz:4c6cc82a:D1: cada petición pregunta quién es SUPERADMIN (`sesionDeSuperadmin`). Por default, nadie.
prismaMock.staff.findMany.mockResolvedValue([])
// Parte A (sesiones revocables) — Task 10: idem, para el primer RefreshGrant que el login
// emite justo después (issueGrant). Mismo motivo que el default de session.create arriba.
prismaMock.refreshGrant.create.mockResolvedValue({ id: 'refresh-grant-mock-default' })
// Outbox de efectos del cobro (Task 5). `createRefundCommission` hace `for (const e of pending)`
// sobre `paymentEffect.findMany` (commission-calculation.service.ts:360-361): sin un default, el
// jest.fn() devuelve `undefined` y revienta con «pending is not iterable» DENTRO de la
// transacción del reembolso — que se traga el error y deja el PAY_OUT al cajón sin publicar.
// `[]` es el estado real de un cobro sin efectos previos; `createMany` cuenta lo encolado.
prismaMock.paymentEffect.findMany.mockResolvedValue([])
// Y qué productos pagó cada cobro (`comisionPorRenglon.ts`): sin asignaciones, la comisión va en proporción, como siempre.
prismaMock.paymentAllocation.findMany.mockResolvedValue([])
// El outbox comprueba que el Payment fuente pertenece a la MISMA orden antes de encolar y, si
// no cuadra, LANZA y tumba la transacción del cobro (`paymentEffects.service.ts:22-27`). Este
// default REFLEJA esa consulta concreta —id + status COMPLETED + select de orderId— en vez de
// inventar otra orden. Cualquier otro uso de findFirst sigue devolviendo undefined como antes,
// y un test que lo configure con mockResolvedValue lo sobreescribe igual.
prismaMock.payment.findFirst.mockImplementation(async (a: any) =>
  esConsultaDelOutbox(a) ? { orderId: a.where.orderId ?? null } : undefined,
)
prismaMock.paymentEffect.createMany.mockResolvedValue({ count: 1 })
// Misma familia: `createRefundCommission` recorre `commissionCalculation.findMany` en la misma
// línea (`:359-369`). Sin default también revienta con «originalCalcs is not iterable» dentro de
// la transacción del reembolso. Una lista vacía es el estado real de un cobro sin comisiones.
prismaMock.commissionCalculation.findMany.mockResolvedValue([])
// Etapa 3 del KDS: cobros y rondas preguntan si hay pantalla de cocina; por default, no hay.
prismaMock.printStation.findFirst.mockResolvedValue(null)
prismaMock.printStation.findMany.mockResolvedValue([])
prismaMock.printer.findMany.mockResolvedValue([])
prismaMock.printGateway.findUnique.mockResolvedValue(null)
// Menú del aparato (31-oct-2026): un aparato sin filas en `TerminalMenu` muestra «Todos los menús» (la regla entrega `null`). Casi
// ninguna prueba elige menús: por default ninguna fila, para que los fixtures POS que llaman a la regla sin saberlo
// (`settingsEnvelope.test.ts`) no tengan que mockearla.
prismaMock.terminalMenu.findMany.mockResolvedValue([])
// Promos de lealtad (12-nov-2026): `grantStamp` decide la promo de la venta (`decidirPromoDeLaVentaEnTx`) y la reversa suma las
// partes de más de su sello. Por default, sin promos ni uso, y el sello de una venta es de una sola parte: lo de siempre.
prismaMock.loyaltyPromotionUse.findUnique.mockResolvedValue(null)
prismaMock.loyaltyPromotion.findMany.mockResolvedValue([])
prismaMock.stampEvent.findMany.mockResolvedValue([])

function primeReservationStaffMocks() {
  prismaMock.paymentLinkStockHold.updateMany.mockResolvedValue({ count: 0 })
  prismaMock.staffSchedule.findUnique.mockResolvedValue(null)
  prismaMock.staffScheduleException.findMany.mockResolvedValue([])
  prismaMock.productStaff.findMany.mockResolvedValue([])
}

primeReservationStaffMocks()

// Mock Prisma Client globally
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: prismaMock,
}))

// Lotes con importe (hz:77bc0e80:D41, F1b): el modo se lee en la base con un `$queryRaw` más, que correría la fila de respuestas de cada
// prueba. Aquí manda la memoria: la prueba que lo necesite prendido llama a `fijarInterruptorDeLotes`. El de verdad se prueba en
// `cargaDelEncendido.test.ts` y en todas las integraciones de lotes.
jest.mock('@/services/inventory/modoDeLotes', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/inventory/modoDeLotes'),
  modoDeLotesEnTx: jest.fn(async () => jest.requireActual('@/services/inventory/importeDelLote').interruptorDeLotes()),
}))

// Mock logger to prevent console noise during tests
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
  },
}))

// Mock activity log service globally (fire-and-forget, no need to assert in most tests)
jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

// hz:de3ca3e4:D1 (salida A): el número de las cajas es SQL crudo (`INSERT … ON CONFLICT … RETURNING`). En las unitarias se imita, y la
// prueba de cada escritor puede afirmar que lo subió; el de verdad lo prueba la integración (`variasCajas.version.test.ts`).
jest.mock('@/services/shared/versionDeCajas', () => ({
  subirVersionDeCajas: jest.fn().mockResolvedValue(BigInt(1)),
  leerVersionDeCajas: jest.fn().mockResolvedValue(BigInt(0)),
}))

// hz:39ee10e9:D4: el recibo que hace que una confirmación del asistente se aplique una sola vez son tres accesos más a la base en cada
// herramienta del catálogo. Aquí una confirmación vigente aplica y una vista previa no avisa; el de verdad lo prueba la integración
// (`mcp/confirmacionUnaVez.integration.test.ts`).
jest.mock('@/mcp/confirmationReceipt', () => ({
  aplicarUnaVez: async ({ vigente }: { vigente: boolean }, aplicar: () => Promise<unknown>) => (vigente ? aplicar() : null),
  avisoDeCambioRepetido: async () => null,
  aplicarYAnotar: async (_de: unknown, aplicar: () => Promise<unknown>) => aplicar(),
  huellaDeLlavePropia: () => 'llave',
  haceCuanto: () => '1 min',
}))

console.log('Jest global setup file loaded.')

// Clear all mocks before each test to ensure test isolation
beforeEach(() => {
  jest.clearAllMocks()
  primeReservationStaffMocks()
})

export { prismaMock, primeReservationStaffMocks }
