---
title: No salen los tickets en el POS Android
description: Qué revisar cuando el ticket de la venta no sale en papel aunque la impresora esté encendida, en el POS Android.
product: android
category: recibos
task: no-imprime-el-ticket
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - no salen los tickets
  - no imprime el ticket
  - la impresora prende pero no imprime
  - no sale el recibo
  - no imprime
  - ya no imprime los tickets
  - el ticket no sale solo
  - imprimir ticket automatico
  - impresora de tickets no configurada
  - la impresora no responde
  - sin impresora configurar
  - no imprime al cobrar
  - cambie de internet y ya no imprime
  - imprime comandas pero no tickets
---

## Antes de empezar

De fábrica el ticket no sale solo: al terminar el cobro hay que tocar *Imprimir ticket*. Si lo tocas y no sale, el cobro sí quedó: no lo repitas. Revisa la impresora así.

## Pasos

1. Entra a *Más* › *Impresoras y cajón* y mira «Tickets y cajón de esta caja».
2. Si dice «No configurada», busca tu impresora en «Disponibles para agregar» y toca *Agregar*. Si no sale, toca *Buscar de nuevo*, o en *¿No aparece tu impresora?* escribe su IP y toca *Agregar impresora*.
3. Si ya sale tu impresora, toca *Imprimir prueba*. Si la hoja sale, la impresora está bien.
4. Si no sale, lee el aviso y revisa que esté encendida, con papel, con la tapa cerrada y en la misma red WiFi que este aparato.
5. Ábrela en la lista y, en *Funciones*, deja prendido *Tickets*. Con sólo *Cocina* salen comandas, no tickets.
6. Para que salga solo en cada venta, ahí mismo prende *Imprimir tickets automáticamente*.

## Problemas frecuentes

- «No hay impresora de tickets en esta caja. Agrégala en Más › Impresoras y cajón.» o *Sin impresora · Configurar*: haz los pasos 1 y 2. Cada aparato guarda la suya.
- «La impresora no tiene papel»: pon el rollo y vuelve a tocar *Imprimir ticket*.
- «La impresora no contesta en … y no encontré otra ticketera en la red. …»: enciéndela y conéctala al WiFi del local.
- «La impresora ya no está en … y hay … ticketeras en la red. …»: cambió su dirección. Elige la correcta en *Impresoras y cajón*.
- «Falta permiso BLUETOOTH_CONNECT»: en los ajustes de Android, en los permisos de Avoqado, activa los dispositivos cercanos y repite.
- «Impresora USB no conectada. Revisa el cable.»: conéctala otra vez. «Permiso USB denegado para …»: reconecta el cable y acepta el permiso que pide Android.
- Mientras la arreglas: si ese cobro se hizo con una terminal elegida desde la caja, al terminar puede salir *Imprimir en la terminal* o *Imprimir en TPV*. En los demás cobros no sale.
- Los tickets que faltaron se vuelven a imprimir desde *Ventas* (si tu puesto tiene «Ventas»): abre la venta, *Más opciones* › *Imprimir*.
- Si lo que no sale es la comanda de cocina, es otra revisión.
