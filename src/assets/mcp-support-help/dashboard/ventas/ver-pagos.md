---
title: Ver pagos
description: Consulta pagos, filtros, tickets y detalle de transacciones.
product: dashboard
category: ventas
featureCode: AVOQADO_PAYMENTS
dashboardRoutes:
  - payments
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - CASHIER
lastVerified: 2026-11-30
sourceRepo: avoqado-web-dashboard
popular: true
relatedArticles:
  - gestionar-cobros-avanzados
  - crear-liga-pago
  - ver-saldo-disponible
keywords:
  - transacciones
  - buscar un pago por monto
  - recibo de un pago
  - ticket de un pago
  - no aparece un pago
  - el pago aparece pero el saldo no
  - el cliente pagó por liga
  - cuánto vendió la terminal
  - ventas por terminal
  - cuánto cobró cada caja
  - filtrar pagos por aparato
---

## Antes de empezar

La vista de pagos sirve para consultar transacciones cobradas, revisar detalles y validar información antes de conciliar. Necesitas permiso para leer pagos y, en algunos locales, KYC completo para ver operación de cobros.

Ten claro que pagos y ventas no siempre son lo mismo: una venta puede contener productos, mesa o mesero; un pago es la transacción de cobro. Para investigar una venta completa, revisa ambos cuando aplique.

## Pasos

1. Abre **Ventas > Transacciones**.
2. Confirma que estás en la sucursal correcta.
3. Ajusta el rango de fechas.
4. Usa búsqueda o filtros para encontrar monto, cliente, referencia o forma de pago.
5. Para ver cuánto cobró una terminal o una caja, toca el filtro **Aparato** y elige cuál. Las tarjetas de arriba (**Transacciones**, **Total cobrado** y **Ventas netas**) suman sólo lo de ese aparato, y la columna **Aparato** dice de dónde salió cada pago.
6. Abre el pago para revisar estado, total, forma de pago, fecha y detalle disponible.
7. Si necesitas conciliar, compara contra **Reportes > Resumen de ventas** y **Saldo disponible**.

## Cuánto cobró cada terminal o caja

- Un cobro con tarjeta que la tablet manda a la terminal cuenta en la **terminal** que leyó la tarjeta.
- **Sin aparato (en línea o panel)** junta las ligas de pago, los pagos registrados desde el panel y las ventas de la tablet o la computadora hechas antes de que existiera este filtro.
- Una devolución hecha en la terminal cuenta en la terminal del cobro original; la hecha desde la tablet o la computadora, en esa tablet o computadora; y la hecha desde el panel, en **Sin aparato**.
- Si una terminal se pasó a otra sucursal, sus cobros de aquí siguen con ella y sale como **Aparato trasladado**.

## Problemas frecuentes

Si no aparece un pago, amplía el rango de fechas y revisa si estás filtrando por forma de pago o estado. Si el pago aparece pero el saldo no, puede estar pendiente de liquidación. Si no puedes abrir detalles, tu rol puede no tener permiso suficiente. Si el cliente pagó por liga, revisa también **Ventas > Ligas de Pago**.

## Validación y conciliación

Para validar un pago, revisa cuatro datos antes de escalar: fecha de cobro, monto total, forma de pago y estado. Si el pago viene de terminal, compara también la terminal o referencia disponible. Si viene de una liga de pago, confirma que el concepto coincida con la liga compartida.

Cuando el objetivo sea conciliar, no uses una sola pantalla. Empieza en **Ventas > Transacciones**, cruza contra **Reportes > Resumen de ventas** y después valida **Saldo disponible** para entender si el dinero ya está liquidado o sigue pendiente.

## Cuándo pedir ayuda

Contacta soporte con captura del pago, rango de fechas usado, sucursal activa, monto, hora aproximada y forma de pago. Si el cliente tiene comprobante, agrega los últimos cuatro dígitos o referencia visible sin compartir datos sensibles completos.
