---
title: Abrir el cajón de dinero sin una venta en el POS Android
description: Abre el cajón para dar cambio o revisarlo sin cobrar nada en el POS Android, quién puede y qué pasa si pide un PIN.
product: android
category: caja
task: abrir-el-cajon-sin-una-venta
requiredPermissions: []
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: e222f96f6bca5708536560ae77b5e6efff392865
deviceTested: 2026-12-28
keywords:
  - abrir el cajón sin una venta
  - abrir cajón sin cobrar
  - abrir la caja para dar cambio
  - dar cambio sin vender
  - no me deja abrir el cajón
  - me pide PIN para abrir el cajón
  - el mesero no puede abrir el cajón
  - abrir cajón manualmente
  - la impresora no contestó
  - cajón de dinero no abre
  - quién puede abrir el cajón
---

## Antes de empezar

El cajón tiene que estar conectado a la impresora de tickets de esta caja. Desde la versión 2.25.88, abrirlo sin cobrar nada pide su permiso y queda registrado con tu nombre y la hora. Cobrar en efectivo no cambia: el cajón se abre solo.

## Pasos

1. En *Más*, toca *Impresoras y cajón*. Si no sale ahí, entra a *Ajustes* y búscalo.
2. En «Tickets y cajón de esta caja», toca *Abrir cajón*.
3. Si estás en la cuenta de una mesa, también sale en *Acciones* › *Abrir cajón*.
4. Si sale «Se necesita autorización», alguien con permiso escribe su PIN y toca *Autorizar*.

## Quién puede

De fábrica: cajero, gerente, administrador y dueño. El mesero necesita el PIN de alguien que sí pueda, si el negocio tiene activado *PIN de gerente* en el panel. Se cambia en el panel, en *Configuración* › *Roles y permisos*, con la casilla *Abrir el cajón sin una venta*.

## Problemas frecuentes

- *«Tu usuario no tiene permiso para abrir el cajón sin una venta…»*. Tu negocio no usa el PIN de gerente: pide a alguien con permiso que entre con su usuario.
- *«Sin conexión no se puede pedir el PIN…»*. El PIN necesita internet. Que alguien con permiso entre con su usuario.
- *«La impresora no contestó…»*. Revisa si el cajón se abrió antes de tocar otra vez.
- *«No se pudo abrir el cajón: …»*. Revisa que la impresora esté prendida y vuelve a tocar.
- *Dice «Orden enviada al cajón» y no abrió*. Revisa el cable entre el cajón y la impresora. En *Impresoras y cajón*, abre la impresora, cambia *Conector del cajón* y prueba con *Abrir cajón de dinero*.
- *En la mesa sale apagado*. Esta caja no tiene impresora de tickets con cajón: agrégala en *Impresoras y cajón*.
- *Quiero ver quién lo abrió*. Sale en el panel, en *Ventas* › *Cortes de caja*, abajo, en *«Abrir cajón» sin una venta*. Dice quién lo tocó y a qué hora, no si el cajón se abrió.

## Sin internet

Quien tiene permiso lo abre igual. El registro se guarda en el aparato y se envía solo cuando vuelve la conexión.
