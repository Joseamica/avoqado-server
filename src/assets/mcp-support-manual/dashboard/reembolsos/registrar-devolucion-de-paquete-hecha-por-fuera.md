---
title: Registrar la devolución de un paquete que ya se hizo por fuera de Avoqado en el panel
description: Anota con «Ya se devolvió por fuera» el dinero de un paquete pagado con tarjeta que ya se devolvió en el banco, con Soporte del procesador o en otra terminal.
product: dashboard
category: reembolsos
task: registrar-devolucion-de-paquete-hecha-por-fuera
requiredPermissions:
  - payments:refund
  - creditPacks:delete
  - orders:read
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 0171663fb58189c1e215345361e27713fc1a869d
browserTested: 2026-12-15
keywords:
  - ya se devolvió por fuera
  - devolución por fuera de avoqado
  - ya le devolví al cliente por el banco
  - Soporte del procesador devolvió
  - la devolución del paquete ya salió
  - registrar devolución de paquete
  - número de la devolución
  - este comprobante no trae número
  - esta devolución ya se registró
  - ya se devolvió por fuera es para cobros con tarjeta
  - pasó el corte de la terminal
---

## Antes de empezar

Esto es para un paquete de la tienda en línea pagado con tarjeta cuyo dinero ya salió por fuera de Avoqado: el portal del banco, Soporte del procesador (por ejemplo, después del corte de la terminal) o una terminal que no es de Avoqado. Aquí sólo se anota: Avoqado no mueve dinero.

Sólo sirve para cobros con tarjeta. Efectivo, transferencia, saldo a favor y tarjeta de regalo los devuelve Avoqado con la guía de devolver un paquete comprado en la tienda; si lo intentas, sale «Ya se devolvió por fuera» es para cobros con tarjeta.

Pide los permisos «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras», y «Ver pedidos» para abrir la venta en *Ventas* › *Historial de ventas*; si no ves esa lista, pídeselo al dueño o a un administrador. Ten a la mano el comprobante de la devolución.

## Pasos

1. En el renglón del paquete toca *Ya se devolvió por fuera* (también sale dentro de *Devolver paquete* al elegir un cobro con tarjeta). Si hay varios cobros con tarjeta, elige uno en «¿De qué cobro con tarjeta?».
2. Si el cobro ya tiene devoluciones anotadas, léelas: si una era del paquete, no la anotes otra vez (toca *Ir al folio* y retíralo con *Retirar el paquete*); si es otra, toca *Es otra: seguir*.
3. Escribe el «Número de la devolución» (el que trae el comprobante). Si no trae, marca «Este comprobante no trae número» y escribe «¿Quién la hizo y cuándo?».
4. En «¿Qué se devolvió?» pon el importe del paquete, «Lo demás» y «Propina» si aplica, y toca *Revisar*. Confirma «¿Ya se le devolvieron $… de la tarjeta ···… por fuera de Avoqado?» con *Sí, ya se devolvió*.

## Qué hace al registrarlo

- Sale «Se registró la devolución». No mueve dinero: sólo anota lo que ya salió.
- El paquete con importe retira sus clases; uno que ya estaba retirado sólo asienta el dinero. Sirve aunque el paquete ya esté retirado o el folio tenga el caso «Paquete sin respaldo».
- Si lo que anotas en «Lo demás» deja sin dinero a un paquete que sigue vivo, la venta abre el caso «Paquete sin respaldo» con esta devolución y quién la anotó: ahí se retira el paquete o el negocio absorbe el faltante.
- Cada importe va dentro de lo que le queda al cobro (la propina, dentro de la propina que le queda) y el del paquete, dentro de lo que le queda a su renglón.

## Problemas frecuentes

- «Esta devolución ya se registró · <quién> · <hora>»: ese mismo comprobante (el número se compara sin espacios ni signos y en mayúsculas) ya lo anotó esa persona a esa hora en este folio, aunque haya sido en otro de sus cobros; no lo repitas.
- «Con lo de los paquetes, de este cobro sólo quedan $… para «Lo demás».» o «De la propina quedan $….»: baja el importe a lo que el cobro todavía admite.
- «A este paquete sólo le quedan $… por devolver.»: el importe del paquete pasa de lo que le queda.
- «Mientras capturabas se registró otra devolución: revísala.»: cambió la lista de devoluciones del folio; léela y vuelve a intentar.
- «La clienta acaba de usar el paquete: revisa el importe.»: sus clases cambiaron; revisa y vuelve a intentar.
- «Escribe el número de la devolución o, si el comprobante no lo trae, quién la hizo y cuándo.»: falta el número o la descripción. «Escribe cuánto se devolvió.»: todo está en $0. «De este cobro sólo quedan $… de venta por devolver.» (o «… de propina …» o «… por devolver.»): el importe pasa de lo que le queda al cobro.
- El botón *Revisar* sigue apagado: falta el número (o la descripción si no trae), o algún importe pasa de su tope, o todo está en $0.
- Si sale «No supimos si se guardó. Si lo intentas otra vez en esta misma ventana, no se duplica; si la cierras, revisa el folio antes de repetirlo.», reintenta en la misma ventana; si la cerraste, abre la venta y mira si ya se anotó antes de repetir.
