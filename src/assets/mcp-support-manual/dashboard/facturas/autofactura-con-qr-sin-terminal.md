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
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: f95966a4de4f3782686840be8fc5b0573d28fc8d
keywords:
  - mi cliente no se puede facturar solo
  - el qr no deja facturar
  - el qr del ticket no factura
  - autofactura
  - que el cliente se facture solo
  - facturarse con el ticket
  - vendo sin terminal
  - puse una terminal nueva y ya no deja facturar
  - facturar lo cobrado con la terminal nueva
  - no le sale facturar mi cuenta
  - esta cuenta no se puede facturar en línea
  - pide tu factura directamente al negocio
---

## Antes de empezar

Es para negocios con un solo RFC y sin comercios ligados a él. Vale para lo cobrado con el POS sin terminal y para una terminal nueva que todavía no agregas en *Comercios*. Viene apagado. Tu RFC necesita estar conectado al PAC y con su CSD vigente: en *Emisores* debe decir *CSD activo*. Necesitas permiso para configurar la facturación y que tu plan incluya facturación.

## Pasos

1. En *Facturación* › *Configuración*, en *Emisores*, toca *Editar* en tu RFC.
2. Prende *Que el cliente se facture solo con el QR del ticket (ventas cobradas sin terminal)*. Si tienes una terminal que no has agregado en *Comercios*, dice sólo *Que el cliente se facture solo con el QR del ticket* y abajo nombra a cuáles aplica.
3. Si también quieres que se facturen solas las ventas en efectivo, prende *Facturar ventas en efectivo* en el mismo formulario.
4. Toca *Guardar emisor*. Si sale «La factura global de Avoqado está apagada para este RFC», es otro ajuste: no afecta al QR.
5. Desde ahí, el cliente escanea el QR de su ticket, toca *Facturar mi cuenta* y llena sus datos fiscales. Sólo se facturan las cuentas abiertas en el mes en curso.

## Problemas frecuentes

- Si el cliente dice que el QR no le deja facturar una venta en efectivo, revisa que *Facturar ventas en efectivo* también esté prendido.
- ¿Tu cliente lee «Esta cuenta no se puede facturar en línea»? El interruptor sí está prendido: revisa el CSD de tu RFC, como dice el punto que sigue, o si la cuenta es de otro mes.
- Si el cliente no ve *Facturar mi cuenta*, revisa tu RFC en *Emisores*. Si aparece el botón *Conectar al PAC*, tócalo primero. Luego, si no dice *CSD activo* (dice *Sin CSD* o *CSD vencido*) o la fecha de *Vence* ya pasó, toca *Subir CSD* y sube tu CSD vigente.
- Una cuenta pagada, toda o en parte, con el depósito que la clienta pagó en línea al reservar («Pagado en línea») no ofrece *Facturar mi cuenta*: esa venta todavía no se factura en Avoqado.
- Una cuenta que se abrió en un mes anterior ya no se puede facturar con el QR, aunque se haya cobrado este mes: sólo se facturan las cuentas abiertas en el mes en curso. Si la cuenta se abrió sin internet, cuenta el día en que llegó a Avoqado al volver la conexión.
- ¿Pusiste una terminal nueva? Si cobra con una cuenta que nadie ha agregado en *Comercios*, no tienes que hacer nada: usa la misma configuración de facturación que tus demás ventas y ahí sale con *Igual que tu negocio*. Si a alguno de tus comercios le apagaste la *Autofactura*, la nueva tampoco ofrece el QR. Si cobra con una cuenta que ya estaba en la lista, vale lo que esa cuenta tiene prendido. Si dice *Falta elegir su RFC*, tienes varios RFC: si sale en *Agregar comercio*, agrégalo, elige el suyo y prende su *Autofactura* si quieres el QR; si no sale, pide que lo revise una persona del equipo de Avoqado.
- Si en *Comercios* dice «Para cambiar algo de … escríbenos a soporte», esa cuenta no la puedes cambiar tú (por ejemplo, la configuró otra sucursal). Pide que lo revise una persona del equipo de Avoqado.
- Si el interruptor sale gris y dice que el RFC tiene comercios ligados, la autofactura se prende en cada comercio, en la sección *Comercios* de la misma página (*Autofactura*).
- Si sale gris y dice que el negocio tiene varios RFC, las ventas cobradas sin terminal no se pueden facturar con el QR del ticket, porque no se sabe a cuál RFC pertenecen.
- Si no ves *Configuración* en *Facturación*, a tu usuario le falta el permiso; pídeselo al dueño o a un administrador. Si sale con una corona y dice «Incluido en Premium», el plan del negocio no incluye facturación.
