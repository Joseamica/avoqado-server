---
title: Ver quién abrió el cajón de dinero sin una venta en el panel
description: En Cortes de caja, la lista «Abrir cajón» sin una venta dice quién lo tocó en el punto de venta, a qué hora, en qué aparato y quién lo autorizó.
product: dashboard
category: caja
task: quien-abrio-el-cajon-sin-una-venta
requiredPermissions:
  - shifts:read
  - cash-drawer:view-expected
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: c78f0403006218470488e73a0534bf90d3cd31bc
browserTested: 2026-12-28
keywords:
  - quién abrió el cajón
  - quién abrió la caja sin vender
  - cajón abierto sin venta
  - abrieron el cajón sin cobrar
  - veces que se abrió el cajón
  - me falta dinero en la caja
  - historial del cajón de dinero
  - que el mesero no abra el cajón
  - quitar permiso de abrir cajón
  - permiso para abrir el cajón
---

## Antes de empezar

Cada vez que alguien toca *Abrir cajón* en la tablet o la computadora sin cobrar nada, queda registrado. Necesita la versión 2.25.88 del punto de venta. No cuenta cuando el cajón se abre solo al cobrar en efectivo ni con la llave.

## Pasos

1. Abre *Ventas* › *Cortes de caja* y baja a *«Abrir cajón» sin una venta*.
2. Cada renglón dice la *Hora*, *Quién tocó «Abrir cajón»*, quién *Lo autorizó* con su PIN (si se pidió) y el *Aparato*.

## Quién puede abrirlo

De fábrica: cajero, gerente, administrador y dueño. Se cambia en *Configuración* › *Roles y permisos*, con la casilla *Abrir el cajón sin una venta*. Sin ella, la persona necesita el PIN de alguien que sí la tenga, y sólo si activaste *PIN de gerente*; si no, no lo puede abrir. Cobrar en efectivo abre el cajón igual.

## Problemas frecuentes

- *Salen dos toques seguidos de la misma persona*. Puede ser que la impresora no contestó la primera vez. La lista dice quién lo tocó y cuándo, no si el cajón se abrió.
- *Falta un registro*. Los de una caja sin internet llegan cuando se reconecta; si tardó, dice «Llegó el …».
- *Dice «Hora en que llegó el registro»*. El reloj de ese aparato estaba mal y no se sabe la hora exacta.
- *Dice «Alguien que ya no está en el equipo»*. Eliminaron a esa persona antes de que llegara el registro.
- *No veo la lista*. Tu puesto necesita *Ver el efectivo esperado del cajón (sin conteo ciego)*. Pídeselo al dueño o a un administrador.
