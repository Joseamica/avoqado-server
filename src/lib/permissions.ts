import { StaffRole } from '@prisma/client'

/** Lo que conserva un puesto que nadie personalizó cuando algo que ya tenía se separa en su propia casilla: UNA lista por marca (hz:e255fb63:D1). */
export const CON_CONTACTO: readonly string[] = ['customers:view-contact', 'panel:access']
export const CON_COSTOS: readonly string[] = ['inventory:view-costs']

/**
 * Los permisos que todavía no se prenden (hz:e255fb63:D1). Hasta entonces este servidor los ACEPTA y conserva en una lista que ya los
 * traiga (publicación a medias, regreso de versión), pero no son casillas ni los da la fábrica.
 *
 * 🔴 Van escritos aquí: `npm run check:permissions` del DASHBOARD lee SÓLO este archivo, así que no puede importar otro del servidor.
 */
export const PERMISOS_SIN_PRENDER: readonly string[] = ['inventory:view-costs']

/**
 * Default permissions matrix by role
 *
 * ⚠️ CRITICAL: This must match the frontend permissions in:
 * `avoqado-web-dashboard/src/lib/permissions/defaultPermissions.ts`
 *
 * Permission format: "resource:action"
 * Examples:
 *   - "tpv:read" = Can view TPV terminals
 *   - "tpv:create" = Can create TPV terminals
 *   - "analytics:export" = Can export analytics data
 *   - "settings:manage" = Can manage role permissions (OWNER/ADMIN only)
 *   - "system:manage" = Can access superadmin features (SUPERADMIN only)
 *   - "system:config" = Can configure system settings (SUPERADMIN only)
 *   - "system:test" = Can access testing endpoints (SUPERADMIN only)
 *   - "*:*" = All permissions (wildcard)
 *
 * Special permissions (not in default arrays, covered by *:*):
 *   - "settings:manage" = Role permission management (OWNER/ADMIN)
 *   - "system:manage" = Superadmin features (venue mgmt, features, revenue, costs)
 *   - "system:config" = Payment provider configuration (SUPERADMIN)
 *   - "system:test" = Testing payment endpoints (SUPERADMIN)
 */

/**
 * Lo que cada puesto trae de fábrica en un negocio que no lo ha editado: su lista COMPLETA, la que se evalúa tal cual con
 * `permissionListGrants` («Permisos como Square», fase 6, hz:a3cf9914:D29). Nada se le suma después: si un puesto necesita un
 * permiso para que otro funcione, se escribe aquí. Las dependencias que el editor enseña viven en `dependenciasDelEditor.ts`.
 * El DASHBOARD genera su copia de este dato (`scripts/regenerar-permisos-de-fabrica.mjs`).
 */
export const DEFAULT_PERMISSIONS: Record<StaffRole, string[]> = {
  /**
   * VIEWER: Read-only access to most features
   */
  [StaffRole.VIEWER]: [
    'panel:access', // hz:e255fb63:D1: entrar al panel desde la computadora; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'customers:view-contact', // hz:e255fb63:D1: ver teléfono y correo del cliente; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'home:read',
    'catalog-venue:read',
    'analytics:read',
    'menu:read',
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'payments:read',
    'shifts:read',
    'reviews:read',
    'teams:read',
    'customers:read', // Phase 1: Customer System
    'loyalty:read', // Phase 1b: Loyalty System
    'discounts:read', // Phase 2: Discount System
    'upsells:read', // Upsell: el POS necesita leer las sugerencias
    'coupons:read', // Phase 2: Coupon System
    'referral:read', // Referral Program: read-only access
    'features:read',
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'products:read',
  ],

  /**
   * HOST: Seating and reservations management
   */
  [StaffRole.HOST]: [
    'panel:access', // hz:e255fb63:D1: entrar al panel desde la computadora; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'customers:view-contact', // hz:e255fb63:D1: ver teléfono y correo del cliente; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    'home:read',
    'menu:read',
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'tables:read',
    'tables:update',
    'reservations:read',
    'reservations:create',
    'reservations:update',
    'reservations:cancel',
    // Cotizar desde recepción (auditoría de piso, caso #16). Cubre el CICLO COMPLETO:
    // crear, enviar/aceptar/rechazar y CONVERTIR a orden — convertir sólo copia los
    // renglones que este mismo permiso ya autorizó a escribir, así que gatearlo aparte
    // ponía el candado en el paso equivocado y dejaba a recepción a media función.
    // La orden que nace es inerte: cobrarla, editarla, descontarla o anularla siguen
    // exigiendo permisos que el HOST no tiene.
    'estimates:create',
    'customers:read', // Phase 1: Customer System
    // Alta de cliente desde recepción / reservas (founder, 2026-08-16). Sin esto la
    // recepcionista llena nombre y teléfono con el cliente enfrente y truena al guardar.
    // Editar y borrar el directorio SE QUEDA en MANAGER+.
    'customers:create',
    // Fase 0 (campañas de correo): quien da de alta al cliente es quien captura el
    // consentimiento de marketing en el mismo formulario — sin esto el checkbox no
    // puede saber si el negocio ya tiene aviso de privacidad. Editar/mandar campañas
    // sigue en ADMIN+ (`marketing:manage`/`:send`).
    'marketing:read',
    'loyalty:read', // Phase 1b: Loyalty System
    'referral:read', // Referral Program: read-only access
    'teams:read',
    'calendar:connect_self', // Google Calendar Sync — connect own personal calendar
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'payments:read',
    'products:read',
    'self-service:check-in',
    // Encargos (escondida): sin casilla todavía, ver SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION
    'work-orders:read',
    'work-orders:manage',
  ],

  /**
   * KITCHEN: Kitchen operations only
   */
  [StaffRole.KITCHEN]: [
    'home:read',
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'orders:update',
    'menu:read',
    'area-tickets:issue',
    'area-tickets:deliver',
    'scale:use',
    // "Me saturé": frenar los pedidos de reparto un rato, desde el POS. Es un permiso
    // DELIBERADAMENTE angosto — NO es `delivery-channels:manage`, que además deja
    // reconectar el canal y cambiar precios y horario. Quien cocina necesita el freno,
    // no el tablero. Mismo corte que Toast, que separa "Throttle Online Orders" del
    // permiso de configuración justo para poder dárselo al puesto de cocina.
    'delivery-channels:snooze',
    'calendar:connect_self', // Google Calendar Sync — connect own personal calendar
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'inventory:read',
    'payments:read',
    'products:read',
  ],

  /**
   * WAITER: Order and table management
   * - Can VIEW menu (read-only) to take orders
   * - Cannot create/edit menu items (MANAGER+ only)
   */
  [StaffRole.WAITER]: [
    'inventory:log-waste', // registrar merma desde el POS: sólo resta, sin leer ni ajustar existencias
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    'home:read',
    'menu:read', // Read-only access to menus, categories, products, modifiers
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'orders:create',
    'orders:update',
    // Deshacer la venta recién arrancada, sin poder anular un cheque ya cobrado
    // (auditoría de piso, caso #9).
    'orders:cancel-unpaid',
    'delivery-channels:snooze', // "me saturé": freno temporal de reparto desde el POS
    'payments:read',
    'payments:create',
    'area-tickets:issue',
    'area-tickets:deliver',
    'scale:use',
    'shifts:read',
    'tables:read',
    'tables:update',
    'reviews:read',
    'customers:read', // Phase 1: Customer System
    // Alta de cliente en el cobro (founder, 2026-08-16). Sin esto la venta queda anónima:
    // sin historial, sin lealtad y sin a quién facturar. Editar/borrar se queda en MANAGER+.
    'customers:create',
    // Fase 0 (campañas de correo): quien da de alta al cliente es quien captura el
    // consentimiento de marketing en el mismo formulario — sin esto el checkbox no
    // puede saber si el negocio ya tiene aviso de privacidad. Editar/mandar campañas
    // sigue en ADMIN+ (`marketing:manage`/`:send`).
    'marketing:read',
    'loyalty:read', // Phase 1b: Loyalty System
    'discounts:read', // Phase 2: Can view discounts
    'upsells:read', // Upsell: el POS necesita leer las sugerencias
    'discounts:apply', // Phase 2: Can apply discounts to orders
    'coupons:read', // Phase 2: Can view coupons
    'coupons:redeem', // Phase 2: Can redeem coupons at checkout
    // Paquetes y membresías (founder, 2026-08-16): el mostrador VENDE y CANJEA, no
    // administra el catálogo. `creditPacks:create/update/delete` se quedan en MANAGER+.
    'creditPacks:read', // Ver el catálogo de paquetes y el saldo de créditos del cliente
    'creditPacks:sell', // Vender un paquete en persona (cobrado por el POS)
    'creditPacks:redeem', // Descontar una sesión/clase ya pagada
    'referral:read', // Referral Program: read-only access
    'commissions:view_own', // Can view own commission earnings
    'teams:read',
    'tpv:read', // Can view TPV terminals (but not create/edit/command)
    // TPV-specific permissions
    // Turno de la terminal (founder, 2026-08-16): abrir y cerrar EL TURNO DE LA CAJA es
    // operar, no administrar. Sin esto la Home del POS deja Cobrar/Órdenes/Mesas apagados
    // y no existe forma de abrirlo a distancia. `shifts:create/close` (back-office, para
    // corregir turnos ajenos) SE QUEDAN en MANAGER+.
    'tpv-shifts:create', // Abrir el turno de la terminal
    'tpv-shifts:close', // Cerrar el turno y entregar el conteo de efectivo
    'tpv-tables:assign', // Can assign tables to orders
    'tpv-time-entries:write', // Can clock in/out, take breaks
    'tpv-payments:pay-later', // Can create pay-later orders
    // Serialized Inventory (SIMs, jewelry, etc.)
    'serialized-inventory:sell', // Can sell serialized items (scan & sell at TPV)
    'serialized-inventory:create', // Can register (Alta de Productos)
    // SIM custody (PlayTelecom chain-of-custody) — TPV-only actions for Promoter
    'tpv-sim-custody:accept', // Accept SIM reception on TPV
    'tpv-sim-custody:reject', // Reject a pending SIM on TPV
    // Cash Out (PlayTelecom promoter same-day commission — module-gated; TPV self-service in v2)
    'cash-out:view_own', // View own daily commission balance
    'cash-out:withdraw', // Request a withdrawal (Retirar) on TPV
    // Google Calendar Sync — staff can connect their own personal calendar
    'calendar:connect_self',
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'estimates:create',
    'inventory:read',
    'products:read',
    'shifts:close',
    'shifts:create',
  ],

  /**
   * CASHIER: Payment processing
   */
  [StaffRole.CASHIER]: [
    'inventory:log-waste', // registrar merma desde el POS: sólo resta, sin leer ni ajustar existencias
    'home:read',
    'menu:read',
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'orders:update',
    'delivery-channels:snooze', // "me saturé": freno temporal de reparto desde el POS
    'payments:read',
    'payments:create',
    'payments:refund',
    'payments:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Ventas» (pestaña de transacciones) en el POS (hoy entra por puesto)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS (hoy entra por puesto)
    'cash-drawer:open-no-sale', // hz:e255fb63:D1: abrir el cajón sin una venta en el POS (founder, 28-dic: el mesero, con el PIN de un gerente)
    // 🔴 El cajero SÍ declara «revisé la terminal y no se cobró» — decisión del founder (18-sep) tras 26 minutos
    // parados en Testarudo: en un mostrador a las 10 de la mañana puede no haber gerente, y esperar a uno es
    // volver a estar parado. NO es `payments:resolve-no-instrument` (gerencia, y afirma otra cosa) ni concede
    // `tpv:update`: libera ESE cobro con su nombre en el registro, no administra la terminal.
    'payments:reconcile-uncharged',
    'area-tickets:checkout',
    // Cotizar: el mostrador ya podia (heredaba orders:create via area-tickets:checkout),
    // pero esa herencia es de UN nivel y no alcanzaba al permiso nuevo. Explicito.
    'estimates:create',
    'shifts:read',
    'tables:read',
    // Quien cobra atiende la cita completa: la agenda, moverla, cancelarla, la llegada y el anticipo (founder, 28-dic-2026,
    // hz:0e9fdf20:D25). En un mostrador de citas es la misma persona. Los ajustes NO: ésos piden `reservations:configure`.
    'reservations:read',
    'reservations:create',
    'reservations:update',
    'reservations:cancel',
    'self-service:check-in', // va con `reservations:update`: ya puede marcar la llegada desde la agenda
    // Deshacer la venta que el POS acaba de crear si el cliente se arrepiente o falla la
    // terminal (auditoría de piso, caso #9). NO es `orders:cancel`: la ruta rechaza
    // cualquier orden con pagos, así que no alcanza a anular un cheque ya cobrado.
    'orders:cancel-unpaid',
    // Propiedad de mesa (PRO, opt-in): la CAJA liquida cualquier cheque aunque la mesa
    // sea de otro mesero — es su trabajo. Override acotado: NO permite editarla,
    // descontarla, cortesiarla, cancelarla, moverla ni fusionarla.
    'tables:pay-any',
    'reviews:read',
    'customers:read', // Phase 1: Customer System
    // Alta de cliente en el cobro (founder, 2026-08-16). Sin esto la venta queda anónima:
    // sin historial, sin lealtad y sin a quién facturar. Editar/borrar se queda en MANAGER+.
    'customers:create',
    // Fase 0 (campañas de correo): quien da de alta al cliente es quien captura el
    // consentimiento de marketing en el mismo formulario — sin esto el checkbox no
    // puede saber si el negocio ya tiene aviso de privacidad. Editar/mandar campañas
    // sigue en ADMIN+ (`marketing:manage`/`:send`).
    'marketing:read',
    'loyalty:read', // Phase 1b: Loyalty System
    'discounts:read', // Phase 2: Can view discounts
    'upsells:read', // Upsell: el POS necesita leer las sugerencias
    'discounts:apply', // Phase 2: Can apply discounts to orders
    'coupons:read', // Phase 2: Can view coupons
    'coupons:redeem', // Phase 2: Can redeem coupons at checkout
    // Paquetes y membresías (founder, 2026-08-16): en gym/estética/spa el paquete ES la
    // venta principal. El mostrador VENDE y CANJEA; el catálogo se queda en MANAGER+.
    'creditPacks:read', // Ver el catálogo de paquetes y el saldo de créditos del cliente
    'creditPacks:sell', // Vender un paquete en persona (cobrado por el POS)
    'creditPacks:redeem', // Descontar una sesión/clase ya pagada
    // Tarjetas de regalo (spec §9): el mostrador VENDE, COBRA con saldo y CONSULTA; ajustar, bloquear y cancelar quedan en
    // MANAGER+ (`giftCards:manage`). El mesero NO: el spec sólo se las da al cajero.
    'giftCards:read',
    'giftCards:sell',
    'giftCards:redeem',
    'referral:read', // Referral Program: read-only access
    'commissions:view_own', // Can view own commission earnings
    'teams:read',
    // TPV-specific permissions
    // Turno de la terminal (founder, 2026-08-16): sin esto el cajero no podía abrir su
    // turno —y sin turno el POS no cobra— ni hacer su corte al entregar caja. El
    // back-office de turnos (`shifts:create/close`) SE QUEDA en MANAGER+.
    'tpv-shifts:create', // Abrir el turno de la terminal
    'tpv-shifts:close', // Cerrar el turno y entregar el conteo de efectivo
    'tpv-tables:assign', // Can assign tables
    'tpv-time-entries:write', // Can clock in/out
    'tpv-products:read', // Can search products by barcode
    'tpv-payments:pay-later', // Can create pay-later orders
    // Serialized Inventory (SIMs, jewelry, etc.)
    'serialized-inventory:sell', // Can sell serialized items (scan & sell at TPV)
    'serialized-inventory:create', // Can register (Alta de Productos)
    // SIM custody — CASHIER can also be a "promoter" in PlayTelecom-style orgs
    // where promoter role is venue-configurable. Ownership is enforced at the
    // service layer (`assignedPromoterId === currentStaffId`).
    'tpv-sim-custody:accept',
    'tpv-sim-custody:reject',
    // Google Calendar Sync — staff can connect their own personal calendar
    'calendar:connect_self',
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'inventory:read',
    'orders:create',
    'products:read',
    'shifts:close',
    'shifts:create',
    'tables:update',
    // Encargos (escondida): sin casilla todavía, ver SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION
    'work-orders:read',
    'work-orders:manage',
  ],

  /**
   * MANAGER: Operational management
   */
  [StaffRole.MANAGER]: [
    'panel:access', // hz:e255fb63:D1: entrar al panel desde la computadora; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'customers:view-contact', // hz:e255fb63:D1: ver teléfono y correo del cliente; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'inventory:log-waste', // registrar merma desde el POS (además tiene inventory:adjust)
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS
    'cash-drawer:open-no-sale', // hz:e255fb63:D1: abrir el cajón sin una venta en el POS (founder, 28-dic: el mesero, con el PIN de un gerente)
    'inventory:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Inventario» en el POS
    'payments:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Ventas» (pestaña de transacciones) en el POS
    'cash-registers:manage', // «Administrar cajas»: crear, renombrar, fondo sugerido, archivar y elegir la caja de un aparato (D-M12)
    'cash-machine:configure', // habilita la PC de la máquina de efectivo (R5#10)
    'cash-machine:resolve', // resuelve un cobro de la máquina «Esperando» (R4-4)
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    'self-service:check-in', // Autoservicio 0.e — lista y check-in del kiosco
    'attendance:read', // Revisar el checador — nunca a roles de piso
    'attendance:manage',
    'home:read',
    'catalog-venue:read',
    'catalog-venue:request-override',
    'analytics:read',
    'analytics:export',
    'reports:read', // Dashboard reports (Sales Summary, Sales by Item, etc.)
    'settlements:read',
    'settlements:simulate',
    'accounting:read', // Capa A — estado de resultados (¿cuánto gané?), incluido
    'payments:routing-read', // MERCHANT_ROUTING_RULES: ver reglas de enrutamiento de merchants (editar = ADMIN+ vía payments:*)
    'tender-types:read', // Tipos de pago personalizados: ver el catálogo (editar = ADMIN+)
    'service-charges:read', // Cobros por servicio (descorche, servicio por grupo): ver el catálogo (editar = ADMIN+)
    'printers:read', // PRINT_STATIONS: ver impresoras, estaciones y ruteo de comandas
    'printers:manage', // PRINT_STATIONS: configurar impresoras, estaciones y ruteo (operativo — MANAGER+)
    'customer-display:*', // CUSTOMER_DISPLAY: la pantalla que ve el cliente en la tablet — MANAGER SÍ (spec §5.8), al revés que receipt-layout
    'menu:read',
    'menu:create',
    'menu:update',
    'menu:delete',
    'orders:read',
    'orders:read-all', // Ver el historial de ventas de todo el equipo (POS y terminal); de fábrica, como Square
    'orders:create',
    'orders:update',
    'orders:cancel',
    'orders:merge', // Fusionar cuentas — MANAGER+; WAITER queda a un PIN de distancia
    'orders:attach-customer', // Cliente olvidado en venta cobrada — MANAGER+, sin reemplazo.
    'area-tickets:issue',
    'area-tickets:checkout',
    'area-tickets:cancel',
    'area-tickets:deliver',
    'area-tickets:configure',
    // Confirmar cobro en caja externa (ruta EXTERNAL): es una afirmación sobre dinero que
    // alguien con autoridad hace a mano — trabajo de gerencia, no de cajero (ver CASHIER abajo).
    'area-tickets:confirm-external',
    'scale:use',
    'scale:configure',
    // Reservations & class sessions — managers operate the calendar (Square-style:
    // staff running the front desk see and book classes/appointments).
    'reservations:read',
    'reservations:create',
    'reservations:update',
    'reservations:cancel',
    'reservations:configure', // las reglas: depósito, cancelación, horario en línea y marca (hz:0e9fdf20:D25)
    'payments:read',
    'payments:create',
    'payments:refund',
    // «Devolver con: Efectivo de la caja» de un cobro que no fue en efectivo: el dinero sale del cajón — gerencia.
    // ADMIN/OWNER lo cubren con 'payments:*'; de CASHIER para abajo no (el POS pide el código de un encargado).
    'payments:refund-to-cash',
    'payments:resolve-no-instrument', // Cobro remoto: declarar «no se presentó tarjeta» libera la venta — decisión de gerencia
    'payments:reconcile-uncharged', // el cajero también lo tiene; gerencia lo conserva para poder resolverlo desde el dashboard
    'payment-link:read', // Can view and share existing payment links
    'payment-link:create', // Can create new payment links for collections
    'payment-link:update', // Can edit (pause / resume) payment links
    'shifts:read',
    'shifts:create',
    'shifts:update',
    // 🔴 `shifts:delete` NO va aquí — decisión del founder, 3-sep-2026: «editar sí, borrar no».
    // Corregir un número de un corte es trabajo de gerencia; hacer DESAPARECER el corte no, porque
    // el borrado es duro y las órdenes, pagos, comisiones y la sesión de gaveta que apuntaban al
    // turno quedan sueltas (`onDelete: SetNull`). El dinero sobrevive sin nada que lo firme.
    // Queda en ADMIN/OWNER vía `shifts:*`, y sigue en el catálogo por si un venue quiere
    // concedérselo a un gerente concreto desde el editor de roles.
    'shifts:close',
    'tables:read',
    'tables:update',
    'tables:manage-all', // Propiedad de mesa: puede modificar/cerrar mesas de otros meseros
    'tables:configure', // Plano de mesas en el dashboard (Configuración → Mesas y plano)
    'tpv:read',
    'tpv:create',
    'tpv:update',
    'tpv:delete',
    'tpv:command',
    'tpv:command:lock', // Lock/unlock terminals
    'tpv:command:maintenance', // Enter/exit maintenance mode
    'tpv:command:restart', // Restart terminal app
    'tpv:command:config', // Update terminal config
    'inventory:read',
    'inventory:create',
    'inventory:update',
    'inventory:delete',
    'inventory:adjust',
    'inventory-transfers:read',
    'inventory-transfers:request',
    'inventory-transfers:approve',
    'inventory-transfers:dispatch',
    'inventory-transfers:receive',
    'reviews:read',
    'reviews:respond',
    'marketing:read', // Fase 0: ver el aviso de privacidad — editarlo/mandar campañas es ADMIN+
    'teams:read',
    'teams:create',
    'teams:update',
    'teams:delete',
    'teams:invite',
    // 🔴 Fase 1: MANAGER tenía `customers:*`. Se abrió a sus cinco permisos explícitos —
    // que son EXACTAMENTE los que la plataforma usa hoy, así que no pierde nada— para que
    // el comodín no le conceda en silencio `customers:approve`. Decidir a quién se le deja
    // reservar en línea es decisión de dueño (founder, 2026-08-22), no del turno.
    // Si mañana nace otro `customers:algo`, hay que decidir a mano si MANAGER lo lleva.
    'customers:read', // Phase 1: Customer System
    'customers:create',
    'customers:update',
    'customers:delete',
    'customers:settle-balance',
    'customer-groups:*', // Phase 1: Customer System
    'loyalty:*', // Phase 1b: Loyalty System
    'discounts:*', // Phase 2: Full discount management
    'upsells:*', // Upsell: alta, aprobación y desempeño
    'coupons:*', // Phase 2: Full coupon management
    'creditPacks:*', // Credit pack/bundle management
    // Tarjetas de regalo: vender, cobrar con saldo, consultar y administrar (spec §9). Sin `giftCards:enable`: el gerente no mueve
    // el interruptor (founder, 3-nov-2026). ADMIN y OWNER lo traen por su comodín.
    'giftCards:read',
    'giftCards:sell',
    'giftCards:redeem',
    'giftCards:manage',
    'referral:read', // Referral Program: read-only access
    'referral:override-existing-customer', // Referral Program: can override existing-customer guard
    'referral:fulfill-courtesy', // Referral Program: can mark a FREE_PRODUCT courtesy as delivered
    'commissions:read', // Can view commission configs and staff earnings
    'commissions:view_own', // Can view own commission earnings
    // Cash Out (PlayTelecom back-office — view balances + generate Finanzas report; module-gated)
    'cash-out:read',
    'cash-out:report',
    'features:read',
    'features:write',
    'role-config:read', // Can view custom role display names
    // TPV-specific permissions
    'orders:comp', // Cortesía (4d): el nombre de su ruta. El viejo (`tpv-orders:comp`) ya no se guarda: lo genera la lista de la terminal.
    'tpv-orders:void', // Can void items
    'tpv-orders:discount', // Can apply custom discounts
    'tpv-tables:assign',
    'tpv-tables:write', // Can create/modify tables
    'tpv-tables:delete', // Can delete tables (security fix 2026-07-24 — spec §4.4: MANAGER was missing delete even though it already had write)
    'tpv-floor-elements:read',
    'tpv-floor-elements:write',
    'tpv-floor-elements:delete', // Can delete floor elements (same fix, mirrors tpv-tables:delete)
    'tpv-time-entries:read', // Can view time entries
    'tpv-time-entries:write',
    'tpv-payments:send-receipt',
    'tpv-payments:pay-later', // Can create pay-later orders
    'tpv-products:read',
    'tpv-products:write', // Can create products on-the-fly (Scan & Go)
    'tpv-reports:pay-later-aging', // Can view pay-later aging report
    'notifications:send', // Can send push notifications to staff
    // TPV Messages
    'tpv-messages:read', // Can view message delivery status
    // Serialized Inventory (SIMs, jewelry, etc.)
    'serialized-inventory:sell', // Can sell serialized items
    'serialized-inventory:create', // Can register (Alta de Productos)
    // Back-office sale verification review (PlayTelecom / Walmart)
    'sale-verifications:review', // Can approve/reject SIM-sale documentation from dashboard
    'sale-verifications:approve', // Decidir (aprobar/rechazar) la venta; `review` sólo la ve. PlayTelecom puede negarlo por rol
    // SIM custody — MANAGER = "Supervisor" in PlayTelecom role labels
    'sim-custody:assign-to-promoter', // Supervisor assigns SIMs to Promoter
    'sim-custody:collect-from-promoter', // Owning-supervisor reclaims from Promoter
    'sim-custody:view-all-supervisors', // Read-only peer visibility across supervisors
    // MANAGER can ALSO be a promoter in PlayTelecom (venue-configurable role).
    // Ownership is enforced at the service layer so adding these is safe.
    'tpv-sim-custody:accept',
    'tpv-sim-custody:reject',
    // Google Calendar Sync — connect own calendar + view venue connection status
    'calendar:connect_self',
    'calendar:view_status',
    // NO: tpv-messages:send (ADMIN+ only)
    // NO: tpv-terminal:settings (ADMIN+ only)
    // NO: tpv-reports (ADMIN+ only - except pay-later-aging)
    // NO: tpv-factory-reset (OWNER only)
    // NO: commissions:create/update/delete/approve/payout (ADMIN+ only)
    // NO: cfdi:configure (OWNER/ADMIN only)
    'online-orders:manage', // Pedidos en línea: ajustes y menú
    'online-orders:pause', // Pedidos en línea: pausar desde el piso (founder, 16-oct)
    // Facturación CFDI 4.0 (Pro-tier) — MANAGER can issue and view invoices
    'cfdi:issue',
    'cfdi:view',
    // Delivery Channels (Uber Eats, Rappi, DiDi vía Deliverect — Premium tier) — read-only
    'delivery-channels:snooze', // "me saturé": freno temporal de reparto desde el POS
    'delivery-channels:read',
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'discounts:apply',
    'discounts:read',
    'estimates:create',
    'features:update',
    'orders:cancel-unpaid',
    'orders:void',
    'products:read',
    'tables:pay-any',
    'tpv-reports:read',
    'tpv-settings:read',
    'tpv-settings:update',
    'tpv-shifts:close',
    'tpv-shifts:create',
    // Encargos (escondida): sin casilla todavía, ver SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION
    'work-orders:read',
    'work-orders:manage',
    'work-orders:view-costs',
  ],

  /**
   * ADMIN: Full venue management (excluding system-level permissions)
   */
  [StaffRole.ADMIN]: [
    'panel:access', // hz:e255fb63:D1: entrar al panel desde la computadora; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS (ADMIN/OWNER cubren inventario y pagos con su comodín)
    'cash-drawer:open-no-sale', // hz:e255fb63:D1: abrir el cajón sin una venta en el POS (founder, 28-dic: el mesero, con el PIN de un gerente)
    'cash-registers:manage', // «Administrar cajas»: crear, renombrar, fondo sugerido, archivar y elegir la caja de un aparato (D-M12)
    'cash-machine:configure', // habilita la PC de la máquina de efectivo (R5#10)
    'cash-machine:resolve', // resuelve un cobro de la máquina «Esperando» (R4-4)
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    'self-service:check-in', // Autoservicio 0.e — explícito: no hay comodín self-service:*
    'attendance:read', // Revisar el checador — nunca a roles de piso
    'attendance:manage',
    'staff-documents:read', // Expediente del personal — datos sensibles, sólo OWNER/ADMIN
    'staff-documents:write',
    'home:*',
    'catalog-venue:read',
    'catalog-venue:request-override',
    'analytics:*',
    'reports:*', // Dashboard reports (Sales Summary, Sales by Item, etc.)
    'settlements:*', // Available Balance (settlements) - was missing!
    'accounting:read', // Capa A — estado de resultados (¿cuánto gané?), incluido
    'accounting:reconcile', // Conciliación bancaria (confirmar matches) — PRO
    'accounting:manage', // Capa B fiscal — catálogo de cuentas (editar/seed) — PREMIUM (bundle CFDI)
    'menu:*',
    'orders:*',
    // El wildcard 'orders:*' NO expande dependencias, asi que el permiso de cotizar va
    // explicito (mismo motivo que el resto de los permisos nuevos de esta lista).
    'estimates:create',
    'printers:*', // PRINT_STATIONS: impresoras, estaciones y ruteo de comandas (feature gratis/core)
    'receipt-layout:*', // RECEIPT_LAYOUT: diseñar el ticket en papel — administrativo; MANAGER excluido a propósito
    'customer-display:*', // CUSTOMER_DISPLAY: la pantalla que ve el cliente en la tablet (marca, textos, pasos)
    'payments:*',
    'payments:resolve-no-instrument', // ya cabe en 'payments:*'; explícito para que la lista se lea sin expandir el comodín
    'payments:reconcile-uncharged', // el cajero también lo tiene; explícito para que la lista se lea sin expandir el comodín
    'tender-types:*', // Tipos de pago personalizados: crear/editar/ordenar el catálogo
    'service-charges:*', // Cobros por servicio (descorche, servicio por grupo): crear, editar y apagar
    'area-tickets:*', // Operate and configure multi-area retail tickets
    'scale:*', // Use and configure connected scales
    'payment:create-manual', // Record payments received outside Avoqado (cash, external terminal, transfer)
    'payment-link:*', // Create / manage shareable payment links (Stripe Connect + Blumon)
    'shifts:*',
    'reviews:*',
    'teams:*',
    'customers:*', // Phase 1: Customer System
    'customer-groups:*', // Phase 1: Customer System
    'loyalty:*', // Phase 1b: Loyalty System
    'discounts:*', // Phase 2: Full discount management
    'upsells:*', // Upsell: alta, aprobación y desempeño
    'coupons:*', // Phase 2: Full coupon management
    'creditPacks:*', // Credit pack/bundle management
    'giftCards:*', // Tarjetas de regalo: vender, cobrar con saldo, consultar y administrar (spec §9)
    'marketing:*', // Fase 0: aviso de privacidad + (Fase 1) campañas de correo
    // Referral Program (full management except no SUPERADMIN-only powers)
    'referral:read',
    'referral:configure',
    'referral:override-existing-customer',
    'referral:void-manual',
    'referral:export-csv',
    'referral:fulfill-courtesy',
    'serialized-inventory:*', // Serialized Inventory (SIMs, jewelry, etc.)
    'sale-verifications:review', // Can approve/reject SIM-sale documentation from dashboard
    'sale-verifications:approve', // Decidir (aprobar/rechazar) la venta; `review` sólo la ve. PlayTelecom puede negarlo por rol
    'inventory:org-manage', // Manage org-level item categories & serialized items
    // Commission System (can manage but NOT payout - OWNER only)
    'commissions:read',
    'commissions:create',
    'commissions:update',
    'commissions:delete',
    'commissions:view_own',
    'commissions:approve',
    // Pago por servicio (configurar y ver; cerrar y pagar es sólo del OWNER (staffpay:close))
    'staffpay:read',
    'staffpay:manage',
    // Cash Out (PlayTelecom back-office — config rate tables + calendar, generate report; module-gated)
    'cash-out:read',
    'cash-out:manage',
    'cash-out:report',
    'features:*',
    'notifications:*', // Can send push notifications
    'venues:*', // Can manage venue settings, billing, payment methods
    'billing:read', // Client billing surface (subscriptions / history / payment methods)
    'billing:subscriptions:read',
    'billing:subscriptions:manage', // Cancel/reactivate base plan, add/remove features, open portal
    'billing:history:read',
    'billing:payment-methods:read',
    'billing:payment-methods:manage',
    'tpv:*',
    'tables:*',
    'reservations:*',
    'inventory:*',
    'inventory-transfers:*',
    'products:*',
    'settings:manage', // Can manage role permissions
    'role-config:*', // Can customize role display names
    // TPV-specific permissions (all except factory-reset)
    // Ajustes de CADA aparato: pasos del cobro (propina, estrellas, recibo), pestaña de configuración de la terminal
    // y lo que el POS cambia de su propia ficha. Decisión del founder (15-oct-2026): el ADMIN los ve y los edita —
    // antes el GERENTE podía (vía `scale:configure`) y el ADMIN no, al revés de la jerarquía. Explícitos y no
    // `tpv-settings:*`, para que una acción nueva de ese recurso se decida aparte.
    'tpv-settings:read',
    'tpv-settings:update',
    'tpv-terminal:settings', // Can modify terminal configuration
    'tpv-devices:manage', // Can link external devices (iPad, tablets) for BLE payments
    'tpv-kiosk:enable', // Can enable/disable kiosk mode
    'tpv-orders:void',
    'tpv-orders:discount',
    // Turno de la terminal — abrir/cerrar el turno de la caja desde el POS.
    // `shifts:*` NO expande a este namespace, por eso van explícitos (mismo motivo
    // que el resto de los `tpv-*` de esta lista).
    'tpv-shifts:create',
    'tpv-shifts:close',
    'tpv-tables:assign',
    'tpv-tables:write',
    'tpv-tables:delete',
    'tpv-floor-elements:read',
    'tpv-floor-elements:write',
    'tpv-floor-elements:delete',
    'tpv-time-entries:read',
    'tpv-time-entries:write',
    'tpv-payments:send-receipt',
    'tpv-reports:read', // Can view reports
    'tpv-reports:export', // Can export data
    'tpv-reports:pay-later-aging', // Can view pay-later aging report
    'tpv-products:read',
    'tpv-products:write',
    'tpv-messages:read', // Can view messages
    'tpv-messages:send', // Can send messages to terminals
    // SIM custody inbox (ADMIN operates TPV in some venues too).
    'tpv-sim-custody:accept',
    'tpv-sim-custody:reject',
    // SIM custody admin operations — reassign SIMs between promotores + change category
    'sim-custody:reassign', // Bulk-move a held SIM from one promotor to another
    'sim-custody:reassign-supervisor', // Bulk-move a SUPERVISOR_HELD SIM from one supervisor to another
    'serialized-inventory:change-category', // Bulk-change category of non-sold SIMs
    // Google Calendar Sync — full venue control
    'calendar:manage_venue',
    'calendar:connect_self',
    'calendar:disconnect_staff',
    'calendar:view_status',
    // NO: venue-crypto:manage (SUPERADMIN only)
    // NO: tpv-factory-reset:execute (OWNER only - destructive)
    // NO: commissions:payout (OWNER only - financial)
    'online-orders:manage', // Pedidos en línea: ajustes y menú
    'online-orders:pause', // Pedidos en línea: pausar desde el piso (founder, 16-oct)
    // Facturación CFDI 4.0 (Pro-tier) — ADMIN has full CFDI access
    'cfdi:configure',
    'cfdi:issue',
    'cfdi:view',
    // Delivery Channels (Uber Eats, Rappi, DiDi vía Deliverect — Premium tier) — full management
    'delivery-channels:read',
    'delivery-channels:manage',
    'delivery-channels:request', // Solicitar activación — decisión de negocio (OWNER/ADMIN, NO MANAGER)
    // NO: delivery-channels:connect (SUPERADMIN only — crear/linkear canal o cambiar su
    // externalLocationId/externalAccountId; confused-deputy, spec §10.4, Fix A1 de la auditoría)
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'customers:read',
    'delivery-channels:snooze',
    'discounts:apply',
    'discounts:read',
    'features:read',
    'features:update',
    'inventory:read',
    'menu:read',
    'orders:read',
    'orders:update',
    'orders:void',
    'payments:read',
    'products:read',
    'reservations:read',
    'serialized-inventory:create',
    'settings:read',
    'shifts:close',
    'shifts:create',
    'shifts:read',
    'tables:read',
    'tables:update',
    'teams:read',
    'tpv:read',
    'venues:manage',
    'venues:read',
    // Encargos (escondida): sin casilla todavía, ver SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION
    'work-orders:read',
    'work-orders:manage',
    'work-orders:view-costs',
    'work-orders:configure',
  ],

  /**
   * OWNER: Full organization access (excluding system-level permissions)
   */
  [StaffRole.OWNER]: [
    'panel:access', // hz:e255fb63:D1: entrar al panel desde la computadora; de fábrica no lo traen mesero, cajera ni cocina (founder, 29-dic)
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS (ADMIN/OWNER cubren inventario y pagos con su comodín)
    'cash-drawer:open-no-sale', // hz:e255fb63:D1: abrir el cajón sin una venta en el POS (founder, 28-dic: el mesero, con el PIN de un gerente)
    'cash-registers:manage', // «Administrar cajas»: crear, renombrar, fondo sugerido, archivar y elegir la caja de un aparato (D-M12)
    'cash-machine:configure', // habilita la PC de la máquina de efectivo (R5#10)
    'cash-machine:resolve', // resuelve un cobro de la máquina «Esperando» (R4-4)
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    'self-service:check-in', // Autoservicio 0.e — explícito: no hay comodín self-service:*
    'attendance:read', // Revisar el checador — nunca a roles de piso
    'attendance:manage',
    'staff-documents:read', // Expediente del personal — datos sensibles, sólo OWNER/ADMIN
    'staff-documents:write',
    'home:*',
    'catalog-venue:read',
    'catalog-venue:request-override',
    'activity:read', // Bitácora de auditoría por-venue (Pro-tier, owner-only)
    'analytics:*',
    'reports:*', // Dashboard reports (Sales Summary, Sales by Item, etc.)
    'settlements:*', // Available Balance (settlements) - was missing!
    'accounting:read', // Capa A — estado de resultados (¿cuánto gané?), incluido
    'accounting:reconcile', // Conciliación bancaria (confirmar matches) — PRO
    'accounting:manage', // Capa B fiscal — catálogo de cuentas (editar/seed) — PREMIUM (bundle CFDI)
    'financialConnections:*', // Conectar/leer/desconectar cuentas bancarias del venue (self-connect)
    'printers:*', // PRINT_STATIONS: impresoras, estaciones y ruteo de comandas (feature gratis/core)
    'receipt-layout:*', // RECEIPT_LAYOUT: diseñar el ticket en papel — administrativo; MANAGER excluido a propósito
    'customer-display:*', // CUSTOMER_DISPLAY: la pantalla que ve el cliente en la tablet (marca, textos, pasos)
    'commissions:*', // Commission system (full control including payout)
    'staffpay:read',
    'staffpay:manage',
    'staffpay:close',
    'cash-out:*', // Cash Out (PlayTelecom same-day promoter commission) — full control
    'menu:*',
    'orders:*',
    // El wildcard 'orders:*' NO expande dependencias, asi que el permiso de cotizar va
    // explicito (mismo motivo que el resto de los permisos nuevos de esta lista).
    'estimates:create',
    'payments:*',
    'payments:resolve-no-instrument', // ya cabe en 'payments:*'; explícito para que la lista se lea sin expandir el comodín
    'payments:reconcile-uncharged', // el cajero también lo tiene; explícito para que la lista se lea sin expandir el comodín
    'tender-types:*', // Tipos de pago personalizados: crear/editar/ordenar el catálogo
    'service-charges:*', // Cobros por servicio (descorche, servicio por grupo): crear, editar y apagar
    'area-tickets:*', // Operate and configure multi-area retail tickets
    'scale:*', // Use and configure connected scales
    'payment:create-manual', // Record payments received outside Avoqado (cash, external terminal, transfer)
    'payment-link:*', // Create / manage shareable payment links (Stripe Connect + Blumon)
    'shifts:*',
    'reviews:*',
    'teams:*',
    'customers:*', // Phase 1: Customer System
    'customer-groups:*', // Phase 1: Customer System
    'loyalty:*', // Phase 1b: Loyalty System
    'discounts:*', // Phase 2: Full discount management
    'upsells:*', // Upsell: alta, aprobación y desempeño
    'coupons:*', // Phase 2: Full coupon management
    'creditPacks:*', // Credit pack/bundle management
    'giftCards:*', // Tarjetas de regalo: vender, cobrar con saldo, consultar y administrar (spec §9)
    'marketing:*', // Fase 0: aviso de privacidad + (Fase 1) campañas de correo
    // Referral Program (full management)
    'referral:read',
    'referral:configure',
    'referral:override-existing-customer',
    'referral:void-manual',
    'referral:export-csv',
    'referral:fulfill-courtesy',
    'features:*',
    'notifications:*', // Can send push notifications
    'venues:*', // Can manage venue settings, billing, payment methods
    'billing:read',
    'billing:subscriptions:read',
    'billing:subscriptions:manage',
    'billing:history:read',
    'billing:payment-methods:read',
    'billing:payment-methods:manage',
    'tpv:*',
    'tables:*',
    'reservations:*',
    'inventory:*',
    'inventory-transfers:*',
    'products:*',
    'settings:manage', // Can manage role permissions
    'role-config:*', // Can customize role display names
    // TPV-specific permissions (ALL including factory-reset)
    'tpv-settings:*', // Can read/update org-level TPV terminal config
    'tpv-terminal:settings',
    'tpv-devices:manage', // Can link external devices (iPad, tablets) for BLE payments
    'tpv-kiosk:enable', // Can enable/disable kiosk mode
    'tpv-orders:void',
    'tpv-orders:discount',
    // Turno de la terminal — abrir/cerrar el turno de la caja desde el POS.
    // `shifts:*` NO expande a este namespace, por eso van explícitos (mismo motivo
    // que el resto de los `tpv-*` de esta lista).
    'tpv-shifts:create',
    'tpv-shifts:close',
    'tpv-tables:assign',
    'tpv-tables:write',
    'tpv-tables:delete',
    'tpv-floor-elements:read',
    'tpv-floor-elements:write',
    'tpv-floor-elements:delete',
    'tpv-time-entries:read',
    'tpv-time-entries:write',
    'tpv-payments:send-receipt',
    'tpv-reports:read',
    'tpv-reports:export',
    'tpv-reports:pay-later-aging', // Can view pay-later aging report
    'tpv-products:read',
    'tpv-products:write',
    'tpv-messages:read', // Can view messages
    'tpv-messages:send', // Can send messages to terminals
    'tpv-factory-reset:execute', // ⚠️ CRITICAL: Can factory reset terminal (destructive)
    // Serialized Inventory (SIMs, jewelry, etc.)
    'serialized-inventory:sell', // Can sell serialized items
    'serialized-inventory:create', // Can register (Alta de Productos)
    'serialized-inventory:change-category', // Bulk-change category of non-sold SIMs
    'sale-verifications:review', // Can approve/reject SIM-sale documentation from dashboard
    'sale-verifications:approve', // Decidir (aprobar/rechazar) la venta; `review` sólo la ve. PlayTelecom puede negarlo por rol
    'sale-verifications:reopen', // Can revert an approved sale back to PENDING for re-review (OWNER only)
    'sale-verifications:edit', // Can edit/correct any sale (amount, forma de pago, tipo, estado) — OWNER only
    'manual-sales:create', // Can bulk-create SIM sales made outside the TPV (PlayTelecom / Walmart)
    // Org-level management
    'goals:org-manage', // Manage org-level sales goal defaults
    'inventory:org-manage', // Manage org-level item categories & serialized items
    'attendance:org-manage', // Manage org-level attendance defaults (check-in time, lateness, geofence)
    // SIM custody (OWNER = "Admin" in PlayTelecom role labels) — full chain control
    'sim-custody:assign-to-supervisor', // Admin bulk-assigns SIMs to a Supervisor
    'sim-custody:assign-to-promoter', // Admin can also assign down the chain if needed
    'sim-custody:assign-to-promoter-direct', // Admin bypass — skip Supervisor and assign directly to Promoter (emergencias / excepciones)
    'sim-custody:collect-from-promoter', // Admin can reclaim directly from Promoter (Baja de promotor, SIM defectuoso, recolección por Supervisor)
    'sim-custody:collect-from-supervisor', // Admin reclaims from Supervisor
    'sim-custody:view-all-supervisors', // Full cross-supervisor visibility
    'sim-custody:approve-registration', // Aprobar/rechazar solicitudes de alta de SIMs
    'sim-custody:reassign', // Bulk-move a held SIM from one promotor to another
    'sim-custody:reassign-supervisor', // Bulk-move a SUPERVISOR_HELD SIM from one supervisor to another
    // Allow OWNER to use TPV inbox too (edge case: venue owner also operates as promoter).
    'tpv-sim-custody:accept',
    'tpv-sim-custody:reject',
    // Google Calendar Sync — full venue control
    'calendar:manage_venue',
    'calendar:connect_self',
    'calendar:disconnect_staff',
    'calendar:view_status',
    // B4Bit Crypto Payments — venue owners need to configure crypto
    // settings for their own venues. SUPERADMIN still has full access via *:*.
    'venue-crypto:manage',
    // Datos fiscales del venue como receptor de las facturas de Avoqado (Constancia de
    // Situación Fiscal). OWNER-only, NO ADMIN/MANAGER: son los datos legales del negocio
    // (RFC, razón social, régimen fiscal) y el dueño es quien responde por ellos ante el SAT.
    'venue-fiscal-profile:manage',
    'online-orders:manage', // Pedidos en línea: ajustes y menú
    'online-orders:pause', // Pedidos en línea: pausar desde el piso (founder, 16-oct)
    // Facturación CFDI 4.0 (Pro-tier) — OWNER has full CFDI access
    'cfdi:configure',
    'cfdi:issue',
    'cfdi:view',
    // Delivery Channels (Uber Eats, Rappi, DiDi vía Deliverect — Premium tier) — full management
    'delivery-channels:read',
    'delivery-channels:manage',
    'delivery-channels:request', // Solicitar activación — decisión de negocio (OWNER/ADMIN, NO MANAGER)
    // NO: delivery-channels:connect (SUPERADMIN only — crear/linkear canal o cambiar su
    // externalLocationId/externalAccountId; confused-deputy, spec §10.4, Fix A1 de la auditoría)
    // Lo que antes le sumaban las dependencias al evaluar, escrito (fase 6, hz:a3cf9914:D29): la lista es completa.
    'analytics:read',
    'commissions:read',
    'customers:read',
    'delivery-channels:snooze',
    'discounts:apply',
    'discounts:read',
    'features:read',
    'features:update',
    'inventory:read',
    'menu:read',
    'orders:read',
    'orders:update',
    'orders:void',
    'payments:read',
    'products:read',
    'reservations:read',
    'settings:read',
    'shifts:close',
    'shifts:create',
    'shifts:read',
    'tables:read',
    'tables:update',
    'teams:read',
    'tpv:read',
    'venues:manage',
    'venues:read',
    // Encargos (escondida): sin casilla todavía, ver SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION
    'work-orders:read',
    'work-orders:manage',
    'work-orders:view-costs',
    'work-orders:configure',
  ],

  /**
   * SUPERADMIN: System-wide access
   */
  [StaffRole.SUPERADMIN]: [
    'class-sessions:read-assigned', // Fase 8 — su propia clase, sólo lectura
    '*:*', // All permissions (covers sale-verifications:reopen and any future perm)
    'sale-verifications:reopen', // Explicit for clarity — reopen approved sales for re-review
    'sale-verifications:edit', // Explicit for clarity — edit/correct sales
    'manual-sales:create', // Explicit for clarity — bulk-create SIM sales made outside the TPV
  ],
}

/**
 * Role hierarchy levels (higher number = more permissions)
 * Used for determining which roles can modify other roles
 */
export const ROLE_HIERARCHY: Record<StaffRole, number> = {
  [StaffRole.VIEWER]: 1,
  [StaffRole.HOST]: 2,
  [StaffRole.KITCHEN]: 3,
  [StaffRole.WAITER]: 4,
  [StaffRole.CASHIER]: 5,
  [StaffRole.MANAGER]: 6,
  [StaffRole.ADMIN]: 7,
  [StaffRole.OWNER]: 8,
  [StaffRole.SUPERADMIN]: 9,
}

/**
 * Defines which roles can modify permissions for which other roles
 *
 * Rules:
 * - OWNER can modify: OWNER, ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, HOST, VIEWER
 * - ADMIN can modify: ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, HOST, VIEWER (NOT OWNER)
 * - Both can modify their own role permissions (with self-lockout protection)
 */
export const MODIFIABLE_ROLES_BY_LEVEL: Record<StaffRole, StaffRole[]> = {
  [StaffRole.SUPERADMIN]: [
    StaffRole.SUPERADMIN,
    StaffRole.OWNER,
    StaffRole.ADMIN,
    StaffRole.MANAGER,
    StaffRole.CASHIER,
    StaffRole.WAITER,
    StaffRole.KITCHEN,
    StaffRole.HOST,
    StaffRole.VIEWER,
  ],
  [StaffRole.OWNER]: [
    StaffRole.OWNER,
    StaffRole.ADMIN,
    StaffRole.MANAGER,
    StaffRole.CASHIER,
    StaffRole.WAITER,
    StaffRole.KITCHEN,
    StaffRole.HOST,
    StaffRole.VIEWER,
  ],
  [StaffRole.ADMIN]: [
    StaffRole.ADMIN,
    StaffRole.MANAGER,
    StaffRole.CASHIER,
    StaffRole.WAITER,
    StaffRole.KITCHEN,
    StaffRole.HOST,
    StaffRole.VIEWER,
  ],
  [StaffRole.MANAGER]: [],
  [StaffRole.CASHIER]: [],
  [StaffRole.WAITER]: [],
  [StaffRole.KITCHEN]: [],
  [StaffRole.HOST]: [],
  [StaffRole.VIEWER]: [],
}

/**
 * Critical permissions that should NOT be removed from a user's own role
 * Prevents self-lockout scenarios
 *
 * Example: ADMIN removing 'settings:manage' from ADMIN role would lock themselves out
 */
export const CRITICAL_PERMISSIONS = ['settings:manage', 'settings:read', 'teams:read', 'teams:update']

/** Lo que un puesto puede en un negocio que no lo ha editado. SUPERADMIN siempre, todo. */
export function permisosDeFabrica(role: StaffRole): string[] {
  return role === StaffRole.SUPERADMIN ? ['*:*'] : [...(DEFAULT_PERMISSIONS[role] ?? [])]
}

/**
 * ¿Una lista de permisos YA resuelta concede `requiredPermission`?
 *
 * Es la ÚNICA regla de comodines del backend: el permiso exacto, `recurso:*`, `*:acción`
 * o `*:*`. Una segunda copia de esta regla sería otra forma de que dos candados contesten distinto.
 */
export function permissionListGrants(permissions: ReadonlySet<string> | readonly string[], requiredPermission: string): boolean {
  const lista: ReadonlySet<string> = permissions instanceof Set ? permissions : new Set(permissions)

  // Check for wildcard (all permissions)
  if (lista.has('*:*')) return true

  // Check exact permission
  if (lista.has(requiredPermission)) return true

  // Check wildcard permissions (e.g., 'tpv:*' matches 'tpv:create')
  const [resource, action] = requiredPermission.split(':')
  if (lista.has(`${resource}:*`)) return true
  if (lista.has(`*:${action}`)) return true

  return false
}

/** ¿La fábrica del puesto concede este permiso? Para un negocio de verdad se pregunta por su fila: `filaConcede`. */
export function fabricaConcede(role: StaffRole, requiredPermission: string): boolean {
  return permissionListGrants(permisosDeFabrica(role), requiredPermission)
}

/**
 * ¿Un Conjunto de Permisos concede `requiredPermission`? El conjunto REEMPLAZA al puesto y es LISTA EXACTA: concede lo que nombra
 * (con la regla de comodines de `permissionListGrants`), sin sumarle dependencias ni la fábrica del puesto.
 *
 * 🔴 hz:58b9ff48:D2: antes le sumaba las dependencias de un mapa y la persona recibía permisos que el
 * dueño no veía marcados («Aplicar descuentos» daba «Editar cuentas»). Lo que se ve es lo que se guarda, como en los puestos.
 */
export function evaluatePermissionList(effectivePermissions: string[], requiredPermission: string): boolean {
  return permissionListGrants(effectivePermissions, requiredPermission)
}

/**
 * «Ver el historial de ventas de todo el equipo» (`orders:read-all`) en CONJUNTOS de permisos: sólo se quita A PROPÓSITO.
 *
 * Un conjunto REEMPLAZA al rol y el permiso nació de fábrica. Quien escribe un conjunto sin conocerlo (un panel de una versión
 * anterior, o una pestaña abierta desde antes de publicar que guarda encima de uno ya migrado) lo dejaría sin él, y esa
 * cajera o gerente pasaría a ver sólo su historial en «Pedidos» (POS) y en «Historial de Pagos» (TPV) sin que nadie lo
 * decidiera. Por eso, si la lista abre alguna de las dos listas que el permiso recorta (`orders:read` o `payments:read`, por
 * sí, por dependencia o por comodín: la misma regla de la migración 20261130200000) y no lo trae, se le agrega; salvo que
 * quien guarda diga que lo quitó (`quitadoAProposito`, la casilla apagada en un panel que sí lo conoce).
 *
 * Al EDITAR manda lo que el conjunto ya tenía guardado (`guardadas`): si ya estaba restringido (abría cuentas o cobros sin el
 * permiso), se queda restringido aunque lo guarde un panel que no lo conoce o sólo se le cambie el nombre; si lo tenía y la
 * lista nueva no lo trae, se conserva. Así quien guarda sin decir nada nunca cambia el historial del equipo, en ningún sentido.
 * Devuelve la MISMA lista cuando no hay nada que agregar.
 */
export function conHistorialDelEquipo(permissions: string[], quitadoAProposito: boolean, guardadas?: string[]): string[] {
  const abre = (lista: string[]) => evaluatePermissionList(lista, 'orders:read') || evaluatePermissionList(lista, 'payments:read')
  const loTrae = (lista: string[]) => evaluatePermissionList(lista, 'orders:read-all')
  if (quitadoAProposito || loTrae(permissions) || !abre(permissions)) return permissions
  if (guardadas && abre(guardadas) && !loTrae(guardadas)) return permissions // ya estaba restringido: se queda así
  return [...permissions, 'orders:read-all']
}

/**
 * Check if a role can modify permissions for another role
 *
 * @param modifierRole The role attempting to modify permissions
 * @param targetRole The role being modified
 * @returns true if modifierRole can modify targetRole
 */
export function canModifyRole(modifierRole: StaffRole, targetRole: StaffRole): boolean {
  const modifiableRoles = MODIFIABLE_ROLES_BY_LEVEL[modifierRole] || []
  return modifiableRoles.includes(targetRole)
}

/**
 * Whether a user with `assignerRole` may ASSIGN `targetRole` to a person
 * (invite a new member, change a member's role, or set an org-wide role).
 *
 * This is deliberately DIFFERENT from `canModifyRole`, which governs editing a
 * role's permission SET (and treats MANAGER/below as managing no roles at all).
 * Assigning a role to a person is a normal team operation a MANAGER legitimately
 * does (e.g. inviting a WAITER), so the rule here is purely hierarchical:
 *
 * - You may assign any role at or below your own level (`<=`), so co-OWNERs can
 *   still invite OWNERs and a MANAGER can still invite a WAITER.
 * - You may NEVER assign SUPERADMIN unless you already are a SUPERADMIN. This is
 *   the platform-admin boundary and must not be crossable from an org/venue role
 *   endpoint (see the privilege-escalation fix: an OWNER writing role=SUPERADMIN
 *   was becoming a global superadmin via checkPermission's SUPERADMIN bypass).
 *
 * `assignerRole` MUST be the caller's role resolved for the TARGET venue/org,
 * not their raw JWT role (which may be for a different venue).
 */
export function canAssignRole(assignerRole: StaffRole, targetRole: StaffRole): boolean {
  if (targetRole === StaffRole.SUPERADMIN) {
    return assignerRole === StaffRole.SUPERADMIN
  }
  return (ROLE_HIERARCHY[targetRole] || 0) <= (ROLE_HIERARCHY[assignerRole] || 0)
}

/**
 * Can the caller GRANT a single permission (put it in a permission set / custom role)?
 * `callerPerms` is the caller's ceiling (see `ungrantablePermissions`) — the permission
 * analog of `canAssignRole`. Prevents an ADMIN from folding `*:*` (or OWNER-only perms
 * like `staffpay:close`) into a set and assigning it to escalate past their level.
 * Wildcards are handled literally: only a `*:*` holder can grant `*:*`, only a `res:*`
 * holder can grant `res:*`, etc.
 */
function callerCanGrant(callerPerms: string[], perm: string): boolean {
  if (perm === '*:*') return callerPerms.includes('*:*')
  if (perm.endsWith(':*')) {
    const resource = perm.slice(0, -2)
    return callerPerms.includes('*:*') || callerPerms.includes(`${resource}:*`)
  }
  if (perm.startsWith('*:')) {
    const action = perm.slice(2)
    return callerPerms.includes('*:*') || callerPerms.includes(`*:${action}`)
  }
  return permissionListGrants(callerPerms, perm)
}

/** Los niveles que ofrece «Crear Conjunto» en el panel: Estándar, Mejorado y Completo. */
export const NIVELES_DE_PARTIDA = [StaffRole.CASHIER, StaffRole.MANAGER, StaffRole.ADMIN] as const

/**
 * Returns the subset of `requested` permissions the caller (by role) may NOT grant.
 * Empty array = the caller is allowed to grant every requested permission. SUPERADMIN
 * (and any future `*:*` role) can grant anything. Callers should reject the write when
 * this is non-empty.
 *
 * El techo es la fábrica de su rol MÁS la de los niveles de «Crear Conjunto» que ya puede editar como puesto: `tpv-payments:pay-later`
 * sólo viene de fábrica en los puestos de abajo, y sin él ni el dueño podía guardar «Estándar» (hz:76b83345:D1). Sólo esos niveles:
 * lo que nada más trae el mesero (`cash-out:withdraw`) no entra. Y no se agrega a la fábrica de ADMIN u OWNER: eso le devolvería
 * «Cobrar» a quien se lo quitaron.
 */
export function ungrantablePermissions(callerRole: StaffRole, requested: string[]): string[] {
  const niveles = NIVELES_DE_PARTIDA.filter(nivel => canModifyRole(callerRole, nivel))
  const callerPerms = [callerRole, ...niveles].flatMap(rol => DEFAULT_PERMISSIONS[rol] ?? [])
  if (callerPerms.includes('*:*')) return [] // full-wildcard caller can grant anything
  return requested.filter(perm => !callerCanGrant(callerPerms, perm))
}

/**
 * Check if a permission is critical (should not be removed from own role)
 *
 * @param permission Permission string (e.g., "settings:manage")
 * @returns true if permission is critical
 */
export function isCriticalPermission(permission: string): boolean {
  return CRITICAL_PERMISSIONS.includes(permission)
}

/**
 * Get the numeric hierarchy level of a role
 *
 * @param role StaffRole
 * @returns Numeric level (1-9, higher = more permissions)
 */
export function getRoleHierarchyLevel(role: StaffRole): number {
  return ROLE_HIERARCHY[role] || 0
}

/**
 * Sin casilla hasta que exista la función (hz:30cef9bc:D1, 18-dic-2026): nada ejecuta las reglas de comandos programados ni de
 * geovallas y no hay pantalla. Sus rutas los siguen pidiendo; sólo llegan por comodín (`tpv:*` del ADMIN, `*:*`). No son
 * «sensibles» al guardar o restablecer un puesto: como casillas nunca lo fueron, y lo que no se ve no puede frenar al dueño.
 *
 * Los de Encargos sí vienen de fábrica, pero la función está escondida (`seOfrecenEncargos`): su casilla nace cuando se prenda.
 */
export const SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION = [
  'tpv:command:schedule',
  'tpv:command:geofence',
  'work-orders:read',
  'work-orders:manage',
  'work-orders:view-costs',
  'work-orders:configure',
] as const

/**
 * Get all valid permissions in the system
 * La fábrica, el catálogo y lo que todavía no tiene casilla.
 *
 * @returns Array of all valid permission strings
 */
export function getAllValidPermissions(): string[] {
  const permissions = new Set<string>()

  // Add all permissions from DEFAULT_PERMISSIONS
  Object.values(DEFAULT_PERMISSIONS).forEach(perms => {
    perms.forEach(p => {
      if (p !== '*:*') permissions.add(p)
    })
  })

  SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION.forEach(p => permissions.add(p))

  // Add all individual permissions by resource
  Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE).forEach(perms => {
    perms.forEach(p => permissions.add(p))
  })

  return Array.from(permissions).sort()
}

/**
 * Check if a permission string is valid (exists in the system)
 *
 * @param permission Permission string to validate
 * @returns true if permission is valid, false if unknown/typo
 */
export function isValidPermission(permission: string): boolean {
  // Wildcard is always valid
  if (permission === '*:*') return true
  // Etapa A de hz:e255fb63:D1: sólo se ACEPTA en una lista que ya lo traiga (si se regresa de la etapa C a ésta). No es conocido todavía: si
  // lo fuera, abrir un comodín lo guardaría en el puesto y cambiaría la versión del editor con todo apagado.
  if (PERMISOS_SIN_PRENDER.includes(permission)) return true

  // Check if it's a resource:* or *:action wildcard
  if (permission.includes('*')) {
    const [resource, action] = permission.split(':')
    if (resource === '*' || action === '*') {
      // Validate the non-wildcard part exists in some permission
      const allPerms = getAllValidPermissions()
      return allPerms.some(p => {
        const [r, a] = p.split(':')
        if (resource === '*') return a === action
        if (action === '*') return r === resource
        return false
      })
    }
  }

  // Check exact match
  const allPerms = getAllValidPermissions()
  return allPerms.includes(permission)
}

/**
 * Validate permission format
 * Returns error message if invalid, null if valid
 *
 * @param permission Permission string to validate
 * @returns Error message or null
 */
export function validatePermissionFormat(permission: string): string | null {
  // Allow wildcard
  if (permission === '*:*') return null

  // Check format: "resource:action" or "resource:action:subaction" (for granular TPV commands)
  const parts = permission.split(':')
  if (parts.length < 2 || parts.length > 3) {
    return `Invalid format: "${permission}". Expected format: "resource:action" or "resource:action:subaction"`
  }

  const [resource, action] = parts
  if (!resource || !action) {
    return `Invalid format: "${permission}". Both resource and action are required`
  }

  // Check if permission exists in system
  if (!isValidPermission(permission)) {
    return `Unknown permission: "${permission}". This may be a typo or deprecated permission`
  }

  return null
}

/**
 * All individual permissions by resource
 * Used to expand resource wildcards like "home:*" to ["home:read"]
 *
 * ⚠️ CRITICAL: This must match the frontend PERMISSION_CATEGORIES in:
 * `avoqado-web-dashboard/src/lib/permissions/roleHierarchy.ts`
 */
export const INDIVIDUAL_PERMISSIONS_BY_RESOURCE: Record<string, string[]> = {
  // hz:e255fb63:D1: «Entrar al panel (computadora)». Dueño y administrador entran por su puesto (`panelDelNegocio.ts`).
  panel: ['panel:access'],
  home: ['home:read'],
  'catalog-venue': ['catalog-venue:read', 'catalog-venue:request-override'],
  activity: ['activity:read'],
  analytics: ['analytics:read', 'analytics:export'],
  settlements: ['settlements:read', 'settlements:simulate'],
  accounting: ['accounting:read', 'accounting:reconcile', 'accounting:manage'],
  reports: ['reports:read', 'reports:export'],
  menu: ['menu:read', 'menu:create', 'menu:update', 'menu:delete', 'menu:import'],
  orders: [
    'orders:read',
    'orders:read-all',
    'orders:create',
    'orders:update',
    'orders:attach-customer',
    'orders:cancel',
    'orders:cancel-unpaid',
    'orders:comp',
    'orders:void',
    'orders:merge',
  ],
  // Presupuestos / cotizaciones del POS. Leerlos se queda en `orders:read`.
  estimates: ['estimates:create'],
  'area-tickets': [
    'area-tickets:issue',
    'area-tickets:checkout',
    'area-tickets:cancel',
    'area-tickets:deliver',
    'area-tickets:configure',
    'area-tickets:confirm-external', // Confirmar cobro en caja externa (ruta EXTERNAL — Avoqado nunca vio ese cobro)
  ],
  scale: ['scale:use', 'scale:configure'],
  payments: [
    'payments:read',
    'payments:create',
    'payments:refund',
    'payments:refund-to-cash', // Devolver en efectivo un cobro que no fue en efectivo (MANAGER+)
    'payments:routing-read',
    'payments:routing-manage',
    // Cobro remoto: confirmar en la terminal que NO se presentó tarjeta (cierra el intento como OPERATOR_RECONCILED_NO_CHARGE y
    // libera la venta para recobrarla). Misma clase de decisión que un reembolso: MANAGER+, nunca roles de piso.
    'payments:resolve-no-instrument',
    // Cobro remoto: el CAJERO declara que MIRÓ la pantalla de la terminal y no hubo cobro; libera la venta y la
    // ranura de golpe. Distinto del de arriba —aquél afirma que nadie presentó tarjeta— y por eso es permiso propio.
    'payments:reconcile-uncharged',
    // hz:a3cf9914:D28 (4c): entrar a «Ventas» (pestaña de transacciones) en el POS. Sólo navegación: cada dato lo sigue cuidando su propio permiso.
    'payments:pos-section',
  ],
  // Tipos de pago personalizados (VenueTenderType) — catálogo de tenders del venue.
  // NO confundir con billing:payment-methods (tarjetas Stripe de facturación).
  'tender-types': ['tender-types:read', 'tender-types:manage'],
  // Cobros por servicio: el catálogo que da de alta el negocio. Ponerlos o quitarlos en una cuenta sigue siendo `orders:update`.
  'service-charges': ['service-charges:read', 'service-charges:manage'],
  printers: ['printers:read', 'printers:manage'],
  'receipt-layout': ['receipt-layout:read', 'receipt-layout:manage'],
  'customer-display': ['customer-display:read', 'customer-display:update'],
  // Singular `payment` namespace for admin-only, one-off payment actions.
  payment: ['payment:create-manual'],
  shifts: ['shifts:read', 'shifts:create', 'shifts:update', 'shifts:delete', 'shifts:close'],
  // Cajón físico (Android/iOS): ver el esperado durante el día = conteo NO ciego (Toast: Full vs Blind).
  // hz:a3cf9914:D28 (4c): `pos-section` = entrar a «Caja» y «Cierre del día» en el POS (sólo navegación).
  // hz:e255fb63:D1: `open-no-sale` = «Abrir cajón» sin una venta. El cajón que se abre solo al cobrar en efectivo no lo pide.
  'cash-drawer': ['cash-drawer:view-expected', 'cash-drawer:pay-out', 'cash-drawer:pos-section', 'cash-drawer:open-no-sale'],
  'cash-registers': ['cash-registers:manage'],
  // Máquina de efectivo (QuickPay Mini): habilitar la PC que le habla y resolver un cobro en duda. MANAGER+ de fábrica.
  'cash-machine': ['cash-machine:configure', 'cash-machine:resolve'],
  tpv: [
    'tpv:read',
    'tpv:create',
    'tpv:update',
    'tpv:delete',
    'tpv:command',
    'tpv:command:lock',
    'tpv:command:maintenance',
    'tpv:command:restart',
    'tpv:command:shutdown',
    'tpv:command:config',
    'tpv:command:wipe',
    'tpv:command:bulk',
    // «Programar comandos» y «Gestionar geovallas» sin casilla hasta que exista la función (hz:30cef9bc:D1, 18-dic-2026):
    // nada ejecuta sus reglas. Sus nombres siguen en `PERMISOS_FUERA_DEL_CATALOGO` (regla 5: un nombre conocido no se quita).
  ],
  inventory: [
    'inventory:read',
    'inventory:create',
    'inventory:update',
    'inventory:delete',
    'inventory:adjust',
    'inventory:log-waste',
    'inventory:org-manage',
    'inventory:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Inventario» en el POS (sólo navegación)
  ],
  'inventory-transfers': [
    'inventory-transfers:read',
    'inventory-transfers:request',
    'inventory-transfers:approve',
    'inventory-transfers:dispatch',
    'inventory-transfers:receive',
  ],
  reviews: ['reviews:read', 'reviews:respond'],
  // Fase 0 (aviso de privacidad + consentimiento). `send` nace ya para el editor de roles
  // aunque su ruta llega hasta la Fase 1 del spec de campañas de correo.
  marketing: ['marketing:read', 'marketing:manage', 'marketing:send'],
  teams: ['teams:read', 'teams:create', 'teams:update', 'teams:delete', 'teams:invite'],
  'staff-documents': ['staff-documents:read', 'staff-documents:write'],
  attendance: ['attendance:read', 'attendance:manage'],
  tables: ['tables:read', 'tables:update', 'tables:manage-all', 'tables:pay-any', 'tables:configure'],
  reservations: [
    'reservations:read',
    'reservations:create',
    'reservations:update',
    'reservations:cancel',
    'reservations:configure', // hz:0e9fdf20:D25: las reglas del negocio, aparte de atender la agenda
    'reservations:manage-passes',
  ],
  'class-sessions': ['class-sessions:read-assigned'],
  'self-service': ['self-service:check-in'],
  settings: ['settings:read', 'settings:manage'],
  // «Editar datos de la sucursal» (hz:a3cf9914:D31): nombre, dirección, contacto, logo, portada y colores; lo demás sigue con venues:manage.
  venues: ['venues:read', 'venues:update', 'venues:edit-info'],
  customers: [
    'customers:read',
    'customers:view-contact',
    'customers:create',
    'customers:update',
    'customers:delete',
    'customers:settle-balance',
    // Fase 1: aprobar/rechazar a un cliente para que pueda reservar en línea. Default
    // OWNER/ADMIN; se expone aquí para que un venue pueda concedérselo a MANAGER a mano.
    'customers:approve',
  ],
  'customer-groups': ['customer-groups:read', 'customer-groups:create', 'customer-groups:update', 'customer-groups:delete'],
  loyalty: ['loyalty:read', 'loyalty:create', 'loyalty:update', 'loyalty:delete', 'loyalty:redeem', 'loyalty:adjust', 'loyalty:expire'],
  discounts: ['discounts:read', 'discounts:create', 'discounts:update', 'discounts:delete', 'discounts:apply'],
  // Upsell "¿Algo más?" (feature UPSELL). Aprobar/descartar propuestas = upsells:update.
  upsells: ['upsells:read', 'upsells:create', 'upsells:update', 'upsells:delete'],
  coupons: ['coupons:read', 'coupons:create', 'coupons:update', 'coupons:delete', 'coupons:redeem'],
  // Credit packs / bundles — venue-level credit packages (e.g. class packs, prepaid plans).
  // Routes live in dashboard/creditPack.routes.ts.
  // `sell` y `redeem` son los permisos de MOSTRADOR (operar); create/update/delete son los
  // de CATÁLOGO (administrar). Sin estas dos líneas el permiso existiría en el backend y
  // sería inasignable desde el editor de roles del dashboard.
  creditPacks: [
    'creditPacks:read',
    'creditPacks:create',
    'creditPacks:update',
    'creditPacks:delete',
    'creditPacks:sell',
    'creditPacks:redeem',
  ],
  // Tarjetas de regalo (fase 1a). `sell` y `redeem` son de MOSTRADOR; `manage` (ajustar, bloquear, reponer, cancelar una
  // venta) es de gerencia. Sin esta entrada `giftCards:*` no se expande y el editor de roles no puede asignarlos.
  giftCards: ['giftCards:read', 'giftCards:sell', 'giftCards:redeem', 'giftCards:manage', 'giftCards:enable'],
  // Referral Program (was missing from the catalog entirely — pre-existing
  // CATALOG_GAP for the 5 perms below; adding this key fixes all of them
  // as a side effect of registering the new `referral:fulfill-courtesy`).
  referral: [
    'referral:read',
    'referral:configure',
    'referral:override-existing-customer',
    'referral:void-manual',
    'referral:export-csv',
    'referral:fulfill-courtesy',
  ],
  // Shareable payment links (Stripe Connect + Blumon E-commerce).
  // Routes live in dashboard/paymentLink.routes.ts under the parent `payment-link:read` gate.
  'payment-link': ['payment-link:read', 'payment-link:create', 'payment-link:update'],
  features: ['features:read', 'features:update'],
  notifications: ['notifications:send'],
  products: ['products:read', 'products:create', 'products:update', 'products:delete'],
  'role-config': ['role-config:read', 'role-config:update'], // Custom role display names
  'tpv-settings': ['tpv-settings:read', 'tpv-settings:update'],
  billing: [
    'billing:read',
    'billing:subscriptions:read',
    'billing:subscriptions:manage',
    'billing:history:read',
    'billing:payment-methods:read',
    'billing:payment-methods:manage',
    'billing:tokens:read',
    'billing:tokens:purchase',
  ],
  // TPV-specific permissions (granular features)
  'tpv-terminal': ['tpv-terminal:settings'],
  'tpv-devices': ['tpv-devices:manage'], // External devices (iPad, tablets) for BLE payments
  'tpv-kiosk': ['tpv-kiosk:enable'], // Kiosk/self-service mode
  // `tpv-orders:comp` ya no es casilla: la cortesía es `orders:comp`, el nombre de su ruta (4d, `PERMISOS_FUERA_DEL_CATALOGO`).
  'tpv-orders': ['tpv-orders:void', 'tpv-orders:discount'],
  'tpv-payments': ['tpv-payments:send-receipt', 'tpv-payments:pay-later'],
  'tpv-shifts': ['tpv-shifts:create', 'tpv-shifts:close'],
  'tpv-tables': ['tpv-tables:assign', 'tpv-tables:write', 'tpv-tables:delete'],
  'tpv-floor-elements': ['tpv-floor-elements:read', 'tpv-floor-elements:write', 'tpv-floor-elements:delete'],
  'tpv-customers': ['tpv-customers:read', 'tpv-customers:create'],
  'tpv-time-entries': ['tpv-time-entries:read', 'tpv-time-entries:write'],
  'tpv-reports': ['tpv-reports:read', 'tpv-reports:export', 'tpv-reports:pay-later-aging'],
  'tpv-products': ['tpv-products:read', 'tpv-products:write'],
  'tpv-messages': ['tpv-messages:read', 'tpv-messages:send'],
  'tpv-factory-reset': ['tpv-factory-reset:execute'],
  // Serialized Inventory (SIMs, jewelry, etc.)
  'serialized-inventory': ['serialized-inventory:sell', 'serialized-inventory:create', 'serialized-inventory:change-category'],
  // Sale Verifications back-office review (PlayTelecom / Walmart documentation flow)
  'sale-verifications': ['sale-verifications:review', 'sale-verifications:approve', 'sale-verifications:reopen', 'sale-verifications:edit'],
  // Manual Sales (bulk-create SIM sales made outside the TPV — PlayTelecom / Walmart)
  'manual-sales': ['manual-sales:create'],
  // SIM custody (PlayTelecom chain-of-custody: Admin → Supervisor → Promoter)
  'sim-custody': [
    'sim-custody:assign-to-supervisor',
    'sim-custody:assign-to-promoter',
    'sim-custody:assign-to-promoter-direct',
    'sim-custody:collect-from-promoter',
    'sim-custody:collect-from-supervisor',
    'sim-custody:view-all-supervisors',
    'sim-custody:approve-registration',
    'sim-custody:reassign',
    'sim-custody:reassign-supervisor',
  ],
  'tpv-sim-custody': ['tpv-sim-custody:accept', 'tpv-sim-custody:reject'],
  // Venue Crypto Config (per-venue B4Bit device management)
  'venue-crypto': ['venue-crypto:manage'],
  // Commission System (staff bonuses based on sales)
  commissions: [
    'commissions:read',
    'commissions:create',
    'commissions:update',
    'commissions:delete',
    'commissions:view_own',
    'commissions:approve',
    'commissions:payout',
    'commissions:org-manage',
  ],
  // Pago por servicio (tabla de pagos por nivel y sede)
  staffpay: ['staffpay:read', 'staffpay:manage', 'staffpay:close'],
  // Cash Out (PlayTelecom same-day promoter commission — module-gated, white-label)
  'cash-out': ['cash-out:read', 'cash-out:view_own', 'cash-out:withdraw', 'cash-out:manage', 'cash-out:report'],
  // Org-level goals management
  goals: ['goals:org-manage'],
  // Google Calendar Sync (Phase 1)
  // - manage_venue: connect/disconnect the venue master calendar (OWNER/ADMIN)
  // - connect_self: connect/disconnect your own personal calendar (any operational role)
  // - disconnect_staff: force-disconnect another staff member's personal calendar (audit, OWNER/ADMIN)
  // - view_status: view calendar connection status for the venue (OWNER/ADMIN/MANAGER)
  calendar: ['calendar:manage_venue', 'calendar:connect_self', 'calendar:disconnect_staff', 'calendar:view_status'],
  // Facturación CFDI 4.0 (Pro-tier paid feature — §15/§18 of the facturación spec)
  // - configure: set up SAT credentials, RFC, CFDI series, PAC settings (OWNER/ADMIN only)
  // - issue:     stamp & send a CFDI to the SAT (OWNER/ADMIN/MANAGER)
  // - view:      read-only access to issued invoices and fiscal config (OWNER/ADMIN/MANAGER)
  cfdi: ['cfdi:configure', 'cfdi:issue', 'cfdi:view'],
  // Platform billing CFDI (Avoqado factura a sus propios clientes) — superadmin-only back-office
  'platform-billing': ['platform-billing:view', 'platform-billing:configure', 'platform-billing:issue', 'platform-billing:delete'],
  // Datos fiscales del venue como receptor de las facturas de Avoqado — OWNER-only (feature gratis/core)
  'venue-fiscal-profile': ['venue-fiscal-profile:manage'],
  // Delivery Channels (Uber Eats, Rappi, DiDi vía Deliverect — Premium tier, Task 10/11)
  'delivery-channels': ['delivery-channels:read', 'delivery-channels:manage', 'delivery-channels:request', 'delivery-channels:snooze'],
  // Pedidos en línea (tienda del restaurante): ajustes y menú en línea (Pro, `ONLINE_ORDERING`).
  'online-orders': ['online-orders:manage', 'online-orders:pause'],
}

/**
 * Get all individual permissions (expanded from all resources)
 */
export function getAllIndividualPermissions(): string[] {
  return Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE).flat()
}

/**
 * Expand wildcards to individual permissions
 * - "*:*" expands to ALL individual permissions
 * - "resource:*" expands to all actions for that resource
 * - Individual permissions pass through unchanged
 *
 * @param permissions Array of permissions (may contain wildcards)
 * @returns Array of individual permissions (no wildcards)
 */
export function expandWildcards(permissions: string[]): string[] {
  const expanded = new Set<string>()

  for (const permission of permissions) {
    if (permission === '*:*') {
      // Global wildcard: add ALL permissions
      getAllIndividualPermissions().forEach(p => expanded.add(p))
    } else if (permission.endsWith(':*')) {
      // Resource wildcard: expand to all actions for that resource
      const resource = permission.replace(':*', '')
      const resourcePermissions = INDIVIDUAL_PERMISSIONS_BY_RESOURCE[resource]
      if (resourcePermissions) {
        resourcePermissions.forEach(p => expanded.add(p))
      } else {
        // Unknown resource, keep the wildcard as-is (backend will handle)
        expanded.add(permission)
      }
    } else {
      // Individual permission: add as-is
      expanded.add(permission)
    }
  }

  return Array.from(expanded).sort()
}

/**
 * CRM platform keys (spec 2026-10-30 §5.1). They are NOT venue role permissions: each person's keys live in
 * `PlatformAccess` (by email), `requireCrm` re-reads them from the database on every request, and they never enter
 * `DEFAULT_PERMISSIONS` or the role editor's catalog — a venue admin must never be able to hand out access to Avoqado's
 * own sales pipeline. Mirrored by exact name in `avoqado-superadmin/src/features/crm/access.ts`.
 *
 * `crm:ver` and `crm:editar` carry a scope (`propios` = mine + unowned, or `todos`). `crm:editar`, `crm:contactar`,
 * `crm:exportar` and `crm:ventas` only work on top of `crm:ver`; `crm:cerrar` on top of `crm:editar`, in its scope.
 * `crm:whatsapp` (1-dic) reads the sales WhatsApp, all or nothing, and only works on top of `crm:ver` in `todos`.
 * Las de correo masivo (`crm:plantillas`, `crm:preparar`, `crm:mandar`, `crm:ver-campanas`) y las de administración
 * (`crm:equipo`, `crm:configurar`, `crm:bajas`) van solas; `crm:preparar` y `crm:mandar` incluyen `crm:ver-campanas`.
 *
 * `crm:campanas` y `crm:admin` se quedan (nunca se quita un permiso): ninguna ruta nueva los pide, y `hasCrmKey` los
 * contesta como «cualquiera de las 4 de correo masivo» y «las 3 de administración» (plan 2026-11-04, L1 y L11).
 */
export const CRM_KEYS = [
  'crm:ver',
  'crm:editar',
  'crm:contactar',
  'crm:campanas',
  'crm:exportar',
  'crm:ventas',
  'crm:admin',
  'crm:plantillas',
  'crm:preparar',
  'crm:mandar',
  'crm:ver-campanas',
  'crm:equipo',
  'crm:configurar',
  'crm:bajas',
  'crm:cerrar',
  'crm:whatsapp',
] as const

export type CrmKey = (typeof CRM_KEYS)[number]

/** The name a person reads, in the 403 («No tienes la llave «…»») and in the console. */
export const CRM_KEY_LABELS: Record<CrmKey, string> = {
  'crm:ver': 'Ver negocios',
  'crm:editar': 'Editar',
  'crm:contactar': 'Mandar correo',
  'crm:campanas': 'Campañas masivas',
  'crm:exportar': 'Exportar',
  'crm:ventas': 'Ver ventas',
  'crm:admin': 'Administrar',
  'crm:plantillas': 'Plantillas',
  'crm:preparar': 'Preparar campañas',
  'crm:mandar': 'Mandar campañas',
  'crm:ver-campanas': 'Ver campañas',
  'crm:equipo': 'Equipo y llaves',
  'crm:configurar': 'Configurar el CRM',
  'crm:bajas': 'Bajas de correo',
  'crm:cerrar': 'Cerrar negocios',
  'crm:whatsapp': 'WhatsApp',
}
