---
title: Ver cuándo termina tu prueba gratis y si te van a cobrar, en el panel
description: En Configuración › Plan y facturación › Plan, «Tu plan» dice hasta qué día es tu prueba; sin tarjeta no se cobra nada.
product: dashboard
category: plan
task: prueba-gratis-del-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 4bfc7697ec9264d6746840b03935f81bfbc023cb
browserTested: 2026-12-22
keywords:
  - prueba gratis
  - me van a cobrar
  - cuándo termina mi prueba
  - no puse tarjeta
  - terminó mi prueba
  - me pasaron a gratis
  - quiero seguir con mi plan
  - poner mi tarjeta
  - no quiero que me cobren
---

## Antes de empezar

Ver tu plan pide permiso de ver la facturación (el dueño y el administrador lo tienen). *Guardar tarjeta* pide además permiso para gestionar suscripciones, y *Poner mi tarjeta*, también el permiso «Gestionar Métodos de Pago». Una prueba sin tarjeta no se cobra sola.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, *Tu plan* dice hasta qué día es tu prueba.
2. Si quieres seguir con el mismo plan, toca *Poner mi tarjeta* o, si es el que sale, *Guardar tarjeta*. El panel dice cuánto se cobrará y qué día; antes no se cobra nada y conservas todos tus días.
3. Si no quieres seguir, no hagas nada: sin tarjeta no hay cargo.

## Problemas frecuentes

- *Poner mi tarjeta* abre la página segura de Stripe; al volver, *Tu plan* dice en qué tarjeta se cobrará. Si no la pones, pasas a Gratis ese mismo día: no se cobra ni se borra nada, puedes seguir vendiendo y contratar cuando quieras con *Elegir*, en la tabla *Planes*.
- Si lo que sale es *Guardar tarjeta* y no la guardas, al terminar tu prueba tienes 3 días más con tu plan: toca *Pagar con tarjeta* para quedarte con él. Después pasas a Gratis y no se borra nada.
- Si *Tu plan* dice en qué tarjeta se cobrará o «Tu primer cobro será el …», ese día se cobra. Si no quieres, toca antes *Cancelar plan* o, si es el que sale, *Quitar tarjeta*: sigues con tu plan hasta ese día.
- Si quieres otro plan, toca *Elegir* en la tabla *Planes*. Si abre WhatsApp, el cambio lo hace contigo una persona del equipo de Avoqado. Si abre la compra, ese plan se paga hoy y tu prueba termina: para no perder días, espera al último día.
- Si al pasar a Gratis tenías más personas activas de las que caben, las que no caben quedan apagadas y no se borran; en *RH* › *Personas* las vuelves a activar cuando tu plan tenga lugar.
