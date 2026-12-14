---
title: Enviar el ticket de un pago por correo en el panel
description: Manda por correo el ticket digital de un pago desde Ventas › Transacciones en el panel.
product: dashboard
category: pagos
task: enviar-recibo-por-correo
requiredPermissions:
  - payments:refund
sourceRepo: avoqado-web-dashboard
sourceRef: 17c489b4e9103f1b2b0e61dc96b4d18dd658ca07
keywords:
  - enviar recibo
  - recibo digital
  - mandar ticket por correo
  - reenviar recibo
  - enviar ticket
  - ticket digital
---

## Antes de empezar

Mandar el ticket pide el mismo permiso que reembolsar. Sin ese permiso sale «No se pudo enviar el ticket».

## Pasos

1. En *Ventas* › *Transacciones*, abre el pago.
2. Arriba del detalle, toca *Enviar ticket digital*.
3. En *Correo electrónico*, escribe el correo del cliente y toca *Enviar*.

## Problemas frecuentes

- *Enviar* se prende hasta que escribes un correo.
- «Ticket enviado» quiere decir que el ticket quedó listo. El correo se manda después y, si ese envío falla, el panel no avisa.
- Si sale «No se pudo enviar el ticket», revisa que tengas el permiso, pero no lo mandes otra vez: el ticket pudo quedar listo en un primer intento. Si el cliente no lo recibe, pide que lo revise una persona del equipo de Avoqado.
