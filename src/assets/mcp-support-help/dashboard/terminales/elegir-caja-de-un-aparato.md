---
title: Elegir la caja de un aparato
description: Cambia en el panel en qué caja cobra el efectivo cada punto de venta o terminal, o deja un punto de venta sin caja («Ninguna»).
product: dashboard
category: terminales
dashboardRoutes:
  - tpv
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-09
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
relatedArticles:
  - gestionar-terminales
  - asignar-permisos-roles
  - gestionar-turnos
keywords:
  - caja de este aparato
  - cambiar la caja de la tablet
  - el punto de venta no debe pedir caja
  - que la tablet no abra caja
  - la tablet pide abrir caja y no maneja efectivo
  - caja principal
  - ninguna caja
  - actualiza la app para pasarla
  - no me deja cambiar la caja
  - el selector de caja está apagado
  - necesitas el permiso administrar cajas
  - la terminal no deja elegir ninguna
  - no supimos si se guardó
  - pide abrir caja al cobrar
  - efectivo de un aparato sin caja
  - turnos de caja
---

## Antes de empezar

Cada punto de venta (tablet o computadora) y cada terminal de cobro cobra su efectivo en una caja. De fábrica todos usan la **Caja principal**. En la ficha del aparato puedes cambiarlo:

- **Caja principal**: el efectivo de ese aparato entra a la caja de siempre.
- **Ninguna**: el punto de venta no pide abrir caja y no maneja efectivo. Si aun así cobra en efectivo, ese dinero no entra a ningún corte: en el panel lo ves en **Efectivo sin corte** (al final de **Ventas > Cortes de caja**) y en el punto de venta, en la fila **Sin caja** del **Cierre del día**. Sirve, por ejemplo, para una tablet que sólo toma pedidos o sólo cobra con tarjeta.

Una **terminal de cobro** siempre cobra en una caja: no ofrece **Ninguna**. Las impresoras y las pantallas de cocina no tienen caja, así que en su ficha no aparece este renglón.

Necesitas el permiso **Administrar cajas**, que de fábrica tienen el gerente, el administrador y el dueño.

## Pasos

1. Abre **Dispositivos** y entra al aparato.
2. En **Qué hace este aparato**, busca el renglón **Caja de este aparato**.
3. Elige **Caja principal** o **Ninguna**. Se guarda al elegir: mientras guarda, el selector dice **Guardando…**.
4. Al terminar verás **Cambia desde el siguiente cobro (si el aparato está sin internet, al conectarse). Lo que ya cobró se queda en su caja.** Si la app del aparato necesita actualizarse, en su lugar sale sólo **Actualiza la app de … para pasarla a …** (abajo).

Lo que el aparato ya cobró antes del cambio no se mueve: se queda en la caja donde se cobró y sale en su corte.

## Problemas frecuentes

**Dice «Actualiza la app de … para pasarla a …».** La app de ese aparato es una versión que todavía no sabe cambiar de caja. El cambio queda guardado en la ficha, pero el aparato sigue cobrando en la **Caja principal** hasta que actualices su app. Actualízala y el cambio aplica solo.

**El selector está apagado y dice «Necesitas el permiso «Administrar cajas» para cambiarla.»** Tu puesto no tiene ese permiso. Pídeselo al dueño o al administrador: se da en **Configuración > Roles y permisos**, en **Cajón de efectivo > Administrar cajas**. Al prenderla también se prende **Ver terminales**: sin ella no se puede abrir la ficha del aparato. Si te lo quitaron mientras tenías la ficha abierta, al guardar sale el mismo aviso.

**Sale «No supimos si se guardó: revisa la caja de este aparato.»** Se cortó la conexión o el servidor falló mientras guardaba. Recarga la ficha: el renglón dice cómo quedó de verdad. Si no cambió, vuelve a elegirla.

**Sale «No se pudo cambiar la caja.» u otro aviso en rojo.** No se guardó y el selector regresa a la caja que tenía. Vuelve a intentarlo; si se repite, revisa que el aparato siga siendo de esta sucursal (recarga la página).

**El punto de venta pide «Abrir caja «…»» al cobrar.** Con la app actualizada, el punto de venta pide la caja si la de ese aparato está cerrada. Un cajero, gerente, administrador o dueño la abre ahí mismo con el fondo del cajón y la venta sigue sola; a otro puesto le sale «La caja «…» está cerrada. Pide a un gerente o a la cajera que la abra.» Si ese aparato no maneja efectivo, elige **Ninguna** y deja de pedirla.

**En la terminal no aparece «Ninguna».** Es a propósito: una terminal de cobro siempre necesita una caja.

## Cuándo pedir ayuda

Contacta soporte si el aparato sigue cobrando en la caja anterior después de actualizar su app y cobrar con internet, o si el renglón no aparece en un punto de venta o terminal. Comparte el nombre del aparato, la sucursal y una captura de su ficha.
