---
title: Facturar con tarjeta un pedido pagado en Rappi, Uber Eats o DiDi en el panel
description: Cambia la forma de pago de la factura de un pedido de app de 31 a tarjeta de crédito (04) o débito (28) cuando el cliente enseña su comprobante.
product: dashboard
category: facturas
task: factura-con-tarjeta-de-un-pedido-de-app
requiredPermissions:
  - cfdi:view
  - cfdi:issue
  - cfdi:configure
  - orders:read
featureCode: CFDI
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 09e2325de906d24cce24ad388ee4ba160f5283ff
browserTested: 2026-12-17
keywords:
  - intermediario de pagos
  - forma de pago 31
  - el cliente pagó con tarjeta en rappi
  - quiere la factura con tarjeta de débito
  - quiere la factura con tarjeta de crédito
  - cambiar forma de pago de la factura de uber eats
  - factura de didi con tarjeta
  - pagado en rappi
  - la factura dice 31 y el cliente pagó con tarjeta
---

## Antes de empezar

Es sólo para ventas que el cliente pagó dentro de Rappi, Uber Eats o DiDi Food. Su factura sale con *31 · Intermediario de pagos*, porque la app no dice si pagó con crédito o débito. Para cambiarla necesitas el permiso para configurar la facturación (por omisión, el dueño y el administrador) y que el cliente te enseñe su comprobante de la app.

## Pasos

1. En *Facturación* › *Facturas*, toca *Nueva factura*, busca la venta y toca *Facturar*.
2. Arriba sale «Pagado en Rappi» (o la app que sea) y «La factura sale con: 31 · Intermediario de pagos». Toca *Cambiar forma de pago*.
3. Elige *28 · Tarjeta de débito* o *04 · Tarjeta de crédito*, como diga el comprobante, y escribe en *¿Cómo lo comprobaste?* qué te enseñó el cliente.
4. Toca *Guardar*. Si sale «Listo: la factura sale con…» y la forma nueva, ya quedó: llena los datos del cliente y toca *Emitir factura*.

## Problemas frecuentes

- Sin el permiso no sale *Cambiar forma de pago*; con la 31 dice «Si el cliente pagó con tarjeta, pídele al dueño que la cambie.».
- *Guardar* se prende cuando *¿Cómo lo comprobaste?* trae al menos 5 caracteres.
- Mientras el cambio está abierto, *Emitir factura* (y *Corregir y sustituir*) se apaga y sale «Guarda o cancela este cambio para poder emitir la factura.»: toca *Guardar* o *Cancelar* en el recuadro.
- Si cerraste la ventana mientras se guardaba, al abrirla otra vez sale «Guardando el cambio de forma de pago…» y *Emitir factura* espera a que termine.
- Si sale «Alguien más cambió la forma de pago de esta venta mientras la veías…», arriba ya sale la de ahora: revísala antes de guardar otra vez.
- Si sale «La factura de esta venta se está timbrando…», espera a que termine. Si salió con la forma que no es, sustitúyela (abajo).
- Si sale «La factura global que incluye esta venta se está timbrando…», espera a que termine y vuelve a intentarlo.
- Si la factura ya se timbró con la 31, en *Facturas* toca ⋯ › *Corregir importe (sustituir)*: ahí sale el mismo recuadro para cambiarla antes de confirmar. Sustituir pide el mismo permiso.
- El cliente que factura solo con el QR de su ticket lee que su factura sale con la 31 y que, si quiere que diga su tarjeta, te lo pida antes con su comprobante. Cámbiala aquí y después él factura, o factúrala tú.
- El cambio es sólo de la factura de esa venta: no cambia cómo se devuelve el dinero en un reembolso, ni el corte, ni las demás ventas de la app.
