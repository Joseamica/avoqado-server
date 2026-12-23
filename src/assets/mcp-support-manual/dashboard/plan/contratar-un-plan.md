---
title: Contratar un plan o cambiar de plan en el panel
description: En Configuración › Plan y facturación › Plan, la tabla «Planes» dice cuánto cuesta y qué trae cada plan; si estás en Gratis, «Elegir» abre la compra.
product: dashboard
category: plan
task: contratar-un-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: d9a9e334a7322684eebf0f8fa9d66703584e0829
browserTested: 2026-12-22
keywords:
  - contratar un plan
  - contratar básico
  - contratar pro
  - subir de plan
  - pagar el plan
  - cambiar de plan
  - pagar por año
  - cuánto cuesta el plan
  - ya tienes una compra esperando el pago
  - pagué y no se activa mi plan
  - elegir plan me manda a whatsapp
---

## Antes de empezar

*Plan y facturación* sale en *Configuración* para el dueño, el administrador o un puesto al que el dueño le dio permiso de ver la facturación. Contratar pide además permiso para gestionar suscripciones: sin él no salen los botones de compra.

## Pasos

1. En *Configuración* › *Plan y facturación* › *Plan*, baja a la tabla *Planes*: cada columna dice su precio, cuántos usuarios permite y qué funciones trae. La de tu negocio dice *Tu plan*.
2. Si quieres pagar por año, toca *Anual* arriba de la tabla.
3. Toca *Elegir* en el plan que quieres. Se abre una ventana con *Hoy se cobra* y el total, ya con IVA. Si te quedaban días pagados, dice cuánto se te descuenta.
4. Toca *Pagar*. Si ya tienes una tarjeta guardada, se cobra a ésa. Si no, toca *Abrir la página de pago* y paga en la página segura de Stripe; la ventana del panel se actualiza sola.
5. Cuando dice «Listo: ya tienes …», tu plan ya cambió.

## Problemas frecuentes

- Si *Elegir* abre WhatsApp en lugar de la compra, estás en una prueba, tienes una cortesía o ya pagas un plan: ese cambio lo hace contigo una persona del equipo de Avoqado. Para quedarte con el plan de tu prueba o de tu cortesía, toca *Guardar tarjeta* si te sale.
- Si dice «Ya tienes una compra esperando el pago», la empezaste y no la pagaste. *Retomar el pago* la abre; *Cancelarla* la quita para que elijas otro plan.
- Si dice «El plan … permite … usuarios», tienes más personas activas de las que caben. Elige quién se queda y toca *Seguir*. Las demás se desactivan cuando se confirma el pago; no se borran.
- Si dice «Algunas de tus funciones no vienen en …», ese plan no trae algo que hoy usas. *Seguir* acepta dejarlo al cambiar de plan.
- Si dice «Tu plan pagado sigue hasta el …; podrás cambiarlo desde esa fecha», ya pagaste esos días y no se te cobra otra vez: elige el otro plan a partir de ese día.
- Si dice «El precio cambió mientras lo revisabas», no se cobró nada: revisa el importe nuevo y vuelve a confirmar.
- Si dice «Pagado: estamos activando tu plan…», no vuelvas a pagar. Si en unos minutos no cambia, pide que lo revise una persona del equipo de Avoqado.
- Si dice «Esta compra se canceló o venció», puedes empezar otra. Si ya la habías pagado, antes pide que lo revise una persona del equipo de Avoqado.
- Si un plan dice «Ya no se vende», no se puede contratar; si es el tuyo, se renueva igual.
- Si sale «No pudimos cargar tus planes.», toca *Reintentar*.
