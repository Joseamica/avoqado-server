import { StaffRole } from '@prisma/client'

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
 * Permission Dependencies System
 *
 * This defines implicit permissions that are automatically granted when a user has a base permission.
 * This prevents breaking API calls when endpoints need data from multiple resources.
 *
 * ⚠️ CRITICAL: This must match the frontend dependencies in:
 * `avoqado-web-dashboard/src/lib/permissions/permissionDependencies.ts`
 *
 * Example:
 * - User has "orders:read" permission
 * - API endpoint needs to return product names, payment info
 * - Instead of requiring 3 separate permissions, orders:read implicitly includes:
 *   - products:read (to show product names)
 *   - payments:read (to show payment summary)
 *
 * Approach inspired by GitHub, Linear, and Notion's permission systems.
 */
/**
 * Dependencias implícitas: tener X implica tener Y, porque sin Y la acción X no funciona.
 *
 * 🔴 EXPORTADO para que el dashboard GENERE su copia en vez de mantenerla a mano. La copia
 * escrita a mano había derivado a 68 entradas contra 180 del servidor —112 de menos—, y
 * entre las que faltaban estaban `tpv-payments:pay-later`, `discounts:apply` y
 * `coupons:redeem`, o sea justo las que el editor de roles necesita para poder decirle al
 * admin "este permiso viene incluido en aquél". Sin ellas la pantalla dejaba desmarcar algo
 * que el backend repone en silencio: mentía. Ver `scripts/regenerar-catalogo-permisos.mjs`
 * en avoqado-web-dashboard y su modo `--check`.
 */
export const PERMISSION_DEPENDENCIES: Record<string, string[]> = {
  // ===========================
  // ORDERS - Viewing and Managing
  // ===========================
  // Quien puede ADMINISTRAR el canal también puede frenarlo un rato: sin este puente,
  // un dueño parado frente al POS no podría tocar el botón que sí ve su cocinero.
  'delivery-channels:manage': ['delivery-channels:manage', 'delivery-channels:read', 'delivery-channels:snooze'],
  'delivery-channels:snooze': ['delivery-channels:snooze'],
  // Pedidos en línea: ajustes y menú en línea. Aceptar y rechazar usan `orders:update` (cocina y caja ya lo tienen); cancelar,
  // `orders:cancel-unpaid`. Quien administra la tienda también puede frenarla un rato (igual que `delivery-channels:manage`).
  // M-6: NO arrastra `orders:update`: un rol al que sólo le dan la tienda en línea no modifica cualquier cuenta del POS.
  // Contestar pedidos se le da aparte.
  'online-orders:manage': ['online-orders:manage', 'orders:read', 'products:read', 'menu:read', 'online-orders:pause'],
  // Pausar desde el piso 15/30/60 min o reanudar (founder, 16-oct: gerente para arriba; en el POS, con el PIN del gerente).
  'online-orders:pause': ['online-orders:pause', 'orders:read'],

  'orders:read': [
    'orders:read',
    'products:read', // Need to see what products are in the order
    'payments:read', // Need to see payment status/method (basic info)
  ],
  // Historial de ventas de todo el equipo. Sólo decide el ALCANCE de las listas del POS y la TPV (sin él: pendientes de
  // todos y, del historial, sólo lo propio); no abre ninguna ruta, así que no implica `orders:read` (si lo hiciera, le
  // devolvería la lectura a un rol al que el dueño se la quitó). Y NADA lo implica a él: si no, no se podría apagar.
  'orders:read-all': ['orders:read-all'],
  'orders:create': [
    'orders:read', // Inherit read capabilities
    'orders:create',
    // Puente: quien toma comandas conserva COTIZAR, que migró al permiso propio
    // `estimates:create` (auditoría de piso, caso #16). No va al revés.
    'estimates:create',
    'products:read', // Need to select products
    'menu:read', // Need to browse menu
    'inventory:read', // Need to check stock availability
  ],
  'orders:update': [
    'orders:read',
    'orders:update',
    'products:read',
    'inventory:read', // May need to update stock when modifying order
  ],
  'orders:attach-customer': ['orders:attach-customer', 'orders:read', 'payments:read', 'customers:read'],
  'orders:cancel': [
    'orders:read',
    'orders:cancel',
    'payments:read', // Need to see if refund is needed
    // Puente: quien cancela cheques ajenos conserva deshacer una venta sin cobrar, que
    // migró al permiso acotado `orders:cancel-unpaid`. No va al revés.
    'orders:cancel-unpaid',
  ],
  // "Fusionar cuentas": permiso propio desde el día uno (divergencia deliberada
  // de Square, que no lo separa). Junta el dinero de dos cheques en uno solo y
  // cierra el origen — si sale mal, no hay "deshacer" que devuelva las líneas
  // a su cheque original. Por eso NO viaja con orders:update.
  // Deshacer la venta que el POS acaba de crear — SIN un solo peso encima. El POS abre la
  // orden ANTES de cobrar, así que si el cliente se arrepiente o falla la terminal, el
  // mostrador tiene que poder borrarla; con `orders:cancel` (MANAGER+) quedaba una orden
  // abierta y cobrable ensuciando el corte. Acotado de verdad: la ruta rechaza cualquier
  // orden con pagos (PAID o PARTIAL), así que este permiso NO alcanza a anular un cheque
  // en el que ya entró dinero. Sólo arrastra lectura.
  'orders:cancel-unpaid': ['orders:cancel-unpaid', 'orders:read'],
  'orders:merge': ['orders:read', 'orders:update', 'orders:merge', 'tables:read'],

  // ===========================
  // AREA TICKETS + SCALES
  // ===========================
  'area-tickets:issue': ['area-tickets:issue', 'menu:read', 'products:read', 'inventory:read'],
  'area-tickets:checkout': ['area-tickets:checkout', 'orders:read', 'orders:create', 'orders:update', 'payments:read', 'payments:create'],
  'area-tickets:cancel': ['area-tickets:cancel', 'area-tickets:checkout', 'orders:cancel', 'payments:read'],
  'area-tickets:deliver': ['area-tickets:deliver', 'orders:read', 'payments:read'],
  // area-tickets:confirm-external (ruta EXTERNAL) SIN ENTRADA A PROPÓSITO — no es un olvido.
  // Confirma un AreaTicketExternalSettlement usando datos ya congelados en el propio vale
  // (AreaTicketLine.productNameSnapshot/skuSnapshot), así que no necesita menu:read/products:read
  // como 'issue'. Y a diferencia de checkout/cancel/deliver, un vale de ruta EXTERNAL nunca tiene
  // Order ni Payment (constraint en schema.prisma) — depender de orders:read/payments:read
  // gatearía datos que estructuralmente no existen para este flujo.
  'area-tickets:configure': [
    'area-tickets:configure',
    'area-tickets:issue',
    'area-tickets:checkout',
    'area-tickets:cancel',
    'area-tickets:deliver',
    'tpv:read',
    'tpv-settings:read',
    'tpv-settings:update',
  ],
  'scale:use': ['scale:use', 'products:read'],
  'scale:configure': ['scale:configure', 'scale:use', 'tpv:read', 'tpv-settings:read', 'tpv-settings:update'],

  // ===========================
  // MENU - Products and Categories
  // ===========================
  'menu:read': ['menu:read'],
  'menu:create': [
    'menu:read', // Need to see existing menu structure
    'menu:create',
    // Puente: quien administra el menú conserva el alta AL VUELO desde el POS
    // (Scan & Go), que migró al permiso acotado `tpv-products:write`. Sin esto, un rol
    // personalizado con la lista EXPANDIDA de `menu:create` perdería el diálogo
    // "Crear nuevo" del escáner. No va al revés a propósito: dar de alta un artículo
    // desde la caja no debe regalar administrar el catálogo.
    'tpv-products:write',
  ],
  'menu:update': ['menu:read', 'menu:update'],
  'menu:delete': ['menu:read', 'menu:delete'],

  // ===========================
  // PAYMENTS
  // ===========================
  'payments:read': [
    'payments:read',
    'orders:read', // Payments are tied to orders
  ],
  'payments:create': [
    'payments:read',
    'payments:create',
    'orders:read', // Need to see order being paid
  ],
  'payments:refund': [
    'payments:read',
    'payments:refund',
    'orders:read', // Need to see original order
  ],
  // Devolver en EFECTIVO un cobro que no fue en efectivo (founder, 1-oct-2026): sin reembolsar no se devuelve nada.
  'payments:refund-to-cash': ['payments:refund-to-cash', 'payments:refund'],

  // Manual payment recording (ADMIN+) — captures payments received outside Avoqado
  // (cash, external terminal, bank transfer, etc.). Singular `payment:` namespace is
  // intentional to distinguish from the broader `payments:*` resource.
  'payment:create-manual': [
    'payment:create-manual',
    'payments:read', // Need to view payments after recording them
    'orders:read', // Manual payments can be attached to orders
  ],

  // ===========================
  // SHIFTS
  // ===========================
  'shifts:read': [
    'shifts:read',
    'teams:read', // Need to see team members in shift
    'payments:read', // Need to see shift revenue
  ],
  // 🔴 Dos ejes distintos, como en paquetes y clientes (auditoría de piso, casos #1 y #2):
  //   ADMINISTRAR turnos ajenos desde el back-office → shifts:create / :update / :delete / :close
  //   OPERAR MI turno en la terminal                 → tpv-shifts:create / tpv-shifts:close
  // Los dos puentes de abajo evitan un rename a ciegas: quien YA administraba turnos
  // —incluidos los roles personalizados que guardaron la lista EXPANDIDA sin wildcard—
  // conserva abrir y cerrar en la TPV cuando las rutas pasan a los permisos acotados.
  'shifts:create': [
    'shifts:read',
    'shifts:create',
    'teams:read', // Need to assign team members
    'tpv-shifts:create', // puente: quien crea turnos también los abre en la terminal
  ],
  'shifts:update': ['shifts:read', 'shifts:update', 'teams:read'],
  // Conteo CIEGO del cajón (Codex 27-ago): ver el "efectivo esperado" del cajón físico durante el día.
  // NO se puede colgar de `shifts:close` porque el alias bidireccional con `tpv-shifts:close` se lo
  // regala a CASHIER/WAITER. Permiso propio, sin dependencias, MANAGER+ de fábrica (patrón Toast:
  // "Cash Drawers (Blind)" vs "Full").
  'cash-drawer:view-expected': ['cash-drawer:view-expected'],
  // Retirar efectivo de la caja (pay-out) con permiso propio; Toast «3.22 Pay Out» (founder, 10-nov D1)
  'cash-drawer:pay-out': ['cash-drawer:pay-out'],
  // «Administrar cajas» (varias cajas, D-M12): permiso propio y sin dependencias; abrir y cerrar la caja siguen con los de hoy.
  'cash-registers:manage': ['cash-registers:manage'],
  // Máquina de efectivo (QuickPay Mini, fase 1a, R5#10 y R4-4): habilitar la PC que le habla a la máquina, y resolver un cobro de
  // la máquina en duda. Configurar no da cobrar (la PC cobra con el `payments:create` de su sesión); resolver mira los cobros.
  'cash-machine:configure': ['cash-machine:configure'],
  'cash-machine:resolve': ['cash-machine:resolve', 'payments:read'],
  'shifts:close': [
    'shifts:read',
    'shifts:close',
    'payments:read', // Need to see all payments to close shift
    'orders:read', // Need to see all orders in shift
    'tpv-shifts:close', // puente: quien cierra turnos ajenos también cierra el propio
  ],

  // ===========================
  // INVENTORY
  // ===========================
  'inventory:read': [
    'inventory:read',
    'products:read', // Inventory items are linked to products
  ],
  'inventory:create': ['inventory:read', 'inventory:create', 'products:read'],
  'inventory:update': ['inventory:read', 'inventory:update', 'products:read'],
  'inventory:adjust': ['inventory:read', 'inventory:adjust', 'products:read'],
  // 🔴 Registrar merma desde el POS: SÓLO resta con motivo. NO arrastra `inventory:read` ni
  // `inventory:adjust` a propósito — el mesero puede decir «se me cayó», no ver existencias
  // ni corregirlas. La lista de artículos elegibles del POS no trae existencias por lo mismo.
  'inventory:log-waste': ['inventory:log-waste'],
  'inventory:delete': ['inventory:read', 'inventory:delete', 'products:read'],
  'inventory-transfers:read': ['inventory-transfers:read', 'inventory:read'],
  'inventory-transfers:request': ['inventory-transfers:read', 'inventory-transfers:request', 'inventory:read'],
  'inventory-transfers:approve': ['inventory-transfers:read', 'inventory-transfers:approve', 'inventory:read'],
  'inventory-transfers:dispatch': ['inventory-transfers:read', 'inventory-transfers:dispatch', 'inventory:read'],
  'inventory-transfers:receive': ['inventory-transfers:read', 'inventory-transfers:receive', 'inventory:read'],

  // ===========================
  // TEAMS - Staff Management
  // ===========================
  'teams:read': ['teams:read'],
  'teams:create': ['teams:read', 'teams:create'],
  'teams:update': ['teams:read', 'teams:update'],
  'teams:delete': ['teams:read', 'teams:delete'],
  'teams:invite': ['teams:read', 'teams:invite'],

  // Expediente del personal. Puerta PROPIA a propósito: son datos personales sensibles
  // (identificación, CURP, número de seguro social, contratos). Reusar `teams:read` los
  // abriría a MANAGER, que lo tiene — y un gerente no debe poder abrir la identificación
  // de sus compañeros. Ver el expediente implica poder ver al equipo, no al revés.
  'staff-documents:read': ['staff-documents:read', 'teams:read'],
  'staff-documents:write': ['staff-documents:write', 'staff-documents:read', 'teams:read'],

  // Asistencia (revisión del checador). Puerta PROPIA a propósito: `tpv-time-entries:write` lo
  // tienen CASHIER y WAITER para checarse a sí mismos, y reusarlo convertía a cualquier mesero
  // en administrador de la asistencia de sus compañeros (auditoría Codex 2026-08-26, P1).
  // Un permiso que ya tienen roles de piso nunca gobierna una acción administrativa.
  'attendance:read': ['attendance:read', 'teams:read'],
  'attendance:manage': ['attendance:manage', 'attendance:read', 'teams:read'],

  // ===========================
  // TPV (Point of Sale)
  // ===========================
  'tpv:read': [
    'tpv:read',
    'orders:read', // TPV creates orders
    'products:read', // Need to see products to sell
    'payments:read', // Need to process payments
  ],
  'tpv:create': [
    'tpv:read',
    'tpv:create',
    'orders:create', // TPV creates orders
    'payments:create', // TPV processes payments
  ],
  'tpv:command': ['tpv:read', 'tpv:command', 'orders:read'],
  'tpv:delete': ['tpv:read', 'tpv:delete'],
  'tpv-settings:read': ['tpv:read', 'tpv-settings:read'],
  'tpv-settings:update': ['tpv:read', 'tpv-settings:read', 'tpv-settings:update'],

  // ===========================
  // TPV Remote Commands (Enterprise Feature)
  // ===========================
  // Granular command permissions for remote terminal management
  'tpv:command:lock': ['tpv:read', 'tpv:command', 'tpv:command:lock'], // Lock/unlock terminal (MANAGER+)
  'tpv:command:maintenance': ['tpv:read', 'tpv:command', 'tpv:command:maintenance'], // Maintenance mode (MANAGER+)
  'tpv:command:restart': ['tpv:read', 'tpv:command', 'tpv:command:restart'], // Restart app (MANAGER+)
  'tpv:command:shutdown': ['tpv:read', 'tpv:command', 'tpv:command:shutdown'], // Shutdown terminal (ADMIN+)
  'tpv:command:config': ['tpv:read', 'tpv:command', 'tpv:command:config'], // Update config (MANAGER+)
  'tpv:command:wipe': ['tpv:read', 'tpv:command', 'tpv:command:wipe'], // Factory reset (OWNER+ - Critical!)
  'tpv:command:bulk': ['tpv:read', 'tpv:command', 'tpv:command:bulk'], // Bulk operations (ADMIN+)
  'tpv:command:schedule': ['tpv:read', 'tpv:command', 'tpv:command:schedule'], // Scheduled commands (ADMIN+)
  'tpv:command:geofence': ['tpv:read', 'tpv:command', 'tpv:command:geofence'], // Geofencing (ADMIN+)

  // FEATURES — alias bidirectional (catalog uses `features:update`, routes check `features:write`)
  'features:write': ['features:write', 'features:update', 'features:read'],
  'features:update': ['features:update', 'features:write', 'features:read'],

  // ===========================
  // BILLING — base-plan + à-la-carte client billing surface.
  // Bidirectional aliases preserve any stored VenueRolePermission overrides that
  // used the legacy venues:* / features:* names before this surface moved to billing:*.
  // ===========================
  'billing:read': ['billing:read'],
  // Platform billing CFDI (Avoqado factura a sus propios clientes) — superadmin-only, distinct from billing:* (venue subscription mgmt)
  'platform-billing:view': ['platform-billing:view'],
  'platform-billing:configure': ['platform-billing:configure', 'platform-billing:view'],
  'platform-billing:issue': ['platform-billing:issue', 'platform-billing:view'],
  'platform-billing:delete': ['platform-billing:delete', 'platform-billing:view'],
  // Datos fiscales del PROPIO venue como RECEPTOR de las facturas de Avoqado.
  // No confundir con cfdi:* (el venue EMITIENDO a sus clientes) — esto no requiere CSD.
  'venue-fiscal-profile:manage': ['venue-fiscal-profile:manage'],
  'billing:subscriptions:read': ['billing:subscriptions:read', 'billing:read', 'venues:read', 'features:read'],
  'billing:subscriptions:manage': [
    'billing:subscriptions:manage',
    'billing:subscriptions:read',
    'billing:read',
    'venues:manage',
    'venues:read',
    'features:update',
  ],
  'billing:history:read': ['billing:history:read', 'billing:read'],
  'billing:payment-methods:read': ['billing:payment-methods:read', 'billing:read', 'venues:read'],
  'billing:payment-methods:manage': [
    'billing:payment-methods:manage',
    'billing:payment-methods:read',
    'billing:read',
    'venues:manage',
    'venues:read',
  ],
  // Reverse direction: a stored override granting the legacy name still implies the new billing name.
  'venues:manage': ['venues:manage', 'venues:read', 'billing:subscriptions:manage', 'billing:payment-methods:manage'],

  // ===========================
  // REVIEWS
  // ===========================
  'reviews:read': [
    'reviews:read',
    'orders:read', // Reviews are linked to orders
  ],
  'reviews:respond': ['reviews:read', 'reviews:respond'],

  // ===========================
  // ANALYTICS
  // ===========================
  'analytics:read': [
    'analytics:read',
    'orders:read', // Analytics show order data
    'payments:read', // Analytics show payment data
    'products:read', // Analytics show product performance
  ],
  'analytics:export': ['analytics:read', 'analytics:export', 'orders:read', 'payments:read'],

  // ===========================
  // SETTLEMENTS - Available Balance
  // ===========================
  'settlements:read': [
    'settlements:read',
    'payments:read', // Settlements show payment data
    'analytics:read', // Settlements use analytics for projections
  ],
  'settlements:simulate': ['settlements:read', 'settlements:simulate'],

  // ===========================
  // MERCHANT ROUTING (MERCHANT_ROUTING_RULES — reglas condicionales de merchants en TPV)
  // ===========================
  'payments:routing-read': ['payments:routing-read', 'payments:read'],
  'payments:routing-manage': ['payments:routing-manage', 'payments:routing-read', 'payments:read'],
  // PRINT_STATIONS (impresoras, estaciones y ruteo de comandas — feature gratis/core)
  'printers:read': ['printers:read'],
  'printers:manage': ['printers:manage', 'printers:read'],
  'receipt-layout:read': ['receipt-layout:read'],
  'receipt-layout:manage': ['receipt-layout:manage', 'receipt-layout:read'],
  // CUSTOMER_DISPLAY: la pantalla que ve el cliente en la tablet (marca, textos, promos en reposo)
  'customer-display:read': ['customer-display:read'],
  'customer-display:update': ['customer-display:update', 'customer-display:read'],

  // ===========================
  // ACCOUNTING - Capa A (estado de resultados, incluido para todos los venues)
  // ===========================
  'accounting:read': ['accounting:read', 'payments:read', 'orders:read'],
  'accounting:reconcile': ['accounting:reconcile', 'accounting:read', 'payments:read'],
  'accounting:manage': ['accounting:manage', 'accounting:read', 'payments:read'],

  // ===========================
  // VENUES - Settings
  // ===========================
  'venues:read': ['venues:read'],
  'venues:update': ['venues:read', 'venues:update'],
  // Sin `venues:read` (Codex r3 #1): lee SU sucursal por `verLaSucursal`; `venues:read` además abre la lista de toda la organización.
  'venues:edit-info': ['venues:edit-info'],

  // ===========================
  // FEATURES - Venue Features
  // (features:write ↔ features:update aliases defined earlier in this map; see comment above)
  // ===========================
  'features:read': ['features:read'],

  // ===========================
  // HOME - Dashboard
  // ===========================
  'home:read': [
    'home:read',
    'orders:read', // Dashboard shows order stats
    'payments:read', // Dashboard shows payment stats
    'analytics:read', // Dashboard uses analytics data
  ],

  // ===========================
  // TABLES - Restaurant Tables
  // ===========================
  'tables:read': [
    'tables:read',
    'orders:read', // Tables show active orders
  ],
  'tables:update': ['tables:read', 'tables:update'],
  // Override de propiedad de mesa: con VenueSettings.enforceTableOwnership
  // encendido, este permiso deja modificar/cerrar mesas de OTROS meseros
  // (checkTableOwnership middleware). MANAGER+ lo tiene por default.
  'tables:manage-all': ['tables:manage-all', 'tables:read', 'tables:update', 'tables:pay-any'],
  // Override ACOTADO del candado de propiedad: sólo exime a la ruta de COBRO. Con la
  // propiedad de mesa encendida, el CAJERO no podía liquidar ninguna mesa abierta por un
  // mesero —que es literalmente su trabajo— y el único escape era `tables:manage-all`,
  // que le habría regalado editar, descontar, cortesiar, cancelar, mover y fusionar
  // CUALQUIER mesa. Toast y Square hacen lo mismo: hay dueño de mesa para editar el
  // cheque, y la caja lo liquida igual. NO implica `tables:update`: cobrar no es tocar
  // el piso.
  'tables:pay-any': ['tables:pay-any', 'tables:read'],
  // Plano de mesas (dashboard, 2026-10-08): dibujar áreas, mesas, paredes, barra y cocina.
  // Configurar el plano no es operar mesas: sólo arrastra la lectura.
  'tables:configure': ['tables:configure', 'tables:read'],

  // ===========================
  // RESERVATIONS
  // ===========================
  'reservations:read': ['reservations:read'],
  'reservations:create': ['reservations:read', 'reservations:create'],
  // El check-in del kiosco es un subconjunto de editar reservaciones (mismo patrón que `tpv-orders:comp` → `orders:comp`).
  'reservations:update': ['reservations:read', 'reservations:update', 'self-service:check-in'],
  // `resolvePermissions` busca la llave exacta: un Conjunto guardado desde el preset ADMIN trae `reservations:*` crudo.
  'reservations:*': ['reservations:*', 'self-service:check-in'],
  'reservations:cancel': ['reservations:read', 'reservations:cancel'],
  // Conector de pases (TotalPass/Wellhub): conectar la sucursal, ligar clases, modo de confirmación y lugares para pases.
  // Ver y confirmar check-ins usa reservations:read / reservations:update.
  'reservations:manage-passes': ['reservations:read', 'reservations:manage-passes'],

  // Fase 8 del kiosco — la vista de la instructora.
  //
  // ESTRECHO a propósito: deja ver LA CLASE QUE ELLA ESTÁ DANDO, y nada más. No implica
  // `reservations:read`, que abre la agenda completa del negocio — quien da una clase de
  // yoga no tiene por qué ver quién viene a las siete ni cuánto pagó.
  'class-sessions:read-assigned': ['class-sessions:read-assigned'],

  // Modo Autoservicio 0.e — la lista y el check-in del kiosco, y nada más: no implica
  // `reservations:read` (la agenda del negocio) ni `reservations:update` (editar cualquier reserva).
  'self-service:check-in': ['self-service:check-in'],

  // ===========================
  // SETTINGS
  // ===========================
  'settings:read': ['settings:read'],
  'settings:manage': ['settings:read', 'settings:manage'],

  // ===========================
  // NOTIFICATIONS
  // ===========================
  'notifications:send': ['notifications:send', 'teams:read'],

  // ===========================
  // DISCOUNTS (Phase 2)
  // ===========================
  'discounts:read': [
    'discounts:read',
    'products:read', // Need to see products for item-level discounts
    'customers:read', // Need to see customers for customer discounts
  ],
  'discounts:create': ['discounts:read', 'discounts:create', 'products:read', 'customers:read'],
  // Managing the tender-type catalog implies being able to read it.
  'tender-types:manage': ['tender-types:read', 'tender-types:manage'],
  'service-charges:manage': ['service-charges:read', 'service-charges:manage'],
  // Fase 1: aprobar a un cliente implica poder verlo — la pantalla de "en espera" lista
  // Customers, así que sin `customers:read` el permiso sería un botón sin bandeja.
  'customers:approve': ['customers:approve', 'customers:read'],
  'discounts:update': ['discounts:read', 'discounts:update'],
  'discounts:delete': ['discounts:read', 'discounts:delete'],
  // Upsell "¿Algo más?" — sugerencias en la pantalla del cliente y la franja del cajero.
  // `read` lo necesita el POS para pintar las tarjetas; sin él la función nace muerta.
  // Aprobar y descartar una propuesta son `update`, no permisos aparte.
  'upsells:read': ['upsells:read'],
  'upsells:create': [
    'upsells:read', // hay que ver las reglas existentes antes de crear otra
    'upsells:create',
    'menu:read', // el selector de producto sugerido lee el catálogo
  ],
  'upsells:update': ['upsells:read', 'upsells:update'],
  'upsells:delete': ['upsells:read', 'upsells:delete'],
  'discounts:apply': [
    'discounts:read', // TPV can read discounts to apply them
    'discounts:apply', // TPV can apply discounts to orders
    'orders:read',
    'orders:update',
  ],

  // ===========================
  // COMMISSIONS (Staff bonus system)
  // ===========================
  'commissions:read': [
    'commissions:read',
    'teams:read', // Need to see staff for commission configs
    'payments:read', // Commissions are based on payments
    'orders:read', // Commissions may be based on orders
  ],
  'commissions:create': ['commissions:read', 'commissions:create'],
  'commissions:update': ['commissions:read', 'commissions:update'],
  'commissions:delete': ['commissions:read', 'commissions:delete'],
  'commissions:view_own': ['commissions:view_own'], // Staff can view their own commissions
  'commissions:approve': ['commissions:read', 'commissions:approve', 'teams:read'],
  'commissions:payout': ['commissions:read', 'commissions:approve', 'commissions:payout'],

  // ===========================
  // STAFF PAY (pago por servicio: tablas por nivel y sede)
  // ===========================
  'staffpay:read': ['staffpay:read', 'teams:read', 'reservations:read'],
  'staffpay:manage': ['staffpay:read', 'staffpay:manage', 'teams:read', 'reservations:read'],
  'staffpay:close': ['staffpay:read', 'staffpay:manage', 'staffpay:close', 'teams:read', 'reservations:read'],

  // ===========================
  // CASH OUT (PlayTelecom promoter same-day commission — module-gated, white-label)
  // ===========================
  'cash-out:read': ['cash-out:read', 'teams:read'],
  'cash-out:view_own': ['cash-out:view_own'],
  'cash-out:withdraw': ['cash-out:withdraw', 'cash-out:view_own'],
  'cash-out:manage': ['cash-out:manage', 'cash-out:read'],
  'cash-out:report': ['cash-out:report', 'cash-out:read'],

  // ===========================
  // ORG-LEVEL MANAGEMENT
  // ===========================
  'goals:org-manage': ['goals:org-manage', 'commissions:read'], // Manage org-level sales goals
  'commissions:org-manage': ['commissions:org-manage', 'commissions:read', 'teams:read'], // Manage org-level commission configs
  'inventory:org-manage': ['inventory:org-manage', 'inventory:read', 'serialized-inventory:create'], // Manage org-level item categories & serialized items

  // ===========================
  // SIM CUSTODY (chain-of-custody for serialized inventory)
  // PlayTelecom/telecom flow: Admin (OWNER) → Supervisor (MANAGER) → Promoter (WAITER)
  // ===========================
  'sim-custody:assign-to-supervisor': ['sim-custody:assign-to-supervisor', 'inventory:read'], // Admin bulk-assigns SIMs to a Supervisor
  'sim-custody:assign-to-promoter': ['sim-custody:assign-to-promoter', 'inventory:read'], // Supervisor assigns to Promoter
  'sim-custody:assign-to-promoter-direct': ['sim-custody:assign-to-promoter-direct', 'sim-custody:assign-to-supervisor', 'inventory:read'], // Admin skips Supervisor and assigns directly to Promoter (bypass — restricted to OWNER/SUPERADMIN)
  'sim-custody:collect-from-promoter': ['sim-custody:collect-from-promoter', 'inventory:read'], // Supervisor reclaims from Promoter (owning-supervisor only)
  'sim-custody:collect-from-supervisor': ['sim-custody:collect-from-supervisor', 'inventory:read'], // Admin reclaims from Supervisor
  'sim-custody:view-all-supervisors': ['sim-custody:view-all-supervisors', 'inventory:read'], // Read-only cross-supervisor visibility (no mutation authority)
  'sim-custody:approve-registration': ['sim-custody:approve-registration', 'sim-custody:assign-to-supervisor', 'inventory:read'], // OWNER aprueba/rechaza solicitudes de alta de SIMs creadas por promotores en la TPV
  'sim-custody:reassign': ['sim-custody:reassign', 'inventory:read'], // Admin moves a held/pending SIM from one promotor to another
  'sim-custody:reassign-supervisor': ['sim-custody:reassign-supervisor', 'inventory:read'], // Admin moves a SUPERVISOR_HELD SIM from one supervisor to another (a supervisor's whole warehouse — kept separate from the promotor-level reassign so it can be revoked on its own)
  'tpv-sim-custody:accept': ['tpv-sim-custody:accept'], // Promoter accepts SIM reception on TPV
  'tpv-sim-custody:reject': ['tpv-sim-custody:reject'], // Promoter rejects a pending SIM on TPV

  // ===========================
  // SERIALIZED INVENTORY — admin bulk operations
  // ===========================
  'serialized-inventory:change-category': ['serialized-inventory:change-category', 'inventory:org-manage'], // Admin bulk-changes the category of non-sold SIMs

  // ===========================
  // COUPONS (Phase 2)
  // ===========================
  'coupons:read': ['coupons:read', 'discounts:read'],
  'coupons:create': ['coupons:read', 'coupons:create', 'discounts:read'],
  'coupons:update': ['coupons:read', 'coupons:update'],
  'coupons:delete': ['coupons:read', 'coupons:delete'],
  'coupons:redeem': ['coupons:read', 'coupons:redeem', 'orders:read', 'orders:update'],

  // ===========================
  // CREDIT PACKS (paquetes y membresías prepagadas)
  // ===========================
  // Dos ejes distintos, deliberadamente separados (decisión del founder, 2026-08-16):
  //   ADMINISTRAR el catálogo → create / update / delete (precio y número de sesiones).
  //   OPERAR con él en el mostrador → sell / redeem, espejo exacto de `coupons:redeem`.
  // Antes, vender exigía `creditPacks:create` (que en el dashboard CREA un paquete nuevo
  // en el catálogo) y canjear exigía `creditPacks:update`: para entregarle al socio la
  // clase que ya pagó había que poder cambiarle el precio al paquete.
  'creditPacks:read': ['creditPacks:read'],
  // Los dos puentes de abajo evitan un rename a ciegas: quien YA administraba paquetes
  // —incluidos los roles personalizados que guardaron la lista expandida sin wildcard—
  // conserva vender y canjear cuando las rutas pasan a los permisos acotados.
  'creditPacks:create': ['creditPacks:read', 'creditPacks:create', 'creditPacks:sell'],
  'creditPacks:update': ['creditPacks:read', 'creditPacks:update', 'creditPacks:redeem'],
  'creditPacks:delete': ['creditPacks:read', 'creditPacks:delete'],
  // Vender en persona: hay que ver el catálogo de paquetes y encontrar al cliente.
  // NO arrastra `payments:create` — el cobro se gatea en su propia ruta.
  'creditPacks:sell': ['creditPacks:sell', 'creditPacks:read', 'customers:read'],
  // Canjear una sesión: mismo par de lecturas, cero autoridad sobre el catálogo.
  'creditPacks:redeem': ['creditPacks:redeem', 'creditPacks:read', 'customers:read'],

  // ===========================
  // TARJETAS DE REGALO (fase 1a, spec §9)
  // ===========================
  // Dos ejes, como creditPacks: OPERAR en el mostrador (vender una tarjeta en su cuenta propia, cobrar con saldo) y
  // ADMINISTRAR (ajustar, bloquear, reponer el código, cancelar una venta). Administrar NO concede vender ni cobrar.
  // Ninguno arrastra `payments:create`: cobrar la cuenta de tarjetas con dinero se gatea en su propia ruta.
  'giftCards:read': ['giftCards:read'],
  'giftCards:sell': ['giftCards:sell', 'giftCards:read'],
  'giftCards:redeem': ['giftCards:redeem', 'giftCards:read'],
  'giftCards:manage': ['giftCards:manage', 'giftCards:read'],
  // Mover el interruptor (founder, 3-nov-2026): administrador para arriba. No concede administrar, vender ni cobrar.
  'giftCards:enable': ['giftCards:enable', 'giftCards:read'],

  // ===========================
  // ESTIMATES / PRESUPUESTOS
  // ===========================
  // Cotizar NO es tomar comanda: un presupuesto no mueve dinero ni abre cuenta. Con
  // `orders:create` la recepcionista (HOST) llenaba la cotización con el cliente
  // enfrente y truena al guardar, y el atajo de darle `orders:create` le abriría de
  // golpe líneas, cortesías, cargos y separar. Arrastra lo que la pantalla necesita:
  // navegar el menú, elegir al cliente y leer la lista.
  //
  // 🔴 Cubre el CICLO COMPLETO, CONVERTIR incluido (corregido 2026-08-17; este comentario
  // decía lo contrario). `convertToOrder` no deja escribir nada nuevo: copia verbatim los
  // renglones y precios que ESTE mismo permiso ya autorizó a escribir y a aceptar, así que
  // gatearlo aparte ponía el candado en el paso equivocado y dejaba a recepción a media
  // función. La orden que nace es inerte (PENDING/PENDING): cobrarla, editarla,
  // descontarla o anularla siguen exigiendo permisos que el HOST no tiene. Justificación
  // completa y Square: `tests/unit/routes/mobile.estimates.convert.permissions.test.ts`.
  'estimates:create': ['estimates:create', 'orders:read', 'menu:read', 'customers:read'],

  // ===========================
  // ROLE CONFIG (Custom Role Display Names)
  // ===========================
  'role-config:read': ['role-config:read'],
  'role-config:update': ['role-config:read', 'role-config:update'],

  // ===========================
  // TPV-SPECIFIC PERMISSIONS (Granular TPV Features)
  // ===========================
  // Terminal Configuration
  'tpv-terminal:settings': ['tpv-terminal:settings', 'tpv:read'],

  // Kiosk Mode (Self-service terminal)
  'tpv-kiosk:enable': ['tpv-kiosk:enable', 'tpv:read', 'tpv-terminal:settings'],

  // Orders - TPV-specific actions
  // 4d (hz:a3cf9914:D28): `tpv-orders:comp` ya NO concede `orders:comp`. La cortesía es `orders:comp` (la casilla «Cortesía»); el
  // nombre viejo sólo SALE hacia las terminales instaladas cuando la lista trae el nuevo (`conNombresViejosDeLaTerminal`). Guardado
  // en una lista (p. ej. un conjunto que lo conserva oculto) no concede nada: apagar «Cortesía» la apaga (Codex código r1 #2).
  // Medido en producción el 15-dic: 0 conjuntos; las 66 listas de puesto con el viejo ya traen el nuevo. Same for void (below).
  'tpv-orders:void': ['tpv-orders:void', 'orders:void', 'orders:read', 'orders:update'],
  'tpv-orders:discount': ['tpv-orders:discount', 'orders:read', 'orders:update', 'discounts:read', 'discounts:apply'],

  // Turno de la terminal — OPERAR el propio, no administrar los ajenos.
  // El turno de Avoqado es del LOCAL (sólo puede haber uno abierto por venue), así que
  // "mi turno" y "el turno de la caja" son el mismo registro; quién lo cerró queda en
  // ActivityLog (SHIFT_CLOSED con el actor). Mismo criterio que Square, donde
  // "Manage & Start Cash Drawers" es un permiso asignable al personal de piso y el
  // reporte dice quién terminó la sesión de cajón.
  //
  // 🔴 ALIAS BIDIRECCIONAL con `shifts:create`/`shifts:close`, a propósito (patrón de
  // rename de `.claude/rules/permissions-policy.md`): los APK de TPV en la calle gatean
  // sus botones con los nombres VIEJOS (`ShiftViewModel.kt` → hasPermission("shifts:create")).
  // Sin el alias el server diría que sí y la app seguiría escondiendo el botón — la
  // "Forma C" de la auditoría, donde gana el más estricto y el fix se vuelve invisible.
  // Es seguro porque `shifts:create` y `shifts:close` YA NO GATEAN NINGUNA RUTA del
  // backend (lo asegura un test); `shifts:update`/`shifts:delete`, que sí abren el
  // back-office de turnos, NO entran en el alias: `shifts:update` se queda en MANAGER+ y
  // `shifts:delete` subió a ADMIN/OWNER (founder, 3-sep-2026).
  'tpv-shifts:create': ['tpv-shifts:create', 'shifts:create', 'shifts:read'],
  'tpv-shifts:close': ['tpv-shifts:close', 'shifts:close', 'shifts:read', 'payments:read', 'orders:read'],

  // Time Entries
  'tpv-time-entries:read': ['tpv-time-entries:read', 'teams:read'],
  // Checarse (write) NO implica ver las checadas de los demás (read). `read` es MANAGER+ por
  // diseño —así lo documenta la propia TPV— pero esta implicación se lo regalaba a meseros y
  // cajeros, que con él listaban la asistencia de todo el venue (auditoría Codex fase 2, P1-2).
  // Ver las PROPIAS checadas nunca pide permiso: la ruta de autoservicio lo resuelve por identidad.
  'tpv-time-entries:write': ['tpv-time-entries:write', 'teams:read'],

  // Tables & Floor Management
  'tpv-tables:assign': ['tpv-tables:assign', 'tables:read', 'tables:update', 'orders:read'],
  'tpv-tables:write': ['tpv-tables:write', 'tables:read', 'tables:update'],
  'tpv-tables:delete': ['tpv-tables:delete', 'tables:read'],

  'tpv-floor-elements:read': ['tpv-floor-elements:read'],
  'tpv-floor-elements:write': ['tpv-floor-elements:write', 'tpv-floor-elements:read'],
  'tpv-floor-elements:delete': ['tpv-floor-elements:delete', 'tpv-floor-elements:read'],

  // Payments - TPV-specific
  'tpv-payments:send-receipt': ['tpv-payments:send-receipt', 'payments:read'],
  'tpv-payments:pay-later': ['tpv-payments:pay-later', 'orders:read', 'orders:create', 'customers:read', 'payments:create'],

  // Reports
  'tpv-reports:read': ['tpv-reports:read', 'payments:read', 'orders:read', 'analytics:read'],
  'tpv-reports:export': ['tpv-reports:export', 'tpv-reports:read'],
  'tpv-reports:pay-later-aging': ['tpv-reports:pay-later-aging', 'tpv-reports:read', 'customers:read', 'orders:read'],

  // Products (Barcode / Scan & Go)
  'tpv-products:read': ['tpv-products:read', 'products:read'],
  'tpv-products:write': ['tpv-products:write', 'tpv-products:read', 'products:read'],

  // Factory Reset (CRITICAL - Destructive)
  'tpv-factory-reset:execute': ['tpv-factory-reset:execute', 'tpv:read'],

  // ===========================
  // TPV MESSAGES (Dashboard → Terminal messaging)
  // ===========================
  'tpv-messages:read': ['tpv-messages:read', 'tpv:read'],
  'tpv-messages:send': ['tpv-messages:send', 'tpv-messages:read', 'tpv:read'],

  // ===========================
  // REFERRAL PROGRAM
  // ===========================
  'referral:read': ['referral:read', 'customers:read'], // Need customer data to display referrer/referred names
  'referral:configure': ['referral:read', 'referral:configure'],
  'referral:override-existing-customer': ['referral:read', 'referral:override-existing-customer'],
  'referral:void-manual': ['referral:read', 'referral:void-manual'],
  'referral:export-csv': ['referral:read', 'referral:export-csv', 'customers:read'],
  // FREE_PRODUCT manual fulfillment (Task 8) — needs customer data too (grant is tied to the referrer).
  'referral:fulfill-courtesy': ['referral:read', 'referral:fulfill-courtesy'],

  // ===========================
  // FACTURACIÓN CFDI 4.0 (Pro-tier paid feature — §15/§18)
  // configure and issue both imply view so the holder can read what they manage
  // ===========================
  'cfdi:configure': ['cfdi:configure', 'cfdi:view'],
  'cfdi:issue': ['cfdi:issue', 'cfdi:view'],

  // ===========================
  // Campañas de correo — Fase 0 (aviso de privacidad + consentimiento). `send` nace
  // ya aunque su ruta llega hasta la Fase 1 del spec — el editor de roles/el espejo del
  // dashboard tienen que poder mostrarlo desde ahora. 🔴 `send` NO implica `manage` ni
  // viceversa: mandar una campaña no debe conceder editar el aviso de privacidad, y
  // editarlo no debe conceder disparar correos.
  // ===========================
  'marketing:read': ['marketing:read'],
  'marketing:manage': ['marketing:manage', 'marketing:read'],
  'marketing:send': ['marketing:send', 'marketing:read'],
}

/**
 * Resolves a list of permissions to include all implicit dependencies.
 *
 * @param permissions - Array of explicit permissions the user has
 * @returns Set of all permissions including implicit dependencies
 *
 * @example
 * ```typescript
 * const userPermissions = ['orders:read', 'orders:create']
 * const resolved = resolvePermissions(userPermissions)
 * // resolved contains: orders:read, orders:create, products:read,
 * //                    payments:read, menu:read, inventory:read
 * ```
 */
/**
 * Permisos que se implican también cuando el que implica llega por COMODÍN (`*:update`, `reservations:*`).
 * `PERMISSION_DEPENDENCIES` sólo mira la llave exacta; esto cubre a los permisos nuevos que heredan una ruta que antes
 * pedía otro: quien antes pasaba el check-in del kiosco con `reservations:update` (por la vía que sea) lo sigue pasando
 * (Codex, código r1 #5). Se mide con `permissionListGrants`, la misma regla de comodines con la que se autoriza.
 */
const IMPLICADOS_TAMBIEN_POR_COMODIN: ReadonlyArray<readonly [quienImplica: string, implicado: string]> = [
  ['reservations:update', 'self-service:check-in'],
]

export function resolvePermissions(permissions: string[]): Set<string> {
  const resolved = new Set<string>()

  // Handle wildcard permission
  if (permissions.includes('*:*')) {
    resolved.add('*:*')
    return resolved
  }

  for (const permission of permissions) {
    // Add the base permission
    resolved.add(permission)

    // Add implicit dependencies
    const dependencies = PERMISSION_DEPENDENCIES[permission]
    if (dependencies) {
      dependencies.forEach(dep => {
        // Avoid infinite loops - don't resolve dependencies of dependencies
        resolved.add(dep)
      })
    }
  }

  for (const [quienImplica, implicado] of IMPLICADOS_TAMBIEN_POR_COMODIN) {
    if (permissionListGrants(resolved, quienImplica)) resolved.add(implicado)
  }

  return resolved
}
export const DEFAULT_PERMISSIONS: Record<StaffRole, string[]> = {
  /**
   * VIEWER: Read-only access to most features
   */
  [StaffRole.VIEWER]: [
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
  ],

  /**
   * HOST: Seating and reservations management
   */
  [StaffRole.HOST]: [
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
  ],

  /**
   * MANAGER: Operational management
   */
  [StaffRole.MANAGER]: [
    'inventory:log-waste', // registrar merma desde el POS (además tiene inventory:adjust)
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS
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
  ],

  /**
   * ADMIN: Full venue management (excluding system-level permissions)
   */
  [StaffRole.ADMIN]: [
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS (ADMIN/OWNER cubren inventario y pagos con su comodín)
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
  ],

  /**
   * OWNER: Full organization access (excluding system-level permissions)
   */
  [StaffRole.OWNER]: [
    'cash-drawer:view-expected', // ve el esperado del cajón físico (conteo ciego para el resto)
    'cash-drawer:pay-out', // retira efectivo de la caja (el cajero lo hace con autorización de un gerente)
    'cash-drawer:pos-section', // hz:a3cf9914:D28 (4c): entrar a «Caja» y «Cierre del día» en el POS (ADMIN/OWNER cubren inventario y pagos con su comodín)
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

/**
 * Check if a user has permission based on role and custom permissions
 *
 * ⚠️ CRITICAL: This logic must match the frontend in:
 * `avoqado-web-dashboard/src/hooks/usePermissions.ts`
 *
 * Permission Resolution Strategy:
 * 1. SUPERADMIN EXCEPTION: Always has all permissions (no custom restrictions)
 * 2. OVERRIDE MODE (wildcard roles with custom permissions):
 *    If role has "*:*" in defaults AND custom permissions exist,
 *    use ONLY custom permissions (allows removing permissions from OWNER/ADMIN)
 * 3. MERGE MODE (non-wildcard roles):
 *    Merge default + custom permissions (allows adding extra permissions to lower roles)
 * 4. DEPENDENCY RESOLUTION: Expand permissions to include implicit dependencies
 *
 * Example:
 * - User has "orders:read" permission
 * - System automatically grants: "products:read", "payments:read" (implicit)
 * - API calls for products and payments succeed without explicit grants
 *
 * @param role User's role
 * @param customPermissions Custom permissions from VenueRolePermission (optional)
 * @returns the resolved permissions that API responses and authorization checks
 * should expose for this role at the selected venue
 */
export function getEffectiveRolePermissions(
  role: StaffRole,
  customPermissions: string[] | null | undefined,
  /**
   * Lo que el venue QUITA (`VenueRolePermission.deniedPermissions`).
   *
   * Va aparte de `customPermissions` porque un solo campo no puede decir dos cosas:
   * `customPermissions` es ADITIVO a propósito —así un venue que personalizó hace meses
   * sigue recibiendo los permisos que la plataforma agregue después (lo defiende el test
   * "keeps new OWNER defaults…", de a3625d37)—, y por eso mismo con él solo era imposible
   * QUITAR. El dashboard prometía reemplazo y el backend hacía suma; quitar no servía.
   */
  deniedPermissions?: string[] | null,
): string[] {
  // SUPERADMIN EXCEPTION: Always use wildcard, never custom permissions
  // This prevents accidental lockout if SUPERADMIN permissions are customized
  if (role === StaffRole.SUPERADMIN) {
    return ['*:*']
  }

  // Get default permissions for role
  const defaultPermissions = DEFAULT_PERMISSIONS[role] || []

  // Determine which base permissions to use (before dependency resolution)
  let basePermissions: string[]

  // OVERRIDE MODE for wildcard roles (OWNER, ADMIN)
  // If role has wildcard (*:*) in defaults AND custom permissions exist,
  // use ONLY custom permissions (complete override, not merge)
  // This allows removing permissions from high-level roles
  const hasWildcardDefaults = defaultPermissions.includes('*:*')
  const hasCustomPermissions = customPermissions && customPermissions.length > 0

  if (hasWildcardDefaults && hasCustomPermissions) {
    // Override mode: custom permissions replace defaults entirely
    basePermissions = customPermissions
  } else {
    // MERGE MODE for non-wildcard roles
    // Merge default + custom permissions
    // Custom permissions can add new permissions on top of defaults
    basePermissions = [...defaultPermissions, ...(customPermissions || [])]
  }

  // RESOLVE IMPLICIT DEPENDENCIES
  // Expand base permissions to include their implicit dependencies
  // Example: 'orders:read' automatically includes 'products:read', 'payments:read'
  const resuelto = resolvePermissions(basePermissions)
  if (!deniedPermissions?.length) return Array.from(resuelto)

  // RESTA DE EXCLUSIONES — el orden importa y es una decisión, no un detalle.
  //
  //   efectivos = resolver( resolver(base) − excluidos )
  //
  // Se resuelve ANTES de restar para que la exclusión muerda contra los comodines: un
  // `orders:*` en los defaults se expande primero, así que excluir `orders:create` sirve.
  //
  // Y se vuelve a resolver DESPUÉS a propósito: si un permiso que el rol CONSERVA implica
  // al excluido, el excluido vuelve — porque sin él el otro no funciona (`orders:create`
  // vuelve mientras el rol tenga `tpv-payments:pay-later`, y no es un bug: sin poder
  // crear la orden no se puede cobrar después). Decisión del founder (2026-08-18): lo
  // incluido no se quita por separado, pero el dashboard lo MUESTRA como "viene incluido
  // en X" en vez de fingir que se quitó. Para quitarlo de verdad hay que quitar también
  // el que lo implica.
  const negados = new Set(deniedPermissions)

  // 🔴 Los COMODINES hay que abrirlos, o la exclusión no muerde. Un ADMIN no tiene
  // `orders:print` en su lista: tiene `orders:*`. Restar la cadena exacta quitaría algo
  // que nunca estuvo, el comodín sobreviviría y `hasPermission` lo concedería igual — la
  // exclusión sería un placebo. (Lo encontré porque el test que creía cubrir esto pasaba
  // también SIN el arreglo, o sea que no probaba nada.)
  //
  // Se abre SÓLO el recurso que alguna exclusión toca. Los demás comodines se quedan
  // compactos a propósito: un `scale:*` intacto sigue concediendo las acciones que la
  // plataforma agregue mañana bajo `scale:`, que es la compatibilidad hacia adelante que
  // defiende el test de a3625d37. El recurso recortado pierde esa propiedad, y no hay
  // manera de evitarlo: "todo orders MENOS imprimir" no se puede escribir con un comodín.
  const recursosRecortados = new Set([...negados].map(p => p.split(':')[0]))
  const abiertos = Array.from(resuelto).flatMap(p => {
    const [recurso, accion] = p.split(':')
    const esComodinTocado = accion === '*' && (recurso === '*' || recursosRecortados.has(recurso))
    return esComodinTocado ? expandWildcards([p]) : [p]
  })

  const sobreviven = abiertos.filter(p => !negados.has(p))

  // 🔴 QUITAR NUNCA CONCEDE (auditoría de Codex, 14-oct-2026). Al abrir un comodín, sus
  // piezas sueltas arrastran dependencias que el comodín compacto nunca arrastró:
  // VIEWER + `scale:*` no tiene `tpv-settings:update`, pero al excluir `scale:use` aparecía
  // `scale:configure` suelto y con él `tpv-settings:update`. Y cualquier exclusión, aunque no
  // tocara nada, disparaba una segunda vuelta de dependencias (las de las dependencias).
  // Por eso lo que sobrevive se recorta a lo que la base SIN exclusiones ya concedía, medido
  // con la misma regla de comodines con la que se autoriza. La decisión del 18-ago queda
  // intacta: lo implicado por un permiso que el rol conserva vuelve — si la base lo concedía.
  const efectivos = Array.from(resolvePermissions(sobreviven)).filter(p => permissionListGrants(resuelto, p))

  // Lo IMPLICADO se va con lo que lo implicaba (Codex, código r2 #4): sin esto, quitar `reservations:update` (o el
  // `*:update` que lo daba) dejaba el check-in del kiosco suelto, porque la resta de arriba sólo quita lo nombrado. Se queda
  // si el rol o el negocio lo tienen ESCRITO (MANAGER lo trae en sus defaults; un negocio puede darlo a mano).
  return efectivos.filter(
    p =>
      !IMPLICADOS_TAMBIEN_POR_COMODIN.some(
        ([quienImplica, implicado]) =>
          p === implicado && !permissionListGrants(basePermissions, implicado) && !permissionListGrants(efectivos, quienImplica),
      ),
  )
}

/**
 * ¿Una lista de permisos YA resuelta concede `requiredPermission`?
 *
 * Es la ÚNICA regla de comodines del backend: el permiso exacto, `recurso:*`, `*:acción`
 * o `*:*`. La usan `hasPermission`, `evaluatePermissionList` y el recorte de exclusiones
 * de `getEffectiveRolePermissions`, para que "lo que la base ya concedía" se mida con la
 * misma vara con la que después se autoriza. Una segunda copia de esta regla sería otra
 * forma de que dos candados contesten distinto.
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

/**
 * Check one permission against the same effective permission list returned to
 * clients during authentication.
 */
export function hasPermission(
  role: StaffRole,
  customPermissions: string[] | null | undefined,
  requiredPermission: string,
  /** Ver `getEffectiveRolePermissions`: lo que el venue QUITA, aparte de lo que agrega. */
  deniedPermissions?: string[] | null,
): boolean {
  return permissionListGrants(getEffectiveRolePermissions(role, customPermissions, deniedPermissions), requiredPermission)
}

/**
 * ¿Un Conjunto de Permisos concede `requiredPermission`? El conjunto REEMPLAZA al puesto y es LISTA EXACTA: concede lo que nombra
 * (con la regla de comodines de `permissionListGrants`), sin sumarle dependencias ni la fábrica del puesto.
 *
 * 🔴 hz:58b9ff48:D2: antes le sumaba las dependencias del mapa viejo (`resolvePermissions`) y la persona recibía permisos que el
 * dueño no veía marcados («Aplicar descuentos» daba «Editar cuentas»). Lo que se ve es lo que se guarda, como en los puestos.
 */
export function evaluatePermissionList(effectivePermissions: string[], requiredPermission: string): boolean {
  return permissionListGrants(effectivePermissions, requiredPermission)
}

/**
 * El cálculo VIEJO: la lista más las dependencias de `PERMISSION_DEPENDENCIES`. Sólo para lo que todavía se lee así: una fila
 * HEREDADA de un puesto y la fábrica de un rol (el techo de lo que alguien puede otorgar). Nunca para un conjunto ni para una
 * lista exacta. Se borra con la fase 6 de «Permisos como Square».
 */
export function concedeConDependencias(lista: string[], requiredPermission: string): boolean {
  return permissionListGrants(resolvePermissions(lista), requiredPermission)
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
  return concedeConDependencias(callerPerms, perm) // la fábrica completa de cada puesto del techo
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
 * Get all valid permissions in the system
 * Extracts unique permissions from DEFAULT_PERMISSIONS and PERMISSION_DEPENDENCIES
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

  // Add all permissions from PERMISSION_DEPENDENCIES keys
  Object.keys(PERMISSION_DEPENDENCIES).forEach(p => {
    permissions.add(p)
  })

  // Add all dependency permissions
  Object.values(PERMISSION_DEPENDENCIES).forEach(deps => {
    deps.forEach(p => {
      if (p !== '*:*') permissions.add(p)
    })
  })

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
  'cash-drawer': ['cash-drawer:view-expected', 'cash-drawer:pay-out', 'cash-drawer:pos-section'],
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
  reservations: ['reservations:read', 'reservations:create', 'reservations:update', 'reservations:cancel', 'reservations:manage-passes'],
  'class-sessions': ['class-sessions:read-assigned'],
  'self-service': ['self-service:check-in'],
  settings: ['settings:read', 'settings:manage'],
  // «Editar datos de la sucursal» (hz:a3cf9914:D31): nombre, dirección, contacto, logo, portada y colores; lo demás sigue con venues:manage.
  venues: ['venues:read', 'venues:update', 'venues:edit-info'],
  customers: [
    'customers:read',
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
