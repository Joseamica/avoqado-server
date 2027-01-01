import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from './scope'
import { ScopeError } from './errors'
import { text } from './respond'
import { CONFIRMATION_TTL, issueConfirmation, loFirmado, validConfirmation } from './confirmation'
import { aplicarUnaVez, aplicarYAnotar, avisoDeCambioRepetido, crearUnaVez, huellaDeLlavePropia } from './confirmationReceipt'
import { cambioPedido, conVista, LLAVES_PROPIAS } from './loQueSeVio'
import { DIRECTORY_TOOLS, type McpProfile } from './directory/catalog'
import { DIRECTORY_DESCRIPTIONS } from './directory/descriptions'
import { redactDirectoryResult } from './directory/redact'
import { directoryInputSchema } from './directory/input'
import { sinContactoDeClientes } from './contactoOculto'
import { costoNegado, loGuardadoDiceCostos, sinCostos } from './costosOcultos'

/** Explicit effects, never guessed from a name or permission suffix. New tools must declare one. */
export const TOOL_EFFECTS: Record<string, 'read' | 'write'> = {
  avoqado_help_context: 'read',
  review_pending_courtesy: 'write',
  cancel_unpaid_order: 'write',
  add_break: 'write', // hz:47a60776:D7: sólo modo libre
  correct_break: 'write', // hz:47a60776:D8: sólo modo libre
  correct_cash_count: 'write',
  venue_administration: 'read',
  update_venue_business_profile: 'write',
  update_venue_organization: 'write',
  update_venue_responsible_contact: 'write',
  change_venue_administrative_status: 'write',
  accept_hybrid_purchase: 'write',
  account_ledger: 'read',
  account_mapping: 'read',
  accounting_banks_summary: 'read',
  accounting_business_summary: 'read',
  accounting_income_statement: 'read',
  accounting_iva_cashflow: 'read',
  accounting_period_locks: 'read',
  accounting_reports: 'read',
  accounts_payable: 'read',
  add_customer_note: 'write',
  add_employee: 'write',
  add_journal_entry: 'write',
  add_ledger_account: 'write',
  add_time_entry: 'write', // hz:47a60776:D3: sólo modo libre
  add_to_waitlist: 'write',
  adjust_loyalty_points: 'write',
  adjust_stamps: 'write',
  adjust_raw_material_stock: 'write',
  adjust_stock: 'write',
  aggregator_capacity_rules: 'read',
  aggregator_connection_status: 'read',
  answer_reservation_deposit: 'write',
  apply_service_charge: 'write',
  approve_inter_venue_transfer: 'write',
  approve_overtime: 'write',
  area_ticket_reconciliation_queue: 'read',
  area_ticket_status: 'read',
  assign_table_check: 'write',
  assign_customer_to_paid_sale: 'write',
  attach_customer_to_sale: 'write',
  attendance_heatmap: 'read',
  attendance_payroll_summary: 'read',
  audit_terminals: 'read',
  available_balance: 'read',
  avoqado_help: 'read',
  avoqado_internal_docs: 'read',
  bank_reconciliation_summary: 'read',
  birthday_automation_status: 'read',
  cancel_gift_card_sale: 'write',
  cancel_hybrid_contract: 'write',
  cancel_hybrid_purchase: 'write',
  cancel_inter_venue_transfer: 'write',
  cancel_reservation: 'write',
  cancel_stock_count: 'write',
  cash_closeout: 'read',
  cash_out_org_active_days: 'read',
  cash_out_org_commission_rates: 'read',
  cash_out_org_saldos: 'read',
  cash_out_org_withdrawals: 'read',
  cash_out_saldo: 'read',
  cash_out_withdrawals: 'read',
  category_mix: 'read',
  cfdi_status: 'read',
  order_invoice_status: 'read',
  list_invoices: 'read', // hz:eebc2dd4:D1: sólo modo libre
  month_sales_for_accountant: 'read', // hz:eebc2dd4:D1: sólo modo libre
  products_with_generic_sat_key: 'read', // hz:0f68e878:D1: productos que salen con la clave genérica del SAT
  change_sim_category: 'write',
  channel_mix: 'read',
  chart_of_accounts: 'read',
  class_attendance_report: 'read', // hz:99e19f75:D4: sólo modo libre
  class_session_detail: 'read',
  class_session_access: 'read', // hz:99e19f75:D14: sólo modo libre
  close_accounting_period: 'write',
  commission_payouts: 'read',
  compare_sales_periods: 'read',
  comp_table_check: 'write',
  configure_auto_reorder: 'write',
  configure_kitchen_release: 'write',
  configure_loyalty: 'write',
  configure_receipt_layout: 'write',
  costo_sugerido_de_compra: 'read',
  configure_service_courses: 'write',
  configure_referral: 'write',
  configure_reservations: 'write',
  reservation_special_dates: 'read', // hz:nube0000:na2e9b25: sólo modo libre
  set_reservation_special_dates: 'write',
  configure_wallet_card: 'write',
  confirm_catalog_import: 'write',
  confirm_catalog_publication: 'write',
  confirm_order_price_contract: 'write',
  copy_customer_display_design: 'write',
  create_category: 'write',
  create_coupon: 'write',
  create_customer: 'write',
  import_customers: 'write',
  create_discount: 'write',
  create_document_request: 'write',
  create_inter_venue_transfer: 'write',
  create_launch_campaign: 'write',
  create_loyalty_promotion: 'write',
  create_modifier_group: 'write',
  link_modifier_to_menu_item: 'write',
  configure_modifier_repeat: 'write',
  create_payment_link: 'write',
  create_customer_payment_link: 'write',
  add_customer_to_payment_link: 'write',
  customer_payment_links: 'read',
  create_percent_promotion: 'write',
  // CRM de ventas de Avoqado (sólo SUPERADMIN, sólo el MCP libre): lo usa la rutina seguimiento-prospectos.
  crm_find_account: 'read',
  crm_upsert_whatsapp_prospect: 'write',
  crm_advance_stage: 'write',
  crm_add_note: 'write',
  crm_update_account: 'write',
  crm_set_contact: 'write',
  crm_add_activity: 'write',
  crm_delete_account: 'write',
  crm_pending: 'read',
  crm_pipeline_summary: 'read',
  // «Clientes» con Usa, Plan y Estado (C1): lectura, sólo SUPERADMIN, sólo el MCP libre.
  crm_list_clients: 'read',
  // Correo del CRM (fase 2): sólo lectura. Mandar una campaña o un correo NO es una herramienta: es masivo y no se deshace.
  crm_list_email_templates: 'read',
  crm_campaign_status: 'read',
  crm_campaign_undelivered: 'read',
  // WhatsApp de ventas (fase 3): leer los chats, nunca mandar. Sólo el superadmin real, sólo el MCP libre.
  crm_whatsapp_chats: 'read',
  crm_whatsapp_thread: 'read',
  create_product: 'write',
  create_product_with_variants: 'write',
  create_products: 'write',
  create_promotion: 'write',
  create_raw_material: 'write',
  create_recipe: 'write',
  create_supplier: 'write',
  update_supplier: 'write',
  set_supplier_price: 'write',
  enable_recipe_inventory: 'write',
  update_raw_material: 'write',
  set_raw_material_purchase_iva: 'write',
  raw_material_purchase_iva: 'read',
  create_reservation: 'write',
  customer_credit_balance: 'read',
  customer_display_design: 'read',
  customer_group_detail: 'read',
  customer_history: 'read',
  customer_loyalty_history: 'read',
  customers_awaiting_approval: 'read',
  daily_sales: 'read',
  decide_customer_approval: 'write',
  delivery_activation_requests: 'read',
  delivery_channels: 'read',
  delivery_channel_printing: 'read',
  delivery_channel_products: 'read',
  delivery_courier: 'read',
  delivery_line_actions: 'read',
  diot: 'read',
  dispatch_inter_venue_transfer: 'write',
  dispose_fixed_asset: 'write',
  downgrade_venue_to_free: 'write',
  edit_sale_verification: 'write',
  electronic_accounting_balance: 'read',
  electronic_accounting_catalog: 'read',
  electronic_accounting_polizas: 'read',
  emit_global_invoice: 'write',
  emit_refund_credit_note: 'write',
  employees: 'read',
  end_loyalty_promotion: 'write',
  expenses: 'read',
  export_sales_summary: 'read',
  feature_catalog: 'read',
  find_customer: 'read',
  find_order: 'read',
  find_products_by_code: 'read',
  fiscal_readiness: 'read',
  floor_plan: 'read',
  generate_depreciation: 'write',
  generate_expense_policies: 'write',
  generate_journal_entries: 'write',
  get_activity_log: 'read',
  get_announcement: 'read',
  get_cash_drawer_status: 'read',
  get_catalog_import_changes: 'read',
  get_catalog_item: 'read',
  get_crypto_operation: 'read',
  get_device_performance: 'read',
  get_document_request: 'read',
  get_hybrid_campaign: 'read',
  get_plan_offer: 'read',
  get_inventory_movements: 'read',
  get_launch_campaign: 'read',
  get_recipe: 'read',
  get_shift_operation: 'read',
  get_venue_downgrade_preview: 'read',
  get_venue_plan_status: 'read',
  get_venue_seat_status: 'read',
  gift_card_lookup: 'read',
  gift_cards_summary: 'read',
  global_invoice_excluded_sales: 'read',
  group_products_as_variants: 'write',
  group_shopify_family: 'write',
  hybrid_campaign_redemptions: 'read',
  hybrid_contracts: 'read',
  hybrid_current_purchase: 'read',
  hybrid_offers: 'read',
  hybrid_purchase_status: 'read',
  hybrid_replacement_options: 'read',
  import_expense_xml: 'write',
  inter_venue_transfer_detail: 'read',
  inventory_by_responsible: 'read',
  inventory_postings: 'read',
  invite_staff: 'write',
  isr_provisional: 'read',
  kitchen_ticket_history: 'read',
  issue_refund: 'write',
  journal_entries: 'read',
  landing_leads: 'read',
  list_aggregator_visits: 'read',
  list_announcements: 'read',
  list_applied_discounts: 'read',
  list_areas: 'read',
  list_asset_types: 'read',
  list_cash_drawer_no_sale_opens: 'read',
  list_cash_drawer_sessions: 'read',
  list_cash_without_drawer: 'read',
  list_catalog_items: 'read',
  list_class_sessions: 'read',
  list_commission_goals: 'read',
  list_commission_schemes: 'read',
  list_credit_packs: 'read',
  list_customer_campaigns: 'read',
  list_customer_groups: 'read',
  list_device_menus: 'read',
  list_devices: 'read',
  list_discounts: 'read',
  list_exchanges: 'read',
  list_fingerprints: 'read',
  get_exchange: 'read',
  get_exchanges_setting: 'read',
  set_exchanges_setting: 'write',
  review_exchange: 'write',
  get_store_credit_settings: 'read',
  set_store_credit_only: 'write',
  set_corte_que_cuadra: 'write',
  configure_reviews: 'write',
  get_customer_store_credit: 'read',
  change_store_credit_phone: 'write',
  list_document_requests: 'read',
  list_venue_document_requests: 'read',
  list_document_request_venue_options: 'read',
  list_document_request_venue_links: 'read',
  get_venue_document_request: 'read',
  preview_document_request_document: 'read',
  link_document_request_to_venue: 'write',
  list_fixed_assets: 'read',
  list_hybrid_campaigns: 'read',
  list_inter_venue_transfers: 'read',
  list_kitchen_tickets: 'read',
  list_launch_campaigns: 'read',
  list_loyalty_promotions: 'read',
  list_menu: 'read',
  list_merchant_routing_rules: 'read',
  list_my_organizations: 'read',
  list_my_venues: 'read',
  list_payment_effects: 'read',
  list_payment_links: 'read',
  list_garment_payment_links: 'read',
  list_payments: 'read',
  payments_by_device: 'read',
  find_payment_by_amount: 'read',
  list_platform_charges_due: 'read',
  get_pos_app_version_policies: 'read',
  get_cash_payment_by_key: 'read',
  cash_machine_closes: 'read',
  list_prices: 'read',
  list_print_stations: 'read',
  list_printers: 'read',
  list_promotions: 'read',
  items_on_order: 'read',
  list_purchase_orders: 'read',
  list_raw_materials: 'read',
  list_product_recipes: 'read',
  list_refunds: 'read',
  list_reviews: 'read',
  list_sale_verifications: 'read',
  list_serialized_items: 'read',
  list_shifts: 'read',
  list_staff: 'read',
  list_suppliers: 'read',
  list_tender_types: 'read',
  list_unprinted_kitchen_tickets: 'read',
  list_waitlist: 'read',
  list_waste_reports: 'read',
  log_waste: 'write',
  low_stock: 'read',
  loyalty_status: 'read',
  manage_gift_card: 'write',
  mark_expense_paid: 'write',
  manage_document_request: 'write',
  mark_serialized_item: 'write',
  menu_categories: 'read',
  menu_item_detail: 'read',
  merge_table_check: 'write',
  move_table_check: 'write',
  my_businesses_overview: 'read',
  my_class_now: 'read',
  online_order_card_refund: 'write',
  online_order_card_refund_resolve: 'write',
  online_order_card_refunds: 'read',
  online_order_respond: 'write',
  online_ordering_configure: 'write',
  online_ordering_menu: 'read',
  online_ordering_pause: 'write',
  online_ordering_settings: 'read',
  online_orders_list: 'read',
  online_saved_order_cancel: 'write',
  open_orders: 'read',
  package_component_sales: 'read',
  org_confirmed_sales_report: 'read',
  org_insights: 'read',
  org_structure: 'read',
  payroll_run: 'write',
  peak_hours: 'read',
  pending_area_ticket_deliveries: 'read',
  unpaid_area_tickets: 'read',
  pending_external_confirmations: 'read',
  plan_offer_paid_apart: 'read',
  plan_offer_versions: 'read',
  pos_sync_status: 'read',
  pos_sync_recovery: 'read',
  kitchen_preparation: 'read',
  preview_catalog_import: 'write',
  preview_catalog_publication: 'write',
  preview_hybrid_offer: 'read',
  preview_merchant_eligibility: 'read',
  preview_percent_promotion: 'read',
  price_gap_report: 'read',
  print_routing_preview: 'read',
  product_sales: 'read',
  product_variants: 'read',
  promoter_deposits: 'read',
  promoter_detail: 'read',
  promoter_location: 'read',
  promoter_phones: 'read',
  promoter_phone_held_uploads: 'read',
  manage_promoter_phone: 'write',
  promoters_live_locations: 'read',
  promotion_sales: 'read',
  promotion_status: 'read',
  publish_hybrid_campaign: 'write',
  publish_plan_offer: 'write',
  purchase_order_detail: 'read',
  close_purchase_order_remaining: 'write',
  resend_purchase_order_email: 'write',
  send_purchase_order_email: 'write',
  quarantine_batch: 'write',
  quote_hybrid_purchase: 'write',
  rappi_connect_link: 'write',
  rappi_disconnect: 'write',
  delivery_cash_pending: 'read',
  raw_material_presentations: 'read',
  reassign_sim_promoter: 'write',
  reassign_sim_supervisor: 'write',
  collect_sims_from_supervisor: 'write',
  receipt_layout: 'read',
  service_courses: 'read',
  reactivate_seat_cap_suspended_users: 'write',
  receive_inter_venue_transfer: 'write',
  recent_orders: 'read',
  record_manual_payment: 'write',
  duplicate_venue: 'write',
  record_serialized_sale: 'write',
  redeem_credit: 'write',
  redeem_loyalty_on_check: 'write',
  redeem_stamp_reward: 'write',
  referral_status: 'read',
  refund_card_on_terminal: 'write',
  refund_order_items: 'write',
  refund_payment_link_to_card: 'write',
  register_expense: 'write',
  register_fixed_asset: 'write',
  register_production: 'write',
  reject_inter_venue_transfer: 'write',
  release_terminal_payment: 'write',
  remove_added_time_entry: 'write', // hz:47a60776:D3: sólo modo libre
  remove_fingerprint: 'write',
  reopen_accounting_period: 'write',
  reopen_sale_verification: 'write',
  reorder_suggestions: 'read',
  pending_auto_reorder_orders: 'read',
  request_catalog_override: 'write',
  request_reservation_deposit: 'write',
  reschedule_reservation: 'write',
  reservation_detail: 'read',
  reservation_settings: 'read',
  reservations: 'read',
  reserved_tables: 'read',
  reset_customer_display_design: 'write',
  resolve_inter_venue_transfer_variance: 'write',
  resolve_payment_link_card_refund: 'write',
  resolve_pending_plan_offer: 'write',
  respond_to_review: 'write',
  resume_hybrid_purchase: 'write',
  revenue_by_venue: 'read',
  review_sale_verification: 'write',
  sales_by_channel: 'read',
  sales_by_payment_method: 'read',
  sales_comparison: 'read',
  sales_per_labor_hour: 'read',
  sales_today: 'read',
  sales_vs_target: 'read',
  save_hybrid_campaign: 'write',
  save_service_charge: 'write',
  schedule_hybrid_selection: 'write',
  search_orders: 'read',
  seed_chart_of_accounts: 'write',
  sell_credit_pack: 'write',
  send_cfdi_email: 'write',
  serialized_inventory: 'read',
  serialized_low_stock: 'read',
  serialized_sales_by_promoter: 'read',
  serialized_stock_by_category: 'read',
  serialized_stock_metrics: 'read',
  serialized_stock_movements: 'read',
  serialized_stock_trend: 'read',
  service_charges: 'read',
  service_staff: 'read',
  set_account_mapping: 'write',
  set_aggregator_capacity_rule: 'write',
  set_birthday_automation: 'write',
  set_customer_tags: 'write',
  set_device_menus: 'write',
  set_device_screen_lock: 'write',
  send_avoqado_feedback: 'write', // reportes de fallas (hz:ef2024dc:D1): sólo /mcp libre
  set_device_cash_register: 'write',
  update_customer_contact: 'write',
  set_discount_auto_apply_in_pos: 'write',
  set_feature_list_price: 'write',
  set_fiscal_loss: 'write',
  set_profit_coefficient: 'write',
  set_hybrid_campaign_status: 'write',
  set_launch_campaign_featured: 'write',
  set_launch_campaign_status: 'write',
  set_menu_item_active: 'write',
  set_menu_item_price: 'write',
  set_menu_usage: 'write',
  set_area_ticket_comanda: 'write',
  set_merchant_routing_rule: 'write',
  set_prices_by_code: 'write',
  set_print_station_kitchen_display: 'write',
  set_delivery_channel_printing: 'write',
  set_delivery_channel_product: 'write',
  create_no_comanda_print_station: 'write',
  set_product_iva: 'write',
  set_promotion_group_status: 'write',
  set_raw_material_presentations: 'write',
  set_reservation_status: 'write',
  set_sales_retention: 'write',
  set_service_staff: 'write',
  set_staff_schedule: 'write',
  set_stock_by_code: 'write',
  set_table_check_details: 'write',
  set_table_status: 'write',
  set_table_time_colors: 'write',
  set_terminal_in_house_sdk: 'write',
  set_terminal_payment_strict_mode: 'write',
  settlement_calendar: 'read',
  settlement_deposits_report: 'read',
  settlement_week: 'read',
  shopify_connect_apply: 'write',
  shopify_connect_preview: 'read',
  shopify_disconnect: 'write',
  shopify_family_proposals: 'read',
  shopify_resync: 'write',
  shopify_review_list: 'read',
  shopify_review_resolve: 'write',
  shopify_status: 'read',
  shopify_unmatched_list: 'read',
  signups_left_unfinished: 'read',
  sim_custody: 'read',
  sim_pending_approvals: 'read',
  void_table_check_item: 'write',
  voided_items: 'read',
  split_table_check: 'write',
  split_table_check_by_seat: 'write',
  staff_attendance: 'read',
  staff_commission: 'read',
  staff_service_pay_config: 'read',
  staff_service_pay_detail: 'read',
  staff_service_pay_summary: 'read',
  close_service_pay_period: 'write',
  add_service_pay_adjustment: 'write',
  mark_service_pay_paid: 'write',
  settle_service_pay_difference: 'write',
  adjust_service_pay_class: 'write',
  configure_service_pay: 'write',
  staff_service_pay_differences: 'read',
  staff_detail: 'read',
  staff_documents: 'read',
  staff_online: 'read',
  staff_ranking: 'read',
  staff_schedule: 'read',
  staff_tips: 'read',
  // RH fase 1a: puestos y asignaciones
  list_positions: 'read',
  create_position: 'write',
  archive_position: 'write',
  assign_staff_position: 'write',
  end_staff_assignment: 'write',
  change_staff_assignment: 'write',
  change_credit_pack_expiration: 'write',
  set_earned_loyalty_use: 'write',
  change_reservation_class: 'write',
  change_reservation_seat: 'write',
  stamp_card_status: 'read',
  stock_batches: 'read',
  stock_counts: 'read',
  stock_value: 'read',
  store_anomalies: 'read',
  store_sales_trend: 'read',
  subscription_status: 'read',
  plan_prices: 'read',
  supplier_invoices: 'read',
  import_supplier_invoice_xml: 'write',
  identify_supplier_invoice_line: 'write',
  supplier_invoice_inventory: 'write',
  supplied_by_area: 'read',
  tables_status: 'read',
  tender_commissions: 'read',
  terminal_checkout_screens: 'read',
  terminal_location: 'read',
  terminal_payment_requests: 'read',
  tips_over_time: 'read',
  today_overview: 'read',
  top_products: 'read',
  trial_balance: 'read',
  undo_check_in: 'write',
  undo_no_show: 'write',
  undo_production: 'write',
  undo_table_check_split: 'write',
  update_customer_display_design: 'write',
  update_fixed_asset: 'write',
  update_gift_card_settings: 'write',
  update_reservation: 'write',
  update_staff_member: 'write',
  upsell_status: 'read',
  venue_attendance: 'read',
  venue_entitlements: 'read',
  venue_feature_grid: 'read',
  venue_features: 'read',
  venue_profile: 'read',
  wallet_card_design: 'read',
  who_is_late_now: 'read',
  work_shifts: 'read',
}

/**
 * Herramientas que, con la confirmación ya vencida, sólo contestan lo que esa confirmación hizo (nunca lo hacen): cada una revisa
 * `confirmacionVencida` (lo exige `mcp-lo-que-se-vio.test.ts`).
 */
export const CONTESTAN_SU_RECIBO = new Set(['issue_refund', 'redeem_loyalty_on_check', 'refund_order_items'])

/**
 * Quien reconoce la repetición por su cuenta conserva su comportamiento y sus mensajes; las demás se aplican una vez con `aplicarUnaVez`
 * (hz:39ee10e9:D4). La reconocen las que confirman con uno de estos campos (la base guarda esa llave con lo hecho) y las de
 * `RECONOCEN_POR_ESTADO`, que al repetir leen cómo está hoy: «no se lo den otra vez», «ya estaba cancelada» (Codex r1 #3 y r3 #3).
 */
const RECONOCEN_POR_ESTADO = new Set([
  'online_order_card_refund_resolve',
  'resolve_payment_link_card_refund',
  // Repetida contesta «ya estaba cancelada» y en qué va HOY la devolución de su depósito (founder, 7-dic: hz:ea4f509b:D2).
  'cancel_reservation',
])
/**
 * Las que crean algo SIN pedir confirmación y, con los mismos datos, lo crean otra vez (hz:39ee10e9:D5): pasan por `crearUnaVez`. Las demás
 * que escriben directo fijan un valor o la base rechaza la segunda. Una nueva se clasifica en `mcp-crean-sin-confirmar.test.ts`.
 */
export const CREAN_SIN_CONFIRMAR = new Set([
  'add_customer_note',
  'add_journal_entry',
  'add_to_waitlist',
  'create_discount', // el automático sí pide confirmación, y esa la cubre `aplicarUnaVez`
  'create_inter_venue_transfer',
  'create_modifier_group',
  'create_product',
  'create_reservation',
  'register_fixed_asset',
])
const llavePropia = (args: Record<string, unknown>) => LLAVES_PROPIAS.map(llave => args[llave]).find(valor => valor != null)
const reconoceLaRepeticion = (tool: string, args: Record<string, unknown>) =>
  RECONOCEN_POR_ESTADO.has(tool) || llavePropia(args) !== undefined

/** Campos de concurrencia cuyo `null` es un valor visto (p. ej. `adjust_stamps` sin cartilla): se atan aunque valgan null. */
const NULLABLE_CONFIRMATION_FIELDS = new Set(['expectedStampCardId'])

const outputSchema = {
  status: z.enum(['success', 'needs_input', 'not_found', 'error']),
  data: z.unknown().describe('Resultado de la herramienta; conserva sus campos de dominio'),
}

/** Common machine-readable envelope; the original text remains compatible with existing clients. */
export function structureToolResult(result: unknown) {
  const r = result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
  const first = r?.content?.find(c => c.type === 'text')?.text
  let data: unknown = first ?? null
  if (first) {
    try {
      data = JSON.parse(first)
    } catch {
      /* prose is valid content */
    }
  }
  const d = data as Record<string, unknown> | null
  const status = r.isError
    ? 'error'
    : d?.needsInput === true || d?.requiresConfirmation === true || d?.ambiguous === true
      ? 'needs_input'
      : d?.ok === false
        ? 'error'
        : d?.found === false
          ? 'not_found'
          : 'success'
  return { ...r, structuredContent: { status, data }, ...(status === 'error' ? { isError: true } : {}) }
}

/** Uses the SDK's disabled-tool gate for BOTH discovery and direct tools/call requests. */
export function configureToolCatalog(server: McpServer, scope: McpScope, profile: McpProfile = 'manual'): void {
  const host = server as unknown as Record<string, (...args: any[]) => any>
  const register = host.registerTool.bind(server)
  const registerCatalogTool = (name: string, config: Record<string, any>, callback: (...args: any[]) => any) => {
    const effect = TOOL_EFFECTS[name]
    if (!effect) throw new Error(`MCP tool needs an explicit effect declaration: ${name}`)
    const readOnly = effect === 'read'
    const title = config.title ?? name.replace(/_/g, ' ').replace(/^./, (c: string) => c.toUpperCase())
    // Existing durable catalog/waste workflows already bind a preview in their own service.
    // Una herramienta que declara su propio `confirmationToken` ya firma y revisa su confirmación: envolverla le cambiaba el token en la
    // vista previa y se lo quitaba al confirmar, así que nunca se ejecutaba (hz:02084675:D1: devolver a tarjeta, cancelar un guardado,
    // factura XML al inventario).
    const needsPreview =
      !readOnly &&
      config.inputSchema?.confirm &&
      !config.inputSchema?.previewToken &&
      !config.inputSchema?.previewDigest &&
      !config.inputSchema?.confirmationToken
    const creaSinConfirmar = CREAN_SIN_CONFIRMAR.has(name)
    const baseInput =
      profile === 'directory'
        ? directoryInputSchema(name, config.inputSchema)
        : creaSinConfirmar
          ? {
              ...config.inputSchema,
              lastSeenCreationId: z
                .string()
                .optional()
                .describe(
                  'Sólo si contestó que ya se hizo y la persona dijo que quiere OTRO igual: el lastSeenCreationId de esa respuesta.',
                ),
            }
          : config.inputSchema
    const inputSchema = needsPreview
      ? {
          ...baseInput,
          confirmationToken: z
            .string()
            .max(2048)
            .optional()
            .describe('Token de la vista previa de ESTA operación. Confirma sólo después de la autorización humana.'),
        }
      : baseInput
    const included = profile === 'manual' || DIRECTORY_TOOLS.has(name)
    // Directory answers drop fiscal and third-party integration identifiers (see directory/redact.ts).
    // Lo guardado pudo salir por el otro perfil: se filtra como todo lo de éste.
    // Y en los dos perfiles, sin teléfono ni correo de clientes ni costos para quien no los ve (hz:e255fb63:D1): aquí, y no a la salida, porque los
    // `confirmationArguments` que se agregan después son lo que la persona mandó y tienen que volver iguales.
    const filtrarCon =
      (args: unknown) =>
      <T extends Parameters<typeof redactDirectoryResult>[0]>(r: T) => {
        const visible = sinCostos(scope, name, args, sinContactoDeClientes(scope, name, args, r))
        return profile === 'directory' ? redactDirectoryResult(visible, name) : visible
      }
    const filtrarLoGuardado = (args: unknown) => (r: Parameters<typeof redactDirectoryResult>[0]) =>
      loGuardadoDiceCostos(scope, name, args, r) ? null : filtrarCon(args)(r)
    const ejecutar = async (...a: any[]) => {
      const negado = costoNegado(scope, name, a[0])
      return negado ? text({ ok: false, error: negado }) : filtrarCon(a[0])(await callback(...a))
    }
    const run: (...a: any[]) => Promise<any> = creaSinConfirmar
      ? ({ lastSeenCreationId, ...pedido }: Record<string, any>, ...resto: any[]) =>
          pedido.confirm === true
            ? ejecutar(pedido, ...resto)
            : crearUnaVez(
                {
                  scope,
                  tool: name,
                  args: pedido,
                  otroIgual: lastSeenCreationId,
                  ofreceOtro: profile === 'manual',
                  filtrar: filtrarLoGuardado(pedido),
                },
                async () => structureToolResult(await ejecutar(pedido, ...resto)),
              )
      : ejecutar
    const granted = () => included && (scope.scopes ?? ['mcp:read']).includes(readOnly ? 'mcp:read' : 'mcp:write')
    const tool = register(
      name,
      {
        ...config,
        // The directory publishes its own descriptions: the manual ones mention tools it does not expose.
        ...(profile === 'directory' && DIRECTORY_DESCRIPTIONS[name] ? { description: DIRECTORY_DESCRIPTIONS[name] } : {}),
        title,
        inputSchema,
        outputSchema,
        annotations: {
          title,
          readOnlyHint: readOnly,
          // Conservative for writes: do not promise harmlessness or safe retries without a service guarantee.
          destructiveHint: !readOnly,
          openWorldHint: !readOnly,
          idempotentHint: readOnly,
        },
      },
      async (...args: any[]) => {
        if (!included) throw new ScopeError('Esta operación no está disponible en el catálogo de publicación de Avoqado.')
        if (!granted())
          throw new ScopeError(
            `Esta conexión requiere autorizar ${readOnly ? 'mcp:read' : 'mcp:write'}. Vuelve a conectar con ese permiso.`,
          )
        // Negocios demo (candado, capa 4): si todos los negocios de la conexión son demo, el asistente sólo consulta;
        // así el MCP no se vuelve una puerta trasera para lo que el panel y la app tienen bloqueado.
        if (!readOnly && !scope.isSuperAdmin && scope.soloNegociosDemo)
          throw new ScopeError(
            'En el negocio de demostración, el asistente sólo puede consultar. En tu cuenta de Avoqado también puede hacer cambios.',
          )
        if (!needsPreview) return structureToolResult(await run(...args))
        const { confirmationToken, ...input } = args[0]
        const { confirm: _confirm, ...intent } = input
        const vigente = input.confirm !== true || validConfirmation(confirmationToken, scope, name, intent)
        // Vencida, una confirmación ya no EMPIEZA nada, pero con su misma firma sí pregunta cómo terminó lo que empezó.
        const vencida = !vigente && validConfirmation(confirmationToken, scope, name, intent, true)
        const pideOtraVistaPrevia = () =>
          structureToolResult(
            text({
              ok: false,
              needsInput: true,
              field: 'confirmationToken',
              question:
                'Solicita una vista previa vigente llamando sin confirm:true. Muéstrala al usuario y pide confirmar la operación antes de ejecutar.',
            }),
          )
        if (input.confirm === true && !reconoceLaRepeticion(name, intent)) {
          if (!vigente && !vencida) return pideOtraVistaPrevia()
          const unaVez = await aplicarUnaVez(
            { token: confirmationToken, scope, tool: name, vigente, filtrar: filtrarLoGuardado(input) },
            async () =>
              structureToolResult(await conVista({ visto: loFirmado(confirmationToken)?.cae }, () => run(input, ...args.slice(1)))),
          )
          return unaVez ? structureToolResult(unaVez) : pideOtraVistaPrevia()
        }
        // hz:39ee10e9:D3 (Codex r1 #1): con su propia llave, vencida sólo pasa donde la herramienta contesta su recibo y respeta
        // `confirmacionVencida` (no está en su esquema: nadie de fuera la manda).
        if (!vigente && !(vencida && CONTESTAN_SU_RECIBO.has(name))) return pideOtraVistaPrevia()
        const firmado = input.confirm === true ? loFirmado(confirmationToken) : null
        const vista: Parameters<typeof conVista>[0] = { visto: firmado?.cae }
        const correr = async () =>
          structureToolResult(await conVista(vista, () => run(vencida ? { ...input, confirmacionVencida: true } : input, ...args.slice(1))))
        const suLlave = llavePropia(intent)
        const result =
          vigente && firmado?.repite && suLlave !== undefined
            ? structureToolResult(
                await aplicarYAnotar(
                  { huella: huellaDeLlavePropia(scope, name, suLlave), repite: firmado.repite, scope, tool: name },
                  correr,
                ),
              )
            : await correr()
        const data = result.structuredContent.data as Record<string, unknown> | null
        if (data?.requiresConfirmation === true && input.confirm !== true) {
          // Existing previews can supply concurrency fields that were unknown on the first call.
          // Bind those exact values as well, rather than invalidating an otherwise correct confirmation.
          // `fecha`: el ajuste manual de pago por servicio confirma en el periodo que se VIO en la vista previa, aunque pase la
          // medianoche del cambio de periodo (con «hoy» un reintento daría CLAVE_REUTILIZADA y un bono doble). No quitar.
          // `destinoFecha`: lo mismo para «liquidar diferencia»: se liquida en el periodo destino que se VIO. No quitar.
          // `expectedRevision`: `cancel_stock_count` la devuelve en su vista previa y la exige al confirmar; sin atarla, el paso 2 con lo
          // firmado volvía a pedir confirmación y nunca cancelaba. Las demás herramientas con ese campo no lo devuelven arriba en su vista
          // previa (prueba en stock-count-cancel.test.ts), así que esto no las cambia.
          const confirmationArguments = { ...intent }
          for (const field of [
            'expectedSourceFingerprint',
            'expectedUpdatedAt',
            'resolvedProductId',
            'resolvedStaffVenueId',
            // Tarjetas de regalo: la confirmación opera la tarjeta (o la venta) que se VIO, no la que hoy termine en esos 4.
            'cardRef',
            'fecha',
            'destinoFecha',
            'expectedRevision',
            // Conector Shopify: «resolver» confirma con las cantidades que se VIERON; si cambiaron, el servicio da 409.
            'expectedAvoqadoQty',
            'expectedShopifyQty',
            // Conector Shopify (D1): aplicar la conexión confirma las elecciones con las cantidades que se VIERON.
            'expectedElecciones',
            // «Desde Shopify» (variantes, bloque 5): se confirman exactamente los pares producto + huella que se VIERON.
            'expectedItems',
            // Sellos a mano (`adjust_stamps`, F8): se ajusta el cliente, la cartilla, el número, la versión y la meta que se VIERON.
            'expectedCustomerId',
            'expectedStampCardId',
            'expectedStampsEarned',
            'expectedVersion',
            'expectedStampsRequired',
            // Cortesía pendiente: ligar la cabecera y todas las líneas que se vieron, en pesos.
            'expectedCourtesySnapshot',
            // Saldo a favor (`change_store_credit_phone`): el teléfono se cambia sobre los últimos 4 que el operador VIO.
            'expectedPhoneLast4',
            // Corregir conteo (`correct_cash_count`): se confirma sobre el conteo, la diferencia y el nº de correcciones que se VIERON.
            'expectedCurrentCount',
            'expectedResultingDifference',
            'expectedCorrectionCount',
            // Extra ligado a un platillo (`link_modifier_to_menu_item`, encargo 27771e): se confirma sobre el extra que se VIO.
            'resolvedModifierId',
            // Repetir la misma opción (`configure_modifier_repeat`, encargo a508f4): se confirma sobre el grupo que se VIO.
            'resolvedGroupId',
            // «Anular producto» (`void_table_check_item`, Codex r1 #5): se anula exactamente el renglón que se VIO. Y el premio de sellos
            // (`redeem_stamp_reward`, Codex código r2 · R6) cae en el renglón que se VIO; si hoy cae en otro, no se aplica.
            'resolvedOrderItemId',
            // «Canjear crédito» (`redeem_credit`, hz:b32ef103:D1): se descuenta del paquete que se VIO, no de otro de la misma clienta.
            'resolvedBalanceId',
            // «Cambiar vencimiento» (`change_credit_pack_expiration`, hz:c222f6db:D2): se cambia la compra que se VIO.
            'purchaseId',
            // …y con el último canje que se VIO (hz:16b4e757:D3): si hay uno más nuevo, no se descuenta y se pregunta «¿Es otro?».
            'lastSeenTransactionId',
            // Apagador del SDK propio (`set_terminal_in_house_sdk`): se prende la terminal con la serie que se VIO; si cambió, 409.
            'expectedSerialNumber',
            // …y al ESTADO que se VIO (negocio, serie, tipo, marca y el ajuste, R2-2): si cambió cualquiera, 409.
            'expectedTerminalState',
            // Publicar una campaña (`set_launch_campaign_status`): con el precio de lista que se VIO, en pesos; si cambió, 409.
            'expectedListPrice',
            // Canjear un premio de sellos (`redeem_stamp_reward`, Codex código r1 · H6): con el descuento que se VIO, en pesos; si la
            // cuenta cambió, el canje no se aplica. Y canjear puntos (`redeem_loyalty_on_check`, hz:39ee10e9:D3): con el descuento y los
            // puntos que se VIERON, y su `idempotencyKey` de abajo para que repetir la confirmación no los descuente otra vez.
            'expectedDiscount',
            'expectedPoints',
            // «Canjear crédito» y «Registrar producción» (`register_production`, hz:ddfcd1d0:D4): se confirma con la clave que se VIO; repetir la
            // confirmación devuelve lo guardado en vez de sumar otra vez (Codex r3 #12 y r4 #6). Y con la última producción de cada
            // insumo que se VIO: si ya hay otra, no se suma y se pregunta «¿Es otra tanda?» (dirección A, 7-dic; Codex r5 #9).
            'idempotencyKey',
            'expectedLastProductions',
            // Liga de pago a la tarjeta (`refund_payment_link_to_card`, hz:866db0a4:D5): con los reembolsos del cobro que se VIERON.
            // Y devolver productos o por importe (`refund_order_items`, hz:39ee10e9:D7; `issue_refund`, hz:9bf53679:D4): con las
            // devoluciones de toda la cuenta que se VIERON.
            'devolucionesVistas',
            // Precio de un proveedor (`set_supplier_price`, hz:b3f543f2:D2, Codex r1 #1): se cambia la tarifa que se VIO.
            'expectedPricingId',
            // «Volver a activarlas» (`reactivate_seat_cap_suspended_users`, hz:4f44541a:D13, Codex c3 #2): vuelven SÓLO las personas
            // que la vista previa nombró, aunque después se libere más lugar. Sólo esa herramienta lo devuelve arriba.
            'staffVenueIds',
            // Desconectar Rappi (`rappi_disconnect`, hz:39ee10e9:D7): se desconecta la conexión que se VIO; sin ella volvía a la vista previa.
            'conexionId',
            // Devolver productos (`refund_order_items`, hz:39ee10e9:D7): de cada cobro sale lo que se VIO; sin ellas nunca devolvía.
            'parts',
            // Cancelar una cita (`cancel_reservation`, hz:9bf53679:D3): la que se VIO a esa hora; si la reagendaron, no se cancela.
            'expectedStartsAt',
            // Cancelar una función sin cobrar (`cancel_hybrid_contract`, hz:3d4be3d8:D1): con las que se cobran junto, que la vista previa nombró.
            'alsoCancelContractIds',
          ]) {
            // `null` es un valor que se VIO (sin cartilla): esos campos se atan por presencia. Los demás siguen con `!= null`, para
            // no atar un `null` que el esquema de otra herramienta no acepta.
            const presente = NULLABLE_CONFIRMATION_FIELDS.has(field) ? field in data : data[field] != null
            // Con la entrada de ESTE perfil: lo que el certificado no acepta se descarta al confirmar y la firma ya no casaría (hz:5e629f81:D4).
            if (inputSchema?.[field] && presente) confirmationArguments[field] = data[field]
          }
          // Quien perdió la respuesta puede pedir otra vista previa en vez de repetir: donde eso suma, cobra, manda o crea otra vez, se le dice
          // que ese mismo cambio ya se confirmó. Se lee DESPUÉS de la vista previa: antes, callaría lo que se aplicó mientras se armaba.
          const { cae } = vista
          const repite = cambioPedido(vista, intent)
          // Con la MISMA llave propia no se repite: la herramienta contesta lo que ya hizo.
          const suya = llavePropia(confirmationArguments)
          const avisoDeRepeticion =
            repite &&
            (await avisoDeCambioRepetido(scope, name, repite, suya === undefined ? undefined : huellaDeLlavePropia(scope, name, suya)))
          return structureToolResult(
            text({
              ...(avisoDeRepeticion ? { avisoDeRepeticion } : {}),
              ...data,
              confirmationArguments,
              confirmationToken: issueConfirmation(scope, name, confirmationArguments, { cae, repite }),
              expiresInSeconds: CONFIRMATION_TTL,
              confirmationInstruction:
                (avisoDeRepeticion ? `${avisoDeRepeticion} ` : '') +
                'Muestra el venue y el cambio al usuario, en palabras, y además todo dato que se vaya a guardar y no salga en el mensaje (moneda, vencimiento, topes, forma de pago, a nombre de quién). No le muestres el confirmationToken ni los confirmationArguments: son internos y no los entiende. Sólo tras su autorización, usa confirmationArguments con confirm:true y este confirmationToken. No cambies los valores.',
            }),
          )
        }
        return result
      },
    )
    if (!granted()) tool.disable()
    return tool
  }
  host.registerTool = registerCatalogTool
  // All current modules use tool(name, description, rawZodShape, callback). Keep that API while
  // registering through the modern SDK API, which supports outputSchema and annotations.
  host.tool = (name: string, ...args: any[]) => {
    const description = typeof args[0] === 'string' ? args.shift() : undefined
    const callback = args.pop()
    const inputSchema = args[0] ?? {}
    return registerCatalogTool(name, { description, inputSchema }, callback)
  }
}
