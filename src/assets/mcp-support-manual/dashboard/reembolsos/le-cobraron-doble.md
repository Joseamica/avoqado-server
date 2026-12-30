---
title: Le cobraron doble a un cliente con tarjeta: cómo comprobarlo en el panel
description: Comprueba si de verdad hay dos cobros antes de devolver nada, y qué hacer si hay dos o si sólo sale uno.
product: dashboard
category: reembolsos
task: le-cobraron-doble
requiredPermissions:
  - payments:read
  - orders:read
  - payments:refund
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 26b5de1c3aaf1f864f2163fa06f196537557880e
keywords:
  - le cobraron doble a un cliente con tarjeta
  - cobro doble
  - le cobraron dos veces
  - cobro duplicado
  - me cobraron doble
  - le llegaron dos cargos
  - la tarjeta pasó dos veces
  - cargo duplicado
  - le salen dos cobros en su banco
  - cobré dos veces la misma cuenta
  - el cliente dice que pagó dos veces
  - devolver un cobro doble
  - se cobró doble en la terminal
---

## Antes de empezar

No devuelvas nada hasta ver dos cobros en Avoqado. Si hay dos por la misma cuenta, devuelves uno solo, en la terminal donde se cobró. Si hay uno, ese pagó la cuenta: no lo devuelvas. Necesitas permiso para ver pagos y ventas y, para devolver, el de reembolsar.

## Pasos

1. En *Ventas* › *Transacciones*, toca las fechas y elige el día del cobro.
2. En la pestaña *Completadas*, busca los cobros de esa tarjeta: compara la hora, el *Total* y las cuatro últimas cifras, en *Forma de pago*.
3. Si ves dos, abre la venta en *Ventas* › *Historial de ventas* y revisa en *Pagos* si los dos están ahí y dicen *Completado*.
4. Compáralos con la cuenta. Si entre los dos la pagaron, se dividió y no sobra nada. Si cada uno pagó la cuenta completa, sobra uno. Si ahí ya sale un *Reembolso* de ese importe, no hagas otro.
5. Si sobra uno, devuélvelo en la terminal donde se cobró: así regresa a la tarjeta y se anota solo. No lo anotes también en el panel.
6. Vuelve a abrir la venta: en *Pagos* debe salir un solo *Reembolso*, por el importe del cobro que sobraba.

## Si en Avoqado hay un solo cobro

No lo reembolses. Desde el panel no se puede saber qué es el otro cargo que ve el cliente en su banco: puede ser uno que el banco todavía no termina, o uno que no llegó a Avoqado. Pídele la fecha, la hora, el importe y el número de autorización de los dos, y pide que lo revise el equipo de Avoqado. El número del cobro que sí tienes está en *Pagos*, en *Mostrar más* › *Autorización*.

## Problemas frecuentes

- ¿Los dos cobros son de ventas distintas? Abre las dos y compara los productos: pudo comprar dos veces. Si no estás seguro, no devuelvas nada y pregunta a quien cobró.
- En la terminal Nexgo hazlo el mismo día de la venta, antes de las 11 pm. En la PAX, el cliente tiene que acercar o insertar la misma tarjeta.
- ¿La terminal no te deja devolverlo? No lo intentes en otra ni le des efectivo: pide que lo revise el equipo de Avoqado.
- En el panel, *Emitir reembolso* de un cobro de la terminal sólo lo anota: «Aquí sólo se anota el reembolso: a tu cliente no le llega dinero.»
- ¿Pagó en línea y no en la terminal? Sigue la guía para reembolsar un pago en el panel.
