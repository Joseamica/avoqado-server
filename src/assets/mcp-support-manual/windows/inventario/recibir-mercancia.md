---
title: Recibir la mercancía de una orden de compra en el POS Windows
description: Registra en el POS Windows lo que llegó de una orden de compra y qué hacer si sale «¿Son otras?», «Alguien más cambió esta orden» o «No supimos si se guardó».
product: windows
category: inventario
task: recibir-mercancia
requiredPermissions:
  - inventory:read
  - inventory:update
  - inventory:pos-section
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
versionMin: 2.25.76
keywords:
  - recibir mercancía
  - recibir orden de compra
  - confirmar recepción
  - me llegó el pedido
  - ya llegó la mercancía
  - me sale ¿Son otras?
  - la orden cambió
  - alguien más cambió esta orden
  - no supimos si se guardó
  - no se registró la entrega
  - recibí dos veces
  - se sumó dos veces
  - stock recibido
  - no me deja recibir
  - recíbelo desde el panel
  - kilos con decimales
  - no se pudieron cargar las órdenes de compra
---

## Antes de empezar

*Inventario* sale a quien su puesto le da «Entrar a «Inventario» en el punto de venta» y «Ver inventario» (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, sólo por puesto). *Órdenes de compra* depende del plan: sin él sale con candado. Para guardar lo recibido hace falta el permiso de editar el inventario.

## Pasos

1. En *Inventario*, abre *Órdenes de compra* y toca la orden que llegó.
2. Toca *Recibir mercancía*; sólo sale si la orden ya fue enviada.
3. En la hoja *Recibir mercancia*, cada artículo trae en *Recibir* lo que falta (*Por recibir*). Cambia el número por lo que de verdad llegó; pon 0 en lo que no llegó.
4. Toca *Confirmar recepcion*.
5. Si sale «¡Stock recibido!», ya quedó; la orden muestra lo recibido y cada artículo suma a *Ya recibidos*.

## Problemas frecuentes

- Si sale la ventana «¿Son otras?» con «Hace N min ya se registraron…», no se guardó nada: ese artículo ya tuvo esa misma cantidad hace menos de 10 minutos. Si son las mismas, toca *Volver* y pon ese renglón en 0; si llegaron otras, toca *Sí, llegaron otras*.
- Si sale «No se registró la entrega» con «¿Son otras?», la hoja ya estaba cerrada y no se guardó nada: si son otras, abre *Recibir mercancía* y captúralas de nuevo.
- Si sale «Alguien más cambió esta orden mientras capturabas: se borró tu captura», no entró nada. Revisa cómo quedó la orden y captura sólo lo que llegó y todavía no aparece.
- Si sale «No supimos si se guardó la recepción», se perdió la respuesta y la computadora no la repite sola. Revisa *Ya recibidos* y, si no aparece lo que capturaste, vuelve a capturarlo: no se suma dos veces.
- Si sale «La orden debe estar enviada antes de recibir mercancía», la orden todavía no se envía al proveedor.
- Si sale «No se pudo completar», lee el motivo: sin permiso para editar el inventario el servidor rechaza la recepción.
- Si un artículo dice «Recíbelo desde el panel», lo pedido o lo ya recibido lleva decimales (por ejemplo 1.5 kg) y la computadora no lo recibe: su casilla queda apagada. Recíbelo en el panel web, en la misma orden de compra.
- Si ya recibiste de más, no captures otra vez: pide que lo revise una persona del equipo de Avoqado.

## Sin internet

- Sin conexión, *Órdenes de compra* enseña las órdenes guardadas en este aparato con «No se pudo actualizar: estas son las órdenes guardadas en este aparato.». Si no hay ninguna guardada sale «No se pudieron cargar las órdenes de compra» con *Reintentar*.
- Recibir mercancía necesita internet y no queda en cola: sin conexión sale «No supimos si se guardó la recepción». Con «No se pudo cargar cómo quedó», cuando vuelva la conexión actualiza la lista de órdenes y vuelve a abrir la orden antes de capturar otra vez.
