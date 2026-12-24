---
title: Retirar un paquete cuyo dinero se devolvió en la terminal en el panel
description: Un paquete de la tienda pagado con tarjeta se devuelve en la terminal y luego se retira en el panel; resuelve «Paquete sin respaldo» con sus dos botones.
product: dashboard
category: reembolsos
task: retirar-paquete-devuelto-en-la-terminal
requiredPermissions:
  - creditPacks:delete
  - orders:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 0171663fb58189c1e215345361e27713fc1a869d
browserTested: 2026-12-15
keywords:
  - paquete sin respaldo
  - se devolvió el paquete en la terminal
  - devolví la tarjeta en la terminal y la clienta sigue con sus clases
  - retirar el paquete
  - el negocio absorbe
  - se devolvieron en la terminal en un folio con paquete
  - la clienta pagó el paquete con tarjeta y quiere su dinero
  - no puedo devolver el paquete a la tarjeta desde el panel
  - la terminal ya devolvió dinero de este folio
  - ya salió dinero de este paquete
  - entendido aviso de la terminal paquete
  - el faltante cambió
---

## Antes de empezar

Un paquete pagado con tarjeta de la terminal no se devuelve desde el panel: la tarjeta sólo vuelve a la tarjeta, con la tarjeta de la clienta presente. Se devuelve en la terminal y después, en el panel, se retiran sus clases.

En cuanto la terminal devuelve dinero de un folio con paquete, o alguien lo anota en «Lo demás» de *Ya se devolvió por fuera*, ese folio puede quedar con el caso «Paquete sin respaldo · folio …»: «Salió dinero del paquete: la cuenta conserva $… y al paquete le quedan $…» (con dos o más paquetes, «… y a los paquetes les quedan $…», que es la suma). Debajo sale cada devolución que lo causó, sin su propina: «$… de la venta, devueltos en la terminal» (con su hora, terminal y tarjeta) o «$… de la venta, registrados por fuera» (con quién la anotó y la hora). Mientras no se resuelve, las clases siguen vivas; si nadie lo resuelve, el caso se escala a los 3 días.

Para abrir la venta hace falta «Ver pedidos»; si no ves *Historial de ventas*, te falta: pídeselo al dueño o a un administrador. Para ver el caso y el aviso hace falta «Ver pagos y transacciones»; sin ese permiso no sale nada. *Retirar el paquete* pide el permiso «Eliminar paquetes y reembolsar compras». *El negocio absorbe* pide ese mismo y «Ver pagos y transacciones». Quitar el aviso con *Entendido* pide «Realizar reembolsos».

## Pasos

1. En la terminal, devuelve el cobro con la tarjeta de la clienta presente (el panel no puede mover ese dinero).
2. En el panel, abre la venta en *Ventas* › *Historial de ventas*. Arriba sale «Paquete sin respaldo · folio …» o el aviso «Se devolvieron $… en la terminal en un folio con paquete: si fue del paquete, retíralo».
3. Junto al paquete toca *Retirar el paquete* (también está en su renglón) y confirma: «Se retiran las N clases de «…» y no se devuelve dinero» (dice «créditos» si el paquete trae algo que no es clase, como citas).
4. Si sale «Se retiró el paquete», ya quedó; el caso se cierra solo. Si fue un aviso, toca *Entendido* para quitarlo.
5. Si el negocio decide dejarle sus clases a la clienta, en el caso toca *El negocio absorbe $…* y confirma «El paquete se queda con sus N clases».

## Cómo se decide

- *Retirar el paquete* no mueve dinero: deja la compra «Reembolsado» y sus clases en 0, y pone en 0 lo que el negocio había absorbido. También sirve para un paquete que nunca se entregó (retenido). Lo que ya usó se queda usado y sus reservas ya hechas se quedan.
- *El negocio absorbe $…* deja las clases que la clienta ya tiene y anota que el negocio cubre el faltante: la venta dice «El negocio absorbió $… · hora», con la fecha si fue otro día (para verlo hace falta «Ver pagos y transacciones»). Si no se le habían entregado por falta de dinero, se le entregan en ese momento (no si el renglón trae descuento). Si después sale más dinero del folio, el faltante pasa de lo absorbido y el caso se abre otra vez.
- Con varios paquetes en el folio hay un *Retirar el paquete* por paquete.
- *Ir al paquete* del aviso te lleva a su renglón.
- En *Paquetes de Créditos* › *Compras*, un paquete quitado con *Retirar el paquete* dice «Retirado por … el …: N clases» y, si también se anotó dinero devuelto de ese paquete, agrega «· Se devolvieron $…».

## Problemas frecuentes

- «El faltante cambió: revisa los números.»: otra persona o una devolución tardía cambió el caso. Mira los números nuevos antes de tocar otra vez. Por lo mismo, si el caso cambia mientras confirmas, la ventana se cierra sola y no se hace nada.
- «Este folio ya no tiene faltante»: al tocar desde el caso, no se retiró ni se absorbió nada, porque el folio ya recuperó el dinero u otra persona ya lo resolvió. Si había clases sin entregar por falta de dinero, se entregan en ese mismo toque. Lo mismo pasa con otro paquete retenido si al retirar éste ya alcanza el dinero.
- «La clienta acaba de usar el paquete: revisa el importe.»: sus clases cambiaron; revisa cuántas le quedan y vuelve a intentar.
- Si Soporte de Avoqado te dice «Este caso se resuelve en el folio del negocio», es aquí: el caso no se cierra desde otro lado, lo resuelve el negocio en esta venta.
- Si la terminal ya no deja devolver (pasó el corte), devuélvelo a saldo a favor desde *Devolver paquete* o pide la devolución a Soporte del procesador y anótala con la guía de registrar una devolución hecha por fuera.
- Si ya anotaste la devolución con *Ya se devolvió por fuera*, no la repitas: el paquete ya quedó retirado.
- Si sale «No supimos si se guardó. Si lo intentas otra vez en esta misma ventana, no se duplica; si la cierras, revisa el folio antes de repetirlo.», reintenta en la misma ventana; si la cerraste, abre la venta y mira si el renglón ya dice «Retirado».
- Si no ves *Retirar el paquete*, falta el permiso «Eliminar paquetes y reembolsar compras»: pídeselo a un gerente.
