---
title: Actualizar el método de pago del plan en el panel
description: En Configuración › Plan y facturación › Plan, Actualizar método de pago te lleva a la página de pagos de tu plan.
product: dashboard
category: plan
task: cambiar-tarjeta-del-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
  - billing:payment-methods:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: b3fe0a3c6ab2ad4b1f5832189a1f067b833553f9
browserTested: 2026-11-12
keywords:
  - cambiar tarjeta
  - no pudimos cobrar tu plan
  - pago pendiente
  - actualizar método de pago
  - tarjeta vencida
  - plan suspendido
  - pagué con otra tarjeta y sigue fallando
  - no me deja cambiar la tarjeta
  - actualizar método de pago apagado
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto al que el dueño le dio permiso de ver la facturación. *Actualizar método de pago* pide además los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago»: sin los dos sale apagado y debajo dice «Para poner o cambiar la tarjeta del plan necesitas los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago». Pídeselos al dueño o a tu administrador.». Se dan en *Configuración* › *Roles y permisos*, en *Facturación y Suscripciones*.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, toca *Actualizar método de pago*: el panel te lleva a la página de pagos del plan.
2. Si ahí sale una factura pendiente, págala con la tarjeta que quieras. Tu plan vuelve en cuanto queda pagada.

## Problemas frecuentes

- Si junto a tu plan dice «No pudimos cobrar tu plan…» o «Tu pago está pendiente…», el cobro del plan falló: toca *Actualizar método de pago* y paga la factura pendiente. Poner otra tarjeta sin pagar la factura no reactiva el plan.
- Si *Reintentar Pago*, en *Facturas*, vuelve a fallar aunque ya pusiste otra tarjeta, no lo repitas: puede estar cobrando la tarjeta anterior. Paga la factura desde *Actualizar método de pago*.
- *Actualizar método de pago* no sale en Gratis, en un plan de cortesía, en un negocio fundador ni junto a *Cancelar renovación*.
- Agregar una tarjeta en la pestaña *Métodos de pago* o marcarla *Predeterminado* no siempre cambia la tarjeta del plan: el plan puede tener la suya. Para el plan, usa *Actualizar método de pago*.
