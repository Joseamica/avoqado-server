---
title: Cobrar una mesa con un cambio rechazado en el POS Android
description: Qué hacer cuando la mesa no se deja cobrar porque el servidor rechazó un cambio.
product: android
category: mesas
task: cobrar-mesa-con-un-cambio-rechazado
requiredPermissions:
  - tables:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.25.78
sourceRepo: avoqado-android
sourceRef: aa464d0e7a7f5f1c5d7f5c518d5a05ba8188fb33
deviceTested: 2026-12-09
keywords:
  - el servidor rechazó un cambio
  - no me deja cobrar la mesa
  - no imprime la pre-cuenta
  - cóbrala cuando se sincronicen
  - nunca se sincroniza la mesa
  - operación necesita revisión
  - operaciones por revisar mesa
  - marcar resuelta
---

## Antes de empezar

Al tocar *Pagar* sale *Esta mesa tiene un cambio que el servidor rechazó: un gerente lo resuelve en Operaciones por revisar antes de cobrarla.* El servidor no aceptó algo que se agregó o cambió en la mesa, por ejemplo un producto que ya no está en el catálogo. Lo resuelve un gerente, administrador o dueño.

## Pasos

1. En *Ventas*, entra a *Pendientes* y toca *Otras operaciones y revisiones anteriores*.
2. En *Operaciones rechazadas*, lee el motivo y toca *Marcar resuelta*.
3. Vuelve a la mesa. Si lo rechazado sí se sirvió y se puede vender, agrégalo otra vez y toca *Guardar*.
4. Toca *Pagar*.

## Problemas frecuentes

- *Dice que la mesa tiene cambios sin sincronizar*. Todavía no hay respuesta del servidor: revisa el internet y espera. El aviso cambia solo cuando llega la respuesta.
- *No imprime la pre-cuenta*. Con un cambio rechazado tampoco se imprime hasta resolverlo.
- *No veo Marcar resuelta*. Tu usuario no puede resolver operaciones: pide a un gerente.
- *La línea rechazada sigue pintada como por sincronizar*. Sal de la mesa y vuelve a entrar.
