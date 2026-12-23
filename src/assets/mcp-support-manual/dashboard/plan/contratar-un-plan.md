---
title: Contratar un plan o cambiar de plan en el panel
description: En Configuración › Plan y facturación › Plan, la tabla «Planes» dice cuánto cuesta y qué trae cada plan, y «Elegir» abre la compra.
product: dashboard
category: plan
task: contratar-un-plan
requiredPermissions:
  - billing:read
  - billing:subscriptions:read
  - billing:subscriptions:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 4bfc7697ec9264d6746840b03935f81bfbc023cb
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

1. En *Configuración* › *Plan y facturación* › *Plan*, baja a la tabla *Planes*: cada columna dice su precio, cuántos usuarios permite y sus funciones, con *Elegir* justo debajo del precio. La de tu negocio dice *Tu plan*.
2. Si quieres pagar por año, toca *Anual* arriba de la tabla.
3. Toca *Elegir* en el plan que quieres. La ventana dice *Hoy se cobra*, el total con IVA y, si tenías días pagados, cuánto se descuenta. Si la ventana se abre durante tu prueba, ese plan se cobra hoy y la prueba termina.
4. Toca *Pagar* y luego *Abrir la página de pago*: pagas en la página segura de Stripe y la ventana del panel se actualiza sola. Si hoy no se cobra nada, toca *Confirmar cambio* y esa página no se abre.
5. Cuando dice «Listo: ya tienes …», tu plan ya cambió.

## Problemas frecuentes

- Si *Elegir* abre WhatsApp, estás probando Pro o Premium, tu plan es de los contratados antes (arriba sale *Cancelar plan*) o pagaste meses y Stripe ya canceló su renovación: ese cambio lo hace contigo una persona del equipo de Avoqado.
- Si al tocar *Elegir* sale «Primero resuelve el cobro que no pasó…», tu última renovación no se pudo cobrar: toca *Pagar ahora* o, si no quieres pagarla, *Quitar tarjeta*. Después eliges el otro plan ahí mismo.
- Si sale «Estamos cobrando tu plan…», tu renovación se está cobrando en ese momento y puede tardar cerca de una hora: vuelve después y toca *Elegir*. Si dice «Primero toca «Quitar tarjeta»…», te queda un cobro programado de un plan anterior: quítalo ahí y luego elige.
- Si dice «… tuvo un problema y la estamos revisando. No la pagues otra vez.», tu pago ya está con Avoqado y una persona lo está viendo: no contrates otra vez; escribe desde *Habla con nosotros*.
- Si dice «Ya tienes una compra esperando el pago», la empezaste y no la pagaste. *Retomar el pago* la abre; *Cancelarla* la quita y empiezas de nuevo con el plan que elegiste.
- Si dice «El plan … permite … usuarios», tienes más personas activas de las que caben. Elige quién se queda y toca *Seguir*. Las demás se desactivan cuando se confirma el pago; no se borran.
- Si dice «Algunas de tus funciones no vienen en …», ese plan no trae algo que hoy usas. *Seguir* acepta dejarlo al cambiar de plan.
- Si dice «Tu plan pagado sigue hasta el …; podrás cambiarlo desde esa fecha», ya pagaste esos días y no se te cobra otra vez: elige el otro plan a partir de ese día.
- Si dice «El precio cambió mientras lo revisabas», no se cobró nada: revisa el importe nuevo y vuelve a confirmar.
- Si dice «Pagado: estamos activando tu plan…», no vuelvas a pagar. Si en unos minutos no cambia, pide que lo revise una persona del equipo de Avoqado.
- Si dice «Esta compra se canceló o venció», puedes empezar otra. Si ya la habías pagado, antes pide que lo revise una persona del equipo de Avoqado.
- Si un plan dice «Ya no se vende», no se puede contratar; si es el tuyo, se renueva igual.
- Si sale «No pudimos cargar tus planes.», toca *Reintentar*.
