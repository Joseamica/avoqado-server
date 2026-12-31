---
title: Que tu cliente se facture solo con el QR del ticket, en el panel
description: Con un solo RFC, prende en él que el cliente se facture solo con el QR de su ticket, y dale a un comercio su propia configuración si la necesita.
product: dashboard
category: facturas
task: autofactura-con-qr-sin-terminal
requiredPermissions:
  - cfdi:configure
featureCode: CFDI
gateKind: FEATURE
money: true
browserTested: 2026-12-31
sourceRepo: avoqado-web-dashboard
sourceRef: f86f08ec3110d2396483c347cb559db22a6724b0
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
  - una terminal no ofrece el qr y las demás sí
  - volver a igual que tu negocio
  - esta cuenta no se puede facturar en línea
  - pide tu factura directamente al negocio
---

## Antes de empezar

Es para negocios con un solo RFC. El interruptor vale para lo cobrado sólo sin terminal y para los comercios que no has agregado en *Comercios* (dicen *Igual que tu negocio*); los que agregaste dicen *Configuración propia* y tienen su *Autofactura*. Viene apagado. Tu RFC necesita estar conectado al PAC y con su CSD vigente: en *Emisores* debe decir *CSD activo*. Necesitas permiso para configurar la facturación y que tu plan incluya facturación.

## Pasos

1. En *Facturación* › *Configuración*, en *Emisores*, toca *Editar* en tu RFC.
2. Prende *Que el cliente se facture solo con el QR del ticket*. Abajo dice qué comercios no has agregado hoy.
3. Si también quieres que se facturen solas las ventas en efectivo, prende *Facturar ventas en efectivo* en el mismo formulario.
4. Toca *Guardar emisor*. Si sale «La factura global de Avoqado está apagada para este RFC», es otro ajuste: no afecta al QR.
5. Desde ahí, el cliente escanea el QR de su ticket, toca *Facturar mi cuenta* y llena sus datos fiscales. Sólo se facturan las cuentas abiertas en el mes en curso.

## Problemas frecuentes

- Si el cliente dice que el QR no le deja facturar una venta en efectivo, revisa que *Facturar ventas en efectivo* también esté prendido.
- ¿Tu cliente lee «Esta cuenta no se puede facturar en línea»? El interruptor sí está prendido: revisa el CSD de tu RFC, como dice el punto que sigue, o si la cuenta es de otro mes.
- Si el cliente no ve *Facturar mi cuenta*, revisa tu RFC en *Emisores*. Si aparece el botón *Conectar al PAC*, tócalo primero. Luego, si no dice *CSD activo* (dice *Sin CSD* o *CSD vencido*) o la fecha de *Vence* ya pasó, toca *Subir CSD* y sube tu CSD vigente.
- Una cuenta pagada, toda o en parte, con el depósito que la clienta pagó en línea al reservar («Pagado en línea») no ofrece *Facturar mi cuenta*: esa venta todavía no se factura en Avoqado.
- Una cuenta que se abrió en un mes anterior ya no se puede facturar con el QR, aunque se haya cobrado este mes: sólo se facturan las cuentas abiertas en el mes en curso. Si la cuenta se abrió sin internet, cuenta el día en que llegó a Avoqado al volver la conexión.
- ¿Pusiste una terminal nueva? Si cobra con una cuenta que nadie ha agregado en *Comercios*, no tienes que hacer nada: sale con *Igual que tu negocio*. Si dice *Falta elegir su RFC*, tienes varios RFC: agrégala en *Agregar comercio*, elige el suyo y prende su *Autofactura* si quieres el QR. Las cuentas que ya no usas siguen en la lista por sus ventas pasadas, con *(ya no se usa aquí)*.
- ¿Una sola terminal no ofrece el QR, o no quieres que lo ofrezca? En *Comercios*, si dice *Configuración propia*, cambia su *Autofactura*; si dice *Igual que tu negocio*, agrégala primero en *Agregar comercio*. Sólo cambia esa, y sólo en esta sucursal.
- Para que un comercio deje de tener lo suyo, toca *Volver a igual que tu negocio* y confirma. Ojo: sus ventas dejan de entrar a la factura global de Avoqado, también las ya cobradas sin factura.
- Si el interruptor sale gris, tu negocio tiene varios RFC: lo cobrado sin terminal no se puede facturar con el QR, porque no se sabe a cuál RFC pertenece.
- Si no ves *Configuración* en *Facturación*, a tu usuario le falta el permiso; pídeselo al dueño o a un administrador. Si sale con una corona y dice «Incluido en Premium», el plan del negocio no incluye facturación.
