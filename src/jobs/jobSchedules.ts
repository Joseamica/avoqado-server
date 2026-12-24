/**
 * Database-heavy jobs are deliberately staggered by seconds. Keeping the
 * offsets together makes accidental pool stampedes visible in code review.
 */
export const DATABASE_JOB_SCHEDULES = {
  // Soporte por WhatsApp: el worker, cada 10 s. Segundos :05…:55 y no :07…:57 (porte del 16-nov): :57 es el segundo propio de
  // paymentLinkHoldSweeper (su prueba lo exige). :15 y :25 están libres; comparte :35 con el watchdog de cierre, :45 con el cuadre
  // diario de Shopify (06:14:45) y, cada 10 min, :05 y :55 con los reconciliadores de plan y de órdenes pagadas.
  supportWhatsapp: '5,15,25,35,45,55 * * * * *',
  // Soporte por WhatsApp (fase 1, Task 6): el correo del aviso al equipo, cada 30 s y en su propio job. Segundos :01/:31 y no
  // :12/:42 (porte del 16-nov): :42 es el segundo propio de crmGmailReplies (su prueba lo exige). :01 está libre y :31 sólo lo
  // usa la limpieza diaria de las 04:17:31. Su entrada es una lectura por índice.
  supportNotices: '1,31 * * * * *',
  documentRequests: '19 */2 * * * *',
  displayModeRequestExpiry: '4 * * * * *',
  terminalPaymentWatchdog: '8,38 * * * * *',
  exchangeCardSettlement: '7,37 * * * * *',
  blumonWebhookReconciliation: '11,41 * * * * *',
  tpvHealthMonitor: '14 */2 * * * *',
  posConnectionMonitor: '17 1-59/5 * * * *',
  gcalInboxSweeper: '23,53 * * * * *',
  gcalOutboxSweeper: '26,56 * * * * *',
  catalogPublicationOutboxSweeper: '29,59 * * * * *',
  catalogPublicationWatchdog: '32 * * * * *',
  shiftCloseWatchdog: '35 * * * * *',
  inventoryPostingSweeper: '44 */2 * * * *',
  // Cierre perdido de Mercado Pago (tarjeta D1): cobros aprobados sin venta. Cada 5 min en el segundo :27 del minuto 3, 8, 13…,
  // hueco libre (nadie usa :27) y fuera del minuto :00 de la estampida. Máximo 25 eventos y 25 sesiones por vuelta.
  mercadoPagoCierrePerdido: '27 3-59/5 * * * *',
  // Lealtad post-cobro durable. Cada 5 min en :41, lejos del reconciliador de
  // caja (:02), inventario (:44) y calendarios (:26/:56). Máximo 25 órdenes.
  loyaltyReconciliation: '41 */5 * * * *',
  // D27: vencimiento de puntos por inactividad. Cada hora en el minuto 19, segundo :03 (libre en todo el archivo; lejos del :00 de la
  // estampida y de los */5 y */10). Cada negocio se procesa una vez por día local; las demás vueltas sólo leen la lista de configs.
  loyaltyPointsExpiry: '3 19 * * * *',
  paymentEffects: '16,46 * * * * *',
  cancelOrderEffects: '24,54 * * * * *',
  // S4 (checkpoint 1 del webhook): worker propio de eventos PENDING de AngelPay. Segundos :13/:43, huecos libres
  // entre el reconciliador de Blumon (:11/:41) y el monitor de salud (:14).
  angelpayEventWorker: '13,43 * * * * *',
  // Reconciliador del acceso al plan: «pagó y se quedó sin plan». Cada 10 min en el segundo :05,
  // hueco libre entre el watchdog de pagos (:08) y el de expiración (:04).
  planAccessReconciliation: '5 */10 * * * *',
  // D8 (planes libres): el vigilante que recorta al equipo que no cabe en su tope. Cada 5 min en
  // los minutos 4, 9, 14… y el segundo :39, libre en esos minutos (sólo lo usa el job de */15, que cae en 0, 15, 30 y 45).
  planesLibresVigilante: '39 4-59/5 * * * *',
  // Planes libres D3: los avisos del plan del día (correos de «tu plan vence», «pasaste a Gratis»…). Cada hora en el minuto 20, de las 9 a las
  // 20 (CDMX); el servicio decide el día de cada negocio con su zona y repetir la pasada no manda nada de más. Los 60 segundos ya los usa
  // algún horario de este archivo, así que se eligió el :34, que ninguno toca en el minuto 20 (altasAMedioPago lo usa en los minutos 3, 13,
  // 23…); fuera de este archivo, ninguno corre en el segundo :34.
  planesLibresAvisos: '34 20 9-20 * * *',
  // Fase 3 de la unificación de caja: repone ventas en efectivo sin evento en el cajón.
  // Segundo :02, cada 5 min — hueco libre antes del watchdog de pagos (:08).
  cashDrawerReconciler: '2 */5 * * * *',
  // Fase 1: avisos de aprobación de clientes. Segundo 20/50, hueco libre entre el monitor
  // de POS (:17) y el sweeper de gcal (:23) — el escalonado es lo que evita la estampida.
  customerApprovalOutbox: '20,50 * * * * *',
  // Anuncios de plataforma programados. Cada 5 min en el segundo 47 — hueco libre entre
  // el sweeper de inventario (:44) y el de gcal (:53).
  publishScheduledAnnouncements: '47 */5 * * * *',
  // Entrega de anuncios encolados. Cada 30 s en los segundos 6 y 36, huecos libres.
  announcementOutbox: '6,36 * * * * *',
  // Correo de los anuncios: encola lo repartido en las últimas 24 h y manda una tanda de 20 con el tope del día.
  // Segundos 21/51, los mismos del worker de Shopify: los dos son de pocas consultas y ninguno es de dinero.
  announcementEmail: '21,51 * * * * *',
  // Fase 0 del turno de caja del negocio: cierra órdenes cuyos cobros ya las cubren.
  paidOrderReconciler: '55 */10 * * * *',
  // Task 5l: completa el cierre unificado que murió entre sus dos commits. Cada MINUTO y no cada 5:
  // mientras la pareja siga partida, una apertura nueva adopta la gaveta huérfana y entonces ya no
  // se puede reparar sin quitarle la caja al mostrador.
  //
  // 🔴 Segundo :49 y no :37, que es el propósito declarado de este archivo: :37 quedaba encajado
  // entre :35 (watchdog de cierre), :36 (outbox de anuncios) y :38 (watchdog de pagos), y este
  // barrido consulta las mismas tablas de turnos que el primero. :48/:49 estaban libres.
  cashClosePairReconciler: '49 * * * * *',
  // KDS de Uber (spec §3.4): retiros de renglón a medias, reservas huérfanas y «listos» sin avisar.
  // Cada minuto en el segundo :52, hueco libre entre el sweeper de gcal (:53) y el de pagos (:46).
  deliveryLineActionReconciler: '52 * * * * *',
  // KDS de Uber (spec §4.1): intents de conexión vencidos ⇒ EXPIRED, reclamaciones de tienda
  // huérfanas ⇒ liberadas, purga a los 7 días. Diario a las 04:17:31 (CDMX), fuera de la hora pico.
  deliveryConnectIntentCleanup: '31 17 4 * * *',
  // Etapa 3 del KDS: arma las comandas de pantalla que el gancho post-commit no alcanzó (marca
  // `Order.kitchenPendingAt`). Cada minuto en el segundo :22, libre entre el outbox de clientes (:20) y el
  // sweeper de gcal (:23); lejos del :04 de displayModeRequestExpiry. Máximo 50 órdenes por pasada.
  kitchenTicketsReconciliation: '22 * * * * *',
  // Conector de pases (TotalPass/Wellhub): eventos, vencimiento de visitas, horizonte y bandeja de salida.
  // Segundos :18/:48 y no :19/:49 como decía el plan: :49 ya es de cashClosePairReconciler. :18 queda entre el
  // monitor de POS (:17, cada 5 min) y el outbox de clientes (:20); :48, entre los anuncios (:47, cada 5 min) y :49.
  aggregatorPassWorker: '18,48 * * * * *',
  // Conector Shopify (plan v2 B8): worker de 30 s en :21/:51 — :21 entre el outbox de clientes (:20) y el KDS (:22);
  // :51 entre el outbox de clientes (:50) y el reconciliador de renglones (:52). Cuadre de la mañana a las 06:14:45
  // (CDMX), hueco entre el sweeper de inventario (:44) y los efectos de pago (:46): sólo pide la vuelta; la corre el worker.
  shopifyWorker: '21,51 * * * * *',
  shopifyReconcile: '45 14 6 * * *',
  // Pedidos en línea: vence lo que el restaurante no contestó en 10 min. Cada 30 s en :10/:40 — huecos libres
  // (:08/:38 watchdog de pagos, :11/:41 conciliador de Blumon, :13/:43 AngelPay); lectura barata por índice
  // (status, acceptDeadlineAt).
  // 🔴 Shake al salir (hz:a5bfc2b4:D1): también sueltan lo que espera su hora, y las terminales ya instaladas despiertan a los 45 s de esa
  // hora contando con que las dos pasadas ya corrieron: no se quitan ni se mueven después del segundo 40.
  onlineOrderAcceptanceExpiry: '10,40 * * * * *',
  // Pedidos en línea con tarjeta (fase 2): termina cobros, liberaciones y borradores en duda. Cada minuto en el segundo :00,
  // libre (ningún otro job de cada minuto lo usa); lectura por el índice (status, updatedAt), tope por estado.
  onlineOrderCardReconciler: '0 * * * * *',
  // Tarjetas de regalo (B7): revisión nocturna — saldo contra libreta, cuentas pagadas con sobres sin activar (las activa), cobros con
  // saldo sin canje, reversos faltantes, cancelaciones atoradas, dinero sin sobres vivos y cuentas en $0 abiertas. Diario a las
  // 03:37:27 (CDMX): segundo :27 libre, lejos de deliveryConnectIntentCleanup (04:17:31) y shopifyReconcile (06:14:45).
  giftCardReconciliation: '27 37 3 * * *',
  // Tarjetas de regalo 1b (S3): la entrega por WhatsApp y correo. Cada minuto en el segundo :24, libre entre el sweeper de gcal
  // (:23) y el de salida de gcal (:26). Su entrada es un EXISTS barato por índice (deliveryStatus, deliveryNextAttemptAt).
  giftCardDelivery: '24 * * * * *',
  // R1/R2 de la campaña 3DS: altas «esperando al banco» sin nadie en la pantalla. Cada 10 min en los minutos 3, 13, 23…
  // (lejos del :00 y del reconciliador de planes, que corre en */10) y en el segundo :34, libre entre :32 y :35.
  altasAMedioPago: '34 3-59/10 * * * *',
  // CRM propio (tarea 6): el barrido que repara la captura de la landing, liga, carga las altas viejas y llena el primer
  // dinero. Cada 5 min en los minutos 2, 7, 12… (lejos de los */5 del :00, :05…) y en el segundo :30, libre entre el
  // outbox de catálogo (:29) y su watchdog (:32). De los jobs de cada 5 o 10 min, en esos minutos sólo cae
  // `cfdiReconcile`, y en el segundo :00.
  crmSweep: '30 2-59/5 * * * *',
  // CRM propio (tarea 7): el aviso diario de pendientes. Cada 15 min de 8 a 11 de lunes a viernes (CDMX); el servicio sólo
  // trabaja de 8:30 a 11:00 — la primera vuelta manda y las demás retoman lo que quedó a medias. Segundo :33, libre entre
  // el watchdog de catálogo (:32) y las altas a medio pago (:34, cada 10 min).
  crmDailyDigest: '33 */15 8-11 * * 1-5',
  // CRM propio, fase 2 (tarea 5): el remitente de las campañas masivas. Cada minuto en el segundo :17 (en los minutos 1, 6,
  // 11… lo comparte con el monitor de POS, que sólo lee conexiones). Su entrada es un COUNT por el índice de `sendAttemptAt`.
  crmCampaignSender: '17 * * * * *',
  // CRM propio, fase 2 (tarea 7): reconciliar los envíos inciertos del Gmail del vendedor y leer sus respuestas. Cada 5 min
  // (minutos :00, :05…) en el segundo :42, libre en todos los minutos (entre :41 —Blumon y la lealtad— y :43, el worker de
  // AngelPay). Su entrada es la lista de conexiones ACTIVAS (~10 filas), con el reintento de conexión.
  crmGmailReplies: '42 */5 * * * *',
  // «Por cobrar» (SUPERADMIN): el correo diario al founder y, una vez al día por proceso, la generación de las fechas por cobrar de
  // todos los cobros. Cada 15 min todo el día (CDMX): el servicio sólo manda desde las 9:00 y a cualquier hora termina lo que un
  // proceso muerto dejó a medias. Sólo trabaja en producción o, fuera de ella, con PLATFORM_CHARGES_SANDBOX=true: en un servidor local
  // sin la bandera la vuelta no hace nada. Segundo :39, libre en todo este archivo (en `origin/develop` y en los demás worktrees
  // también): los vecinos más cercanos son :38 (watchdog de pagos) y :40 (vencimiento de pedidos en línea), los dos cada 30 s.
  platformChargeDigest: '39 */15 * * * *',
  // Planes editables B3: el aviso interno de cada mañana con las altas a medias de ayer. Cada 15 min todo el día (CDMX): el servicio
  // sólo aparta y manda de 8:00 a 11:59 y a cualquier hora retoma lo que quedó a medias; fuera del servicio de producción, sin
  // ALTAS_A_MEDIAS_SANDBOX, la vuelta no hace nada. Ningún segundo está libre en todos los minutos, así que va en el segundo :09 de
  // los minutos 4, 19, 34 y 49: ese segundo sólo lo usa kdsArchiveClosedDay (minutos 7, 22, 37 y 52), y esos minutos quedan lejos
  // del :00 de la estampida y de los */5 y */10.
  altasAMedias: '9 4,19,34,49 * * * *',
  // Exportes en segundo plano: el cocinero mira la fila cada 30 s (además lo despierta cada pedido nuevo). Segundos :28/:58,
  // libres en todo el archivo el 3-nov (:39 ya era de platformChargeDigest).
  exportRunner: '28,58 * * * * *',
  // Limpieza diaria de archivos de exporte vencidos (7 días). 04:27:27 CDMX, fuera de las horas de venta.
  exportCleanup: '27 27 4 * * *',
  // Liga por prenda: suelta los apartados vencidos (15 min) y cierra su intento en Stripe. Cada minuto en el segundo :57, libre en
  // todo el archivo (vecinos :56 gcal y :58 exportes). Entrada por el índice (status, expiresAt), tope de 100.
  paymentLinkHoldSweeper: '57 * * * * *',
  // D17 (Flautas): archiva las comandas de un día del negocio terminado con la cuenta cerrada. Cada 15 min en los minutos 7, 22,
  // 37 y 52 (lejos del :00 y de los */5 y */10) y en el segundo :09, libre en todo el archivo el 20-nov. Tope de 500 por pasada.
  kdsArchiveClosedDay: '9 7,22,37,52 * * * *',
  // Planes editables (B1, Task 8): el nombre del producto de Stripe de cada plan converge con la oferta vigente. Cada minuto en
  // el segundo :12, el único libre en todo el archivo el 26-nov (el :03 lo tomó loyaltyPointsExpiry en develop). Sin versiones o
  // con sólo la v1 es una lectura del puntero por su llave y nada más.
  planOfferRename: '12 * * * * *',
  // Planes editables F2 (Task 23b): la red diaria de «paga aparte lo que su plan ya da». Diario a las 05:41:09 (CDMX), antes de abrir:
  // el segundo :09 sólo lo usan altasAMedias (minutos 4, 19, 34, 49) y kdsArchiveClosedDay (7, 22, 37, 52), y el minuto 41 no es
  // ninguno de ellos. Tope de 500 negocios por corrida.
  pagadaAparte: '9 41 5 * * *',
  // Planes libres C6b: la conciliación de los prepagos con lo que Stripe ya cobró, cada hora en el minuto 27, segundo :39 (el :39 sólo
  // lo usan planesLibresVigilante, minutos 4, 9, 14…, y platformChargeDigest, */15; el 27 no es de ninguno).
  conciliarPrepagos: '39 27 * * * *',
  // Lotes con importe, F1b: cada minuto mira si ya es hora de cargar el importe de los lotes (una lectura por llave) y se detiene sola
  // en cuanto está prendido. Segundo :33: sólo lo usa crmDailyDigest (cada 15 min, de 8 a 11, entre semana).
  encendidoDeLotes: '33 * * * * *',
  // Meta Conversions API (hz:456f47b2:D2): los hitos de las altas que llegaron por Meta. Cada 15 min en los minutos 13, 28, 43 y 58,
  // segundo :09 (lo usan altasAMedias en 4, 19, 34, 49, kdsArchiveClosedDay en 7, 22, 37, 52 y pagadaAparte a las 05:41; ninguno
  // en estos minutos). Sin token no lee nada.
  metaConversiones: '9 13,28,43,58 * * * *',
  // Correos de los 30 días de prueba (hz:7ec64f51:D3): una vez al día a las 11:41:09 (CDMX), DESPUÉS de los avisos del plan (9:00, 9:20 y
  // 10:00), que ocupan el día. El segundo :09 en el minuto 41 sólo lo usa pagadaAparte, a las 05:41. Apagado, no lee nada.
  correosDeLaPrueba: '9 41 11 * * *',
} as const
