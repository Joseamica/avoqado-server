---
title: Ver el historial de ventas
description: Consulta el historial de ventas, productos, estados, cancelaciones, productos cancelados y detalle operativo.
product: dashboard
category: ventas
featureCode: AVOQADO_ORDERS
dashboardRoutes:
  - orders
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - CASHIER
  - WAITER
lastVerified: 2026-12-26
sourceRepo: avoqado-web-dashboard
popular: true
keywords:
  - pedidos
  - historial de ventas
  - ventas
  - dónde veo las cancelaciones
  - cancelaciones
  - cancelaciones del día
  - productos anulados
  - cuentas canceladas
  - anulaciones
  - detalle de un pedido
  - falta un pedido
  - el total no coincide con el pago
  - cargo por servicio
  - los números de la venta no suman
  - pedido sin pago
  - la clienta quiere que le devuelva el paquete
  - devolver un paquete comprado en la tienda
  - productos cancelados
  - con productos anulados
  - cuentas abiertas
  - mesas abiertas
  - cuentas sin cobrar
  - lista en pausa
  - no salen las ventas nuevas
---

## Antes de empezar

**Historial de ventas** concentra todas las ventas: productos vendidos, estado, total, propina, mesa o datos del servicio cuando existen. Es la mejor sección para entender qué se vendió; Pagos es mejor para entender cómo se cobró.

Antes de revisar el historial, confirma sucursal y periodo. Si el local usa varias fuentes de venta, como QR, POS o terminales, las ventas pueden llegar con estados o datos diferentes.

## Pasos

1. Abre **Ventas > Historial de ventas** (antes se llamaba **Ventas > Pedidos**).
2. Selecciona el rango de fechas.
3. Filtra por estado, mesa, mesero, cliente o búsqueda cuando aplique.
4. Abre una venta para revisar productos, modificadores, descuentos, propina y total. Si la cuenta llevó un cargo por servicio, sale en el renglón **Cargo por servicio**.
5. Si la venta tiene pago asociado, compara monto y estado con **Ventas > Transacciones**.
6. Usa el detalle para resolver dudas de operación antes de revisar reportes.

## Ver las cuentas abiertas

En **Ventas > Historial de ventas**, elige el rango de fechas y toca la pestaña **Activos**: salen las cuentas que siguen abiertas, como las mesas sin cobrar y los pedidos en línea por entregar. **Todos** no enseña las que están en **Pendiente**, porque su total es el de las ventas; si las quieres ahí, usa el filtro **Estado** y elige **Pendiente**. Al cobrar la cuenta, o al liquidarla en **Reportes > Cuentas por cobrar**, pasa a **Completados**.

## Ver las cuentas y los productos cancelados

- **Cuentas canceladas:** en **Ventas > Historial de ventas**, elige el rango de fechas y toca la pestaña **Cancelados**, arriba de la lista (junto a **Todos**, **Activos** y **Completados**).
- **Cuentas con productos cancelados:** en **Ventas > Historial de ventas**, elige el rango de fechas, toca el filtro **Con productos cancelados**, marca la casilla **Con productos cancelados** y toca **Aplicar**. La lista enseña las cuentas donde se canceló algún producto con **Cancelar producto** (en versiones anteriores de las apps, **Anular producto**), también las mesas que siguen abiertas. Las cuentas canceladas no entran aquí: están en la pestaña **Cancelados**, y en esa pestaña este filtro no aparece.
- **Qué producto se canceló, por qué y quién:** abre la cuenta (en la pestaña donde esté) y baja a **Actividad**: ahí aparece cada cancelación con su motivo y quién la hizo, y con el nombre del producto cuando quedó registrado al cancelarlo. Si esa cancelación no guardó el nombre (pasa con algunas cancelaciones antiguas), sólo verás **Producto cancelado** con los datos que sí se guardaron, como el motivo y quién la hizo.
- **Los dos números juntos:** en **Reportes > Resumen de ventas** hay un renglón **Cancelaciones** que dice cuántas cuentas se cancelaron y cuántas tienen productos cancelados. Cada número abre esta pantalla con las mismas fechas; un número en 0 no se puede tocar. Cómo funciona ese renglón está en la guía de **Revisar reportes de ventas**.
- **Devoluciones de dinero:** abre la cuenta y revisa **Pagos** y **Actividad**: ahí sale cada reembolso. Para verlas todas juntas por periodo está **Reportes > Reembolsos**, si tu sucursal tiene **Reportes avanzados** y tienes permiso para ver reportes.
- **Un paquete de clases que se pagó en la tienda en línea:** en la cuenta, su renglón trae la etiqueta **Paquete**. Se devuelve desde ahí, con **Devolver paquete** (pide los permisos **Realizar reembolsos** y **Eliminar paquetes y reembolsar compras**), y no desde **Transacciones**. Si se pagó con dos formas de pago, después sale **Devolver más**. Si se pagó con tarjeta en la terminal, se devuelve en la terminal y luego se toca **Retirar el paquete** (que no devuelve dinero); si el dinero ya se devolvió por fuera de Avoqado, se anota con **Ya se devolvió por fuera**.

Qué entra y qué no en **Con productos cancelados**:

- Sólo entra lo que se registró con **Cancelar producto** (en versiones anteriores, **Anular producto**). Un producto que se quitó con **Quitar** en la terminal, que quitó la plataforma de reparto o que se quitó desde la pantalla de cocina no sale en este filtro.
- Las fechas son las de las cuentas **abiertas** en el periodo. Una cuenta que se abrió ayer y se canceló hoy cuenta en ayer, no en hoy.

## Problemas frecuentes

Si falta una venta, revisa el local activo, el rango de fechas y filtros aplicados. Si es una cuenta que nadie ha cobrado, búscala en **Activos**. Si no salen las ventas nuevas y arriba de la lista dice **Lista en pausa mientras la revisas: no salen ventas nuevas ni cambios**, toca **Actualizar y volver arriba**: la lista deja de moverse sola en cuanto bajas o marcas una casilla, para que no se te pierda ninguna venta. Si tienes casillas marcadas, quítalas y se pone al día sola. Si el total no coincide con pagos, verifica descuentos, cargo por servicio, propina, impuestos o cancelaciones. Si una venta aparece sin pago, puede estar pendiente, cancelado o provenir de un flujo que todavía no cerró cobro.

## Cómo interpretar el detalle

En el detalle de la venta revisa primero el estado operativo y después los importes. Los productos explican qué se vendió; los descuentos, el cargo por servicio, las propinas y los impuestos explican por qué el total puede cambiar; el pago asociado explica si ya hubo cobro. Esta separación ayuda a evitar confundir una venta cerrada con una cuenta todavía pendiente.

Si investigas un reclamo, anota mesa, mesero, hora, productos y cualquier modificador relevante. Después compara la venta con **Ventas > Transacciones** para confirmar si el cobro existe y si el monto final coincide.

## Cuándo pedir ayuda

Escala el caso si la venta existe pero el pago asociado no aparece, si la venta cambió de estado sin acción clara del equipo o si hay diferencias repetidas en el mismo canal de venta. Incluye sucursal, fecha, hora aproximada, total y estado de la venta.
