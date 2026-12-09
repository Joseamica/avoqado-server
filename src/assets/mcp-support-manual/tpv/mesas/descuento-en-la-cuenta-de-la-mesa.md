---
title: Poner o quitar un descuento en la cuenta de una mesa en la terminal
description: En el cobro de una mesa, aplica uno de los descuentos del negocio a toda la cuenta, o quita uno que ya tenga.
product: tpv
category: mesas
task: descuento-en-la-cuenta-de-la-mesa
requiredPermissions:
  - discounts:apply
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
versionMin: 2.8.1
sourceRepo: avoqado-tpv
sourceRef: a48295a1fd9273c36459a29e6a5d59a6a5122791
deviceTested: 2026-11-26
keywords:
  - descuento en la mesa
  - descuento a la cuenta
  - quitar descuento de la mesa
  - quitar cargo por servicio
  - requiere autorización de gerente
  - cortesía en gris
  - no me deja dar la cortesía
  - no rebaja nada
  - el descuento no se aplicó
  - no aplica a esta cuenta
  - el descuento ya no está disponible
---

## Antes de empezar

Es en el cobro de la cuenta de una mesa (después de tocar *Pagar*). Se eligen descuentos que ya existen en el negocio. Los que piden autorización de un gerente no se aplican desde la terminal.

## Pasos

1. En la cuenta de la mesa, toca *Pagar*.
2. Toca *+ Agregar descuento*.
3. En *Descuentos disponibles*, toca el descuento: se aplica y baja lo que queda por cobrar. Una cortesía sólo la da quien tiene permiso de cortesías: sin él, sale en gris (o avisa al tocarla); pídela a tu gerente.
4. Para quitar un descuento o un cargo por servicio que se puso a mano, toca el botón − junto a él, si sale.
5. Cobra como siempre.

## Problemas frecuentes

- Si dice «No hay descuentos disponibles para esta cuenta.», no hay descuentos activos que apliquen: se crean en el panel.
- Si un descuento dice «Requiere autorización de gerente», sale apagado: desde la terminal no se aplica, ni con un gerente.
- Si al tocar un descuento sale «Este descuento no aplica a esta cuenta», la cuenta se queda como estaba: no hay productos a los que le toque (por ejemplo, un descuento de pizzas en una mesa sin pizza), no llega a la compra mínima, no es su día u horario, o ya se acabaron sus usos. Revisa sus condiciones en el panel.
- Si sale «Este descuento ya no está disponible», lo apagaron o lo borraron en el panel: al volver a tocar *+ Agregar descuento* ya no aparece.
- Si al tocar − sale «Ese descuento ya no está en la cuenta», ya lo quitaron desde otro aparato: la terminal vuelve a leer la cuenta sola.
- Si al tocar un descuento sale «El descuento "…" no rebaja nada en esta cuenta, así que no se aplicó», no se aplicó ni gastó un uso: otro descuento ya cubre lo que quedaba de esos productos (por ejemplo, el producto ya está gratis). La cuenta se queda como estaba.
- Un cargo por servicio automático (el que se pone solo por los comensales) no trae el botón −: no se quita desde la terminal.
- Si el descuento sale sólo como un total «Descuentos», sin botón −, o el botón sale apagado (por ejemplo, una rebaja fijada al cobrar vales), no se quita desde la terminal: avisa a un encargado.

## Sin internet

- Quitar un descuento o un cargo por servicio necesita conexión: sin ella, espera a que vuelva.
