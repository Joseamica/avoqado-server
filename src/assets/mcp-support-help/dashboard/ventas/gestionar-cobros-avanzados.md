---
title: Gestionar cobros avanzados
description: Revisa tus cuentas de cobro y sus reglas, terminal virtual y qué hacer si un cliente reclama un cobro a su banco o si reembolsas desde Stripe.
product: dashboard
category: ventas
featureCode: AVOQADO_PAYMENTS
dashboardRoutes:
  - payments/routing-rules
  - virtual-terminal
  - disputes
roles:
  - OWNER
  - ADMIN
lastVerified: 2026-12-25
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - ver-pagos
  - crear-liga-pago
  - comprar-addons-suscripciones
keywords:
  - terminal virtual
  - disputas
  - contracargo
  - cuentas merchant
  - configuración de pagos
  - reglas de cobro
  - el cliente desconoce un cargo
  - mi cliente reclamó un pago a su banco
  - el banco me retiró dinero de una venta en línea
  - me llegó un aviso de que reclamaron al banco
  - quitarle las clases a un cliente que reclamó su paquete
  - reembolsé un paquete desde Stripe
  - devolví una liga de pago en Stripe
  - no se completó el reembolso
---

## Antes de empezar

Cobros avanzados cubre pantallas sensibles: reglas de cobro, terminal virtual y disputas. Las cuentas de cobro (cuentas merchant) de tu negocio las da de alta y las configura el equipo de Avoqado: **Config. de pagos** y **Cuentas merchant** son pantallas de ese equipo y no aparecen en tu panel. Si no las ves, no está roto.

Antes de cambiar cualquier configuración, identifica si el objetivo es activar cobros, revisar una cuenta procesadora, cobrar manualmente o responder una disputa. Cada caso requiere información distinta.

## Pasos

1. Abre **Ventas > Transacciones** para confirmar el estado actual de cobros.
2. Abre **Ventas > Reglas de cobro** (la pantalla dice **Reglas de cuentas de cobro**) para ver tus cuentas de cobro y decidir cuándo aparece cada una en la terminal: por **Horario**, **Ubicación**, **Monto del ticket**, **Tope de monto procesado** o **Quién cobra**. Depende de tu plan: https://avoqado.io/pricing.
3. Si la pantalla dice «Este negocio aún no tiene cuentas de cobro configuradas. Contacta a soporte para agregarlas.», o te falta una cuenta, pídesela a soporte.
4. **Terminal Virtual** todavía dice **Muy pronto**: aún no se cobra con ella desde el panel.
5. **Disputas** también dice **Muy pronto**: desde ahí todavía no se contesta un reclamo. Si un cliente desconoce un cobro en línea, Avoqado te avisa en la campana: sigue la sección de abajo. Si fue un cobro con la terminal, pide ayuda a soporte.
6. Documenta cualquier cambio con fecha, usuario y motivo.

## Si un cliente reclama a su banco un cobro en línea

Aplica a los cobros con tarjeta que entran a tu cuenta de Stripe: un paquete de clases, una liga de pago o un pedido de tu página. El dueño y los gerentes ven el aviso en la campana del panel, a más tardar una hora después de que Stripe lo recibe.

1. Abre la campana y lee el aviso: dice qué se vendió, cuánto y hasta qué día puedes contestar.
   - **Reclamaron al banco los…**: el banco sólo pregunta. Todavía no te quitan el dinero.
   - **El banco te retiró los…**: el dinero ya salió de tu cuenta mientras el banco decide.
2. Contéstale al banco antes de esa fecha. No se hace en Avoqado: el enlace llega al correo con el que activaste tus cobros en línea. Manda el comprobante de lo que entregaste, la fecha y tus mensajes con el cliente. Si ya le habías devuelto el dinero, manda ese comprobante.
3. Si era un paquete, el aviso dice cuántas clases le quedan. Puede seguir usándolas mientras el banco decide: Avoqado no se las quita.
4. Espera el aviso final:
   - **Recuperaste los…** o **El banco cerró el reclamo…**: te quedas con el dinero. Si tú ya se lo habías devuelto, el aviso te dice si le quedan clases y dónde quitárselas.
   - **El banco le regresó al cliente los…**: ese dinero ya no regresa.
5. Si el banco le regresó el dinero y todavía tiene clases, quítaselas en **Productos/Servicios > Paquetes de Créditos > Compras**: busca su compra, abre los tres puntos y toca **Reembolsar**. No le regreses dinero aunque esa ventana te lo pida: ya lo tiene. Las clases que ya reservó siguen en pie; si no las va a tomar, cancélalas aparte. Si sólo le regresó una parte, no uses **Reembolsar**, porque le quita todas: abre su compra y toca **Ajustar Balance** para quitarle las que decidas.

No cambies la venta ni la canceles: tus reportes conservan lo que se vendió.

## Si reembolsaste un paquete o una liga de pago desde Stripe

Una liga de pago la puedes reembolsar a la tarjeta sin salir de Avoqado: en **Ventas > Transacciones** abre el pago, toca los tres puntos y **Emitir reembolso**, y deja marcado **A su tarjeta**.

Si devuelves el dinero en el panel de Stripe, Avoqado no quita las clases ni cambia la venta por su cuenta: tú decides. El dueño y los gerentes ven un aviso en la campana del panel, a más tardar una hora después de que el dinero sale de Stripe.

1. Abre la campana y lee el aviso **Se reembolsaron en Stripe…**: dice cuánto salió y qué falta hacer en Avoqado.
2. Si era un paquete y devolviste todo, quítale las clases que le quedan: en **Productos/Servicios > Paquetes de Créditos > Compras** busca su compra, abre los tres puntos y toca **Reembolsar**. No le regreses dinero aunque esa ventana te lo pida: ya salió de tu Stripe. Las clases que ya reservó siguen en pie; si no las va a tomar, cancélalas aparte.
3. Si era un paquete y sólo devolviste una parte, no uses **Reembolsar**, porque le quita todas: abre su compra y toca **Ajustar Balance** para quitarle las que decidas. Un paquete ilimitado no se puede ajustar: acuerda con el cliente cómo queda.
4. Si era una liga de pago, anótalo para que tus reportes lo descuenten: en **Ventas > Transacciones** abre el pago, toca los tres puntos y **Emitir reembolso**, elige **Reembolsos por importe**, escribe el importe que dice el aviso y marca **Sólo anotarlo: ya se lo devolví de otra forma**. Así no le regresa dinero otra vez.
5. Si el aviso dice **No se completó el reembolso…**, Stripe no pudo entregárselo al cliente y el dinero regresó a tu cuenta de Stripe. Devuélveselo de otra forma. Si ese reembolso lo hiciste desde Avoqado, antes de darle el dinero abre el pago en **Ventas > Transacciones**, elige cómo en **¿Cómo se lo vas a devolver?** y toca **Sí, registrar**.

Si haces el paso 2 o el 4 antes de que llegue el aviso, ya no te avisa. Con el 3 sí te avisa, aunque ya le hayas quitado las clases: no se las quites otra vez.

## Problemas frecuentes

Si una ruta te redirige o no aparece en el menú, revisa rol, permisos, KYC y si la función está activa para el local. Si una cuenta de cobro aparece incompleta, no la des por buena sin validar con soporte. Con una regla, si ninguna cuenta la cumple, la terminal muestra todas con un aviso: una regla nunca bloquea una venta. Si una disputa no tiene evidencia suficiente, recopila ticket, folio de la venta, fecha, monto y comprobante de entrega o consumo antes de responder.

## Qué datos tener listos

Para revisar una cuenta de cobro con soporte, prepara sucursal, proveedor, moneda, estado KYC y método de liquidación esperado. Para un cobro manual, valida si el local está autorizado a hacer cobros manuales. Para disputas, prepara información que demuestre que el cargo fue válido, sin compartir datos sensibles completos del cliente.

Las pantallas de cobros avanzados tienen mayor riesgo operativo que un reporte. Una regla mal puesta puede esconder en la terminal la cuenta que sí debía usarse o afectar conciliación, así que cualquier ajuste debe tener aprobación interna.

## Cuándo pedir ayuda

Escala a soporte si una cuenta de cobro está bloqueada o falta, si **Reglas de cobro** muestra errores al guardar, si necesitas cobrar con terminal virtual o si una disputa requiere respuesta formal. Incluye sucursal, pantalla, proveedor, monto, fecha y captura del estado.
