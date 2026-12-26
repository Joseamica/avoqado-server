/**
 * El mapa de dependencias del EDITOR de «Roles y permisos» («Permisos como Square», fase 2, tarjeta hz:e255fb63:D3).
 *
 * Dice qué otra casilla NECESITA cada casilla para servir: al prender una, el editor avisa «También se activará X»; al apagar
 * una que otras necesitan, «También se apagará Y». Nada se prende ni se apaga sin que el dueño lo vea.
 *
 * 🔴 Este mapa NO decide lo que hoy concede nadie. El cálculo vigente («fábrica + agregados − quitados») sigue usando
 * el mapa viejo de `permissions.ts`, que sumaba permisos al evaluar y se borró en la fase 6 (hz:a3cf9914:D29).
 * Aquél regala permisos de más (crear pedidos daba crear cotizaciones; configurar vales llegaba hasta cobrar): por eso el
 * editor no puede usarlo en cadena.
 *
 * Reglas del mapa (las vigila `dependenciasDelEditor.test.ts`):
 * - sólo relaciones REALES: la pantalla o la ruta de esa casilla pide de verdad la otra (regla 3 de `permissions-policy.md`);
 * - sin ciclos, y sin relación directa que ya llegue por una cadena;
 * - lo que sólo hace falta en UNA variante de una operación (adjuntar cliente a una liga, liquidar desde un reporte) no va
 *   aquí: ahí las dos casillas son decisiones independientes del dueño.
 *
 * Cada relación salió de leer la ruta y la pantalla (auditoría del 2-dic-2026, 218 entradas del mapa viejo: se conservan 126,
 * se retiran 215 y se agregan 24).
 */
export const DEPENDENCIAS_DEL_EDITOR: Readonly<Record<string, readonly string[]>> = {
  // Pedidos, cobros y vales
  'delivery-channels:manage': ['delivery-channels:read'],
  'delivery-channels:request': ['delivery-channels:read'],
  'online-orders:manage': ['orders:read'],
  'online-orders:pause': ['orders:read'],
  'orders:create': ['orders:read', 'menu:read'],
  'orders:update': ['orders:read'],
  'orders:attach-customer': ['customers:read'],
  'orders:cancel': ['orders:update'],
  'orders:cancel-unpaid': ['orders:read'],
  'orders:merge': ['orders:read', 'tables:read'],
  'estimates:create': ['orders:read'],
  'area-tickets:issue': ['menu:read'],
  'area-tickets:checkout': ['orders:read', 'payments:read', 'payments:create'],
  'area-tickets:deliver': ['orders:read'],
  'payments:refund': ['payments:read'],
  // hz:a3cf9914:D28 (4c): entrar a la sección del POS no sirve sin leer lo que enseña. «Caja» además abre, cierra y cuenta
  // la caja (`payments:create` en `mobile.routes.ts`): sin eso la tablet la abría en el aparato y el SERVIDOR la rechazaba
  // al sincronizar (Codex 4c r2 #1).
  'payments:pos-section': ['payments:read'],
  'cash-drawer:pos-section': ['payments:read', 'payments:create'],
  'payments:refund-to-cash': ['payments:refund'],
  'payments:routing-read': ['payments:read'],
  'payments:routing-manage': ['payments:routing-read'],
  'payment-link:create': ['payment-link:read'],
  'payment-link:update': ['payment-link:read'],
  'settlements:simulate': ['settlements:read'],

  // Menú, inventario y traspasos
  'menu:create': ['menu:read'],
  'menu:update': ['menu:read'],
  'menu:delete': ['menu:read'],
  'inventory:create': ['inventory:read'],
  'inventory:update': ['inventory:read'],
  'inventory:adjust': ['inventory:read'],
  'inventory:delete': ['inventory:read'],
  'inventory:pos-section': ['inventory:read'], // hz:a3cf9914:D28 (4c)
  'inventory-transfers:read': ['inventory:read'],
  'inventory-transfers:request': ['inventory-transfers:read'],
  'inventory-transfers:approve': ['inventory-transfers:read'],
  'inventory-transfers:dispatch': ['inventory-transfers:read'],
  'inventory-transfers:receive': ['inventory-transfers:read'],
  'upsells:create': ['upsells:read', 'menu:read'],
  'upsells:update': ['upsells:read', 'menu:read'],
  'upsells:delete': ['upsells:read'],

  // Turnos, mesas y reservas
  'shifts:update': ['shifts:read'],
  'shifts:delete': ['shifts:read'],
  'tables:update': ['tables:read'],
  'tables:pay-any': ['tables:read'],
  'tables:configure': ['tables:read'],
  'tables:manage-all': ['tables:pay-any'],
  'reservations:create': ['reservations:read'],
  'reservations:update': ['reservations:read'],
  'reservations:cancel': ['reservations:read'],
  'reservations:manage-passes': ['reservations:read'],

  // Equipo y pago al personal
  'teams:update': ['teams:read'],
  'teams:delete': ['teams:read'],
  'teams:invite': ['teams:read'],
  'staff-documents:read': ['teams:read'],
  'staff-documents:write': ['staff-documents:read'],
  'attendance:manage': ['attendance:read'],
  'commissions:create': ['commissions:read'],
  'commissions:update': ['commissions:read'],
  'commissions:delete': ['commissions:read'],
  'staffpay:manage': ['staffpay:read'],
  'staffpay:close': ['staffpay:read'],
  'cash-out:withdraw': ['cash-out:view_own'],
  'cash-out:manage': ['cash-out:read'],
  'role-config:update': ['role-config:read'],

  // Aparatos
  // «Administrar cajas» (varias cajas): elegir la caja de un aparato se hace en su ficha del DASHBOARD, que abre con «Ver aparatos».
  'cash-registers:manage': ['tpv:read'],
  'tpv:create': ['tpv:read'],
  'tpv:update': ['tpv:read'],
  'tpv:delete': ['tpv:read'],
  'tpv:command': ['tpv:read'],
  'tpv:command:lock': ['tpv:read'],
  'tpv:command:maintenance': ['tpv:read'],
  'tpv:command:restart': ['tpv:read'],
  'tpv:command:shutdown': ['tpv:read'],
  'tpv:command:config': ['tpv:read'],
  'tpv:command:wipe': ['tpv-factory-reset:execute'],
  // En lote: su ruta pide también «Enviar comandos remotos» (hz:58b9ff48:D1). Programar y geovallas ya no son casilla (hz:30cef9bc:D1).
  'tpv:command:bulk': ['tpv:command'],
  'tpv-factory-reset:execute': ['tpv:read'],
  'tpv-settings:read': ['tpv:read'],
  'tpv-settings:update': ['tpv-settings:read'],
  'tpv-messages:read': ['tpv:read'],
  'tpv-messages:send': ['tpv-messages:read'],
  'customer-display:read': ['tpv:read'],
  'customer-display:update': ['customer-display:read'],
  'printers:manage': ['printers:read'],
  'receipt-layout:manage': ['receipt-layout:read'],

  // Terminal
  'tpv-kiosk:enable': ['tpv-terminal:settings'],
  'tpv-orders:void': ['orders:void'],
  'tpv-shifts:create': ['shifts:read'],
  'tpv-shifts:close': ['shifts:read'],
  'tpv-tables:assign': ['tables:update'],
  'tpv-payments:pay-later': ['orders:create', 'customers:read'],
  'tpv-products:read': ['menu:read'],
  'tpv-products:write': ['menu:read'],

  // El negocio, su plan y sus reportes
  'venues:update': ['venues:read'],
  'venues:manage': ['venues:read'],
  'settings:manage': ['settings:read'],
  'billing:subscriptions:read': ['billing:read'],
  'billing:subscriptions:manage': ['billing:subscriptions:read'],
  'billing:history:read': ['billing:read'],
  'billing:payment-methods:read': ['billing:read'],
  'billing:payment-methods:manage': ['billing:payment-methods:read'],
  'billing:tokens:read': ['billing:read'],
  'home:read': ['analytics:read'],
  'reviews:respond': ['reviews:read'],
  'accounting:reconcile': ['accounting:read'],
  'accounting:manage': ['accounting:read'],
  'tender-types:manage': ['tender-types:read'],
  'service-charges:manage': ['service-charges:read'],
  'cfdi:configure': ['cfdi:view'],
  'cfdi:issue': ['cfdi:view'],
  'marketing:manage': ['marketing:read'],

  // Clientes, descuentos y fidelización
  'customers:create': ['customers:read'],
  'customers:update': ['customers:read'],
  'customers:delete': ['customers:read'],
  'customers:settle-balance': ['customers:read'],
  'customers:approve': ['customers:read'],
  'discounts:create': ['discounts:read'],
  'discounts:update': ['discounts:read'],
  'discounts:delete': ['discounts:read'],
  'coupons:create': ['coupons:read', 'discounts:read'],
  'coupons:update': ['coupons:read'],
  'coupons:delete': ['coupons:read'],
  'coupons:redeem': ['orders:read'],
  'creditPacks:create': ['creditPacks:read', 'menu:read'],
  'creditPacks:update': ['creditPacks:read', 'menu:read'],
  'creditPacks:delete': ['creditPacks:read'],
  'creditPacks:sell': ['creditPacks:read', 'customers:read'],
  'creditPacks:redeem': ['creditPacks:read'],
  'giftCards:sell': ['giftCards:read'],
  'giftCards:redeem': ['giftCards:read'],
  'giftCards:manage': ['giftCards:read'],
  'giftCards:enable': ['giftCards:read'],
  'loyalty:update': ['loyalty:read'],
  'loyalty:adjust': ['loyalty:read'],
  'loyalty:redeem': ['loyalty:read'],
  'referral:configure': ['referral:read'],
  'referral:override-existing-customer': ['referral:read'],
  'referral:void-manual': ['referral:read'],
  'referral:fulfill-courtesy': ['referral:read'],
}

/** Todo lo que `permiso` necesita, directo o por cadena («También se activará…»). No incluye al propio permiso. */
export function loQueNecesita(permiso: string): string[] {
  const vistos = new Set<string>()
  const pila = [...(DEPENDENCIAS_DEL_EDITOR[permiso] ?? [])]
  while (pila.length > 0) {
    const p = pila.pop() as string
    if (vistos.has(p)) continue
    vistos.add(p)
    pila.push(...(DEPENDENCIAS_DEL_EDITOR[p] ?? []))
  }
  return [...vistos].sort()
}

/** Todo lo que deja de servir si se apaga `permiso`, directo o por cadena («También se apagará…»). */
export function losQueLoNecesitan(permiso: string): string[] {
  return Object.keys(DEPENDENCIAS_DEL_EDITOR)
    .filter(otro => otro !== permiso && loQueNecesita(otro).includes(permiso))
    .sort()
}
