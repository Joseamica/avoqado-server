---
title: Que tu cliente se facture solo con el QR del ticket, sin terminal, en el panel
description: Si cobras sin terminal y tienes un solo RFC, prende en tu RFC que el cliente se facture solo escaneando el QR de su ticket.
product: dashboard
category: facturas
task: autofactura-con-qr-sin-terminal
requiredPermissions:
  - cfdi:configure
featureCode: CFDI
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 9eb44764124c1cbacd8fb0c65cf4bf07b92b261d
keywords:
  - mi cliente no se puede facturar solo
  - el qr no deja facturar
  - el qr del ticket no factura
  - autofactura
  - que el cliente se facture solo
  - facturarse con el ticket
  - vendo sin terminal
  - no le sale facturar mi cuenta
---

## Antes de empezar

Es para negocios con un solo RFC y sin comercios ligados a él (cobran con el POS, sin terminal ni tienda en línea). Viene apagado. Tu RFC necesita su CSD activo: en *Emisores* debe decir *CSD activo*. Necesitas permiso para configurar la facturación y que tu plan incluya facturación.

## Pasos

1. En *Facturación* › *Configuración*, en *Emisores*, toca *Editar* en tu RFC.
2. Prende *Que el cliente se facture solo con el QR del ticket (ventas cobradas sin terminal)*.
3. Si también quieres que se facturen solas las ventas en efectivo, prende *Facturar ventas en efectivo* en el mismo formulario.
4. Toca *Guardar emisor*.
5. Desde ahí, el cliente escanea el QR de su ticket del mes en curso, toca *Facturar mi cuenta* y llena sus datos fiscales.

## Problemas frecuentes

- Si el cliente dice que el QR no le deja facturar una venta en efectivo, revisa que *Facturar ventas en efectivo* también esté prendido.
- Si el cliente no ve *Facturar mi cuenta*, revisa en *Emisores* que tu RFC diga *CSD activo*. Si dice *Sin CSD* o *CSD vencido*, toca *Subir CSD* y sube tu CSD vigente.
- Un ticket de un mes anterior ya no se puede facturar con el QR: sólo se facturan los del mes en curso.
- Si el interruptor sale gris y dice que el RFC tiene comercios ligados, la autofactura se prende en cada comercio, en la sección *Comercios* de la misma página (*Autofactura*).
- Si sale gris y dice que el negocio tiene varios RFC, las ventas cobradas sin terminal no se pueden facturar con el QR del ticket, porque no se sabe a cuál RFC pertenecen.
- Si no ves *Configuración* en *Facturación*, a tu usuario le falta el permiso; pídeselo al dueño o a un administrador. Si sale con candado, el plan del negocio no incluye facturación.
