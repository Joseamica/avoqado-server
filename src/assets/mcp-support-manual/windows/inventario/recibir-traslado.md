---
title: Recibir o rechazar un traslado entre sucursales en el POS Windows
description: Registra en el POS Windows lo que llegó de otra sucursal, qué pasa si llegó menos y cómo rechazar una solicitud de traslado.
product: windows
category: inventario
task: recibir-traslado
requiredPermissions:
  - inventory-transfers:read
  - inventory-transfers:receive
  - inventory:pos-section
  - inventory:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
versionMin: 2.22.2
keywords:
  - recibir traslado
  - llegó un traslado
  - traspaso entre sucursales
  - recibir de otra sucursal
  - me llegó mercancía de otra sucursal
  - confirmar recepción del traslado
  - rechazar traslado
  - rechazar solicitud de otra sucursal
  - llegó incompleto
  - llegó menos de lo enviado
  - merma en tránsito
  - no me sale el botón Recibir
  - se recibió dos veces
  - son otras
  - el traslado cambió mientras capturabas
  - recibí el traslado y no subió la existencia
  - llegó caducado
---

## Antes de empezar

La sucursal en la que está la computadora tiene que ser la que recibe. *Inventario* sale a quien su puesto le da «Entrar a «Inventario» en el punto de venta» y «Ver inventario» (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, sólo por puesto); *Traslados* depende del plan: sin él sale con candado. Esto es mercancía de otra sucursal; la de un proveedor se recibe en *Órdenes de compra*.

## Pasos

1. En *Inventario*, abre *Traslados* y toca el traslado que llegó. Con *Requiere mi acción* ves sólo los que te toca atender.
2. Toca *Recibir…*; sale cuando el traslado está *En tránsito* o *Recibido parcial*.
3. En *Recibir traslado*, cambia *Cantidad recibida* de cada insumo por lo que de verdad llegó (usa punto para decimales); pon 0 en lo que no llegó.
4. Toca *Confirmar recepción*.
5. Si sale «Recepción registrada», lo capturado ya entró al inventario de tu sucursal.

## Si llegó menos de lo enviado

- El traslado queda en *Recibido parcial* y lo que falta sigue pendiente: no se registra como merma por sí solo. Bajo cada insumo, *Falta* dice cuánto queda pendiente. Hasta la versión 2.25.78 la pantalla decía que la diferencia quedaba registrada como merma en tránsito (y cada insumo decía *Merma*): no era así.
- Si lo que falta llega después, abre el traslado y recíbelo igual.
- Si ya no va a llegar o llegó dañado, se cierra desde el panel con *Cerrar diferencia*. Eso no lo regresa a la sucursal que lo envió.

## Rechazar o cancelar

- *Rechazar* sale sólo en la sucursal a la que le pidieron la mercancía, con el traslado en *Solicitado*: toca *Rechazar*, escribe el motivo (mínimo 3 caracteres) y confirma con *Rechazar*.
- Un envío que ya va *En tránsito* no se puede rechazar: no lo recibas y ciérralo desde el panel con *Cerrar diferencia*.
- *Cancelar* sólo sale antes del envío (*Solicitado* o *Aprobado*).

## Problemas frecuentes

- Si no sale *Recibir…*, revisa que estés en la sucursal que recibe, que la otra ya lo haya despachado y que tu puesto tenga el permiso de recibir traspasos.
- Si sale «No se pudo completar» sin internet, no salgas de *Recibir traslado*: cuando vuelva la conexión, toca *Confirmar recepción* otra vez. Si ya había entrado, se registra una sola vez. Hasta la versión 2.25.79 repetirla la sumaba dos veces: ahí, regresa a la lista, abre el traslado y mira *Recibido* antes de capturar.
- Si sale «Este traslado cambió mientras capturabas…», ya había entrado otra recepción o se cerró una diferencia (de otra persona, o tu propio envío que no se confirmó) y no se registró nada de lo que capturaste: la computadora vuelve al traslado. Revisa *Recibido* y, si falta algo, toca *Recibir…* y captura sólo eso.
- Si sale «¿Son otras?», hace menos de 10 minutos ya se recibió esa misma cantidad de ese insumo. Si de verdad llegó otra entrega igual, toca *Sí, llegaron otras*. Si son las mismas, toca *Volver* y pon esas cantidades en 0: ya se registraron. Lo demás que hayas capturado sí se registra al confirmar.
- Si sale «Esta recepción ya se había registrado con otras cantidades…», cambiaste las cantidades después de un envío que sí había entrado: no se registró lo nuevo. Revisa *Recibido* y captura sólo lo que falta.
- Si sale «No puedes recibir más de lo que falta» (hasta la versión 2.25.79 decía «más de lo despachado»), baja la cantidad: sólo se puede recibir lo que todavía no ha entrado, que es lo que dice *Por recibir* bajo cada insumo.
- Si sale «Captura al menos una cantidad recibida», pusiste todo en 0: no hay nada que registrar.
- Si recibiste un insumo y su existencia no subió, su historial dice por qué, en el panel, en *Inventario* › *Historial*. «Lote … caducado», justo después de la entrada del traslado, quiere decir que ese lote caducó ayer o antes, mientras venía en camino: al recibirlo sale solo de la existencia. Lo que caduca hoy sí queda a la venta el resto del día.
- Si ya recibiste de más, no captures otra vez: pide que lo revise una persona del equipo de Avoqado.

## Sin internet

- Los traslados necesitan internet y no quedan en cola: sin conexión sale «No se pudo completar» y el aviso «Sin conexión. Cuando vuelva la red, toca otra vez «Confirmar recepción»: no se suma dos veces.». Quédate en la pantalla y, cuando vuelva la conexión, toca *Confirmar recepción*. Si ya saliste, abre el traslado y revisa *Recibido* antes de capturar otra vez.
- Hasta la versión 2.25.79 el aviso decía «Sin conexión. Revisa la red y mira cómo quedó el traslado antes de repetir.» (y antes podía salir un texto técnico en inglés): ahí no repitas sin revisar *Recibido*.
